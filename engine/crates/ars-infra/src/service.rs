use std::future::Future;

use crate::{Res, telemetry};

#[expect(
    clippy::print_stdout,
    clippy::print_stderr,
    reason = "CLI usage, version and fatal argument errors go to the terminal before telemetry starts"
)]
pub fn main<F: Future<Output = Res<()>>>(name: &str, usage: &str, run: impl FnOnce() -> F) {
    match std::env::args().nth(1).as_deref() {
        Some("--help" | "-h" | "help") => println!("{usage}"),
        Some("--version" | "-V") => println!("{name} {}", race_engine_core::ENGINE_VERSION),
        Some(other) => {
            eprintln!("unknown argument {other}\n\n{usage}");
            std::process::exit(2);
        }
        None => tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime")
            .block_on(async {
                telemetry::init(name);
                telemetry::exit_on_signal();
                if let Err(err) = run().await {
                    tracing::error!("{err}");
                    telemetry::exit(1).await;
                }
            }),
    }
}
