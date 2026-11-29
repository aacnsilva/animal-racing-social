#[path = "../../../../../engine/services/odds-engine/src/pricing.rs"]
#[allow(dead_code)]
mod pricing;

use pricing::{MarketKind, floor_probability, price};
use race_engine_core::{
    EntrantInput, PreparedRace, Stats, Temperament, Venue, default_params, estimate_probabilities,
    parse_venues, simulate, verify_script_bytes, Verification,
};

const VENUES: &str = include_str!("../../../../../shared/venues.json");

fn field(n: u32, spread: f64) -> Vec<EntrantInput> {
    let temps = [Temperament::FrontRunner, Temperament::Stalker, Temperament::Closer, Temperament::Steady];
    (1..=n)
        .map(|i| EntrantInput {
            entrant_id: format!("e{i}"),
            animal_id: format!("{i}"),
            lane: i,
            temperament: temps[(i as usize) % 4],
            stats: Stats {
                velocity: 15.1 + spread * (f64::from(n) / 2.0 - f64::from(i)) / f64::from(n),
                stamina: 74.0,
                acceleration: 3.4,
                consistency: 0.78,
            },
        })
        .collect()
}

fn price_floor_ev() {
    println!("== price floor: model EV p*price per market kind ==");
    let params = default_params().unwrap();
    let venues = parse_venues(VENUES).unwrap();
    let venue = venues.iter().find(|v| v.id == "v_riverside_oval").unwrap();
    for (n, spread) in [(6u32, 1.0), (10, 1.5)] {
        let race = PreparedRace::new(&params, venue, "HORSE", venue.laps_range[0], &field(n, spread)).unwrap();
        let table = estimate_probabilities(&race, None, 5000, 4, [7u8; 32]).unwrap();
        let kinds = [
            MarketKind::FinishPosition(1),
            MarketKind::TopN(3),
            MarketKind::TopN(5),
            MarketKind::AgainstFinishPosition(1),
            MarketKind::AgainstTopN(3),
        ];
        for kind in kinds {
            let mut worst: (f64, f64, f64) = (0.0, 0.0, 0.0);
            let mut positive = 0;
            for e in 0..n as usize {
                let p = floor_probability(kind.probability(&table, e), table.runs);
                let q = price(p, 0.05);
                if p * q > 1.0 {
                    positive += 1;
                }
                if p * q > worst.0 {
                    worst = (p * q, p, q);
                }
            }
            println!(
                "field {n:2} {kind:?}: selections with p*price>1: {positive}, max EV {:.5} (p={:.4}, price={})",
                worst.0, worst.1, worst.2
            );
        }
    }
    let threshold = (1..=1_000_000u32)
        .map(|k| f64::from(k) / 1_000_000.0)
        .find(|p| p * price(*p, 0.05) > 1.0);
    println!("smallest p (1e-6 grid) with p*price(p,0.05) > 1: {threshold:?}");
    let combo: f64 = (0..8).map(|_| 0.999 * price(0.999, 0.05)).product();
    println!("8-leg combo of p=0.999 legs at {} each: EV per point staked = {combo:.5}", price(0.999, 0.05));
}

fn venue_angle() {
    println!("== admin venue with non-positive curve angle ==");
    for angle in [-90.0, 0.0] {
        let venue: Venue = serde_json::from_value(serde_json::json!({
            "id": "v_test", "version": 1, "class": "SPRINT", "surface": "GRASS", "lanes": 10,
            "lapLength": 400.0, "lapsRange": [2, 4],
            "segments": [ {"type": "STRAIGHT", "length": 200.0}, {"type": "CURVE", "radius": 60.0, "angle": angle} ]
        }))
        .unwrap();
        println!("angle {angle}: engine validate -> {:?}", venue.validate());
    }
}

fn thread_determinism() {
    println!("== pre-race odds vs thread count, same seed ==");
    let params = default_params().unwrap();
    let venues = parse_venues(VENUES).unwrap();
    let venue = venues.iter().find(|v| v.id == "v_riverside_oval").unwrap();
    let race = PreparedRace::new(&params, venue, "HORSE", venue.laps_range[0], &field(8, 1.0)).unwrap();
    let a = estimate_probabilities(&race, None, 2000, 1, [9u8; 32]).unwrap();
    let b = estimate_probabilities(&race, None, 2000, 4, [9u8; 32]).unwrap();
    let c = estimate_probabilities(&race, None, 2000, 4, [9u8; 32]).unwrap();
    println!("threads=1 win(e1)={} threads=4 win(e1)={} ; threads=4 repeat equal: {}", a.win(0), b.win(0), b == c);
    for t in [&a, &b] {
        for pos in 1..=8u32 {
            let s: f64 = (0..8).map(|e| t.finish_position(e, pos)).sum();
            assert!((s - 1.0).abs() < 1e-9, "position {pos} column sums to {s}");
        }
        for e in 0..8 {
            let s: f64 = (1..=8u32).map(|pos| t.finish_position(e, pos)).sum();
            assert!((s - 1.0).abs() < 1e-9, "entrant {e} row sums to {s}");
        }
    }
    println!("doubly-stochastic finish-position table: OK");
}

fn extreme_stats_finite() {
    println!("== extreme-but-valid stats: simulate + verify round trip ==");
    let params = default_params().unwrap();
    let venues = parse_venues(VENUES).unwrap();
    let mut checked = 0;
    let mut failures = Vec::new();
    for venue in venues.iter().filter(|v| ["v_riverside_oval", "v_lido_sprint", "v_summit_circuit"].contains(&v.id.as_str())) {
        let species = if venue.surface == "POOL" { "SHARK" } else { "HORSE" };
        for velocity in [0.001, 999.999] {
            for acceleration in [0.001, 999.999] {
                for stamina in [0.0, 100.0] {
                    for consistency in [0.0, 1.0] {
                        let mut entrants = field(6, 0.0);
                        entrants[0].stats = Stats { velocity, stamina, acceleration, consistency };
                        let inputs = race_engine_core::RaceInputs {
                            race_id: "1".into(),
                            engine_version: "1.5.0".into(),
                            species: species.into(),
                            laps: venue.laps_range[0],
                            entrants,
                        };
                        checked += 1;
                        match simulate(&params, venue, &inputs, &[3u8; 32]) {
                            Ok(sealed) => match verify_script_bytes(&params, venue, &sealed.json) {
                                Verification::Ok { .. } => {}
                                other => failures.push(format!("{} v={velocity} a={acceleration} s={stamina} c={consistency}: {other:?}", venue.id)),
                            },
                            Err(err) => failures.push(format!("{} v={velocity} a={acceleration}: simulate error {err}", venue.id)),
                        }
                    }
                }
            }
        }
    }
    println!("checked {checked} cases, failures: {}", failures.len());
    for f in failures.iter().take(5) {
        println!("  {f}");
    }
}

fn live_ev() {
    println!("== live (in-running) pricing: selections priced 1.01 with model EV > 1 ==");
    let params = default_params().unwrap();
    let venues = parse_venues(VENUES).unwrap();
    let venue = venues.iter().find(|v| v.id == "v_riverside_oval").unwrap();
    let mut entrants = field(6, 2.5);
    entrants[5].stats.velocity = 14.0;
    let inputs = race_engine_core::RaceInputs { race_id: "1".into(), engine_version: "1.5.0".into(), species: "HORSE".into(), laps: venue.laps_range[0], entrants: entrants.clone() };
    let sealed = simulate(&params, venue, &inputs, &[5u8; 32]).unwrap();
    let race = PreparedRace::new(&params, venue, "HORSE", venue.laps_range[0], &entrants).unwrap();
    let finish = sealed.script.result.finish_tick;
    for frac in [0.0, 0.5, 0.75, 0.9] {
        let tick = (f64::from(finish) * frac) as u32;
        let revealed = race_engine_core::RevealedState::from_script(&sealed.script, tick).unwrap();
        let table = estimate_probabilities(&race, Some(&revealed), 1500, 4, [1u8; 32]).unwrap();
        let mut hits = Vec::new();
        for kind in [MarketKind::FinishPosition(1), MarketKind::TopN(3), MarketKind::TopN(5), MarketKind::AgainstFinishPosition(1), MarketKind::AgainstTopN(3)] {
            for e in 0..6 {
                let p = floor_probability(kind.probability(&table, e), table.runs);
                let q = price(p, 0.05);
                if p * q > 1.0 { hits.push(format!("{kind:?} e{} p={p:.4} price={q} EV={:.4}", e + 1, p * q)); }
            }
        }
        println!("tick {tick}/{finish}: {} selections with EV>1 {:?}", hits.len(), hits.iter().take(4).collect::<Vec<_>>());
    }
}

fn prerace_outsider() {
    println!("== pre-race, realistic 10-horse field with one aged outsider (shipped templates) ==");
    let params = default_params().unwrap();
    let venues = parse_venues(VENUES).unwrap();
    for id in ["v_meadow_dash", "v_riverside_oval", "v_jungle_marathon"] {
        let venue = venues.iter().find(|v| v.id == id).unwrap();
        let mut entrants = field(10, 0.0);
        for e in entrants.iter_mut() { e.stats = Stats { velocity: 16.1, stamina: 95.0, acceleration: 4.2, consistency: 0.95 }; }
        entrants[9].stats = Stats { velocity: 15.2 * 0.955, stamina: 60.0, acceleration: 2.8, consistency: 0.65 };
        let race = PreparedRace::new(&params, venue, "HORSE", venue.laps_range[0], &entrants).unwrap();
        let table = estimate_probabilities(&race, None, 5000, 4, [11u8; 32]).unwrap();
        for kind in [MarketKind::AgainstFinishPosition(1), MarketKind::AgainstTopN(3)] {
            let p = floor_probability(kind.probability(&table, 9), table.runs);
            let q = price(p, 0.05);
            println!("{id} {kind:?} outsider e10: p={p:.4} price={q} EV={:.4}", p * q);
        }
    }
}

fn harville(win: &[f64], order: [usize; 3]) -> f64 {
    let total: f64 = win.iter().sum();
    let mut p = 1.0;
    let mut used = 0.0;
    for (stage, &pick) in order.iter().enumerate() {
        let mass = total - used;
        let left = (win.len() - stage) as f64;
        p *= if mass > 0.0 { win[pick] / mass } else { 1.0 / left };
        used += win[pick];
    }
    p
}

fn tricast_model(table: &race_engine_core::ProbabilityTable, win: &[f64], order: [usize; 3]) -> f64 {
    let exact = pricing::round_probability(table.trifecta(order[0], order[1], order[2]));
    exact.max(harville(win, order))
}

fn tricast_scenario(name: &str, venue_id: &str, entrants: Vec<EntrantInput>, seed: u8) {
    let params = default_params().unwrap();
    let venues = parse_venues(VENUES).unwrap();
    let venue = venues.iter().find(|v| v.id == venue_id).unwrap();
    let n = entrants.len();
    let race = PreparedRace::new(&params, venue, "HORSE", venue.laps_range[0], &entrants).unwrap();
    let table = estimate_probabilities(&race, None, 5000, 4, [seed; 32]).unwrap();
    let stored: Vec<f64> = (0..n).map(|e| pricing::quote(MarketKind::Tricast, &table, e, 0.05).1).collect();
    println!("{name}: STORED_WIN {}", serde_json::to_string(&stored).unwrap());
    let mut rng = race_engine_core::fast_rng([seed.wrapping_add(8); 32]);
    let runs = 20000;
    let mut counts = std::collections::HashMap::new();
    for _ in 0..runs {
        let o = race_engine_core::simulate_from(&race, None, &mut rng).unwrap();
        *counts.entry((o.official[0], o.official[1], o.official[2])).or_insert(0u32) += 1;
    }
    let mut top: Vec<_> = counts.into_iter().collect();
    top.sort_by(|a, b| b.1.cmp(&a.1));
    let mut worst = (0.0_f64, String::new());
    for ((a, b, c), hits) in &top {
        let freq = f64::from(*hits) / f64::from(runs);
        let model = tricast_model(&table, &stored, [*a, *b, *c]);
        let quoted = price(floor_probability(model, 5000), 0.05);
        let ev = freq * quoted;
        if *hits >= 200 && ev > worst.0 {
            worst = (ev, format!("e{} e{} e{} freq {freq:.4} model {model:.4} price {quoted}", a + 1, b + 1, c + 1));
        }
    }
    for ((a, b, c), hits) in top.iter().take(4) {
        let freq = f64::from(*hits) / f64::from(runs);
        let model = tricast_model(&table, &stored, [*a, *b, *c]);
        let quoted = price(floor_probability(model, 5000), 0.05);
        let joint = pricing::round_probability(table.trifecta(*a, *b, *c));
        println!("TRIFECTA e{} e{} e{} engine {freq:.4} joint {joint:.4} model {model:.4} price {quoted} EV {:.3}", a + 1, b + 1, c + 1, freq * quoted);
    }
    println!("{name}: max EV over orders seen >= 200 times: {:.3} ({})", worst.0, worst.1);
}

fn tricast_field() {
    println!("== tricast: engine trifecta frequency vs the quote route's max(Monte Carlo joint, Harville) model ==");
    let prime = Stats { velocity: 16.1, stamina: 95.0, acceleration: 4.2, consistency: 0.95 };
    let aged = Stats { velocity: 13.9, stamina: 55.0, acceleration: 2.6, consistency: 0.6 };
    let mut dominant = field(6, 0.0);
    for (i, e) in dominant.iter_mut().enumerate() {
        e.stats = if i < 2 { prime } else { aged };
    }
    tricast_scenario("two dominant", "v_jungle_marathon", dominant, 13);
    let mut reliable_third = field(6, 0.0);
    for (i, e) in reliable_third.iter_mut().enumerate() {
        e.stats = match i {
            0 | 1 => prime,
            2 => Stats { velocity: 15.2, stamina: 85.0, acceleration: 3.6, consistency: 0.9 },
            _ => aged,
        };
    }
    tricast_scenario("reliable third", "v_jungle_marathon", reliable_third, 17);
    tricast_scenario("graded field", "v_riverside_oval", field(8, 1.5), 19);
    tricast_scenario("even field", "v_meadow_dash", field(6, 0.0), 23);
}

fn price_grid() {
    use sha2::Digest;
    let lines: Vec<String> = (1..=1_000_000u32).map(|k| format!("{:.2}", price(floor_probability(f64::from(k) / 1_000_000.0, 5000), 0.05))).collect();
    println!("RUST_PRICE_GRID_SHA256 {}", hex::encode(sha2::Sha256::digest(lines.join("\n").as_bytes())));
}

fn main() {
    if std::env::args().nth(1).as_deref() == Some("grid") { price_grid(); return; }
    if std::env::args().nth(1).as_deref() == Some("tricast") { tricast_field(); return; }
    if std::env::args().nth(1).as_deref() == Some("outsider") { prerace_outsider(); return; }
    if std::env::args().nth(1).as_deref() == Some("live") { live_ev(); return; }
    let which = std::env::args().nth(1).unwrap_or_default();
    if which.is_empty() || which == "price" { price_floor_ev(); }
    if which.is_empty() || which == "venue" { venue_angle(); }
    if which.is_empty() || which == "threads" { thread_determinism(); }
    if which.is_empty() || which == "extreme" { extreme_stats_finite(); }
}
