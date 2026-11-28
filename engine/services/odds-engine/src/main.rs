mod api;
mod consumer;
mod live;
mod pricing;
mod rebuild;
mod registry;

use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use ars_infra::catalog::Catalog;
use ars_infra::db::Db;
use ars_infra::kafka::Producer;
use ars_infra::telemetry::metrics::{counter, race_class, seconds};
use ars_infra::{Res, config};
use opentelemetry::KeyValue;
use opentelemetry::metrics::{Counter, Histogram};
use redis::aio::ConnectionManager;
use tokio::sync::Semaphore;

use crate::registry::Registry;

const USAGE: &str = "odds-engine: Monte Carlo pricing from revealed race state

USAGE:
  odds-engine                 run (HTTP on PORT, default 7003; consumes race.lifecycle, market.events, race.ticks)
  odds-engine --help | --version

ENV: DATABASE_URL KAFKA_BROKERS REDIS_URL PORT ODDS_MARGIN ODDS_RUNS_PRERACE ODDS_RUNS_LIVE ODDS_THREADS ODDS_STALE_MS
     RUST_LOG OTEL_EXPORTER_OTLP_ENDPOINT OTEL_SERVICE_NAME OTEL_RESOURCE_ATTRIBUTES OTEL_SDK_DISABLED";

const MC_BUCKETS: [f64; 10] = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0];
const REPRICE_BUCKETS: [f64; 10] = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 2.0, 3.0, 5.0, 10.0];

static MONTE_CARLO: LazyLock<Histogram<f64>> =
    LazyLock::new(|| seconds("ars.odds.mc.duration", &MC_BUCKETS));
static REPRICE_INTERVAL: LazyLock<Histogram<f64>> =
    LazyLock::new(|| seconds("ars.odds.reprice.interval", &REPRICE_BUCKETS));
static STALE_TICKS: LazyLock<Counter<u64>> = LazyLock::new(|| counter("ars.odds.stale_ticks"));

fn record_monte_carlo(phase: &'static str, class: &str, elapsed: Duration) {
    let labels = [
        KeyValue::new("phase", phase),
        KeyValue::new("race_class", race_class(class)),
    ];
    MONTE_CARLO.record(elapsed.as_secs_f64(), &labels);
}

struct Settings {
    margin: f64,
    runs_prerace: u32,
    runs_live: u32,
    runs_live_min: u32,
    live_budget_secs: f64,
    threads: usize,
    stale_ms: i64,
}

struct App {
    db: Db,
    catalog: Catalog,
    producer: Producer,
    redis: ConnectionManager,
    registry: Mutex<Registry>,
    settings: Settings,
    compute: Semaphore,
}

type Shared = Arc<App>;

impl App {
    fn registry(&self) -> Res<MutexGuard<'_, Registry>> {
        self.registry
            .lock()
            .map_err(|_| "registry poisoned".to_string())
    }
}

fn main() {
    ars_infra::service::main("odds-engine", USAGE, run);
}

async fn run() -> Res<()> {
    let default_threads = std::thread::available_parallelism().map_or(2, std::num::NonZero::get);
    let settings = Settings {
        margin: config::number("ODDS_MARGIN", 0.05),
        runs_prerace: config::number("ODDS_RUNS_PRERACE", 5000u32).max(1),
        runs_live: config::number("ODDS_RUNS_LIVE", 2000u32).max(1),
        runs_live_min: config::number("ODDS_RUNS_LIVE_MIN", 500u32).max(1),
        live_budget_secs: f64::from(config::number(
            "ODDS_LIVE_BUDGET_MS",
            pricing::DEFAULT_LIVE_BUDGET_MS,
        )) / 1000.0,
        threads: config::number("ODDS_THREADS", default_threads).max(1),
        stale_ms: config::number("ODDS_STALE_MS", 2500i64),
    };
    tracing::info!(
        margin = settings.margin,
        runsPrerace = settings.runs_prerace,
        runsLive = settings.runs_live,
        runsLiveMin = settings.runs_live_min,
        liveBudgetSecs = settings.live_budget_secs,
        threads = settings.threads,
        "margin {} prerace runs {} live runs {}-{} within {} s threads {}",
        settings.margin,
        settings.runs_prerace,
        settings.runs_live_min,
        settings.runs_live,
        settings.live_budget_secs,
        settings.threads
    );
    let port: u16 = config::number("PORT", 7003);
    let brokers = config::kafka_brokers();
    let redis = ars_infra::redis_store::connect().await;
    let app = Arc::new(App {
        db: Db::new(&config::database_url(), 4),
        catalog: Catalog::default(),
        producer: Producer::new(&brokers, "odds-engine")?,
        redis,
        registry: Mutex::new(Registry::default()),
        settings,
        compute: Semaphore::new(1),
    });
    ars_infra::http::spawn(port, api::router(app.clone()));
    app.db.wait_ready().await;
    rebuild::rebuild(&app).await?;
    consumer::run(app, &brokers).await
}
