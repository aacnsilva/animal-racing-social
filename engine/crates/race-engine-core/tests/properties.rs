mod support;

use ars_prop::{Config, Source, check, ensure};
use race_engine_core::{
    EntrantInput, EntrantState, PreparedRace, ResultStatus, RevealedState, SealedScript, Stats,
    Venue, estimate_probabilities, plan_race, simulate,
};

const SPECIES_JSON: &str = include_str!("../../../../shared/species.json");
const LANE_CLEARANCE: f64 = 0.8;
const BODY_GAP: f64 = 3.0;

#[derive(Debug, Clone)]
struct Case {
    venue: String,
    species: &'static str,
    laps: u32,
    field: Vec<EntrantInput>,
    seed: [u8; 32],
}

impl Case {
    fn venue(&self) -> Venue {
        support::venue(&self.venue)
    }

    fn simulate(&self) -> SealedScript {
        let inputs = support::race_inputs(self.species, self.laps, self.field.clone());
        simulate(&support::params(), &self.venue(), &inputs, &self.seed).expect("simulate")
    }

    fn prepared(&self) -> PreparedRace {
        PreparedRace::new(
            &support::params(),
            &self.venue(),
            self.species,
            self.laps,
            &self.field,
        )
        .expect("prepared race")
    }
}

fn species_ranges(species: &str) -> [(f64, f64); 4] {
    let all: serde_json::Value = serde_json::from_str(SPECIES_JSON).expect("species json");
    let entry = all
        .as_array()
        .expect("species array")
        .iter()
        .find(|entry| entry["species"] == species)
        .expect("species listed");
    let range = |stat: &str| {
        let pair = &entry["baseRanges"][stat];
        (
            pair[0].as_f64().expect("low"),
            pair[1].as_f64().expect("high"),
        )
    };
    [
        range("velocity"),
        range("stamina"),
        range("acceleration"),
        range("consistency"),
    ]
}

fn field(
    source: &mut Source,
    count: usize,
    ranges: [(f64, f64); 4],
    age: (f64, f64),
) -> Vec<EntrantInput> {
    let mut lanes: Vec<u32> = (1..=10).collect();
    source.shuffle(&mut lanes);
    (0..count)
        .map(|index| {
            let factor = source.f64_in(age.0, age.1);
            let mut draw = |range: (f64, f64)| source.f64_in(range.0, range.1) * factor;
            let stats = Stats {
                velocity: (draw(ranges[0]) * 100.0).round() / 100.0,
                stamina: draw(ranges[1]).round(),
                acceleration: (draw(ranges[2]) * 100.0).round() / 100.0,
                consistency: ((draw(ranges[3]) * 1000.0).round() / 1000.0).min(1.0),
            };
            EntrantInput {
                entrant_id: format!("e{}", index + 1),
                animal_id: format!("{}", 700 + index),
                lane: lanes[index],
                temperament: *source.pick(&support::TEMPERAMENTS),
                stats,
            }
        })
        .collect()
}

fn race(source: &mut Source, min_runners: usize, calibrated: bool) -> Case {
    let venues = support::venues();
    let venue = source.pick(&venues).clone();
    let species = *source.pick(&support::species_for(&venue));
    let count = source.usize_in(min_runners, 10);
    let ranges = if calibrated {
        species_ranges(species)
    } else {
        support::ranges(species)
    };
    let age = if calibrated { (0.955, 1.0) } else { (1.0, 1.0) };
    Case {
        laps: source.u32_in(venue.laps_range[0], venue.laps_range[1]),
        field: field(source, count, ranges, age),
        seed: source.bytes(),
        species,
        venue: venue.id,
    }
}

#[test]
fn runners_never_overlap_or_leave_the_track_5c8887c_000bb26() {
    check(
        "no two runners on the track ever overlap",
        Config::cases(48),
        |source| race(source, 2, false),
        |case| {
            let script = case.simulate().script;
            let lanes = f64::from(script.track.lanes);
            for tick in &script.ticks {
                let on_track: Vec<_> = tick
                    .entrants
                    .iter()
                    .filter(|entrant| {
                        entrant.state != EntrantState::Finished
                            && !(entrant.state == EntrantState::Dnf && entrant.dist.0 < 0.01)
                    })
                    .collect();
                for entrant in &tick.entrants {
                    ensure(entrant.lane.0 >= 1.0 && entrant.lane.0 <= lanes, || {
                        format!(
                            "tick {}: {} in lane {}",
                            tick.tick, entrant.id, entrant.lane.0
                        )
                    })?;
                }
                for (offset, left) in on_track.iter().enumerate() {
                    for right in &on_track[offset + 1..] {
                        let lateral = (left.lane.0 - right.lane.0).abs();
                        let gap = (left.dist.0 - right.dist.0).abs();
                        ensure(
                            lateral >= LANE_CLEARANCE - 0.02 || gap >= BODY_GAP - 0.02,
                            || {
                                format!(
                                    "tick {}: {} and {} overlap (lanes {:.2}/{:.2}, dists {:.2}/{:.2})",
                                    tick.tick,
                                    left.id,
                                    right.id,
                                    left.lane.0,
                                    right.lane.0,
                                    left.dist.0,
                                    right.dist.0
                                )
                            },
                        )?;
                    }
                }
            }
            Ok(())
        },
    );
}

#[test]
fn runners_start_aligned_and_run_exactly_the_race_distance_42294eb() {
    check(
        "every runner starts on the line and finishers cover the race distance",
        Config::cases(48),
        |source| race(source, 2, false),
        |case| {
            let script = case.simulate().script;
            let first = script.ticks.first().ok_or("no ticks")?;
            for entrant in &first.entrants {
                ensure(entrant.dist.0.abs() < 1e-9, || {
                    format!(
                        "{} starts {:.2} m from the line",
                        entrant.id, entrant.dist.0
                    )
                })?;
            }
            let length = script.track.length.0;
            let last = script.ticks.last().ok_or("no ticks")?;
            for entrant in &last.entrants {
                if entrant.state == EntrantState::Finished {
                    ensure((entrant.dist.0 - length).abs() < 1e-6, || {
                        format!(
                            "{} finished after {:.2} m of a {length:.2} m race",
                            entrant.id, entrant.dist.0
                        )
                    })?;
                }
                ensure(entrant.dist.0 <= length + 1e-6, || {
                    format!("{} ran {:.2} m of {length:.2}", entrant.id, entrant.dist.0)
                })?;
            }
            Ok(())
        },
    );
}

#[test]
fn a_finished_winner_keeps_first_or_drops_behind_every_finisher_04d70f5() {
    check(
        "the first runner home is certain to win unless disqualified",
        Config::cases(24),
        |source| race(source, 3, false),
        |case| {
            let sealed = case.simulate();
            let script = &sealed.script;
            let result = &script.result;
            let winner_id = &result.as_run[0];
            let winner = result
                .entrants
                .iter()
                .find(|entrant| &entrant.id == winner_id)
                .ok_or("winner missing")?;
            if result.order[0] != *winner_id {
                ensure(winner.result_status == ResultStatus::Disqualified, || {
                    format!(
                        "{winner_id} crossed first but is {:?} in position {}",
                        winner.result_status, winner.official_position
                    )
                })?;
                let finishers = result
                    .entrants
                    .iter()
                    .filter(|entrant| entrant.result_status == ResultStatus::Finished)
                    .count();
                ensure(winner.official_position as usize > finishers, || {
                    format!("disqualified {winner_id} still placed ahead of a finisher")
                })?;
                return Ok(());
            }
            let Some(first_finish) = script.ticks.iter().find(|tick| {
                tick.entrants
                    .iter()
                    .any(|entrant| entrant.state == EntrantState::Finished)
            }) else {
                return Err("nobody finished".into());
            };
            let race = case.prepared();
            let revealed = RevealedState::from_script(script, first_finish.tick).ok_or("tick")?;
            let table = estimate_probabilities(&race, Some(&revealed), 200, 1, case.seed)
                .map_err(|err| err.to_string())?;
            let index = race.entrant_index(winner_id).ok_or("winner index")?;
            ensure(table.win(index) > 0.99, || {
                format!(
                    "{winner_id} has finished first but is priced at {:.3}",
                    table.win(index)
                )
            })?;
            ensure(
                (table.leader_at_lap(index, script.track.laps) - 1.0).abs() < 1e-12,
                || "the final lap leader is not certain".into(),
            )
        },
    );
}

#[test]
fn species_only_race_in_their_own_habitat_a9b76f4_87a6091() {
    check(
        "cross-habitat races are refused everywhere",
        Config::cases(200),
        |source| {
            let venues = support::venues();
            let venue = source.pick(&venues).id.clone();
            let species = *source.pick(&["HORSE", "GIRAFFE", "SHARK", "OCTOPUS"]);
            let count = source.usize_in(2, 10);
            let field = field(source, count, support::ranges(species), (1.0, 1.0));
            (venue, species, field)
        },
        |(venue_id, species, field)| {
            let params = support::params();
            let venue = support::venue(venue_id);
            let allowed = support::species_for(&venue).contains(species);
            let planned = plan_race(&params, &venue, species, &venue.class, field);
            ensure(planned.is_ok() == allowed, || {
                format!("{species} at {venue_id}: plan_race ok={}", planned.is_ok())
            })?;
            let prepared = PreparedRace::new(&params, &venue, species, venue.laps_range[0], field);
            ensure(prepared.is_ok() == allowed, || {
                format!(
                    "{species} at {venue_id}: PreparedRace ok={}",
                    prepared.is_ok()
                )
            })
        },
    );
}

#[test]
fn calibrated_fields_have_beatable_favourites_fc501f3() {
    check(
        "no animal drawn from the species ranges is a near-certain winner",
        Config::cases(24),
        |source| {
            let mut case = race(source, 6, true);
            case.field.truncate(8);
            case
        },
        |case| {
            let table = estimate_probabilities(&case.prepared(), None, 400, 2, case.seed)
                .map_err(|err| err.to_string())?;
            let best = (0..case.field.len())
                .map(|entrant| table.win(entrant))
                .fold(0.0, f64::max);
            ensure(best < 0.75, || {
                format!(
                    "{} runners at {}: favourite wins {best:.2} of races (price {:.2})",
                    case.field.len(),
                    case.venue,
                    1.0 / best
                )
            })
        },
    );
}

#[test]
fn live_pricing_uses_common_random_numbers_c1662d2() {
    check(
        "the same seed and race state give the same live prices",
        Config::cases(16),
        |source| (race(source, 2, false), source.u32_in(0, 950)),
        |(case, permille)| {
            let script = case.simulate().script;
            let tick = script.result.finish_tick * permille / 1000;
            let revealed = RevealedState::from_script(&script, tick).ok_or("tick")?;
            let race = case.prepared();
            let first = estimate_probabilities(&race, Some(&revealed), 150, 2, case.seed)
                .map_err(|err| err.to_string())?;
            let second = estimate_probabilities(&race, Some(&revealed), 150, 2, case.seed)
                .map_err(|err| err.to_string())?;
            ensure(first == second, || {
                format!("tick {tick}: repricing the same state moved the prices")
            })
        },
    );
}

struct Calibration {
    predicted: f64,
    won: f64,
    races: f64,
    clear_leads: u32,
    written_off: u32,
    winner_probability: f64,
    expected_winner_probability: f64,
}

fn halfway_calibration(cases: &[Case]) -> Result<Calibration, String> {
    let mut calibration = Calibration {
        predicted: 0.0,
        won: 0.0,
        races: 0.0,
        clear_leads: 0,
        written_off: 0,
        winner_probability: 0.0,
        expected_winner_probability: 0.0,
    };
    for case in cases {
        let script = case.simulate().script;
        let tick = script.result.finish_tick / 2;
        let revealed = RevealedState::from_script(&script, tick).ok_or("tick")?;
        let race = case.prepared();
        let table = estimate_probabilities(&race, Some(&revealed), 300, 2, [5; 32])
            .map_err(|err| err.to_string())?;
        let favourite = (0..case.field.len())
            .max_by(|a, b| table.win(*a).total_cmp(&table.win(*b)))
            .ok_or("empty field")?;
        calibration.predicted += table.win(favourite);
        if race.entrant_index(&script.result.order[0]) == Some(favourite) {
            calibration.won += 1.0;
        }
        calibration.races += 1.0;
        let winner = race
            .entrant_index(&script.result.order[0])
            .ok_or("winner")?;
        calibration.winner_probability += table.win(winner);
        calibration.expected_winner_probability += (0..case.field.len())
            .map(|entrant| table.win(entrant).powi(2))
            .sum::<f64>();
        let mut order: Vec<_> = revealed.entrants.iter().collect();
        order.sort_by(|a, b| b.dist.total_cmp(&a.dist));
        if order[0].dist - order[1].dist >= 15.0 {
            calibration.clear_leads += 1;
            let leader = race.entrant_index(&order[0].id).ok_or("leader")?;
            if table.win(leader) < 0.05 {
                calibration.written_off += 1;
            }
        }
    }
    Ok(calibration)
}

#[test]
fn live_favourites_are_priced_at_their_real_chance_4b6fbca_04f23f6() {
    check(
        "halfway favourites win as often as priced and clear leaders stay alive",
        Config::cases(1).without_shrinking(),
        |source| {
            (0..192)
                .map(|_| {
                    let mut case = race(source, 8, true);
                    case.field.truncate(8);
                    case
                })
                .collect::<Vec<_>>()
        },
        |cases| {
            let calibration = halfway_calibration(cases)?;
            let predicted = calibration.predicted / calibration.races;
            let won = calibration.won / calibration.races;
            let winner_probability = calibration.winner_probability / calibration.races;
            let expected = calibration.expected_winner_probability / calibration.races;
            let underpricing = (won - predicted) + (winner_probability - expected);
            ensure(underpricing < 0.095, || {
                format!(
                    "halfway favourites priced at {predicted:.3} won {won:.3}; winners were given {winner_probability:.3} against a calibrated {expected:.3}"
                )
            })?;
            ensure((0.45..0.82).contains(&predicted), || {
                format!(
                    "halfway favourites priced at {predicted:.3}; the race should still be open"
                )
            })?;
            ensure(
                calibration.written_off * 20 <= calibration.clear_leads.max(1),
                || {
                    format!(
                        "{} of {} runners 15 m clear at halfway priced under 5%",
                        calibration.written_off, calibration.clear_leads
                    )
                },
            )
        },
    );
}
