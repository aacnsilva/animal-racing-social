use ars_infra::db::Db;
use ars_infra::{Context, Res};
use race_engine_core::{ENGINE_VERSION, LoadedParams, core_version, default_params};

#[derive(Debug, PartialEq, Eq)]
struct Registered {
    replayable: bool,
    drifted_from: Option<String>,
}

fn assess_registered(
    version: &str,
    stored: &serde_json::Value,
    embedded_hash: &str,
) -> Result<Registered, String> {
    let loaded = LoadedParams::from_value(stored);
    if version == ENGINE_VERSION
        && let Err(err) = &loaded
    {
        return Err(format!(
            "engine version {version} is registered with params this binary cannot load ({err}); \
             a simulation change needs a new ENGINE_VERSION, never a reused one"
        ));
    }
    let drifted_from = match &loaded {
        Ok(loaded) if version == ENGINE_VERSION && loaded.hash != embedded_hash => {
            Some(loaded.hash.clone())
        }
        _ => None,
    };
    Ok(Registered {
        replayable: core_version(version) == ENGINE_VERSION && loaded.is_ok(),
        drifted_from,
    })
}

pub async fn register_engine_version(db: &Db) -> Res<()> {
    let params = default_params().map_err(|err| format!("embedded params invalid: {err}"))?;
    if params.version() != ENGINE_VERSION {
        return Err(format!(
            "embedded params version {} != engine {}",
            params.version(),
            ENGINE_VERSION
        ));
    }
    let hash = hex::decode(&params.hash).context("params hash")?;
    let value = params.value();
    let conn = db.acquire().await?;
    let retired = conn
        .execute(
            "UPDATE racing.engine_versions SET is_active = false
             WHERE is_active AND split_part(engine_version, '+', 1) <> $1",
            &[&ENGINE_VERSION],
        )
        .await
        .context("retire unsupported active engine version")?;
    if retired > 0 {
        tracing::info!(
            engineVersion = ENGINE_VERSION,
            "active engine version is not supported by this binary; switching to {ENGINE_VERSION}"
        );
    }
    let insert = "INSERT INTO racing.engine_versions (engine_version, params, params_hash, is_active, replayable)
                  SELECT $1, $2::jsonb, $3, NOT EXISTS (SELECT 1 FROM racing.engine_versions WHERE is_active) AND $4, true
                  ON CONFLICT (engine_version) DO NOTHING";
    let inserted = match conn
        .execute(insert, &[&ENGINE_VERSION, &value, &hash, &true])
        .await
    {
        Ok(count) => count,
        Err(_) => conn
            .execute(insert, &[&ENGINE_VERSION, &value, &hash, &false])
            .await
            .context("register engine version")?,
    };
    if retired > 0 && inserted == 0 {
        conn.execute(
            "UPDATE racing.engine_versions SET is_active = true
             WHERE engine_version = $1
               AND NOT EXISTS (SELECT 1 FROM racing.engine_versions WHERE is_active)",
            &[&ENGINE_VERSION],
        )
        .await
        .context("activate engine version")?;
    }
    if inserted > 0 {
        tracing::info!(engineVersion = ENGINE_VERSION, paramsHash = %params.hash, "registered engine version {ENGINE_VERSION} paramsHash {}", params.hash);
    }
    let rows = conn
        .query(
            "SELECT engine_version, params, params_hash, replayable FROM racing.engine_versions",
            &[],
        )
        .await
        .context("list engine versions")?;
    for row in rows {
        let version: String = row.get(0);
        let stored: serde_json::Value = row.get(1);
        let stored_hash: Vec<u8> = row.get(2);
        let replayable_now: bool = row.get(3);
        let registered = assess_registered(&version, &stored, &params.hash)?;
        if let Some(stored_params_hash) = &registered.drifted_from {
            tracing::warn!(
                engineVersion = %version,
                "engine version {version} in the database has params {stored_params_hash} but the binary embeds {}; the database copy is used",
                params.hash
            );
        }
        if version == ENGINE_VERSION && hex::encode(&stored_hash) != params.hash && inserted > 0 {
            tracing::warn!(engineVersion = %version, "engine version {version} stored params_hash differs from canonical hash");
        }
        let replayable = registered.replayable;
        if replayable != replayable_now {
            conn.execute(
                "UPDATE racing.engine_versions SET replayable = $2 WHERE engine_version = $1",
                &[&version, &replayable],
            )
            .await
            .context("update replayable")?;
            tracing::info!(engineVersion = %version, replayable, "engine version {version} replayable={replayable}");
        }
    }
    Ok(())
}

pub async fn supported_versions(db: &Db) -> Res<Vec<(String, String)>> {
    let conn = db.acquire().await?;
    let rows = conn
        .query("SELECT engine_version, params FROM racing.engine_versions ORDER BY created_at, engine_version", &[])
        .await
        .context("list engine versions")?;
    let mut versions = Vec::new();
    for row in rows {
        let version: String = row.get(0);
        if core_version(&version) != ENGINE_VERSION {
            continue;
        }
        let value: serde_json::Value = row.get(1);
        if let Ok(loaded) = LoadedParams::from_value(&value) {
            versions.push((version, loaded.hash));
        }
    }
    Ok(versions)
}

#[cfg(test)]
mod tests {
    use ars_prop::{Config, Source, check, ensure};
    use race_engine_core::{DEFAULT_PARAMS_JSON, ENGINE_VERSION, LoadedParams, default_params};
    use serde_json::Value;

    use super::assess_registered;

    fn mutate(source: &mut Source, value: &mut Value, depth: u32) {
        match value {
            Value::Object(map) if !map.is_empty() => {
                let keys: Vec<String> = map.keys().cloned().collect();
                let key = source.pick(&keys).clone();
                match source.u8_in(0, 3) {
                    0 => {
                        map.remove(&key);
                    }
                    1 if depth < 6 => {
                        if let Some(child) = map.get_mut(&key) {
                            mutate(source, child, depth + 1);
                        }
                    }
                    2 => {
                        map.insert(key, Value::String("not a number".into()));
                    }
                    _ => {
                        map.insert(key, Value::from(source.i64_in(-5, 5)));
                    }
                }
            }
            Value::Array(items) if !items.is_empty() => {
                let index = source.usize_in(0, items.len() - 1);
                if source.bool() {
                    items.remove(index);
                } else if depth < 6 {
                    mutate(source, &mut items[index], depth + 1);
                }
            }
            Value::Number(_) => *value = Value::from(-source.f64_in(0.0, 1e6)),
            _ => *value = Value::Null,
        }
    }

    fn version(source: &mut Source) -> String {
        match source.u8_in(0, 3) {
            0 => ENGINE_VERSION.to_owned(),
            1 => format!("{ENGINE_VERSION}+build{}", source.u32_in(0, 99)),
            _ => format!(
                "{}.{}.{}",
                source.u32_in(0, 3),
                source.u32_in(0, 9),
                source.u32_in(0, 9)
            ),
        }
    }

    #[test]
    fn a_reused_engine_version_fails_fast_bf06b1f() {
        let embedded = default_params().expect("embedded params").hash;
        check(
            "unloadable params under the running version stop the engine",
            Config::cases(400),
            |source| {
                let mut stored: Value =
                    serde_json::from_str(DEFAULT_PARAMS_JSON).expect("params json");
                for _ in 0..source.usize_in(0, 3) {
                    mutate(source, &mut stored, 0);
                }
                (version(source), stored)
            },
            |(version, stored)| {
                let loads = LoadedParams::from_value(stored).is_ok();
                let assessed = assess_registered(version, stored, &embedded);
                if version == ENGINE_VERSION && !loads {
                    return ensure(assessed.is_err(), || {
                        format!("{version} registered with unloadable params but startup went on")
                    });
                }
                let registered = assessed.map_err(|err| format!("unexpected refusal: {err}"))?;
                let core = version.split('+').next().unwrap_or(version);
                ensure(
                    registered.replayable == (core == ENGINE_VERSION && loads),
                    || {
                        format!(
                            "{version} replayable={} loads={loads}",
                            registered.replayable
                        )
                    },
                )?;
                ensure(
                    registered.drifted_from.is_none() || version == ENGINE_VERSION,
                    || format!("{version} reported drift"),
                )
            },
        );
    }
}
