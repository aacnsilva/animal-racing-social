use std::time::Duration;

use redis::aio::ConnectionManager;

use crate::{Context, Res, config};

async fn try_connect(url: &str) -> Res<ConnectionManager> {
    let client = redis::Client::open(url).context("redis url")?;
    client
        .get_connection_manager()
        .await
        .context("redis connect")
}

pub async fn connect() -> ConnectionManager {
    let url = config::string("REDIS_URL", "redis://localhost:6379");
    loop {
        match try_connect(&url).await {
            Ok(connection) => return connection,
            Err(err) => tracing::warn!("{err}"),
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}
