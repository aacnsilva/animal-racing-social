use std::sync::Arc;
use std::time::Instant;

use ars_infra::convert::{IdText, WireEntrant, entrants_from_wire};
use ars_infra::http::{Reply, bad_request, classify, internal};
use ars_infra::telemetry::metrics::record_class;
use axum::Json;
use axum::Router;
use axum::extract::State;
use axum::extract::rejection::JsonRejection;
use axum::http::header;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use race_engine_core::{RaceInputs, parse_seed, plan_race, simulate};
use serde::Deserialize;
use tracing::Instrument;
use tracing::field::Empty;

use crate::AppState;

pub fn router(state: Arc<AppState>) -> Router {
    Router::new()
        .route("/healthz", get(healthz))
        .route("/internal/engine-versions", get(engine_versions))
        .route("/internal/plan", post(plan))
        .route("/internal/simulate", post(simulate_handler))
        .with_state(state)
}

async fn healthz() -> Response {
    Json(serde_json::json!({ "status": "ok", "engineVersion": race_engine_core::ENGINE_VERSION }))
        .into_response()
}

async fn engine_versions(State(state): State<Arc<AppState>>) -> Reply {
    let versions = crate::register::supported_versions(&state.db)
        .await
        .map_err(internal)?;
    let body: Vec<_> = versions
        .into_iter()
        .map(|(version, hash)| serde_json::json!({ "engineVersion": version, "paramsHash": hash }))
        .collect();
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PlanRequest {
    venue_id: String,
    venue_version: u32,
    species: String,
    race_class: Option<String>,
    engine_version: Option<String>,
    entrants: Vec<WireEntrant>,
}

async fn plan(
    State(state): State<Arc<AppState>>,
    body: Result<Json<PlanRequest>, JsonRejection>,
) -> Reply {
    let Json(request) = body.map_err(|err| bad_request(err.body_text()))?;
    let entrants = entrants_from_wire(&request.entrants).map_err(bad_request)?;
    let conn = state.db.acquire().await.map_err(classify)?;
    let (_, venue, params) = state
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
    let race_class = request.race_class.unwrap_or_else(|| venue.class.clone());
    let server = tracing::Span::current();
    server.record("ars.flow", "race-scheduling");
    server.record("race_class", race_class.as_str());
    let span = tracing::info_span!(
        "engine.plan",
        "ars.flow" = "race-scheduling",
        "race_class" = race_class.as_str(),
        "otel.status_code" = Empty
    );
    let plan_class = race_class.clone();
    let started = Instant::now();
    let plan = tokio::task::spawn_blocking(move || {
        plan_race(&params, &venue, &request.species, &plan_class, &entrants)
    })
    .instrument(span.clone())
    .await
    .map_err(internal)
    .and_then(|planned| planned.map_err(bad_request))
    .inspect_err(|_| {
        span.record("otel.status_code", "error");
    })?;
    record_class(
        &crate::PLAN_DURATION,
        &race_class,
        started.elapsed().as_secs_f64(),
    );
    let body = serde_json::json!({ "laps": plan.laps, "estimatedDurationSec": plan.estimated_duration_sec });
    Ok(Json(body).into_response())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SimulateRequest {
    race_id: IdText,
    engine_version: Option<String>,
    venue_id: String,
    venue_version: u32,
    species: String,
    laps: u32,
    entrants: Vec<WireEntrant>,
    seed: String,
}

async fn simulate_handler(
    State(state): State<Arc<AppState>>,
    body: Result<Json<SimulateRequest>, JsonRejection>,
) -> Reply {
    let Json(request) = body.map_err(|err| bad_request(err.body_text()))?;
    let entrants = entrants_from_wire(&request.entrants).map_err(bad_request)?;
    let seed = parse_seed(&request.seed).map_err(bad_request)?;
    let conn = state.db.acquire().await.map_err(classify)?;
    let (engine_version, venue, params) = state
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
    let inputs = RaceInputs {
        race_id: request.race_id.0,
        engine_version,
        species: request.species,
        laps: request.laps,
        entrants,
    };
    let sealed = tokio::task::spawn_blocking(move || simulate(&params, &venue, &inputs, &seed))
        .await
        .map_err(internal)?
        .map_err(bad_request)?;
    Ok(([(header::CONTENT_TYPE, "application/json")], sealed.json).into_response())
}
