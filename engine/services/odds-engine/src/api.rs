use std::sync::Arc;
use std::time::Instant;

use ars_infra::convert::{WireEntrant, entrants_from_wire};
use ars_infra::http::{Reply, bad_request, classify, internal};
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::response::IntoResponse;
use axum::routing::{get, post};
use race_engine_core::{EntrantInput, PreparedRace, ProbabilityTable, estimate_probabilities};
use serde::Deserialize;
use tracing::Instrument;
use tracing::field::Empty;

use crate::Shared;
use crate::pricing::{MarketKind, quote, tricast_orders};

pub fn router(app: Shared) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/internal/price", post(price_handler))
        .with_state(app)
}

async fn healthz(State(app): State<Shared>) -> Json<serde_json::Value> {
    let (races, markets) = app.registry.lock().map_or((0, 0), |registry| {
        (registry.races.len(), registry.markets.len())
    });
    Json(serde_json::json!({ "status": "ok", "races": races, "markets": markets }))
}

#[derive(Deserialize)]
struct MarketRequest {
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    params: serde_json::Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PriceRequest {
    venue_id: String,
    venue_version: u32,
    species: String,
    laps: u32,
    engine_version: Option<String>,
    entrants: Vec<WireEntrant>,
    runs: Option<u32>,
    markets: Vec<MarketRequest>,
}

fn priced_markets(
    markets: &[MarketRequest],
    kinds: &[MarketKind],
    entrants: &[EntrantInput],
    table: &ProbabilityTable,
    margin: f64,
) -> Vec<serde_json::Value> {
    markets
        .iter()
        .zip(kinds)
        .map(|(market, kind)| {
            let selections: Vec<serde_json::Value> = entrants
                .iter()
                .filter_map(|entrant| {
                    let index = table.index_of(&entrant.entrant_id)?;
                    let (price, probability) = quote(*kind, table, index, margin);
                    let mut selection = serde_json::json!({
                        "entrantId": entrant.entrant_id,
                        "probability": probability,
                        "price": price,
                    });
                    if *kind == MarketKind::Tricast {
                        selection["orders"] =
                            serde_json::Value::Object(tricast_orders(table, index));
                    }
                    Some(selection)
                })
                .collect();
            let params = if market.params.is_null() {
                serde_json::json!({})
            } else {
                market.params.clone()
            };
            serde_json::json!({ "type": market.kind, "params": params, "selections": selections })
        })
        .collect()
}

async fn price_handler(
    State(app): State<Shared>,
    body: Result<Json<PriceRequest>, JsonRejection>,
) -> Reply {
    let Json(request) = body.map_err(|err| bad_request(err.body_text()))?;
    let entrants = entrants_from_wire(&request.entrants).map_err(bad_request)?;
    let kinds = request
        .markets
        .iter()
        .map(|market| MarketKind::from_json(&market.kind, &market.params))
        .collect::<Result<Vec<_>, _>>()
        .map_err(bad_request)?;
    let conn = app.db.acquire().await.map_err(classify)?;
    let (_, venue, params) = app
        .catalog
        .load(
            &conn,
            request.engine_version.as_deref(),
            &request.venue_id,
            request.venue_version,
        )
        .await
        .map_err(classify)?;
    drop(conn);
    let race_class = venue.class.clone();
    let server = tracing::Span::current();
    server.record("ars.flow", "race-scheduling");
    server.record("race_class", race_class.as_str());
    let race = PreparedRace::new(&params, &venue, &request.species, request.laps, &entrants)
        .map_err(bad_request)?;
    let race = Arc::new(race);
    let runs = request
        .runs
        .unwrap_or(app.settings.runs_prerace)
        .clamp(1, 100_000);
    let threads = app.settings.threads;
    let permit = app
        .compute
        .acquire()
        .await
        .map_err(|_| internal("compute pool closed"))?;
    let span = tracing::info_span!(
        "odds.monte_carlo",
        "phase" = "pre",
        "runs" = i64::from(runs),
        "race_class" = race_class.as_str(),
        "otel.status_code" = Empty,
    );
    let started = Instant::now();
    let seed: [u8; 32] = ars_infra::ids::random_bytes();
    let computed = tokio::task::spawn_blocking(move || {
        estimate_probabilities(&race, None, runs, threads, seed)
    })
    .instrument(span.clone())
    .await;
    drop(permit);
    let elapsed = started.elapsed();
    let table = computed
        .map_err(internal)
        .and_then(|computed| computed.map_err(bad_request))
        .inspect_err(|_| {
            span.record("otel.status_code", "error");
        })?;
    drop(span);
    crate::record_monte_carlo("pre", &race_class, elapsed);
    tracing::info!(
        venueId = %request.venue_id,
        species = %request.species,
        laps = request.laps,
        entrants = entrants.len(),
        markets = kinds.len(),
        runs,
        elapsedMs = u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX),
        "priced {} {} laps {} ({} entrants, {} markets) from {runs} runs in {} ms",
        request.venue_id,
        request.species,
        request.laps,
        entrants.len(),
        kinds.len(),
        elapsed.as_millis()
    );
    let markets = priced_markets(
        &request.markets,
        &kinds,
        &entrants,
        &table,
        app.settings.margin,
    );
    Ok(Json(serde_json::json!({ "runs": table.runs, "markets": markets })).into_response())
}

#[cfg(test)]
mod tests {
    use race_engine_core::{Stats, Temperament};

    use super::*;

    fn slot(entrants: usize, first: usize, second: usize, third: usize) -> usize {
        (first * entrants + second) * entrants + third
    }

    fn entrant(id: &str, lane: u32) -> EntrantInput {
        EntrantInput {
            entrant_id: id.into(),
            animal_id: id.into(),
            lane,
            temperament: Temperament::Steady,
            stats: Stats {
                velocity: 15.0,
                stamina: 70.0,
                acceleration: 3.0,
                consistency: 0.8,
            },
        }
    }

    #[test]
    fn tricast_selections_carry_their_joint_order_probabilities_e13() {
        let entrants = vec![entrant("e1", 1), entrant("e2", 2), entrant("e3", 3)];
        let mut trifectas = vec![0.0; 27];
        trifectas[slot(3, 0, 1, 2)] = 0.7;
        trifectas[slot(3, 1, 0, 2)] = 0.3;
        let table = ProbabilityTable {
            entrant_ids: vec!["e1".into(), "e2".into(), "e3".into()],
            runs: 1000,
            positions: vec![
                vec![0.7, 0.3, 0.0],
                vec![0.3, 0.7, 0.0],
                vec![0.0, 0.0, 1.0],
            ],
            lap_leaders: Vec::new(),
            trifectas,
            mean_finish_tick: 0.0,
        };
        let markets = vec![
            MarketRequest {
                kind: "TRICAST".into(),
                params: serde_json::Value::Null,
            },
            MarketRequest {
                kind: "FINISH_POSITION".into(),
                params: serde_json::json!({ "position": 1 }),
            },
        ];
        let kinds = vec![MarketKind::Tricast, MarketKind::FinishPosition(1)];
        let priced = priced_markets(&markets, &kinds, &entrants, &table, 0.05);
        let tricast = &priced[0]["selections"];
        assert_eq!(tricast[0]["orders"], serde_json::json!({ "e2 e3": 0.7 }));
        assert_eq!(tricast[1]["orders"], serde_json::json!({ "e1 e3": 0.3 }));
        assert_eq!(tricast[2]["orders"], serde_json::json!({}));
        assert_eq!(tricast[2]["probability"], serde_json::json!(0.0005));
        assert!(priced[1]["selections"][0].get("orders").is_none());
    }
}
