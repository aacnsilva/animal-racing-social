use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tokio::sync::{MappedMutexGuard, Mutex, MutexGuard};
use tokio_postgres::{Client, NoTls};

use crate::{Context, Res};

pub struct Db {
    url: String,
    slots: Vec<Mutex<Option<Client>>>,
    next: AtomicUsize,
}

impl std::fmt::Debug for Db {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("Db")
            .field("slots", &self.slots.len())
            .field("next", &self.next)
            .finish_non_exhaustive()
    }
}

pub async fn connect(url: &str) -> Res<Client> {
    let (client, connection) = tokio_postgres::connect(url, NoTls)
        .await
        .context("postgres connect")?;
    tokio::spawn(async move {
        if let Err(err) = connection.await {
            tracing::warn!("postgres connection closed: {err}");
        }
    });
    Ok(client)
}

impl Db {
    pub fn new(url: &str, size: usize) -> Db {
        Db {
            url: url.to_string(),
            slots: (0..size.max(1)).map(|_| Mutex::new(None)).collect(),
            next: AtomicUsize::new(0),
        }
    }

    pub async fn acquire(&self) -> Res<MappedMutexGuard<'_, Client>> {
        let free = self.slots.iter().find_map(|slot| slot.try_lock().ok());
        let mut guard = if let Some(guard) = free {
            guard
        } else {
            let index = self.next.fetch_add(1, Ordering::Relaxed) % self.slots.len();
            self.slots[index].lock().await
        };
        if guard.as_ref().is_none_or(Client::is_closed) {
            *guard = Some(connect(&self.url).await?);
        }
        Ok(MutexGuard::map(guard, |slot| {
            slot.as_mut().expect("connected client")
        }))
    }

    pub async fn wait_ready(&self) {
        loop {
            let ready: Res<()> = async {
                let conn = self.acquire().await?;
                conn.simple_query("SELECT 1")
                    .await
                    .map_err(|err| err.to_string())?;
                Ok(())
            }
            .await;
            let Err(err) = ready else { return };
            tracing::warn!("database not ready: {err}");
            tokio::time::sleep(Duration::from_secs(2)).await;
        }
    }
}
