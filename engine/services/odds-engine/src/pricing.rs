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

pub fn tricast_orders(
    table: &ProbabilityTable,
    first: usize,
) -> serde_json::Map<String, serde_json::Value> {
    let mut orders = serde_json::Map::new();
    for (second, second_id) in table.entrant_ids.iter().enumerate() {
        for (third, third_id) in table.entrant_ids.iter().enumerate() {
            let probability = round_probability(table.trifecta(first, second, third));
            if probability > 0.0 {
                orders.insert(
                    format!("{second_id} {third_id}"),
                    serde_json::json!(probability),
                );
            }
        }
    }
    orders
}

pub fn floor_probability(probability: f64, runs: u32) -> f64 {
    probability.max(0.5 / f64::from(runs.max(1))).min(1.0)
}

pub fn price(probability: f64, margin: f64) -> f64 {
    let raw = 1.0 / (probability * (1.0 + margin));
    let offered = ((raw * 100.0).round() / 100.0).clamp(1.01, 1000.0);
    if probability * offered <= 1.0 {
        offered
    } else {
        fair_ceiling(probability)
    }
}

fn fair_ceiling(probability: f64) -> f64 {
    let cents = (100.0 / probability).floor();
    let price = if probability * (cents / 100.0) > 1.0 {
        (cents - 1.0) / 100.0
    } else {
        cents / 100.0
    };
    price.max(1.0)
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

    fn slot(entrants: usize, first: usize, second: usize, third: usize) -> usize {
        (first * entrants + second) * entrants + third
    }

    #[test]
    fn price_formula_matches_contract() {
        assert_eq!(price(0.5, 0.05).to_bits(), 1.9_f64.to_bits());
        assert_eq!(price(0.25, 0.05).to_bits(), 3.81_f64.to_bits());
        assert_eq!(price(0.99, 0.05).to_bits(), 1.01_f64.to_bits());
        assert_eq!(price(0.995, 0.05).to_bits(), 1.0_f64.to_bits());
        assert_eq!(price(1.0, 0.05).to_bits(), 1.0_f64.to_bits());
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

    const PARITY_VECTORS: [(f64, f64, f64); 15] = [
        (0.5, 0.05, 1.9),
        (0.25, 0.05, 3.81),
        (0.99, 0.05, 1.01),
        (0.990_099, 0.05, 1.01),
        (0.9901, 0.05, 1.0),
        (0.995, 0.05, 1.0),
        (1.0, 0.05, 1.0),
        (0.9, 0.0, 1.11),
        (0.333_333, 0.0, 3.0),
        (0.497, 0.0, 2.01),
        (0.990_099, 0.0, 1.01),
        (0.7, 0.001, 1.42),
        (0.0001, 0.05, 1000.0),
        (0.00025, 0.0, 1000.0),
        (0.498, 0.0, 2.0),
    ];

    #[test]
    fn price_matches_the_server_mirror_on_shared_vectors_e11() {
        for (probability, margin, expected) in PARITY_VECTORS {
            let offered = price(floor_probability(probability, 5000), margin);
            assert_eq!(
                offered.to_bits(),
                expected.to_bits(),
                "price({probability}, {margin}) = {offered}, server expects {expected}"
            );
        }
    }

    #[test]
    fn near_certain_selections_never_price_above_fair_e12() {
        let threshold = 1.0 / 1.01;
        for k in 1..=1_000_000_u32 {
            let probability = floor_probability(f64::from(k) / 1_000_000.0, 5000);
            let offered = price(probability, 0.05);
            assert!(
                probability * offered <= 1.0,
                "p={probability} price={offered} gives the bettor EV {}",
                probability * offered
            );
            assert!(
                (1.0..=1000.0).contains(&offered),
                "p={probability} price={offered}"
            );
            if probability <= threshold {
                assert!(offered >= 1.01, "p={probability} lost the 1.01 floor");
            }
        }
    }

    #[test]
    fn offered_prices_keep_the_house_edge_for_any_margin_e12() {
        ars_prop::check(
            "p * price <= 1 for every probability, margin and run count",
            ars_prop::Config::cases(20_000),
            |source| {
                let probability = match source.u8_in(0, 3) {
                    0 => source.f64_in(0.98, 1.0),
                    1 => source.f64_in(0.0, 1e-3),
                    2 => 1.0,
                    _ => source.unit(),
                };
                let margin = if source.bool() {
                    source.f64_in(0.0, 0.01)
                } else {
                    source.f64_in(0.0, 0.3)
                };
                (probability, margin, source.u32_in(1, 20_000))
            },
            |&(probability, margin, runs)| {
                let floored = floor_probability(probability, runs);
                let offered = price(floored, margin);
                ars_prop::ensure(floored * offered <= 1.0, || {
                    format!(
                        "p={floored} m={margin} price={offered}: EV {}",
                        floored * offered
                    )
                })?;
                ars_prop::ensure((1.0..=1000.0).contains(&offered), || {
                    format!("price {offered} outside [1, 1000]")
                })?;
                ars_prop::ensure(probability * offered <= 1.0, || {
                    format!("raw p={probability} price={offered}")
                })
            },
        );
    }

    fn two_runner_table() -> ProbabilityTable {
        let entrant_ids: Vec<String> = (1..=4).map(|i| format!("e{i}")).collect();
        let mut trifectas = vec![0.0; 64];
        trifectas[slot(4, 0, 1, 2)] = 0.45;
        trifectas[slot(4, 0, 1, 3)] = 0.15;
        trifectas[slot(4, 1, 0, 2)] = 0.3;
        trifectas[slot(4, 1, 0, 3)] = 0.1;
        ProbabilityTable {
            entrant_ids,
            runs: 5000,
            positions: vec![
                vec![0.6, 0.4, 0.0, 0.0],
                vec![0.4, 0.6, 0.0, 0.0],
                vec![0.0, 0.0, 0.75, 0.25],
                vec![0.0, 0.0, 0.25, 0.75],
            ],
            lap_leaders: Vec::new(),
            trifectas,
            mean_finish_tick: 0.0,
        }
    }

    #[test]
    fn tricast_orders_publish_the_monte_carlo_joint_distribution_e13() {
        let table = two_runner_table();
        let first = tricast_orders(&table, 0);
        assert_eq!(first.len(), 2);
        assert_eq!(first["e2 e3"], serde_json::json!(0.45));
        assert_eq!(first["e2 e4"], serde_json::json!(0.15));
        assert_eq!(tricast_orders(&table, 1)["e1 e3"], serde_json::json!(0.3));
        assert!(tricast_orders(&table, 2).is_empty());
        let total: f64 = (0..4)
            .flat_map(|entrant| tricast_orders(&table, entrant).into_values())
            .filter_map(|value| value.as_f64())
            .sum();
        assert!((total - 1.0).abs() < 1e-12);
        assert_eq!(table.trifecta(0, 0, 2).to_bits(), 0.0_f64.to_bits());
        assert_eq!(table.trifecta(0, 1, 9).to_bits(), 0.0_f64.to_bits());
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
