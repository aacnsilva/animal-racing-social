#![expect(
    clippy::print_stdout,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "the calibration report averages small counts, truncates tick fractions and writes to stdout"
)]

#[path = "../tests/support/mod.rs"]
mod support;

use std::collections::BTreeMap;
use std::time::Instant;

use race_engine_core::{
    EntrantInput, EntrantState, EventKind, LoadedParams, PreparedRace, RaceInputs, ResultStatus,
    RevealedState, Temperament, estimate_probabilities, fast_rng, plan_race, simulate,
    simulate_from,
};

fn win_counts(race: &PreparedRace, seed: [u8; 32], runs: u32) -> Vec<u32> {
    let mut rng = fast_rng(seed);
    let mut wins = vec![0u32; race.entrant_ids().len()];
    for _ in 0..runs {
        wins[simulate_from(race, None, &mut rng)
            .expect("outcome")
            .official[0]] += 1;
    }
    wins
}

fn scaled(field: &[EntrantInput], factor: f64) -> Vec<EntrantInput> {
    field
        .iter()
        .map(|entrant| {
            let mut copy = entrant.clone();
            copy.stats.velocity *= factor;
            copy
        })
        .collect()
}

fn plan_report(params: &LoadedParams) {
    println!("== plan (typical field of 8; slow = velocity x0.94, fast = x1.06)");
    for venue in support::venues() {
        for species in support::species_for(&venue) {
            let field = support::typical_field(species, 8);
            let plan = plan_race(params, &venue, species, &venue.class, &field).expect("plan");
            let slow = plan_race(params, &venue, species, &venue.class, &scaled(&field, 0.94))
                .expect("plan");
            let fast = plan_race(params, &venue, species, &venue.class, &scaled(&field, 1.06))
                .expect("plan");
            let candidates: Vec<String> = plan
                .candidates
                .iter()
                .map(|candidate| format!("{}:{:.0}", candidate.laps, candidate.median_duration_sec))
                .collect();
            println!(
                "{:<18} {:<8} {:<9} laps {} est {:>4}s in_window {} | {} | slow {}:{:.0}{} fast {}:{:.0}{}",
                venue.id,
                species,
                venue.class,
                plan.laps,
                plan.estimated_duration_sec,
                plan.in_window,
                candidates.join(" "),
                slow.laps,
                slow.median_duration_sec,
                if slow.in_window { "" } else { "!" },
                fast.laps,
                fast.median_duration_sec,
                if fast.in_window { "" } else { "!" },
            );
        }
    }
}

fn field_report(params: &LoadedParams, runs: u32) {
    println!("== varied fields of 8: winners over {runs} runs");
    let venue_ids = [
        "v_meadow_dash",
        "v_frost_strip",
        "v_riverside_oval",
        "v_mudflat_ring",
        "v_hairpin_hollow",
        "v_glacier_grand",
        "v_jungle_marathon",
        "v_coastal_classic",
        "v_lido_sprint",
        "v_reef_tank_rush",
        "v_olympic_pool",
        "v_grand_aquarium",
    ];
    let mut favourite_total = 0.0;
    let mut favourite_count = 0.0;
    for venue_id in venue_ids {
        let venue = support::venue(venue_id);
        for species in support::species_for(&venue) {
            for seed in 1..=3u8 {
                let field = support::varied_field(species, 8, seed);
                let (plan, race) = support::planned_race(params, &venue, species, &field);
                let wins = win_counts(&race, [seed.wrapping_add(77); 32], runs);
                let favourite = support::favourite(species, &field);
                let favourite_share = f64::from(wins[favourite]) / f64::from(runs);
                favourite_total += favourite_share;
                favourite_count += 1.0;
                let distinct = wins.iter().filter(|count| **count > 0).count();
                let shares: Vec<String> = wins
                    .iter()
                    .enumerate()
                    .map(|(index, count)| {
                        let entrant = &field[index];
                        format!(
                            "{}{}{:.0}",
                            &entrant.temperament.key()[..2],
                            if index == favourite { "*" } else { "" },
                            100.0 * f64::from(*count) / f64::from(runs)
                        )
                    })
                    .collect();
                println!(
                    "{venue_id:<18} {species:<8} seed {seed} laps {} fav {favourite_share:.2} distinct {distinct} | {}",
                    plan.laps,
                    shares.join(" ")
                );
            }
        }
    }
    let mean = favourite_total / favourite_count;
    println!("mean favourite win share {mean:.3}");
}

fn temperament_report(params: &LoadedParams, runs: u32) {
    println!("== temperament balance (identical stats, 2 of each temperament)");
    for venue in support::venues() {
        for species in support::species_for(&venue) {
            let field = support::uniform_field(species, |index| support::TEMPERAMENTS[index % 4]);
            let (_, race) = support::planned_race(params, &venue, species, &field);
            let lane_wins = win_counts(&race, [9; 32], runs);
            let mut wins: BTreeMap<&str, u32> = BTreeMap::new();
            for (index, count) in lane_wins.iter().enumerate().filter(|(_, c)| **c > 0) {
                *wins.entry(field[index].temperament.key()).or_default() += count;
            }
            let shares: Vec<String> = wins
                .iter()
                .map(|(name, count)| {
                    format!("{} {:.2}", &name[..5], f64::from(*count) / f64::from(runs))
                })
                .collect();
            let lanes: Vec<String> = lane_wins
                .iter()
                .map(|count| format!("{:.0}", 100.0 * f64::from(*count) / f64::from(runs)))
                .collect();
            let (shares, lanes) = (shares.join(" "), lanes.join(" "));
            println!("{:<18} {species:<8} {shares} | lanes {lanes}", venue.id);
        }
    }
}

fn incident_report(params: &LoadedParams, races: u32) {
    println!("== full scripts: incidents, overtakes, stamina");
    let mut total_races = 0u32;
    let mut clean_races = 0u32;
    for venue in support::venues() {
        for species in support::species_for(&venue) {
            let field = support::varied_field(species, 8, 4);
            let plan = plan_race(params, &venue, species, &venue.class, &field).expect("plan");
            let inputs = RaceInputs {
                race_id: "1".into(),
                ..support::race_inputs(species, plan.laps, field)
            };
            let mut with_incident = 0;
            let mut incident_kinds: BTreeMap<&'static str, u32> = BTreeMap::new();
            let mut overtakes = 0usize;
            let mut tired = 0usize;
            let mut winner_stamina = 0.0;
            let mut spread = 0.0;
            let mut dnf = 0;
            let mut bytes = 0usize;
            let started = Instant::now();
            for seed in 0..races {
                let mut seed_bytes = [0u8; 32];
                seed_bytes[..4].copy_from_slice(&seed.to_le_bytes());
                let sealed = simulate(params, &venue, &inputs, &seed_bytes).expect("simulate");
                let result = &sealed.script.result;
                bytes += sealed.json.len();
                with_incident += u32::from(!result.incidents.is_empty());
                for incident in &result.incidents {
                    *incident_kinds.entry(incident.kind.key()).or_default() += 1;
                }
                for tick in &sealed.script.ticks {
                    overtakes += tick
                        .events
                        .iter()
                        .filter(|event| event.kind == EventKind::Overtake)
                        .count();
                    tired += tick
                        .entrants
                        .iter()
                        .filter(|entrant| entrant.state == EntrantState::Tired)
                        .count();
                }
                let last_tick = sealed.script.ticks.last().expect("ticks");
                let winner_state = last_tick
                    .entrants
                    .iter()
                    .find(|entrant| entrant.id == result.as_run[0])
                    .expect("winner");
                winner_stamina += winner_state.stamina_pct.0;
                let finishers: Vec<i64> = result
                    .entrants
                    .iter()
                    .filter_map(|entrant| entrant.finish_time_ms)
                    .collect();
                if let (Some(first), Some(last)) = (finishers.iter().min(), finishers.iter().max())
                {
                    spread += (last - first) as f64 / 1000.0;
                }
                dnf += result
                    .entrants
                    .iter()
                    .filter(|entrant| entrant.result_status != ResultStatus::Finished)
                    .count();
            }
            total_races += races;
            clean_races += races - with_incident;
            let count = f64::from(races);
            let elapsed = started.elapsed().as_secs_f64() * 1000.0 / count;
            let clean = 1.0 - f64::from(with_incident) / count;
            let (overtakes, tired) = (overtakes as f64 / count, tired as f64 / count);
            let (winner_stamina, spread) = (winner_stamina / count, spread / count);
            let kilobytes = bytes as f64 / count / 1024.0;
            println!(
                "{:<18} {species:<8} laps {:>2} clean {clean:.2} incidents {incident_kinds:?} overtakes/race {overtakes:.0} tired-ticks/race {tired:.0} winner-stamina {winner_stamina:.0} spread {spread:.1}s dnf {dnf} json {kilobytes:.0}KB {elapsed:.1}ms",
                venue.id, plan.laps
            );
        }
    }
    let clean_share = f64::from(clean_races) / f64::from(total_races);
    println!("overall clean share {clean_share:.3}");
}

fn stat_effects(params: &LoadedParams, runs: u32) {
    println!("== single stat advantage: win share of e1 boosted (others typical, 8 runners)");
    for venue_id in [
        "v_meadow_dash",
        "v_hairpin_hollow",
        "v_mudflat_ring",
        "v_glacier_grand",
        "v_jungle_marathon",
    ] {
        let venue = support::venue(venue_id);
        for species in support::species_for(&venue) {
            let mut cells = Vec::new();
            for stat in ["velocity", "stamina", "acceleration", "consistency"] {
                let mut field = support::uniform_field(species, |_| Temperament::Steady);
                let stats = &mut field[3].stats;
                match stat {
                    "velocity" => stats.velocity *= 1.05,
                    "stamina" => stats.stamina = (stats.stamina + 15.0).min(100.0),
                    "acceleration" => stats.acceleration *= 1.3,
                    _ => stats.consistency = (stats.consistency + 0.15).min(1.0),
                }
                let (_, race) = support::planned_race(params, &venue, species, &field);
                let share = f64::from(win_counts(&race, [3; 32], runs)[3]) / f64::from(runs);
                cells.push(format!("{} {share:.2}", &stat[..4]));
            }
            println!("{venue_id:<18} {species:<8} {}", cells.join(" "));
        }
    }
}

fn timing(params: &LoadedParams) {
    let venue = support::venue("v_jungle_marathon");
    let field = support::varied_field("GIRAFFE", 10, 7);
    let plan = plan_race(params, &venue, "GIRAFFE", "ENDURANCE", &field).expect("plan");
    let race = PreparedRace::new(params, &venue, "GIRAFFE", plan.laps, &field).expect("race");
    for (runs, threads) in [(2000u32, 1usize), (2000, 4), (5000, 4)] {
        let started = Instant::now();
        let table = estimate_probabilities(&race, None, runs, threads, [5; 32]).expect("estimate");
        let elapsed = started.elapsed().as_secs_f64() * 1000.0;
        println!(
            "MC endurance 10 runners laps {} runs {runs} threads {threads}: {elapsed:.0} ms (mean finish tick {:.0})",
            plan.laps, table.mean_finish_tick
        );
    }
}

fn live_report(params: &LoadedParams, runs: u32) {
    println!("== live calibration: predicted vs actual from revealed state ({runs} runs per tick)");
    let fractions = [0.05, 0.3, 0.5, 0.7, 0.8, 0.9, 0.95];
    let edges = [0.0, 0.2, 0.35, 0.5, 0.65, 0.8, 0.9, 0.95, 1.01];
    let mut buckets = vec![(0.0_f64, 0u32, 0u32); edges.len() - 1];
    let mut favourites = vec![(0.0_f64, 0u32, 0u32); fractions.len()];
    let mut seed = 0u64;
    for venue in support::venues() {
        for species in support::species_for(&venue) {
            for field_seed in 1..=4u8 {
                let field = support::varied_field(species, 8, field_seed);
                let Ok(plan) = plan_race(params, &venue, species, &venue.class, &field) else {
                    continue;
                };
                let race =
                    PreparedRace::new(params, &venue, species, plan.laps, &field).expect("race");
                for _ in 0..4 {
                    seed += 1;
                    let inputs = support::race_inputs(species, plan.laps, field.clone());
                    let sealed =
                        simulate(params, &venue, &inputs, &support::seed(seed)).expect("simulate");
                    let script = &sealed.script;
                    let winner = race.entrant_index(&script.result.order[0]).expect("winner");
                    for (slot, fraction) in fractions.iter().enumerate() {
                        let tick = (f64::from(script.result.finish_tick) * fraction) as u32;
                        let Some(revealed) = RevealedState::from_script(script, tick) else {
                            continue;
                        };
                        let table =
                            estimate_probabilities(&race, Some(&revealed), runs, 4, [7; 32])
                                .expect("estimate");
                        let mut favourite = (0, 0.0);
                        for entrant in 0..field.len() {
                            let p = table.win(entrant);
                            if p > favourite.1 {
                                favourite = (entrant, p);
                            }
                            if let Some(bucket) = edges
                                .windows(2)
                                .position(|edge| p >= edge[0] && p < edge[1])
                            {
                                buckets[bucket].0 += p;
                                buckets[bucket].1 += 1;
                                buckets[bucket].2 += u32::from(entrant == winner);
                            }
                        }
                        favourites[slot].0 += favourite.1;
                        favourites[slot].1 += 1;
                        favourites[slot].2 += u32::from(favourite.0 == winner);
                    }
                }
            }
        }
    }
    for (bucket, (sum, count, hits)) in buckets.iter().enumerate() {
        if *count > 0 {
            println!(
                "win p in [{:.2},{:.2}) n {:>5} predicted {:.3} actual {:.3}",
                edges[bucket],
                edges[bucket + 1],
                count,
                sum / f64::from(*count),
                f64::from(*hits) / f64::from(*count)
            );
        }
    }
    for (slot, (sum, count, hits)) in favourites.iter().enumerate() {
        if *count > 0 {
            println!(
                "favourite at {:.2} of the race: predicted {:.3} actual {:.3}",
                fractions[slot],
                sum / f64::from(*count),
                f64::from(*hits) / f64::from(*count)
            );
        }
    }
}

fn main() {
    let params = support::params();
    let args: Vec<String> = std::env::args().collect();
    let mode = args.get(1).map_or("all", String::as_str);
    let runs: u32 = args
        .get(2)
        .and_then(|value| value.parse().ok())
        .unwrap_or(400);
    if mode == "all" || mode == "plan" {
        plan_report(&params);
    }
    if mode == "all" || mode == "field" {
        field_report(&params, runs);
    }
    if mode == "all" || mode == "temperament" {
        temperament_report(&params, runs);
    }
    if mode == "all" || mode == "stats" {
        stat_effects(&params, runs);
    }
    if mode == "all" || mode == "incidents" {
        incident_report(&params, runs.min(200));
    }
    if mode == "all" || mode == "live" {
        live_report(&params, runs);
    }
    if mode == "all" || mode == "timing" {
        timing(&params);
    }
}
