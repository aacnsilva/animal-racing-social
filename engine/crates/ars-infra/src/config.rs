use crate::Res;

fn var(name: &str) -> Option<String> {
    std::env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
}

pub fn string(name: &str, default: &str) -> String {
    var(name).unwrap_or_else(|| default.to_string())
}

pub fn required(name: &str) -> Res<String> {
    var(name).ok_or_else(|| format!("environment variable {name} is required"))
}

pub fn number<T: std::str::FromStr>(name: &str, default: T) -> T {
    var(name)
        .and_then(|value| value.parse().ok())
        .unwrap_or(default)
}

pub fn database_url() -> String {
    string(
        "DATABASE_URL",
        "postgres://postgres:postgres@localhost:5432/ars",
    )
}

pub fn kafka_brokers() -> String {
    string("KAFKA_BROKERS", "kafka:9092")
}
