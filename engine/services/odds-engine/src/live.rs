use std::sync::Arc;
use std::time::{Duration, Instant};

use ars_infra::kafka::MARKET_EVENTS;
use ars_infra::telemetry::metrics::record_class;
use ars_infra::{Context, Res};
use ars_proto::envelope::Payload;
use ars_proto::{PriceUpdated, SelectionPrice};
use race_engine_core::{PreparedRace, ProbabilityTable, RevealedState, estimate_probabilities};

use crate::Shared;
use crate::pricing::{live_runs, quote};
use crate::registry::Market;

pub const PRICE_TTL_SECONDS: i64 = 48 * 3600;

pub fn request(app: &Shared, race_id: i64) {
    let start = app.registry().is_ok_and(|mut registry| {
        registry.races.get_mut(&race_id).is_some_and(|entry| {
            if entry.pricing {
                entry.pending = true;
                false
            } else {
                entry.pricing = true;
                true
            }
        })
    });
    if !start {
        return;
    }
    let app = app.clone();
    tokio::spawn(async move {
        loop {
            if let Err(err) = price_once(&app, race_id).await {
                tracing::warn!(raceId = %race_id, "race {race_id}: live pricing failed: {err}");
            }
            let again = app.registry().is_ok_and(|mut registry| {
                registry.races.get_mut(&race_id).is_some_and(|entry| {
                    if entry.pending {
                        entry.pending = false;
                        true
                    } else {
                        entry.pricing = false;
                        false
                    }
                })
            });
            if !again {
                break;
            }
        }
    });
}

pub async fn prepare(app: &Shared, race_id: i64) -> Res<(Arc<PreparedRace>, String)> {
    let (info, prepared) = {
        let registry = app.registry()?;
        let entry = registry
            .races
            .get(&race_id)
            .context("race not registered")?;
        (entry.info.clone(), entry.prepared.clone())
    };
    if let (Some(prepared), Some(info)) = (&prepared, &info) {
        return Ok((prepared.clone(), info.race_class.clone()));
    }
    let info = if let Some(info) = info {
        info
    } else {
        let loaded = crate::rebuild::load_race(app, race_id)
            .await?
            .context("RACE_NOT_FOUND")?;
        if let Ok(mut registry) = app.registry()
            && let Some(entry) = registry.races.get_mut(&race_id)
        {
            entry.info = Some(loaded.clone());
        }
        loaded
    };
    let conn = app.db.acquire().await?;
    let venue = app
        .catalog
        .venue(&conn, &info.venue_id, info.venue_version)
        .await?;
    let params = app.catalog.params(&conn, &info.engine_version).await?;
    drop(conn);
    let prepared = PreparedRace::new(&params, &venue, &info.species, info.laps, &info.entrants)?;
    let prepared = Arc::new(prepared);
    let prepared = match app.registry() {
        Ok(mut registry) => match registry.races.get_mut(&race_id) {
            Some(entry) => entry.prepared.get_or_insert(prepared).clone(),
            None => prepared,
        },
        Err(_) => prepared,
    };
    Ok((prepared, info.race_class))
}

pub fn warm(app: &Shared, race_id: i64) {
    let app = app.clone();
    tokio::spawn(async move {
        if let Err(err) = warm_once(&app, race_id).await {
            tracing::warn!(raceId = %race_id, "race {race_id}: hidden model warm-up failed: {err}");
        }
    });
}

fn still_current(app: &Shared, race_id: i64, prepared: &Arc<PreparedRace>) -> bool {
    app.registry().is_ok_and(|registry| {
        registry
            .races
            .get(&race_id)
            .and_then(|entry| entry.prepared.as_ref())
            .is_some_and(|current| Arc::ptr_eq(current, prepared))
    })
}

async fn warm_once(app: &Shared, race_id: i64) -> Res<()> {
    let (prepared, _) = prepare(app, race_id).await?;
    if prepared.hidden_model_ready() || !still_current(app, race_id, &prepared) {
        return Ok(());
    }
    let permit = app.compute.acquire().await.map_err(|err| err.to_string())?;
    if prepared.hidden_model_ready() || !still_current(app, race_id, &prepared) {
        return Ok(());
    }
    let started = Instant::now();
    tokio::task::spawn_blocking(move || prepared.warm_hidden_model())
        .await
        .context("hidden model task")?;
    drop(permit);
    let elapsed = started.elapsed();
    tracing::info!(
        raceId = %race_id,
        elapsedMs = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
        "race {race_id}: hidden model ready in {} ms",
        elapsed.as_millis()
    );
    Ok(())
}

pub fn selections_for(
    market: &Market,
    table: &ProbabilityTable,
    margin: f64,
) -> Vec<SelectionPrice> {
    market
        .selections
        .iter()
        .filter_map(|(selection_id, entrant_id)| {
            let (price, probability) =
                quote(market.kind, table, table.index_of(entrant_id)?, margin);
            Some(SelectionPrice {
                selection_id: *selection_id,
                entrant_id: entrant_id.clone(),
                price,
                probability,
            })
        })
        .collect()
}

async fn write_price(
    app: &Shared,
    market_id: i64,
    version: u32,
    tick: u32,
    selections: &[SelectionPrice],
) -> Res<()> {
    let json = serde_json::Value::Array(
        selections
            .iter()
            .map(|selection| {
                serde_json::json!({
                    "selectionId": selection.selection_id.to_string(),
                    "entrantId": selection.entrant_id,
                    "price": selection.price,
                    "probability": selection.probability,
                })
            })
            .collect(),
    )
    .to_string();
    let key = format!("price:{market_id}");
    let mut redis = app.redis.clone();
    redis::pipe()
        .atomic()
        .hset_multiple(
            &key,
            &[
                ("version", version.to_string()),
                ("tick", tick.to_string()),
                ("selections", json),
            ],
        )
        .ignore()
        .expire(&key, PRICE_TTL_SECONDS)
        .ignore()
        .query_async::<()>(&mut redis)
        .await
        .context("redis price write")
}

fn race_seed(race_id: i64) -> [u8; 32] {
    let mut seed = *b"ars-odds-engine-live-pricing-crn";
    for (byte, id) in seed.iter_mut().zip(race_id.to_le_bytes()) {
        *byte ^= id;
    }
    seed
}

async fn simulate(
    app: &Shared,
    race_id: i64,
    prepared: Arc<PreparedRace>,
    revealed: RevealedState,
    runs: u32,
) -> Res<(ProbabilityTable, Duration)> {
    let threads = app.settings.threads;
    let permit = app.compute.acquire().await.map_err(|err| err.to_string())?;
    let started = Instant::now();
    let seed = race_seed(race_id);
    let table = tokio::task::spawn_blocking(move || {
        estimate_probabilities(&prepared, Some(&revealed), runs, threads, seed)
    })
    .await
    .context("pricing task")??;
    drop(permit);
    Ok((table, started.elapsed()))
}

async fn price_once(app: &Shared, race_id: i64) -> Res<()> {
    let (prepared, race_class) = prepare(app, race_id).await?;
    let (revealed, markets, seconds_per_run) = {
        let registry = app.registry()?;
        let entry = registry.races.get(&race_id).context("race dropped")?;
        (
            entry.live.revealed(),
            registry.priceable_markets(race_id),
            entry.seconds_per_run,
        )
    };
    let Some(revealed) = revealed.filter(|_| !markets.is_empty()) else {
        return Ok(());
    };
    let tick = revealed.tick;
    let runs = live_runs(
        app.settings.runs_live,
        app.settings.runs_live_min,
        app.settings.live_budget_secs,
        seconds_per_run,
    );
    let (table, elapsed) = simulate(app, race_id, prepared, revealed, runs).await?;
    crate::record_monte_carlo("live", &race_class, elapsed);
    let mut published = 0;
    for market in markets {
        let selections = selections_for(&market, &table, app.settings.margin);
        if selections.is_empty() {
            continue;
        }
        let version = {
            let mut registry = app.registry()?;
            let Some(entry) = registry.markets.get_mut(&market.market_id) else {
                continue;
            };
            entry.price_version += 1;
            entry.price_version
        };
        if let Err(err) = write_price(app, market.market_id, version, tick, &selections).await {
            tracing::warn!(marketId = %market.market_id, "{err}");
        }
        let payload = Payload::PriceUpdated(PriceUpdated {
            market_id: market.market_id,
            race_id,
            tick,
            price_version: version,
            selections,
        });
        let key = race_id.to_string();
        app.producer
            .publish_payload(MARKET_EVENTS, &key, payload)
            .await?;
        published += 1;
    }
    let published_at = Instant::now();
    let (count, previous) = match app.registry()?.races.get_mut(&race_id) {
        Some(entry) => {
            entry.priced += 1;
            entry.seconds_per_run = Some(elapsed.as_secs_f64() / f64::from(runs));
            let previous = (published > 0)
                .then(|| entry.last_reprice.replace(published_at))
                .flatten();
            (Some(entry.priced), previous)
        }
        None => (None, None),
    };
    if let Some(previous) = previous {
        let interval = published_at.duration_since(previous).as_secs_f64();
        record_class(&crate::REPRICE_INTERVAL, &race_class, interval);
    }
    if count.is_some_and(|count| count == 1 || count % 20 == 0) {
        tracing::info!(
            raceId = %race_id,
            tick,
            markets = published,
            runs,
            elapsedMs = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
            "race {race_id} tick {tick}: priced {published} markets from {runs} runs in {} ms",
            elapsed.as_millis()
        );
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use ars_prop::{Config, check, ensure};

    use super::race_seed;

    #[test]
    fn live_pricing_reuses_one_seed_per_race_c1662d2() {
        check(
            "live Monte Carlo seeds are fixed per race and distinct across races",
            Config::cases(3000),
            |source| {
                let race = source.i64_in(i64::MIN, i64::MAX);
                let other = if source.bool() {
                    race
                } else {
                    source.i64_in(i64::MIN, i64::MAX)
                };
                (race, other)
            },
            |&(race, other)| {
                ensure(race_seed(race) == race_seed(race), || {
                    format!("race {race} reprices with a different seed")
                })?;
                ensure(
                    (race_seed(race) == race_seed(other)) == (race == other),
                    || format!("races {race} and {other} share common random numbers"),
                )
            },
        );
    }
}
