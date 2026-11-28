#[path = "../tests/support/mod.rs"]
mod support;

use std::time::Instant;

use race_engine_core::{
    PreparedRace, ProbabilityTable, RevealedState, estimate_probabilities, plan_race, sha256_hex,
    simulate,
};

fn fingerprint(table: &ProbabilityTable) -> String {
    let mut bytes = Vec::new();
    bytes.extend_from_slice(&table.runs.to_le_bytes());
    for row in table.positions.iter().chain(&table.lap_leaders) {
        for value in row {
            bytes.extend_from_slice(&value.to_bits().to_le_bytes());
        }
    }
    bytes.extend_from_slice(&table.mean_finish_tick.to_bits().to_le_bytes());
    sha256_hex(&bytes)[..16].to_string()
}

fn best_of<T>(repeats: u32, mut work: impl FnMut() -> T) -> (f64, T) {
    let mut best = f64::INFINITY;
    let mut last = None;
    for _ in 0..repeats {
        let started = Instant::now();
        let value = work();
        best = best.min(started.elapsed().as_secs_f64());
        last = Some(value);
    }
    (best, last.expect("at least one repeat"))
}

#[expect(clippy::print_stdout, reason = "benchmark output is written to stdout")]
#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a fraction of a positive finish tick truncates to a valid tick"
)]
fn main() {
    let threads = std::thread::available_parallelism().map_or(2, std::num::NonZero::get);
    let params = support::params();
    let venue = support::venue("v_riverside_oval");
    let field = support::varied_field("HORSE", 10, 21);
    let (plan_secs, plan) = best_of(5, || {
        plan_race(&params, &venue, "HORSE", "STANDARD", &field).expect("plan")
    });
    println!(
        "plan_race                      {:>10.3} ms   laps {}",
        plan_secs * 1e3,
        plan.laps
    );
    let inputs = support::race_inputs("HORSE", plan.laps, field.clone());
    let (seal_secs, sealed) = best_of(20, || {
        simulate(&params, &venue, &inputs, &support::seed(99)).expect("simulate")
    });
    println!(
        "simulate (sealed script)       {:>10.3} ms   hash {}",
        seal_secs * 1e3,
        &sealed.script_hash[..16]
    );
    let (json_secs, json) = best_of(20, || sealed.script.to_json_bytes());
    let (hash_secs, _) = best_of(20, || sha256_hex(&json));
    println!(
        "  of which JSON / sha256       {:>10.3} ms / {:.3} ms   {} bytes",
        json_secs * 1e3,
        hash_secs * 1e3,
        json.len()
    );
    let race = PreparedRace::new(&params, &venue, "HORSE", plan.laps, &field).expect("race");
    for workers in [1, threads] {
        let (secs, table) = best_of(3, || {
            estimate_probabilities(&race, None, 5000, workers, [7; 32]).expect("estimate")
        });
        println!(
            "prerace MC 5000 runs x{workers:<2}       {:>10.3} ms   {:>9.0} runs/s   table {}",
            secs * 1e3,
            5000.0 / secs,
            fingerprint(&table)
        );
    }
    let finish = sealed.script.result.finish_tick;
    let tick = (f64::from(finish) * 0.5) as u32;
    let revealed = RevealedState::from_script(&sealed.script, tick).expect("tick");
    let cold = PreparedRace::new(&params, &venue, "HORSE", plan.laps, &field).expect("race");
    let started = Instant::now();
    let table = estimate_probabilities(&cold, Some(&revealed), 1, 1, [3; 32]).expect("estimate");
    println!(
        "hidden model build (cold live) {:>10.3} ms   table {}",
        started.elapsed().as_secs_f64() * 1e3,
        fingerprint(&table)
    );
    for workers in [1, threads] {
        let (secs, table) = best_of(3, || {
            estimate_probabilities(&cold, Some(&revealed), 2000, workers, [3; 32])
                .expect("estimate")
        });
        println!(
            "live MC 2000 runs x{workers:<2} @50%      {:>10.3} ms   {:>9.0} runs/s   table {}",
            secs * 1e3,
            2000.0 / secs,
            fingerprint(&table)
        );
    }
}
