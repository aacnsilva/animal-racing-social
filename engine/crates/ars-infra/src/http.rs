use std::fmt::Display;
use std::time::Instant;

use axum::Json;
use axum::Router;
use axum::extract::{MatchedPath, Request};
use axum::http::StatusCode;
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use opentelemetry::propagation::TextMapPropagator;
use opentelemetry_http::HeaderExtractor;
use opentelemetry_sdk::propagation::TraceContextPropagator;
use tracing::Instrument;
use tracing::field::Empty;
use tracing_opentelemetry::OpenTelemetrySpanExt;

use crate::Context;

pub fn spawn(port: u16, router: Router) {
    tokio::spawn(async move {
        let served = async {
            let listener = tokio::net::TcpListener::bind(("0.0.0.0", port))
                .await
                .context("bind http port")?;
            tracing::info!(port, "http listening on :{port}");
            let router = router.route_layer(axum::middleware::from_fn(trace_internal));
            axum::serve(listener, router).await.context("http server")
        };
        if let Err(err) = served.await {
            tracing::error!("{err}");
            crate::telemetry::exit(1).await;
        }
    });
}

async fn trace_internal(request: Request, next: Next) -> Response {
    let route = request
        .extensions()
        .get::<MatchedPath>()
        .map(|path| path.as_str().to_string());
    let Some(route) = route.filter(|route| route.starts_with("/internal/")) else {
        return next.run(request).await;
    };
    let method = request.method().as_str().to_string();
    let span = tracing::info_span!(
        parent: None,
        "http.server",
        "otel.name" = %format!("{method} {route}"),
        "otel.kind" = "server",
        "otel.status_code" = Empty,
        "http.request.method" = method.as_str(),
        "http.route" = route.as_str(),
        "http.response.status_code" = Empty,
        "ars.flow" = Empty,
        "race_class" = Empty,
    );
    let parent = TraceContextPropagator::new().extract(&HeaderExtractor(request.headers()));
    let _ = span.set_parent(parent);
    let started = Instant::now();
    let response = next.run(request).instrument(span.clone()).await;
    let status = response.status().as_u16();
    span.record("http.response.status_code", i64::from(status));
    if status >= 500 {
        span.record("otel.status_code", "error");
    }
    crate::telemetry::metrics::record_http(&route, &method, status, started.elapsed());
    response
}

#[derive(Debug)]
pub struct ApiError {
    status: StatusCode,
    code: &'static str,
    message: String,
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        let body = serde_json::json!({ "code": self.code, "message": self.message });
        (self.status, Json(body)).into_response()
    }
}

pub type Reply = Result<Response, ApiError>;

pub fn error(status: StatusCode, code: &'static str, message: impl Display) -> ApiError {
    ApiError {
        status,
        code,
        message: message.to_string(),
    }
}

pub fn bad_request(message: impl Display) -> ApiError {
    error(StatusCode::BAD_REQUEST, "VALIDATION_FAILED", message)
}

pub fn internal(message: impl Display) -> ApiError {
    error(StatusCode::INTERNAL_SERVER_ERROR, "INTERNAL", message)
}

pub fn classify(message: String) -> ApiError {
    if message.contains("NOT_FOUND") {
        error(StatusCode::NOT_FOUND, "NOT_FOUND", message)
    } else if ["invalid", "UNSUPPORTED", "unknown"]
        .iter()
        .any(|word| message.contains(word))
    {
        bad_request(message)
    } else {
        internal(message)
    }
}
