use sha2::{Digest, Sha256};

use crate::error::EngineError;
use crate::inputs::EntrantInput;
use crate::outcome::simulate_from;
use crate::params::LoadedParams;
use crate::rng::fast_rng;
use crate::sim::PreparedRace;
use crate::venue::Venue;

#[derive(Debug, Clone, PartialEq)]
pub struct LapEstimate {
    pub laps: u32,
    pub median_duration_sec: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Plan {
    pub laps: u32,
    pub estimated_duration_sec: u32,
    pub median_duration_sec: f64,
    pub in_window: bool,
    pub candidates: Vec<LapEstimate>,
}

pub fn dry_run_durations(
    params: &LoadedParams,
    venue: &Venue,
    species: &str,
    laps: u32,
    entrants: &[EntrantInput],
    runs: u32,
) -> Result<Vec<f64>, EngineError> {
    let race = PreparedRace::new(params, venue, species, laps, entrants)?;
    let jobs: Vec<(&PreparedRace, u32, u32)> = (0..runs).map(|run| (&race, laps, run)).collect();
    parallel_map(&jobs, |&(race, laps, run)| dry_run(race, venue, laps, run))
        .into_iter()
        .collect()
}

fn dry_run(race: &PreparedRace, venue: &Venue, laps: u32, run: u32) -> Result<f64, EngineError> {
    let label = format!("plan|{}|{}|{}|{}", venue.id, venue.version, laps, run);
    let seed: [u8; 32] = Sha256::digest(label.as_bytes()).into();
    let mut rng = fast_rng(seed);
    let outcome = simulate_from(race, None, &mut rng)?;
    Ok(f64::from(outcome.finish_tick) * f64::from(race.tick_ms()) / 1000.0)
}

pub(crate) fn parallel_map<T: Sync, R: Send>(items: &[T], work: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let workers = std::thread::available_parallelism()
        .map_or(1, std::num::NonZero::get)
        .min(items.len());
    if workers <= 1 {
        return items.iter().map(&work).collect();
    }
    let chunk = items.len().div_ceil(workers);
    let work = &work;
    std::thread::scope(|scope| {
        let handles: Vec<_> = items
            .chunks(chunk)
            .map(|part| scope.spawn(move || part.iter().map(work).collect::<Vec<R>>()))
            .collect();
        handles
            .into_iter()
            .flat_map(|handle| {
                handle
                    .join()
                    .unwrap_or_else(|payload| std::panic::resume_unwind(payload))
            })
            .collect()
    })
}

pub fn median(values: &[f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let middle = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[middle]
    } else {
        f64::midpoint(sorted[middle - 1], sorted[middle])
    }
}

#[expect(
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss,
    reason = "median durations are positive seconds well within u32"
)]
pub fn plan_race(
    params: &LoadedParams,
    venue: &Venue,
    species: &str,
    race_class: &str,
    entrants: &[EntrantInput],
) -> Result<Plan, EngineError> {
    let window =
        *params.params.classes.get(race_class).ok_or_else(|| {
            EngineError::InvalidInputs(format!("unknown race class {race_class}"))
        })?;
    venue.validate()?;
    let runs = params.params.planning.dry_runs.max(1);
    let races = (venue.laps_range[0]..=venue.laps_range[1])
        .map(|laps| {
            PreparedRace::new(params, venue, species, laps, entrants).map(|race| (laps, race))
        })
        .collect::<Result<Vec<_>, EngineError>>()?;
    let jobs: Vec<(usize, u32)> = (0..races.len())
        .flat_map(|candidate| (0..runs).map(move |run| (candidate, run)))
        .collect();
    let durations = parallel_map(&jobs, |&(candidate, run)| {
        let (laps, race) = &races[candidate];
        dry_run(race, venue, *laps, run)
    });
    let mut candidates = Vec::with_capacity(races.len());
    for ((laps, _), chunk) in races.iter().zip(durations.chunks(runs as usize)) {
        let chunk = chunk
            .iter()
            .cloned()
            .collect::<Result<Vec<f64>, EngineError>>()?;
        candidates.push(LapEstimate {
            laps: *laps,
            median_duration_sec: median(&chunk),
        });
    }
    let distance_outside = |value: f64| {
        if value < window.min_sec {
            window.min_sec - value
        } else if value > window.max_sec {
            value - window.max_sec
        } else {
            0.0
        }
    };
    let best = candidates
        .iter()
        .min_by(|left, right| {
            let left_key = (
                distance_outside(left.median_duration_sec),
                (left.median_duration_sec - window.target_sec).abs(),
            );
            let right_key = (
                distance_outside(right.median_duration_sec),
                (right.median_duration_sec - window.target_sec).abs(),
            );
            left_key
                .0
                .total_cmp(&right_key.0)
                .then(left_key.1.total_cmp(&right_key.1))
                .then(left.laps.cmp(&right.laps))
        })
        .cloned()
        .ok_or_else(|| EngineError::InvalidVenue("empty lapsRange".into()))?;
    Ok(Plan {
        laps: best.laps,
        estimated_duration_sec: libm::round(best.median_duration_sec) as u32,
        median_duration_sec: best.median_duration_sec,
        in_window: distance_outside(best.median_duration_sec) == 0.0,
        candidates,
    })
}
