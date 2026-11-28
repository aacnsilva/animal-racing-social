use ars_proto::Envelope;
use ars_proto::envelope::Payload;
use prost::Message;

use crate::Res;

macro_rules! payloads {
    (with_race: [$($raced:ident),* $(,)?], without: [$($other:ident),* $(,)?] $(,)?) => {
        pub fn payload_type(payload: &Payload) -> &'static str {
            match payload {
                $(Payload::$raced(_) => stringify!($raced),)*
                $(Payload::$other(_) => stringify!($other),)*
            }
        }

        pub fn race_id(payload: &Payload) -> Option<i64> {
            let race_id = match payload {
                $(Payload::$raced(event) => event.race_id,)*
                _ => 0,
            };
            (race_id != 0).then_some(race_id)
        }
    };
}

payloads!(
    with_race: [
        RaceScheduled, RaceOpened, RaceLocked, RaceStarted, ScriptSealed, ScriptFailed,
        RaceFinished, RaceSettled, RaceCancelled, GenerateScript, ScheduleRace, CancelRace,
        MarketCommand, RaceTick, LapCompleted, MarketOpened, PriceUpdated, MarketSuspended,
        MarketResumed, MarketClosed, MarketResulted, MarketVoided, BetRequested, BetAccepted,
    ],
    without: [
        ComboRequested, CashOutRequested, BetRejected, LegSettled, BetSettled, BetCashedOut,
        CashOutRejected, LedgerEntryAppended, AnimalRecruited, AnimalAged, AnimalRetired,
        SeasonStarted, SeasonEnding, SeasonEnded, LeaderboardMoved, NotificationCreated,
        AdminAudit,
    ],
);

pub fn event_type(envelope: &Envelope) -> &'static str {
    envelope.payload.as_ref().map_or("unknown", payload_type)
}

pub fn build(payload: Payload) -> Envelope {
    Envelope {
        event_id: crate::ids::uuid_v4(),
        r#type: payload_type(&payload).to_string(),
        version: 1,
        occurred_at: crate::time::now_rfc3339(),
        payload: Some(payload),
    }
}

pub fn decode(bytes: &[u8]) -> Res<Envelope> {
    Envelope::decode(bytes).map_err(|err| format!("invalid envelope: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn envelope_round_trips_with_type_name() {
        let payload = Payload::ScriptSealed(ars_proto::ScriptSealed {
            race_id: 123,
            engine_version: "1.5.0".into(),
            seed_hash: "aa".into(),
            script_hash: "bb".into(),
        });
        let envelope = build(payload);
        assert_eq!(envelope.r#type, "ScriptSealed");
        assert_eq!(envelope.version, 1);
        assert!(envelope.occurred_at.ends_with('Z'));
        let decoded = decode(&envelope.encode_to_vec()).expect("decode");
        assert_eq!(decoded, envelope);
        assert_eq!(event_type(&decoded), "ScriptSealed");
        assert_eq!(decoded.payload.as_ref().and_then(race_id), Some(123));
        assert_eq!(
            race_id(&Payload::AdminAudit(ars_proto::AdminAudit::default())),
            None
        );
    }
}
