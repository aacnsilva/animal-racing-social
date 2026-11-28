use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

use ars_infra::kafka::{RACE_LIFECYCLE, RACE_TICKS};
use ars_infra::sealing::decompress;
use ars_infra::telemetry::traced;
use ars_infra::time::{format_rfc3339, unix_millis};
use ars_infra::{Context, Res};
use ars_proto::envelope::Payload;
use ars_proto::{LapCompleted, RaceStarted};
use race_engine_core::{EventKind, RaceScript, ScriptResult, ScriptTick};
use redis::AsyncCommands;
use tracing::field::Empty;

use crate::Ctx;
use crate::metrics;
use crate::publish::{entrant_number, finished_message, standings, state_json, tick_message};

pub const STATE_TTL_SECONDS: u64 = 7200;

pub fn state_key(race_id: i64) -> String {
    format!("race:{race_id}:state")
}

fn root_span(name: &'static str, flow: &'static str, race_id: i64) -> tracing::Span {
    tracing::info_span!(
        parent: None,
        "broadcaster",
        "otel.name" = name,
        "otel.status_code" = Empty,
        "ars.flow" = flow,
        "ars.race_id" = %race_id,
        "race_class" = Empty,
    )
}

struct Clock {
    race_id: i64,
    race_class: String,
    start_at: SystemTime,
    start_text: String,
    tick_ms: u32,
}

impl Clock {
    fn tick_time(&self, tick: u32) -> SystemTime {
        self.start_at + Duration::from_millis(u64::from(tick) * u64::from(self.tick_ms))
    }
}

enum Start {
    Live,
    AlreadyLive,
    Skipped,
}

pub async fn sleep_until(target: SystemTime) {
    if let Ok(wait) = target.duration_since(SystemTime::now()) {
        tokio::time::sleep(wait).await;
    }
}

struct Loaded {
    script: RaceScript,
    compressed: Vec<u8>,
    key_id: String,
    seed_ciphertext: Vec<u8>,
}

async fn load_script(ctx: &Ctx, race_id: i64) -> Res<Loaded> {
    let row = {
        let conn = ctx.db.acquire().await?;
        conn.query_opt(
            "SELECT key_id, seed_ciphertext, script_ciphertext FROM sealed.race_scripts WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("load sealed script")?
        .context("SEALED_SCRIPT_NOT_FOUND")?
    };
    let key_id: String = row.get(0);
    let seed_ciphertext: Vec<u8> = row.get(1);
    let script_ciphertext: Vec<u8> = row.get(2);
    let aad = race_id.to_string();
    let compressed = ctx.keyring.open(&key_id, &aad, &script_ciphertext)?;
    let decoded = compressed.clone();
    let script = tokio::task::spawn_blocking(move || {
        let json = decompress(&decoded)?;
        RaceScript::from_json_bytes(&json).map_err(|err| err.to_string())
    })
    .await
    .context("parse task")??;
    Ok(Loaded {
        script,
        compressed,
        key_id,
        seed_ciphertext,
    })
}

async fn race_header(ctx: &Ctx, race_id: i64) -> Res<Option<(String, String)>> {
    let conn = ctx.db.acquire().await?;
    let row = conn
        .query_opt(
            "SELECT status, race_class FROM racing.races WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("load race status")?;
    Ok(row.map(|row| (row.get(0), row.get(1))))
}

async fn current_status(ctx: &Ctx, race_id: i64) -> Res<Option<(String, Option<SystemTime>)>> {
    let conn = ctx.db.acquire().await?;
    let row = conn
        .query_opt(
            "SELECT status, started_at FROM racing.races WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("load race status")?;
    Ok(row.map(|row| (row.get(0), row.get(1))))
}

async fn last_published_tick(ctx: &Ctx, race_id: i64) -> Option<u32> {
    let mut redis = ctx.redis.clone();
    let text: Option<String> = redis.get(state_key(race_id)).await.ok().flatten();
    let value: serde_json::Value = serde_json::from_str(&text?).ok()?;
    value["tick"]
        .as_u64()
        .and_then(|tick| u32::try_from(tick).ok())
}

async fn write_state(
    ctx: &Ctx,
    race_id: i64,
    status: &str,
    tick: &ScriptTick,
    tick_ms: u32,
    start_at: &str,
) {
    let mut redis = ctx.redis.clone();
    let body = state_json(race_id, status, tick, tick_ms, start_at);
    let result: redis::RedisResult<()> = redis
        .set_ex(state_key(race_id), body, STATE_TTL_SECONDS)
        .await;
    if let Err(err) = result {
        tracing::warn!(raceId = %race_id, "race {race_id}: redis state write failed: {err}");
    }
}

async fn publish_lap_events(ctx: &Ctx, race_id: i64, tick: &ScriptTick) -> Res<()> {
    for event in tick
        .events
        .iter()
        .filter(|event| event.kind == EventKind::Lap)
    {
        let payload = Payload::LapCompleted(LapCompleted {
            race_id,
            tick: tick.tick,
            lap: event.lap.unwrap_or(tick.lap),
            leader_entrant_id: event.id.clone().unwrap_or_default(),
            standings: standings(tick),
        });
        ctx.producer
            .publish_payload(RACE_TICKS, &race_id.to_string(), payload)
            .await?;
    }
    Ok(())
}

async fn publish_tick(ctx: &Ctx, clock: &Clock, tick: &ScriptTick) -> Res<()> {
    let race_id = clock.race_id;
    let message = Payload::RaceTick(tick_message(race_id, tick));
    match ctx
        .producer
        .publish_payload(RACE_TICKS, &race_id.to_string(), message)
        .await
    {
        Ok(()) => metrics::tick_drift(
            &clock.race_class,
            clock.tick_time(tick.tick),
            SystemTime::now(),
        ),
        Err(err) => {
            tracing::warn!(raceId = %race_id, tick = tick.tick, "race {race_id}: tick {} not published: {err}", tick.tick);
        }
    }
    publish_lap_events(ctx, race_id, tick).await?;
    write_state(ctx, race_id, "LIVE", tick, clock.tick_ms, &clock.start_text).await;
    Ok(())
}

async fn start_race(ctx: &Ctx, clock: &Clock, laps: u32) -> Res<Start> {
    let race_id = clock.race_id;
    let started = {
        let conn = ctx.db.acquire().await?;
        conn.query_opt(
            "UPDATE racing.races SET status = 'LIVE', started_at = now()
             WHERE race_id = $1 AND status IN ('OPEN', 'LOCKED') RETURNING started_at",
            &[&race_id],
        )
        .await
        .context("set LIVE")?
    };
    match started {
        Some(row) => {
            let started_at: SystemTime = row.get(0);
            let payload = Payload::RaceStarted(RaceStarted {
                race_id,
                started_at: format_rfc3339(started_at),
            });
            ctx.producer
                .publish_payload(RACE_LIFECYCLE, &race_id.to_string(), payload)
                .await?;
            metrics::start_delay(&clock.race_class, clock.start_at, SystemTime::now());
            tracing::info!(raceId = %race_id, laps, "{}", live_message(race_id, laps));
            Ok(Start::Live)
        }
        None => match current_status(ctx, race_id)
            .await?
            .map(|(status, _)| status)
            .as_deref()
        {
            Some("LIVE") => Ok(Start::AlreadyLive),
            other => {
                tracing::info!(raceId = %race_id, "race {race_id} not started (status {other:?})");
                Ok(Start::Skipped)
            }
        },
    }
}

async fn republish_started(ctx: &Ctx, clock: &Clock) -> Res<()> {
    let race_id = clock.race_id;
    let started_at = current_status(ctx, race_id)
        .await?
        .and_then(|(_, started_at)| started_at)
        .unwrap_or(clock.start_at);
    let payload = Payload::RaceStarted(RaceStarted {
        race_id,
        started_at: format_rfc3339(started_at),
    });
    ctx.producer
        .publish_payload(RACE_LIFECYCLE, &race_id.to_string(), payload)
        .await?;
    tracing::info!(raceId = %race_id, "race {race_id}: re-published RaceStarted");
    Ok(())
}

pub async fn run_race(
    ctx: Arc<Ctx>,
    race_id: i64,
    start_at: SystemTime,
    cancelled: Arc<AtomicBool>,
) -> Res<()> {
    let (initial_status, race_class) = race_header(&ctx, race_id)
        .await?
        .context("RACE_NOT_FOUND")?;
    let loaded = load_script(&ctx, race_id).await?;
    let script = &loaded.script;
    let tick_ms = script.tick_ms.max(1);
    let finish_tick = script.result.finish_tick;
    let clock = Clock {
        race_id,
        race_class,
        start_at,
        start_text: format_rfc3339(start_at),
        tick_ms,
    };
    let mut resuming = initial_status == "LIVE";
    if !resuming {
        sleep_until(start_at).await;
        if cancelled.load(Ordering::Relaxed) {
            return Ok(());
        }
        let span = root_span("broadcaster.start_race", "race-start", race_id);
        span.record("race_class", clock.race_class.as_str());
        match traced(&span, start_race(&ctx, &clock, script.track.laps)).await? {
            Start::Live => {}
            Start::AlreadyLive => resuming = true,
            Start::Skipped => return Ok(()),
        }
    }
    let elapsed_ms = (unix_millis(SystemTime::now()) - unix_millis(start_at)).max(0);
    let elapsed_tick = elapsed_ms / i64::from(tick_ms);
    let wall_tick = u32::try_from(elapsed_tick)
        .unwrap_or(u32::MAX)
        .min(finish_tick);
    let mut next_tick = 0;
    if resuming {
        let last = last_published_tick(&ctx, race_id).await;
        if last.is_none() {
            let span = root_span("broadcaster.republish_started", "race-start", race_id);
            span.record("race_class", clock.race_class.as_str());
            traced(&span, republish_started(&ctx, &clock)).await?;
        }
        let gap_from = last.map_or(0, |tick| tick + 1);
        for tick in script
            .ticks
            .iter()
            .filter(|tick| tick.tick >= gap_from && tick.tick < wall_tick)
        {
            publish_lap_events(&ctx, race_id, tick).await?;
        }
        tracing::info!(raceId = %race_id, "race {race_id} resumed at tick {elapsed_tick} (last published {last:?})");
        next_tick = wall_tick;
    } else if wall_tick > 10 {
        for tick in script.ticks.iter().filter(|tick| tick.tick < wall_tick) {
            publish_lap_events(&ctx, race_id, tick).await?;
        }
        next_tick = wall_tick;
    }
    for tick in script.ticks.iter().filter(|tick| tick.tick >= next_tick) {
        sleep_until(clock.tick_time(tick.tick)).await;
        if cancelled.load(Ordering::Relaxed) {
            write_state(&ctx, race_id, "CANCELLED", tick, tick_ms, &clock.start_text).await;
            tracing::info!(raceId = %race_id, "race {race_id} cancelled at tick {}", tick.tick);
            return Ok(());
        }
        publish_tick(&ctx, &clock, tick).await?;
    }
    let span = root_span("broadcaster.reveal", "settlement", race_id);
    span.record("race_class", clock.race_class.as_str());
    traced(&span, finish(&ctx, race_id, &loaded, &clock.start_text)).await
}

async fn write_results(
    transaction: &tokio_postgres::Transaction<'_>,
    race_id: i64,
    result: &ScriptResult,
) -> Res<()> {
    for entrant in &result.entrants {
        let finish_time = entrant
            .finish_time_ms
            .map(i32::try_from)
            .transpose()
            .context("finish time")?;
        let official_position =
            i32::try_from(entrant.official_position).context("official position")?;
        let as_run_position = i32::try_from(entrant.as_run_position).context("as-run position")?;
        transaction
            .execute(
                "UPDATE racing.race_entrants
                    SET official_position = $3, as_run_position = $4, result_status = $5,
                        finish_time_ms = $6, distance_covered = $7::float8
                  WHERE race_id = $1 AND entrant_id = $2",
                &[
                    &race_id,
                    &entrant_number(&entrant.id),
                    &official_position,
                    &as_run_position,
                    &entrant.result_status.key(),
                    &finish_time,
                    &entrant.distance_covered.0,
                ],
            )
            .await
            .context("update entrant result")?;
    }
    transaction
        .execute(
            "DELETE FROM racing.race_lap_leaders WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("clear lap leaders")?;
    for leader in &result.lap_leaders {
        let lap = i32::try_from(leader.lap).context("lap")?;
        let tick = i32::try_from(leader.tick).context("lap leader tick")?;
        transaction
            .execute(
                "INSERT INTO racing.race_lap_leaders (race_id, lap, entrant_id, tick) VALUES ($1, $2, $3, $4)",
                &[&race_id, &lap, &entrant_number(&leader.entrant_id), &tick],
            )
            .await
            .context("insert lap leader")?;
    }
    transaction
        .execute(
            "DELETE FROM racing.race_incidents WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("clear incidents")?;
    for incident in &result.incidents {
        let entrant = incident.entrant_id.as_deref().map(entrant_number);
        let seq = i32::try_from(incident.seq).context("incident seq")?;
        let tick = i32::try_from(incident.tick).context("incident tick")?;
        transaction
            .execute(
                "INSERT INTO racing.race_incidents (race_id, seq, tick, type, entrant_id, data) VALUES ($1, $2, $3, $4, $5, $6::jsonb)",
                &[&race_id, &seq, &tick, &incident.kind.key(), &entrant, &incident.data],
            )
            .await
            .context("insert incident")?;
    }
    Ok(())
}

async fn finish(ctx: &Ctx, race_id: i64, loaded: &Loaded, start_text: &str) -> Res<()> {
    let script = &loaded.script;
    let result = &script.result;
    let seed = ctx.keyring.open(
        &loaded.key_id,
        &race_id.to_string(),
        &loaded.seed_ciphertext,
    )?;
    let finish_tick = i32::try_from(result.finish_tick).context("finish tick")?;
    let retention_hours = i32::try_from(ctx.retention_hours).context("retention hours")?;
    let mut conn = ctx.db.acquire().await?;
    let transaction = conn.transaction().await.context("begin reveal")?;
    let finished = transaction
        .query_opt(
            "UPDATE racing.races
                SET status = 'FINISHED', finish_tick = $2, finished_at = now(), seed = $3,
                    replay_expires_at = now() + make_interval(hours => $4)
              WHERE race_id = $1 AND status = 'LIVE'
          RETURNING finished_at, replay_expires_at",
            &[&race_id, &finish_tick, &seed, &retention_hours],
        )
        .await
        .context("set FINISHED")?;
    let Some(row) = finished else {
        drop(transaction);
        tracing::warn!(raceId = %race_id, "race {race_id} was no longer LIVE at its final tick; nothing revealed");
        return Ok(());
    };
    let finished_at: SystemTime = row.get(0);
    let expires_at: SystemTime = row.get(1);
    transaction
        .execute(
            "UPDATE racing.race_entrants SET official_position = NULL WHERE race_id = $1",
            &[&race_id],
        )
        .await
        .context("clear positions")?;
    write_results(&transaction, race_id, result).await?;
    transaction
        .execute(
            "INSERT INTO racing.race_replays (race_id, script, expires_at) VALUES ($1, $2, $3)
             ON CONFLICT (race_id) DO UPDATE SET script = EXCLUDED.script, expires_at = EXCLUDED.expires_at",
            &[&race_id, &loaded.compressed, &expires_at],
        )
        .await
        .context("insert replay")?;
    transaction
        .execute(
            "UPDATE sealed.race_scripts SET revealed_at = now(), expires_at = $2 WHERE race_id = $1",
            &[&race_id, &expires_at],
        )
        .await
        .context("mark revealed")?;
    transaction.commit().await.context("commit reveal")?;
    drop(conn);
    let finished_text = format_rfc3339(finished_at);
    let message = finished_message(race_id, script, &hex::encode(&seed), &finished_text);
    ctx.producer
        .publish_payload(
            RACE_LIFECYCLE,
            &race_id.to_string(),
            Payload::RaceFinished(message),
        )
        .await?;
    if let Some(last) = script.ticks.last() {
        write_state(ctx, race_id, "FINISHED", last, script.tick_ms, start_text).await;
    }
    let winner = result.order.first().cloned().unwrap_or_default();
    tracing::info!(raceId = %race_id, winner = %winner, "race {race_id} FINISHED: winner {winner} order {:?}", result.order);
    Ok(())
}

pub async fn republish_finished(ctx: &Ctx, race_id: i64) -> Res<()> {
    let span = root_span("broadcaster.republish_finished", "settlement", race_id);
    traced(&span, republish_finished_in_span(ctx, race_id)).await
}

async fn republish_finished_in_span(ctx: &Ctx, race_id: i64) -> Res<()> {
    let row = {
        let conn = ctx.db.acquire().await?;
        conn.query_opt(
            "SELECT r.seed, r.finished_at, r.start_at, p.script, r.race_class FROM racing.races r
               JOIN racing.race_replays p USING (race_id)
              WHERE r.race_id = $1 AND r.status IN ('FINISHED', 'SETTLED')",
            &[&race_id],
        )
        .await
        .context("load finished race")?
        .context("REPLAY_NOT_FOUND")?
    };
    let seed: Vec<u8> = row.get(0);
    let finished_at: SystemTime = row.get(1);
    let start_at: SystemTime = row.get(2);
    let compressed: Vec<u8> = row.get(3);
    let race_class: String = row.get(4);
    tracing::Span::current().record("race_class", race_class.as_str());
    let script =
        RaceScript::from_json_bytes(&decompress(&compressed)?).map_err(|err| err.to_string())?;
    let message = finished_message(
        race_id,
        &script,
        &hex::encode(&seed),
        &format_rfc3339(finished_at),
    );
    ctx.producer
        .publish_payload(
            RACE_LIFECYCLE,
            &race_id.to_string(),
            Payload::RaceFinished(message),
        )
        .await?;
    if let Some(last) = script.ticks.last() {
        write_state(
            ctx,
            race_id,
            "FINISHED",
            last,
            script.tick_ms,
            &format_rfc3339(start_at),
        )
        .await;
    }
    tracing::info!(raceId = %race_id, "race {race_id}: re-published RaceFinished");
    Ok(())
}

pub async fn state_status(ctx: &Ctx, race_id: i64) -> Option<String> {
    let mut redis = ctx.redis.clone();
    let text: Option<String> = redis.get(state_key(race_id)).await.ok().flatten();
    let value: serde_json::Value = serde_json::from_str(&text?).ok()?;
    value["status"].as_str().map(str::to_string)
}

fn live_message(race_id: i64, laps: u32) -> String {
    format!("race {race_id} LIVE ({laps} laps)")
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;

    use ars_prop::{Config, check, ensure};

    use super::live_message;

    fn numbers(text: &str) -> BTreeSet<String> {
        text.split(|c: char| !c.is_ascii_alphanumeric())
            .filter(|token| !token.is_empty() && token.bytes().all(|byte| byte.is_ascii_digit()))
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn going_live_logs_only_public_facts_2ac50d8() {
        check(
            "the LIVE log line never carries the tick count",
            Config::cases(2000),
            |source| {
                (
                    source.i64_in(1, i64::MAX),
                    source.u32_in(1, 40),
                    source.u32_in(1, 20_000),
                )
            },
            |&(race_id, laps, finish_tick)| {
                let message = live_message(race_id, laps);
                let public = numbers(&format!("{race_id} {laps}"));
                let logged = numbers(&message);
                ensure(logged.is_subset(&public), || {
                    format!("'{message}' logs numbers that are not public")
                })?;
                let secret = finish_tick.to_string();
                ensure(
                    !logged.contains(&secret) || public.contains(&secret),
                    || format!("'{message}' reveals the {finish_tick}-tick race length"),
                )?;
                ensure(!message.contains("ticks"), || {
                    format!("'{message}' mentions ticks")
                })
            },
        );
    }
}
