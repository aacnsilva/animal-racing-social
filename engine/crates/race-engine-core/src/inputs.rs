use serde::{Deserialize, Serialize};

use crate::error::EngineError;
use crate::venue::Venue;

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Stats {
    pub velocity: f64,
    pub stamina: f64,
    pub acceleration: f64,
    pub consistency: f64,
}

keyed_enum! {
    #[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
    #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
    pub enum Temperament {
        FrontRunner => "FRONT_RUNNER",
        Stalker => "STALKER",
        Closer => "CLOSER",
        Steady => "STEADY",
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntrantInput {
    pub entrant_id: String,
    pub animal_id: String,
    pub lane: u32,
    pub temperament: Temperament,
    pub stats: Stats,
}

#[derive(Debug, Clone, PartialEq)]
pub struct RaceInputs {
    pub race_id: String,
    pub engine_version: String,
    pub species: String,
    pub laps: u32,
    pub entrants: Vec<EntrantInput>,
}

pub fn entrant_number(entrant_id: &str) -> Option<u32> {
    entrant_id
        .strip_prefix('e')
        .and_then(|digits| digits.parse::<u32>().ok())
}

pub fn sorted_entrants(entrants: &[EntrantInput]) -> Vec<EntrantInput> {
    let mut sorted = entrants.to_vec();
    sorted.sort_by_cached_key(|entrant| {
        let number = entrant_number(&entrant.entrant_id).unwrap_or(u32::MAX);
        (number, entrant.entrant_id.clone())
    });
    sorted
}

pub fn validate_entrants(entrants: &[EntrantInput], venue: &Venue) -> Result<(), EngineError> {
    if entrants.is_empty() || entrants.len() > venue.lanes as usize {
        bail!(
            InvalidInputs,
            "entrant count {} must be between 1 and {}",
            entrants.len(),
            venue.lanes
        );
    }
    for (index, entrant) in entrants.iter().enumerate() {
        if entrant.entrant_id.is_empty() {
            bail!(InvalidInputs, "empty entrantId");
        }
        if entrant.lane == 0 || entrant.lane > venue.lanes {
            bail!(InvalidInputs, "lane {} out of range", entrant.lane);
        }
        let stats = entrant.stats;
        let positive = |value: f64| value.is_finite() && value > 0.0;
        if !(positive(stats.velocity)
            && positive(stats.acceleration)
            && (0.0..=100.0).contains(&stats.stamina)
            && (0.0..=1.0).contains(&stats.consistency))
        {
            bail!(
                InvalidInputs,
                "stats of {} out of range",
                entrant.entrant_id
            );
        }
        for other in &entrants[index + 1..] {
            if other.entrant_id == entrant.entrant_id {
                bail!(InvalidInputs, "duplicate entrant {}", entrant.entrant_id);
            }
            if other.lane == entrant.lane {
                bail!(InvalidInputs, "duplicate lane {}", entrant.lane);
            }
        }
    }
    Ok(())
}
