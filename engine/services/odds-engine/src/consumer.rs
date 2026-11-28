use std::time::SystemTime;

use ars_infra::Res;
use ars_infra::kafka::{MARKET_EVENTS, RACE_LIFECYCLE, RACE_TICKS, consume};
use ars_proto::envelope::Payload;
use ars_proto::{
    Envelope, MarketClosed, MarketOpened, MarketResulted, MarketVoided, RaceCancelled,
    RaceFinished, RaceLocked, RaceScheduled, RaceStarted, RaceTick,
};
use race_engine_core::{EntrantState, RevealedEntrant};

use crate::Shared;
use crate::pricing::MarketKind;
use crate::registry::{Market, MarketStatus, RaceInfo, Registry};

const GROUP: &str = "odds-engine";

fn traced(event_type: &str) -> bool {
    matches!(
        event_type,
        "RaceScheduled"
            | "RaceFinished"
            | "RaceCancelled"
            | "MarketOpened"
            | "MarketSuspended"
            | "MarketResumed"
            | "MarketClosed"
            | "MarketResulted"
            | "MarketVoided"
    )
}

fn flow(event_type: &str) -> Option<&'static str> {
    match event_type {
        "RaceScheduled" => Some("race-scheduling"),
        "RaceFinished" | "MarketResulted" => Some("settlement"),
        "RaceCancelled" | "MarketVoided" => Some("cancellation"),
        _ => None,
    }
}

pub async fn run(app: Shared, brokers: &str) -> Res<()> {
    consume(
        brokers,
        GROUP,
        &[RACE_LIFECYCLE, MARKET_EVENTS, RACE_TICKS],
        "latest",
        false,
        async |message, envelope| {
            let event_type = ars_infra::envelope::event_type(&envelope);
            if !traced(event_type) {
                return handle(&app, envelope);
            }
            let span = ars_infra::kafka::process_span(GROUP, message, &envelope);
            if let Some(flow) = flow(event_type) {
                span.record("ars.flow", flow);
            }
            if let Some(Payload::RaceScheduled(scheduled)) = &envelope.payload {
                span.record("race_class", scheduled.race_class.as_str());
            }
            let ok = span.in_scope(|| handle(&app, envelope));
            if !ok {
                span.record("otel.status_code", "error");
            }
            ok
        },
    )
    .await
}

fn race_info(scheduled: &RaceScheduled) -> Option<RaceInfo> {
    let entrants = ars_infra::convert::entrants_from_proto(&scheduled.entrants).ok()?;
    Some(RaceInfo {
        species: scheduled.species.clone(),
        race_class: scheduled.race_class.clone(),
        venue_id: scheduled.venue_id.clone(),
        venue_version: scheduled.venue_version,
        laps: scheduled.laps,
        engine_version: scheduled.engine_version.clone(),
        entrants,
    })
}

fn age_ms(envelope: &Envelope) -> i64 {
    ars_infra::time::parse_rfc3339(&envelope.occurred_at)
        .and_then(|occurred| SystemTime::now().duration_since(occurred).ok())
        .map_or(0, |age| i64::try_from(age.as_millis()).unwrap_or(i64::MAX))
}

fn open_market(registry: &mut Registry, opened: &MarketOpened) -> bool {
    let params = serde_json::to_value(&opened.params).unwrap_or_default();
    let Some(kind) = MarketKind::for_market(opened.market_id, &opened.r#type, &params) else {
        return false;
    };
    let previous = registry
        .markets
        .get(&opened.market_id)
        .map_or(0, |market| market.price_version);
    let selections = opened
        .selections
        .iter()
        .map(|selection| (selection.selection_id, selection.entrant_id.clone()))
        .collect();
    let market = Market {
        market_id: opened.market_id,
        race_id: opened.race_id,
        kind,
        status: MarketStatus::Open,
        selections,
        price_version: opened.price_version.max(previous),
    };
    registry.markets.insert(opened.market_id, market);
    registry.races.entry(opened.race_id).or_default();
    true
}

fn handle(app: &Shared, envelope: Envelope) -> bool {
    let age = age_ms(&envelope);
    let Some(payload) = envelope.payload else {
        return false;
    };
    let Ok(mut registry) = app.registry.lock() else {
        return false;
    };
    match payload {
        Payload::RaceScheduled(scheduled) => {
            let Some(info) = race_info(&scheduled) else {
                tracing::warn!(raceId = %scheduled.race_id, "race {}: RaceScheduled with invalid entrants", scheduled.race_id);
                return false;
            };
            let entry = registry.races.entry(scheduled.race_id).or_default();
            entry.info = Some(info);
            entry.prepared = None;
            entry.warming = false;
        }
        Payload::RaceLocked(RaceLocked { race_id, .. })
        | Payload::RaceStarted(RaceStarted { race_id, .. }) => {
            let claimed = registry.claim_warm(race_id);
            drop(registry);
            if claimed {
                crate::live::warm(app, race_id);
            }
        }
        Payload::RaceFinished(RaceFinished { race_id, .. })
        | Payload::RaceCancelled(RaceCancelled { race_id, .. }) => registry.drop_race(race_id),
        Payload::MarketOpened(opened) => return open_market(&mut registry, &opened),
        Payload::PriceUpdated(updated) => {
            if let Some(market) = registry.markets.get_mut(&updated.market_id) {
                market.price_version = market.price_version.max(updated.price_version);
            }
        }
        Payload::MarketSuspended(suspended) => {
            if let Some(market) = registry.markets.get_mut(&suspended.market_id) {
                market.status = MarketStatus::Suspended;
            }
        }
        Payload::MarketResumed(resumed) => {
            if let Some(market) = registry.markets.get_mut(&resumed.market_id) {
                market.status = MarketStatus::Open;
                market.price_version = market.price_version.max(resumed.price_version);
            }
        }
        Payload::MarketClosed(MarketClosed { market_id, .. })
        | Payload::MarketResulted(MarketResulted { market_id, .. })
        | Payload::MarketVoided(MarketVoided { market_id, .. }) => {
            registry.markets.remove(&market_id);
        }
        Payload::LapCompleted(lap) => {
            if let Some(entry) = registry.races.get_mut(&lap.race_id) {
                entry.live.record_lap(lap.lap, &lap.leader_entrant_id);
            }
        }
        Payload::RaceTick(tick) => {
            let race_id = tick.race_id;
            let stale = age > app.settings.stale_ms;
            if stale {
                crate::STALE_TICKS.add(1, &[]);
            }
            let should_price = apply_tick(&mut registry, &tick) && !stale;
            let has_markets = registry.has_priceable_markets(race_id);
            drop(registry);
            if should_price && has_markets {
                crate::live::request(app, race_id);
            }
        }
        _ => {}
    }
    true
}

fn apply_tick(registry: &mut Registry, tick: &RaceTick) -> bool {
    let entry = registry.races.entry(tick.race_id).or_default();
    if entry.live.tick.is_some_and(|known| known >= tick.tick) {
        return false;
    }
    let mut significant = false;
    for event in &tick.events {
        match event.r#type.as_str() {
            "LAP" => {
                if let (Some(lap), Some(id)) = (event.lap, &event.id) {
                    entry.live.record_lap(lap, id);
                }
                significant = true;
            }
            "FALSE_START" => {
                if let Some(id) = &event.id {
                    entry.live.false_starters.insert(id.clone());
                }
                significant = true;
            }
            "STUMBLE" | "REFUSED_TO_RUN" | "PULLED_UP" | "PHOTO_FINISH" => significant = true,
            _ => {}
        }
    }
    entry.live.tick = Some(tick.tick);
    entry.live.entrants = tick
        .entrants
        .iter()
        .map(|entrant| RevealedEntrant {
            id: entrant.id.clone(),
            dist: entrant.dist,
            lane: entrant.lane,
            speed: entrant.speed,
            stamina_pct: entrant.stamina_pct,
            state: EntrantState::parse(&entrant.state).unwrap_or(EntrantState::Running),
            pos: entrant.pos,
            false_start: false,
        })
        .collect();
    (tick.tick.is_multiple_of(2) || significant) && !entry.live.finished()
}
