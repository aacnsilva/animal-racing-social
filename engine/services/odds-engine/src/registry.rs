use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Instant;

use race_engine_core::{EntrantInput, EntrantState, PreparedRace, RevealedEntrant, RevealedState};

use crate::pricing::MarketKind;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MarketStatus {
    Open,
    Suspended,
}

#[derive(Debug, Clone)]
#[expect(
    clippy::struct_field_names,
    reason = "market_id mirrors the marketId wire field"
)]
pub struct Market {
    pub market_id: i64,
    pub race_id: i64,
    pub kind: MarketKind,
    pub status: MarketStatus,
    pub selections: Vec<(i64, String)>,
    pub price_version: u32,
}

#[derive(Debug, Clone)]
pub struct RaceInfo {
    pub species: String,
    pub race_class: String,
    pub venue_id: String,
    pub venue_version: u32,
    pub laps: u32,
    pub engine_version: String,
    pub entrants: Vec<EntrantInput>,
}

#[derive(Debug, Clone, Default)]
pub struct LiveState {
    pub tick: Option<u32>,
    pub entrants: Vec<RevealedEntrant>,
    pub lap_leaders: Vec<(u32, String)>,
    pub false_starters: BTreeSet<String>,
}

impl LiveState {
    pub fn revealed(&self) -> Option<RevealedState> {
        let tick = self.tick?;
        Some(RevealedState {
            tick,
            entrants: self
                .entrants
                .iter()
                .map(|entrant| RevealedEntrant {
                    false_start: self.false_starters.contains(&entrant.id),
                    ..entrant.clone()
                })
                .collect(),
            lap_leaders: self.lap_leaders.clone(),
        })
    }

    pub fn record_lap(&mut self, lap: u32, leader: &str) {
        if lap > 0 && !leader.is_empty() && !self.lap_leaders.iter().any(|(known, _)| *known == lap)
        {
            self.lap_leaders.push((lap, leader.to_string()));
        }
    }

    pub fn finished(&self) -> bool {
        !self.entrants.is_empty()
            && self
                .entrants
                .iter()
                .all(|entrant| matches!(entrant.state, EntrantState::Finished | EntrantState::Dnf))
    }
}

#[derive(Default)]
pub struct RaceEntry {
    pub info: Option<RaceInfo>,
    pub prepared: Option<Arc<PreparedRace>>,
    pub live: LiveState,
    pub pricing: bool,
    pub pending: bool,
    pub warming: bool,
    pub priced: u64,
    pub last_reprice: Option<Instant>,
    pub seconds_per_run: Option<f64>,
}

impl RaceEntry {
    pub fn claim_warm(&mut self) -> bool {
        !std::mem::replace(&mut self.warming, true)
    }
}

#[derive(Default)]
pub struct Registry {
    pub races: HashMap<i64, RaceEntry>,
    pub markets: HashMap<i64, Market>,
}

impl Registry {
    pub fn drop_race(&mut self, race_id: i64) {
        self.races.remove(&race_id);
        self.markets.retain(|_, market| market.race_id != race_id);
    }

    pub fn has_priceable_markets(&self, race_id: i64) -> bool {
        self.markets
            .values()
            .any(|market| market.race_id == race_id && market.kind != MarketKind::Tricast)
    }

    pub fn claim_warm(&mut self, race_id: i64) -> bool {
        self.has_priceable_markets(race_id)
            && self
                .races
                .get_mut(&race_id)
                .is_some_and(RaceEntry::claim_warm)
    }

    pub fn priceable_markets(&self, race_id: i64) -> Vec<Market> {
        let mut markets: Vec<Market> = self
            .markets
            .values()
            .filter(|market| market.race_id == race_id && market.kind != MarketKind::Tricast)
            .cloned()
            .collect();
        markets.sort_by_key(|market| market.market_id);
        markets
    }
}

#[cfg(test)]
mod tests {
    use super::{Market, MarketStatus, Registry};
    use crate::pricing::MarketKind;

    fn market(market_id: i64, race_id: i64, kind: MarketKind) -> Market {
        Market {
            market_id,
            race_id,
            kind,
            status: MarketStatus::Suspended,
            selections: Vec::new(),
            price_version: 1,
        }
    }

    #[test]
    fn a_race_is_warmed_once_and_only_when_it_will_be_priced_live() {
        let mut registry = Registry::default();
        registry.races.entry(1).or_default();
        registry.races.entry(2).or_default();
        registry
            .markets
            .insert(10, market(10, 1, MarketKind::Tricast));
        assert!(
            !registry.claim_warm(1),
            "tricast markets are never priced live"
        );
        assert!(!registry.claim_warm(3), "unknown races are not warmed");
        registry
            .markets
            .insert(20, market(20, 2, MarketKind::FinishPosition(1)));
        assert!(registry.claim_warm(2));
        assert!(
            !registry.claim_warm(2),
            "lock and start must not warm twice"
        );
        registry.drop_race(2);
        assert!(!registry.claim_warm(2), "a cancelled race is not warmed");
    }
}
