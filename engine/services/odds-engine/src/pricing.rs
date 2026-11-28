use race_engine_core::ProbabilityTable;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarketKind {
    FinishPosition(u32),
    TopN(u32),
    AgainstFinishPosition(u32),
    AgainstTopN(u32),
    Tricast,
    LeaderAtLap(u32),
}

impl MarketKind {
    pub fn parse(kind: &str, param: impl Fn(&str) -> Option<i64>) -> Result<MarketKind, String> {
        let positive = |name: &str| -> Result<u32, String> {
            param(name)
                .filter(|value| *value >= 1)
                .and_then(|value| u32::try_from(value).ok())
                .ok_or_else(|| format!("{kind} requires a positive params.{name}"))
        };
        match kind {
            "FINISH_POSITION" => Ok(MarketKind::FinishPosition(positive("position")?)),
            "TOP_N" => Ok(MarketKind::TopN(positive("n")?)),
            "AGAINST_FINISH_POSITION" => {
                Ok(MarketKind::AgainstFinishPosition(positive("position")?))
            }
            "AGAINST_TOP_N" => Ok(MarketKind::AgainstTopN(positive("n")?)),
            "TRICAST" => Ok(MarketKind::Tricast),
            "LEADER_AT_LAP" => Ok(MarketKind::LeaderAtLap(positive("lap")?)),
            other => Err(format!("unknown market type {other}")),
        }
    }

    #[expect(
        clippy::cast_possible_truncation,
        reason = "numeric params saturate to i64 before range validation"
    )]
    pub fn from_json(kind: &str, params: &serde_json::Value) -> Result<MarketKind, String> {
        MarketKind::parse(kind, |name| match &params[name] {
            serde_json::Value::Number(number) => number.as_f64().map(|value| value as i64),
            serde_json::Value::String(text) => text.trim().parse().ok(),
            _ => None,
        })
    }

    pub fn for_market(
        market_id: i64,
        kind: &str,
        params: &serde_json::Value,
    ) -> Option<MarketKind> {
        MarketKind::from_json(kind, params)
            .inspect_err(|err| tracing::warn!(marketId = %market_id, "market {market_id}: {err}"))
            .ok()
    }

    pub fn probability(self, table: &ProbabilityTable, entrant: usize) -> f64 {
        match self {
            MarketKind::FinishPosition(position) => table.finish_position(entrant, position),
            MarketKind::TopN(n) => table.top_n(entrant, n),
            MarketKind::AgainstFinishPosition(position) => {
                against(table.finish_position(entrant, position))
            }
            MarketKind::AgainstTopN(n) => against(table.top_n(entrant, n)),
            MarketKind::Tricast => table.win(entrant),
            MarketKind::LeaderAtLap(lap) => table.leader_at_lap(entrant, lap),
        }
    }
}

fn against(probability: f64) -> f64 {
    (1.0 - probability).clamp(0.0, 1.0)
}

pub fn quote(
    kind: MarketKind,
    table: &ProbabilityTable,
    entrant: usize,
    margin: f64,
) -> (f64, f64) {
    let probability = floor_probability(kind.probability(table, entrant), table.runs);
    (price(probability, margin), round_probability(probability))
}

pub fn floor_probability(probability: f64, runs: u32) -> f64 {
    probability.max(0.5 / f64::from(runs.max(1))).min(1.0)
}

pub fn price(probability: f64, margin: f64) -> f64 {
    let raw = 1.0 / (probability * (1.0 + margin));
    let rounded = (raw * 100.0).round() / 100.0;
    rounded.clamp(1.01, 1000.0)
}

pub fn round_probability(probability: f64) -> f64 {
    (probability * 1_000_000.0).round() / 1_000_000.0
}

pub const DEFAULT_LIVE_BUDGET_MS: u32 = 600;

pub fn live_runs(max: u32, min: u32, budget_secs: f64, seconds_per_run: Option<f64>) -> u32 {
    let min = min.min(max);
    let Some(per_run) = seconds_per_run.filter(|value| value.is_finite() && *value > 0.0) else {
        return max;
    };
    let affordable = (budget_secs / per_run).floor();
    if affordable >= f64::from(max) {
        max
    } else if affordable <= f64::from(min) {
        min
    } else {
        #[expect(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let runs = affordable as u32;
        runs
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn price_formula_matches_contract() {
        assert_eq!(price(0.5, 0.05).to_bits(), 1.9_f64.to_bits());
        assert_eq!(price(0.25, 0.05).to_bits(), 3.81_f64.to_bits());
        assert_eq!(price(0.99, 0.05).to_bits(), 1.01_f64.to_bits());
        assert_eq!(price(0.00001, 0.05).to_bits(), 1000.0_f64.to_bits());
        assert_eq!(
            floor_probability(0.0, 2000).to_bits(),
            0.00025_f64.to_bits()
        );
        assert_eq!(floor_probability(0.3, 2000).to_bits(), 0.3_f64.to_bits());
    }

    #[test]
    fn live_runs_fit_the_budget() {
        assert_eq!(live_runs(1500, 500, 1.0, None), 1500);
        assert_eq!(live_runs(1500, 500, 1.0, Some(0.0006)), 1500);
        assert_eq!(live_runs(1500, 500, 1.0, Some(0.00122)), 819);
        assert_eq!(live_runs(1500, 500, 1.0, Some(0.01)), 500);
        assert_eq!(live_runs(300, 500, 1.0, Some(0.01)), 300);
        assert_eq!(live_runs(1500, 500, 1.0, Some(f64::NAN)), 1500);
    }

    #[test]
    fn market_kinds_parse() {
        let params = serde_json::json!({ "position": 2 });
        assert_eq!(
            MarketKind::from_json("FINISH_POSITION", &params),
            Ok(MarketKind::FinishPosition(2))
        );
        assert_eq!(
            MarketKind::from_json("TOP_N", &serde_json::json!({ "n": "3" })),
            Ok(MarketKind::TopN(3))
        );
        assert_eq!(
            MarketKind::from_json("TRICAST", &serde_json::json!({})),
            Ok(MarketKind::Tricast)
        );
        assert_eq!(
            MarketKind::from_json("AGAINST_FINISH_POSITION", &params),
            Ok(MarketKind::AgainstFinishPosition(2))
        );
        assert_eq!(
            MarketKind::from_json("AGAINST_TOP_N", &serde_json::json!({ "n": 3 })),
            Ok(MarketKind::AgainstTopN(3))
        );
        assert!(MarketKind::from_json("AGAINST_TOP_N", &serde_json::json!({})).is_err());
        assert!(MarketKind::from_json("LEADER_AT_LAP", &serde_json::json!({})).is_err());
    }

    #[test]
    fn against_is_the_complement() {
        assert_eq!(against(0.25).to_bits(), 0.75_f64.to_bits());
        assert_eq!(against(1.000_000_1).to_bits(), 0.0_f64.to_bits());
        assert_eq!(price(against(0.5), 0.05).to_bits(), 1.9_f64.to_bits());
    }

    #[test]
    fn live_run_counts_fit_the_repricing_budget_dd63267() {
        ars_prop::check(
            "live run counts stay within bounds and budget",
            ars_prop::Config::cases(3000),
            |source| {
                let max = source.u32_in(1, 20_000);
                let min = source.u32_in(1, 20_000);
                let budget = source.f64_in(0.05, 3.0);
                let per_run = match source.u8_in(0, 3) {
                    0 => None,
                    1 => Some(f64::NAN),
                    2 => Some(-source.f64_in(0.0, 1.0)),
                    _ => Some(source.f64_in(1e-7, 0.01)),
                };
                (max, min, budget, per_run)
            },
            |&(max, min, budget, per_run)| {
                let runs = live_runs(max, min, budget, per_run);
                let floor = min.min(max);
                ars_prop::ensure(runs >= floor && runs <= max, || {
                    format!("{runs} runs outside {floor}..={max}")
                })?;
                if let Some(cost) = per_run.filter(|cost| cost.is_finite() && *cost > 0.0)
                    && runs > floor
                {
                    ars_prop::ensure(f64::from(runs) * cost <= budget + 1e-9, || {
                        format!(
                            "{runs} runs x {cost} s = {} s over the {budget} s budget",
                            f64::from(runs) * cost
                        )
                    })?;
                }
                Ok(())
            },
        );
    }

    const REPRICE_SLO_MS: u32 = 1500;

    #[test]
    fn default_live_budget_leaves_headroom_under_the_reprice_slo_8289889() {
        ars_prop::check(
            "default budget keeps Monte Carlo well inside the SLO",
            ars_prop::Config::cases(2000),
            |source| source.f64_in(1e-6, 0.005),
            |&per_run| {
                let budget = f64::from(DEFAULT_LIVE_BUDGET_MS) / 1000.0;
                let runs = live_runs(2000, 500, budget, Some(per_run));
                let spent_ms = f64::from(runs) * per_run * 1000.0;
                let slo = f64::from(REPRICE_SLO_MS);
                ars_prop::ensure(runs == 500 || spent_ms <= slo * 0.4 + 1e-6, || {
                    format!(
                        "{runs} runs take {spent_ms:.0} ms, leaving under 60% of the {slo} ms SLO"
                    )
                })
            },
        );
    }
}
