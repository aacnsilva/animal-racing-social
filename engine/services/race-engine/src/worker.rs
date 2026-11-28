use std::sync::Arc;
use std::time::{Duration, Instant};

use ars_infra::convert::{ENTRANT_COLUMNS, entrant_from_row, entrants_from_proto};
use ars_infra::kafka::{Producer, RACE_COMMANDS, RACE_LIFECYCLE};
use ars_infra::sealing::{Keyring, compress};
use ars_infra::{Context, Res};
use ars_proto::envelope::Payload;
use ars_proto::{GenerateScript, ScriptFailed, ScriptSealed};
use race_engine_core::{EntrantInput, LoadedParams, RaceInputs, Venue, simulate};
use rdkafka::Message;
use rdkafka::consumer::{CommitMode, Consumer};
use rdkafka::message::BorrowedMessage;
use tracing::Instrument;
use tracing::field::Empty;

use crate::AppState;

const GROUP: &str = "race-engine";

enum Failure {
    Permanent(String),
    Transient(String),
}

impl From<String> for Failure {
    fn from(message: String) -> Failure {
        if message.contains("NOT_FOUND")
            || message.contains("INVALID")
            || message.contains("UNSUPPORTED")
        {
            Failure::Permanent(message)
        } else {
            Failure::Transient(message)
        }
    }
}

pub async fn run(
    state: Arc<AppState>,
    producer: Producer,
    keyring: Keyring,
    brokers: &str,
) -> Res<()> {
    let consumer = ars_infra::kafka::consumer(brokers, GROUP, &[RACE_COMMANDS], "earliest")?;
    tracing::info!("consuming race.commands as group race-engine");
    loop {
        let message = match consumer.recv().await {
            Ok(message) => message,
            Err(err) => {
                tracing::warn!("kafka receive error: {err}");
                tokio::time::sleep(Duration::from_secs(1)).await;
                continue;
            }
        };
        let started = Instant::now();
        let (event_type, ok) = process(&state, &producer, &keyring, &message).await;
        ars_infra::kafka::record_processed(
            GROUP,
            message.topic(),
            event_type,
            ok,
            started.elapsed(),
        );
        if let Err(err) = consumer.store_offset_from_message(&message) {
            tracing::warn!("store offset failed: {err}");
        }
        let _ = consumer.commit_consumer_state(CommitMode::Async);
    }
}

async fn process(
    state: &AppState,
    producer: &Producer,
    keyring: &Keyring,
    message: &BorrowedMessage<'_>,
) -> (&'static str, bool) {
    let Some(bytes) = message.payload() else {
        return ("unknown", false);
    };
    let envelope = match ars_infra::envelope::decode(bytes) {
        Ok(envelope) => envelope,
        Err(err) => {
            tracing::warn!("skipping undecodable race.commands message: {err}");
            return ("unknown", false);
        }
    };
    let event_type = ars_infra::envelope::event_type(&envelope);
    let Some(Payload::GenerateScript(command)) = &envelope.payload else {
        return (event_type, true);
    };
    let span = ars_infra::kafka::process_span(GROUP, message, &envelope);
    span.record("ars.flow", "race-scheduling");
    let ok = handle_with_retry(state, producer, keyring, command)
        .instrument(span.clone())
        .await;
    if !ok {
        span.record("otel.status_code", "error");
    }
    (event_type, ok)
}

async fn handle_with_retry(
    state: &AppState,
    producer: &Producer,
    keyring: &Keyring,
    command: &GenerateScript,
) -> bool {
    let race_id = command.race_id;
    let mut delay = Duration::from_millis(500);
    loop {
        match generate(state, producer, keyring, command).await {
            Ok(outcome) => {
                crate::metrics::script(outcome);
                return true;
            }
            Err(Failure::Permanent(reason)) if reason == "RACE_NOT_FOUND" => {
                tracing::warn!(raceId = %race_id, "race {race_id}: GenerateScript for a race that is not in racing.races; skipped");
                return false;
            }
            Err(Failure::Permanent(reason)) => {
                tracing::warn!(raceId = %race_id, reason = %reason, "race {race_id} script failed: {reason}");
                let failed = Payload::ScriptFailed(ScriptFailed {
                    race_id,
                    reason: reason.clone(),
                });
                let key = race_id.to_string();
                loop {
                    match producer
                        .publish_payload(RACE_LIFECYCLE, &key, failed.clone())
                        .await
                    {
                        Ok(()) => {
                            crate::metrics::script("failed");
                            return false;
                        }
                        Err(err) => {
                            tracing::warn!(raceId = %race_id, "{err}");
                            tokio::time::sleep(delay).await;
                        }
                    }
                }
            }
            Err(Failure::Transient(reason)) => {
                tracing::warn!(raceId = %race_id, reason = %reason, "race {race_id} script generation retrying: {reason}");
                tokio::time::sleep(delay).await;
                delay = (delay * 2).min(Duration::from_secs(30));
            }
        }
    }
}

struct RaceRow {
    status: String,
    race_class: String,
    species: String,
    venue_id: String,
    venue_version: i32,
    laps: i32,
    engine_version: String,
    seed_hash: Option<Vec<u8>>,
    script_hash: Option<Vec<u8>>,
}

async fn load_race(
    client: &tokio_postgres::Client,
    race_id: i64,
) -> Result<Option<RaceRow>, String> {
    let row = client
        .query_opt(
            "SELECT status, species, venue_id, venue_version, laps, engine_version, seed_hash, script_hash, race_class
             FROM racing.races WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("load race")?;
    Ok(row.map(|row| RaceRow {
        status: row.get(0),
        species: row.get(1),
        venue_id: row.get(2),
        venue_version: row.get(3),
        laps: row.get(4),
        engine_version: row.get(5),
        seed_hash: row.get(6),
        script_hash: row.get(7),
        race_class: row.get(8),
    }))
}

async fn publish_sealed(
    producer: &Producer,
    race_id: i64,
    engine_version: &str,
    seed_hash: &[u8],
    script_hash: &[u8],
) -> Result<(), Failure> {
    let payload = Payload::ScriptSealed(ScriptSealed {
        race_id,
        engine_version: engine_version.to_string(),
        seed_hash: hex::encode(seed_hash),
        script_hash: hex::encode(script_hash),
    });
    producer
        .publish_payload(RACE_LIFECYCLE, &race_id.to_string(), payload)
        .await
        .map_err(Failure::Transient)
}

struct Sealed {
    seed_hash: Vec<u8>,
    script_hash: Vec<u8>,
    script_hash_hex: String,
}

fn sealed_message(race_id: i64, engine_version: &str, script_hash: &str) -> String {
    format!("race {race_id} sealed: engine {engine_version} scriptHash {script_hash}")
}

fn input_mismatches(command: &GenerateScript, race: &RaceRow) -> Vec<String> {
    let mut mismatches = Vec::new();
    if !command.venue_id.is_empty() && command.venue_id != race.venue_id {
        mismatches.push(format!("venueId {} != {}", command.venue_id, race.venue_id));
    }
    if command.venue_version != 0
        && i64::from(command.venue_version) != i64::from(race.venue_version)
    {
        mismatches.push(format!(
            "venueVersion {} != {}",
            command.venue_version, race.venue_version
        ));
    }
    if command.laps != 0 && i64::from(command.laps) != i64::from(race.laps) {
        mismatches.push(format!("laps {} != {}", command.laps, race.laps));
    }
    if !command.engine_version.is_empty() && command.engine_version != race.engine_version {
        mismatches.push(format!(
            "engineVersion {} != {}",
            command.engine_version, race.engine_version
        ));
    }
    if !command.species.is_empty() && command.species != race.species {
        mismatches.push(format!("species {} != {}", command.species, race.species));
    }
    mismatches
}

async fn load_entrants(
    conn: &tokio_postgres::Client,
    race_id: i64,
    command: &GenerateScript,
) -> Result<Vec<EntrantInput>, Failure> {
    if command.entrants.is_empty() {
        let rows = conn
            .query(&format!("SELECT {ENTRANT_COLUMNS} FROM racing.race_entrants WHERE race_id = $1 ORDER BY entrant_id"), &[&race_id])
            .await
            .context("load entrants")
            .map_err(Failure::Transient)?;
        rows.iter()
            .map(entrant_from_row)
            .collect::<Res<Vec<_>>>()
            .map_err(|err| Failure::Permanent(format!("ENTRANTS_INVALID {err}")))
    } else {
        entrants_from_proto(&command.entrants)
            .map_err(|err| Failure::Permanent(format!("ENTRANTS_INVALID {err}")))
    }
}

async fn generate(
    state: &AppState,
    producer: &Producer,
    keyring: &Keyring,
    command: &GenerateScript,
) -> Result<&'static str, Failure> {
    let race_id = command.race_id;
    let mut conn = state.db.acquire().await.map_err(Failure::Transient)?;
    let race = load_race(&conn, race_id)
        .await
        .map_err(Failure::Transient)?
        .ok_or_else(|| Failure::Permanent("RACE_NOT_FOUND".into()))?;
    tracing::Span::current().record("race_class", race.race_class.as_str());
    if let (Some(seed_hash), Some(script_hash)) = (&race.seed_hash, &race.script_hash) {
        tracing::info!(raceId = %race_id, "race {race_id} already sealed; re-publishing ScriptSealed");
        publish_sealed(
            producer,
            race_id,
            &race.engine_version,
            seed_hash,
            script_hash,
        )
        .await?;
        return Ok("republished");
    }
    if race.status == "CANCELLED" {
        return Err(Failure::Permanent("RACE_CANCELLED".into()));
    }
    let mismatches = input_mismatches(command, &race);
    if !mismatches.is_empty() {
        return Err(Failure::Permanent(format!(
            "INPUT_MISMATCH {}",
            mismatches.join(", ")
        )));
    }
    let entrants = load_entrants(&conn, race_id, command).await?;
    let venue_version = u32::try_from(race.venue_version)
        .map_err(|_| Failure::Permanent("VENUE_VERSION_INVALID".into()))?;
    let laps = u32::try_from(race.laps).map_err(|_| Failure::Permanent("LAPS_INVALID".into()))?;
    let venue = state
        .catalog
        .venue(&conn, &race.venue_id, venue_version)
        .await?;
    let params = state.catalog.params(&conn, &race.engine_version).await?;
    let inputs = RaceInputs {
        race_id: race_id.to_string(),
        engine_version: race.engine_version.clone(),
        species: race.species.clone(),
        laps,
        entrants,
    };
    let span = tracing::info_span!(
        "engine.seal",
        "ars.race_id" = %race_id,
        "ars.engine_version" = race.engine_version.as_str(),
        "otel.status_code" = Empty,
    );
    let started = Instant::now();
    let sealed = ars_infra::telemetry::traced(
        &span,
        seal(&mut conn, keyring, race_id, params, venue, inputs),
    )
    .await?;
    let Some(sealed) = sealed else {
        let race = load_race(&conn, race_id)
            .await
            .map_err(Failure::Transient)?
            .ok_or_else(|| Failure::Permanent("RACE_NOT_FOUND".into()))?;
        return match (&race.seed_hash, &race.script_hash) {
            (Some(seed_hash), Some(script_hash)) => {
                publish_sealed(
                    producer,
                    race_id,
                    &race.engine_version,
                    seed_hash,
                    script_hash,
                )
                .await?;
                Ok("republished")
            }
            _ => Err(Failure::Transient(
                "race hashes changed concurrently".into(),
            )),
        };
    };
    crate::metrics::seal_duration(&race.race_class, started.elapsed());
    drop(conn);
    tracing::info!(
        raceId = %race_id,
        engineVersion = %race.engine_version,
        scriptHash = %sealed.script_hash_hex,
        "{}",
        sealed_message(race_id, &race.engine_version, &sealed.script_hash_hex)
    );
    publish_sealed(
        producer,
        race_id,
        &race.engine_version,
        &sealed.seed_hash,
        &sealed.script_hash,
    )
    .await?;
    Ok("sealed")
}

async fn seal(
    client: &mut tokio_postgres::Client,
    keyring: &Keyring,
    race_id: i64,
    params: Arc<LoadedParams>,
    venue: Venue,
    inputs: RaceInputs,
) -> Result<Option<Sealed>, Failure> {
    let seed: [u8; 32] = ars_infra::ids::random_bytes();
    let sealed = tokio::task::spawn_blocking(move || simulate(&params, &venue, &inputs, &seed))
        .await
        .map_err(|err| Failure::Transient(err.to_string()))?
        .map_err(|err| Failure::Permanent(format!("SIMULATION_FAILED {err}")))?;
    let aad = race_id.to_string();
    let seed_ciphertext = keyring.seal(&aad, &seed).map_err(Failure::Permanent)?;
    let compressed = compress(&sealed.json).map_err(Failure::Permanent)?;
    let script_ciphertext = keyring
        .seal(&aad, &compressed)
        .map_err(Failure::Permanent)?;
    let seed_hash =
        hex::decode(&sealed.seed_hash).map_err(|err| Failure::Permanent(err.to_string()))?;
    let script_hash =
        hex::decode(&sealed.script_hash).map_err(|err| Failure::Permanent(err.to_string()))?;
    let script_bytes = i32::try_from(sealed.json.len())
        .map_err(|_| Failure::Permanent("SCRIPT_TOO_LARGE".into()))?;
    let transaction = client
        .transaction()
        .await
        .context("begin")
        .map_err(Failure::Transient)?;
    let updated = transaction
        .execute(
            "UPDATE racing.races SET seed_hash = $2, script_hash = $3
             WHERE race_id = $1 AND seed_hash IS NULL AND script_hash IS NULL",
            &[&race_id, &seed_hash, &script_hash],
        )
        .await
        .context("set hashes")
        .map_err(Failure::Transient)?;
    if updated == 0 {
        return Ok(None);
    }
    transaction
        .execute(
            "INSERT INTO sealed.race_scripts (race_id, key_id, seed_ciphertext, script_ciphertext, script_bytes)
             VALUES ($1, $2, $3, $4, $5)",
            &[&race_id, &keyring.current_id(), &seed_ciphertext, &script_ciphertext, &script_bytes],
        )
        .await
        .context("insert sealed script")
        .map_err(Failure::Transient)?;
    transaction
        .commit()
        .await
        .context("commit seal")
        .map_err(Failure::Transient)?;
    Ok(Some(Sealed {
        seed_hash,
        script_hash,
        script_hash_hex: sealed.script_hash,
    }))
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use ars_prop::{Config, check, ensure};

    use super::sealed_message;

    fn numbers(text: &str) -> BTreeSet<String> {
        text.split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|token| !token.is_empty() && token.bytes().all(|byte| byte.is_ascii_digit()))
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn sealing_logs_only_public_facts_2ac50d8() {
        check(
            "the sealing log line never carries the finish tick or script size",
            Config::cases(2000),
            |source| {
                let race_id = source.i64_in(1, i64::MAX);
                let version = format!(
                    "{}.{}.{}",
                    source.u32_in(0, 9),
                    source.u32_in(0, 20),
                    source.u32_in(0, 20)
                );
                let hash: [u8; 32] = source.bytes();
                let secrets = (
                    source.u32_in(1, 20_000),
                    source.usize_in(1_000, 50_000_000),
                    source.usize_in(100, 5_000_000),
                );
                (race_id, version, hex::encode(hash), secrets)
            },
            |(race_id, version, hash, (finish_tick, json_bytes, compressed_bytes))| {
                let message = sealed_message(*race_id, version, hash);
                let public = numbers(&format!("{race_id} {version} {hash}"));
                let logged = numbers(&message);
                ensure(logged.is_subset(&public), || {
                    format!("'{message}' logs numbers that are not public")
                })?;
                for secret in [
                    finish_tick.to_string(),
                    json_bytes.to_string(),
                    compressed_bytes.to_string(),
                ] {
                    ensure(
                        !logged.contains(&secret) || public.contains(&secret),
                        || format!("'{message}' reveals {secret}"),
                    )?;
                }
                ensure(
                    !message.contains("finishTick") && !message.contains("bytes"),
                    || format!("'{message}' describes sealed facts"),
                )
            },
        );
    }
}
