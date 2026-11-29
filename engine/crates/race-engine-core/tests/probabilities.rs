mod support;

use race_engine_core::{PreparedRace, RevealedState, estimate_probabilities, plan_race, simulate};

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a fraction of a positive finish tick truncates to a valid tick"
)]
#[test]
fn probabilities_from_revealed_state_are_valid_and_sharpen() {
    let params = support::params();
    let venue = support::venue("v_riverside_oval");
    let field = support::varied_field("HORSE", 8, 21);
    let plan = plan_race(&params, &venue, "HORSE", "STANDARD", &field).expect("plan");
    let inputs = support::race_inputs("HORSE", plan.laps, field.clone());
    let sealed = simulate(&params, &venue, &inputs, &support::seed(99)).expect("simulate");
    let script = &sealed.script;
    let race = PreparedRace::new(&params, &venue, "HORSE", plan.laps, &field).expect("race");
    let winner = race.entrant_index(&script.result.order[0]).expect("winner");
    let finish = script.result.finish_tick;
    let mut sharpness = Vec::new();
    let mut winner_probability = Vec::new();
    for fraction in [0.0, 0.3, 0.6, 0.85, 0.97] {
        let tick = (f64::from(finish) * fraction) as u32;
        let revealed = RevealedState::from_script(script, tick).expect("tick");
        let table =
            estimate_probabilities(&race, Some(&revealed), 1500, 2, [tick.to_le_bytes()[0]; 32])
                .expect("estimate");
        let count = field.len();
        for row in &table.positions {
            let sum: f64 = row.iter().sum();
            assert!((sum - 1.0).abs() < 1e-9, "row sums to {sum}");
        }
        for column in 0..count {
            let sum: f64 = table.positions.iter().map(|row| row[column]).sum();
            assert!((sum - 1.0).abs() < 1e-9, "column sums to {sum}");
        }
        for lap in 1..=plan.laps {
            let sum: f64 = (0..count)
                .map(|entrant| table.leader_at_lap(entrant, lap))
                .sum();
            assert!(
                (sum - 1.0).abs() < 1e-9,
                "lap {lap} leader probabilities sum to {sum}"
            );
        }
        for entrant in 0..count {
            let top3 = table.top_n(entrant, 3);
            assert!((0.0..=1.0 + 1e-12).contains(&top3));
        }
        let best = (0..count)
            .map(|entrant| table.win(entrant))
            .fold(0.0, f64::max);
        sharpness.push(best);
        winner_probability.push(table.win(winner));
    }
    assert!(
        sharpness.last().expect("last") > sharpness.first().expect("first"),
        "{sharpness:?}"
    );
    assert!(
        winner_probability[4] > winner_probability[0],
        "{winner_probability:?}"
    );
    assert!(winner_probability[4] > 0.5, "{winner_probability:?}");
    let pre_race = estimate_probabilities(&race, None, 1000, 2, [1; 32]).expect("estimate");
    let total: f64 = (0..field.len()).map(|entrant| pre_race.win(entrant)).sum();
    assert!((total - 1.0).abs() < 1e-9);
}

#[test]
fn finished_entrants_are_certain() {
    let params = support::params();
    let venue = support::venue("v_meadow_dash");
    let field = support::varied_field("GIRAFFE", 6, 5);
    let inputs = support::race_inputs("GIRAFFE", 3, field.clone());
    let sealed = simulate(&params, &venue, &inputs, &support::seed(4)).expect("simulate");
    let script = &sealed.script;
    let race = PreparedRace::new(&params, &venue, "GIRAFFE", 3, &field).expect("race");
    let first_finish_tick = script
        .ticks
        .iter()
        .find(|tick| {
            tick.entrants.iter().any(|entrant| {
                entrant.pos == 1 && entrant.state == race_engine_core::EntrantState::Finished
            })
        })
        .expect("someone finished")
        .tick;
    let revealed = RevealedState::from_script(script, first_finish_tick).expect("tick");
    let table = estimate_probabilities(&race, Some(&revealed), 200, 1, [3; 32]).expect("estimate");
    let winner = race
        .entrant_index(&script.result.as_run[0])
        .expect("winner");
    if script.result.order[0] == script.result.as_run[0] {
        assert!(table.win(winner) > 0.99);
    }
    assert!((table.leader_at_lap(winner, 3) - 1.0).abs() < 1e-12);
}

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "a fraction of a positive finish tick truncates to a valid tick"
)]
#[test]
fn live_favourites_are_priced_at_their_real_chance_and_leads_count() {
    let params = support::params();
    let mut predicted = 0.0;
    let mut won = 0.0;
    let mut races = 0.0;
    let mut clear_leads = 0u32;
    let mut written_off = 0u32;
    for (venue_id, species) in [("v_riverside_oval", "HORSE"), ("v_olympic_pool", "SHARK")] {
        let venue = support::venue(venue_id);
        for field_seed in 1..=8u8 {
            let field = support::varied_field(species, 8, field_seed);
            let (plan, race) = support::planned_race(&params, &venue, species, &field);
            for race_seed in 0..8u64 {
                let inputs = support::race_inputs(species, plan.laps, field.clone());
                let seed = support::seed(u64::from(field_seed) * 100 + race_seed);
                let sealed = simulate(&params, &venue, &inputs, &seed).expect("simulate");
                let script = &sealed.script;
                let tick = (f64::from(script.result.finish_tick) * 0.5) as u32;
                let revealed = RevealedState::from_script(script, tick).expect("tick");
                let table = estimate_probabilities(&race, Some(&revealed), 300, 2, [5; 32])
                    .expect("estimate");
                let favourite = (0..field.len())
                    .max_by(|a, b| table.win(*a).total_cmp(&table.win(*b)))
                    .expect("favourite");
                predicted += table.win(favourite);
                if race.entrant_index(&script.result.order[0]) == Some(favourite) {
                    won += 1.0;
                }
                races += 1.0;
                let mut order: Vec<_> = revealed.entrants.iter().collect();
                order.sort_by(|a, b| b.dist.total_cmp(&a.dist));
                if order[0].dist - order[1].dist >= 15.0 {
                    clear_leads += 1;
                    let leader = race.entrant_index(&order[0].id).expect("leader");
                    if table.win(leader) < 0.05 {
                        written_off += 1;
                    }
                }
            }
        }
    }
    let predicted = predicted / races;
    let won = won / races;
    assert!(
        (predicted - won).abs() < 0.08,
        "favourites priced at {predicted:.3} won {won:.3}"
    );
    assert!(
        (0.55..0.85).contains(&predicted),
        "halfway favourites priced at {predicted:.3}; the race should still be open"
    );
    assert!(clear_leads > 20, "only {clear_leads} clear leads sampled");
    assert!(
        written_off * 50 <= clear_leads,
        "{written_off} of {clear_leads} runners 15 m clear at halfway priced under 5% to win"
    );
}

#[test]
fn trifecta_joint_distribution_matches_the_position_marginals() {
    let params = support::params();
    let venue = support::venue("v_riverside_oval");
    let field = support::varied_field("HORSE", 7, 5);
    let plan = plan_race(&params, &venue, "HORSE", "STANDARD", &field).expect("plan");
    let race = PreparedRace::new(&params, &venue, "HORSE", plan.laps, &field).expect("race");
    let table = estimate_probabilities(&race, None, 1200, 3, [4; 32]).expect("estimate");
    let count = field.len();
    let mut total = 0.0;
    for first in 0..count {
        let mut as_first = 0.0;
        for second in 0..count {
            for third in 0..count {
                let p = table.trifecta(first, second, third);
                assert!((0.0..=1.0).contains(&p));
                if first == second || first == third || second == third {
                    assert!(p.abs() < f64::EPSILON);
                }
                as_first += p;
            }
        }
        assert!((as_first - table.win(first)).abs() < 1e-9);
        total += as_first;
    }
    assert!((total - 1.0).abs() < 1e-9, "trifectas sum to {total}");
    for place in 0..3_usize {
        for entrant in 0..count {
            let mut marginal = 0.0;
            for a in 0..count {
                for b in 0..count {
                    let order = match place {
                        0 => (entrant, a, b),
                        1 => (a, entrant, b),
                        _ => (a, b, entrant),
                    };
                    marginal += table.trifecta(order.0, order.1, order.2);
                }
            }
            let expected = table.finish_position(entrant, u32::try_from(place + 1).expect("place"));
            assert!(
                (marginal - expected).abs() < 1e-9,
                "entrant {entrant} place {place}: {marginal} vs {expected}"
            );
        }
    }
    assert!(table.trifecta(0, 1, count).abs() < f64::EPSILON);
}

#[test]
fn warming_the_hidden_model_ahead_of_time_keeps_live_prices_bit_exact() {
    let params = support::params();
    let venue = support::venue("v_riverside_oval");
    let field = support::varied_field("HORSE", 8, 13);
    let plan = plan_race(&params, &venue, "HORSE", "STANDARD", &field).expect("plan");
    let inputs = support::race_inputs("HORSE", plan.laps, field.clone());
    let sealed = simulate(&params, &venue, &inputs, &support::seed(7)).expect("simulate");
    let tick = sealed.script.result.finish_tick / 3;
    let revealed = RevealedState::from_script(&sealed.script, tick).expect("tick");
    let lazy = PreparedRace::new(&params, &venue, "HORSE", plan.laps, &field).expect("race");
    let warmed = PreparedRace::new(&params, &venue, "HORSE", plan.laps, &field).expect("race");
    assert!(!warmed.hidden_model_ready());
    warmed.warm_hidden_model();
    assert!(warmed.hidden_model_ready());
    assert!(!lazy.hidden_model_ready());
    let from_lazy = estimate_probabilities(&lazy, Some(&revealed), 400, 2, [5; 32]).expect("lazy");
    let from_warmed =
        estimate_probabilities(&warmed, Some(&revealed), 400, 2, [5; 32]).expect("warmed");
    assert!(lazy.hidden_model_ready());
    assert_eq!(from_lazy.runs, from_warmed.runs);
    for (left, right) in from_lazy.positions.iter().zip(&from_warmed.positions) {
        let left: Vec<u64> = left.iter().map(|value| value.to_bits()).collect();
        let right: Vec<u64> = right.iter().map(|value| value.to_bits()).collect();
        assert_eq!(left, right);
    }
    for lap in 1..=plan.laps {
        for entrant in 0..field.len() {
            assert_eq!(
                from_lazy.leader_at_lap(entrant, lap).to_bits(),
                from_warmed.leader_at_lap(entrant, lap).to_bits()
            );
        }
    }
}
