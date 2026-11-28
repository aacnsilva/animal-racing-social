mod api;
mod cli;
mod register;
mod worker;

use std::sync::{Arc, LazyLock};

use ars_infra::catalog::Catalog;
use ars_infra::db::Db;
use ars_infra::kafka::Producer;
use ars_infra::sealing::Keyring;
use ars_infra::telemetry::metrics::{counter, seconds};
use ars_infra::{Res, config};
use opentelemetry::metrics::{Counter, Histogram};

#[derive(Debug)]
pub struct AppState {
    pub db: Db,
    pub catalog: Catalog,
}

const ENGINE_BUCKETS: [f64; 11] = [
    0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0,
];

static SEAL_DURATION: LazyLock<Histogram<f64>> =
    LazyLock::new(|| seconds("ars.engine.seal.duration", &ENGINE_BUCKETS));
static PLAN_DURATION: LazyLock<Histogram<f64>> =
    LazyLock::new(|| seconds("ars.engine.plan.duration", &ENGINE_BUCKETS));
static SCRIPTS: LazyLock<Counter<u64>> = LazyLock::new(|| counter("ars.engine.scripts"));

const USAGE: &str = "race-engine: generates and seals race scripts

USAGE:
  race-engine                     run the service (Kafka race.commands consumer + HTTP on PORT, default 7001)
  race-engine verify --script <file> --venue <venues.json> [--params <engine-params.json>]
                                  re-simulate a revealed script and print OK or MISMATCH
  race-engine --help | --version

ENV: DATABASE_URL KAFKA_BROKERS PORT SCRIPT_KEYS SCRIPT_KEY_ID RUST_LOG OTEL_EXPORTER_OTLP_ENDPOINT OTEL_SERVICE_NAME OTEL_RESOURCE_ATTRIBUTES OTEL_SDK_DISABLED";

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.first().is_some_and(|arg| arg == "verify") {
        std::process::exit(cli::verify(&args[1..]));
    }
    ars_infra::service::main("race-engine", USAGE, run);
}

async fn run() -> Res<()> {
    let keyring = Keyring::from_env()?;
    let brokers = config::kafka_brokers();
    let state = Arc::new(AppState {
        db: Db::new(&config::database_url(), 4),
        catalog: Catalog::default(),
    });
    state.db.wait_ready().await;
    register::register_engine_version(&state.db).await?;
    let producer = Producer::new(&brokers, "race-engine")?;
    ars_infra::http::spawn(config::number("PORT", 7001), api::router(state.clone()));
    worker::run(state, producer, keyring, &brokers).await
}
