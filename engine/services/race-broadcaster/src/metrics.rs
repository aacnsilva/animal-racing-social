use std::sync::LazyLock;
use std::time::{Duration, SystemTime};

use ars_infra::telemetry::metrics::{record_class, seconds};
use opentelemetry::metrics::Histogram;

const DRIFT_BUCKETS: [f64; 10] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0];
const START_BUCKETS: [f64; 10] = [0.05, 0.1, 0.25, 0.5, 1.0, 2.0, 5.0, 10.0, 30.0, 60.0];

static TICK_DRIFT: LazyLock<Histogram<f64>> =
    LazyLock::new(|| seconds("ars.broadcaster.tick_drift", &DRIFT_BUCKETS));
static START_DELAY: LazyLock<Histogram<f64>> =
    LazyLock::new(|| seconds("ars.broadcaster.start_delay", &START_BUCKETS));

pub fn lateness(scheduled: SystemTime, published: SystemTime) -> f64 {
    published
        .duration_since(scheduled)
        .unwrap_or(Duration::ZERO)
        .as_secs_f64()
}

pub fn tick_drift(race_class: &str, scheduled: SystemTime, published: SystemTime) {
    record_class(&TICK_DRIFT, race_class, lateness(scheduled, published));
}

pub fn start_delay(race_class: &str, start_at: SystemTime, published: SystemTime) {
    record_class(&START_DELAY, race_class, lateness(start_at, published));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lateness_is_clamped_at_zero() {
        let scheduled = SystemTime::UNIX_EPOCH + Duration::from_secs(100);
        assert_eq!(
            lateness(scheduled, scheduled + Duration::from_millis(40)).to_bits(),
            0.04_f64.to_bits()
        );
        assert_eq!(
            lateness(scheduled, scheduled - Duration::from_millis(40)).to_bits(),
            0.0_f64.to_bits()
        );
    }
}
