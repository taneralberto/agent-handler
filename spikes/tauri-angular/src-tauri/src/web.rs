//! Web (Axum + SSE) server for the same command surface the
//! Tauri desktop exposes. Only compiled with `--features web`.
//!
//! ## Security contract
//!
//! * **Loopback only.** `serve` binds `127.0.0.1` — never
//!   `0.0.0.0` — so the surface is not reachable off-host.
//! * **Same-origin only.** `validate_request` requires `Host`
//!   to be exactly `localhost:<port>` or `127.0.0.1:<port>`
//!   for the listener's effective port. `Origin`, when present,
//!   must be exactly `http://<Host>`. `Sec-Fetch-Site` must be
//!   absent or `same-origin`; `none` is allowed only for static
//!   document GET/HEAD navigation (never API or `/events`).
//!   POST requires `Content-Type: application/json`, and
//!   `OPTIONS` preflights are rejected outright — no CORS headers
//!   are ever emitted.
//! * **No framing.** Every response carries
//!   `X-Frame-Options: DENY` and a restrictive `Content-Security-Policy`
//!   (`default-src 'self'`), so the page cannot be framed or
//!   injected by another origin.
//! * **Same-origin static serving.** The Angular `dist` is
//!   served from the same loopback origin, so no CORS is needed
//!   for the app itself.
//!
//! ## Wire contract
//!
//! The 14 Tauri commands are exposed as `POST /api/<command>`
//! with the same JS argument names the frontend passes to
//! `invoke` (`checkoutPath`, `jobId`, `name`, `context`,
//! `agent`, `request`), parsed as a JSON object body.
//! Success returns the same JSON value the command returns;
//! `Result<T, String>` errors return HTTP 400 with
//! `{ "error": <message> }`, and `OperationError` errors
//! return HTTP 409 with the serialized `OperationError`
//! (same `kind` tag as the Tauri rejection). Read-only
//! commands that never error on the desktop (`settings_status`,
//! `list_agents`) keep their in-band `error` field.
//!
//! Job progress streams as SSE on `GET /events`, emitting the
//! same `CurrentView` JSON the `agenthd-operation` Tauri event
//! carries, with an `id:` line equal to the view's `seq`.
//! On connect the server replays the registry's current view
//! first, so a reconnecting client re-syncs from the snapshot
//! rather than waiting for the next tick. The `EmitFnArc`
//! broadcast sink fans each view out to every open stream;
//! `op_current` / `op_status` / `op_cancel` keep working as
//! plain POSTs exactly as on the desktop.

use crate::jobs::{
    cancel_operation, current_operation, guarded_short, operation_status,
    permission_keys, start_operation, tool_catalog_status, EmitFnArc,
    OperationError, OperationRegistry, OperationRequest, ToolStatusList,
};
use crate::{
    compose_agents_list, compose_apply_checkout, compose_delete_agent_edit, compose_load_agent_for_edit,
    compose_load_new_agent_for_edit, compose_operation_plan, compose_save_agent_edit,
    compose_settings_status, require_plan_request, AgentEditContext, AgentEditDto,
    AgentEditLoadResponse, AgentsList, SettingsResponse,
};
use agenthd::store::Paths;
use axum::{
    extract::{Request, State},
    http::{header, HeaderName, HeaderValue, Method, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Router,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::broadcast;

const INSTANCE_HEADER: &str = "x-agenthd-instance";
const INSTANCE_EVENT: &str = "agenthd-instance";

#[derive(Clone)]
struct WebState {
    registry: Arc<OperationRegistry>,
    emit: EmitFnArc,
    dist: PathBuf,
    tx: broadcast::Sender<crate::jobs::CurrentView>,
    port: u16,
    instance: String,
}

fn new_instance_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    format!("{}-{:x}", std::process::id(), nanos)
}

/// Broadcast sink: every view the registry publishes is fanned
/// out to all open SSE streams. `EmitFnArc` takes `&CurrentView`
/// and returns `bool`; a broadcast with no receivers is not an
/// error (the view is still the registry's snapshot), so this
/// always returns `true` like `noop_emit_fn`.
fn broadcast_emit(tx: &broadcast::Sender<crate::jobs::CurrentView>) -> EmitFnArc {
    let tx = tx.clone();
    Arc::new(move |view: &crate::jobs::CurrentView| {
        let _ = tx.send(view.clone());
        true
    })
}

// ---------------------------------------------------------------------------
// Security
// ---------------------------------------------------------------------------

/// Host must be exactly `localhost:<port>` or `127.0.0.1:<port>`
/// for the listener's effective port. Everything else (missing,
/// malformed, IPv6, another port) is rejected.
fn host_matches_listener(host: &str, port: u16) -> bool {
    let Some((name, port_str)) = host.rsplit_once(':') else {
        return false;
    };
    if name != "localhost" && name != "127.0.0.1" {
        return false;
    }
    port_str == port.to_string()
}

fn is_api_or_events(path: &str) -> bool {
    path == "/api"
        || path.starts_with("/api/")
        || path == "/events"
        || path.starts_with("/events/")
}

fn is_static_document_request(method: &Method, path: &str) -> bool {
    (method == Method::GET || method == Method::HEAD) && !is_api_or_events(path)
}

fn is_json_content_type(req: &Request) -> bool {
    let mut values = req.headers().get_all(header::CONTENT_TYPE).iter();
    let Some(value) = values.next() else {
        return false;
    };
    if values.next().is_some() {
        return false;
    }
    let Ok(value) = value.to_str() else {
        return false;
    };
    value
        .split(';')
        .next()
        .map(|media| media.trim().eq_ignore_ascii_case("application/json"))
        .unwrap_or(false)
}

/// Reject cross-site / non-loopback requests before routing.
/// Returns `Some(403)` for a forbidden request, `None` to proceed.
async fn validate_request(
    State(state): State<WebState>,
    req: Request,
    next: axum::middleware::Next,
) -> Response {
    let mut resp = if let Some(resp) = check_request(&req, state.port) {
        resp
    } else if let Some(resp) = check_expected_instance(&req, &state.instance) {
        resp
    } else {
        next.run(req).await
    };
    stamp_security_headers(&mut resp);
    stamp_instance_header(&mut resp, &state.instance);
    resp
}

fn check_expected_instance(req: &Request, instance: &str) -> Option<Response> {
    if req.method() != Method::POST || !req.uri().path().starts_with("/api/") {
        return None;
    }
    let mut values = req.headers().get_all(INSTANCE_HEADER).iter();
    let value = match values.next() {
        Some(value) => value,
        None => return None,
    };
    if values.next().is_some() {
        return Some(err_operation(OperationError::FailedPreconditions {
            message: "multiple agenthd-web instance headers".into(),
        }));
    }
    let expected = match value.to_str() {
        Ok(value) => value,
        Err(_) => {
            return Some(err_operation(OperationError::FailedPreconditions {
                message: "malformed agenthd-web instance header".into(),
            }))
        }
    };
    if expected == instance {
        return None;
    }
    Some(err_operation(OperationError::FailedPreconditions {
        message: "agenthd-web instance changed; reload the page".into(),
    }))
}

fn stamp_instance_header(resp: &mut Response, instance: &str) {
    if let Ok(value) = HeaderValue::from_str(instance) {
        resp.headers_mut()
            .insert(HeaderName::from_static(INSTANCE_HEADER), value);
    }
}

fn check_request(req: &Request, port: u16) -> Option<Response> {
    let mut hosts = req.headers().get_all(header::HOST).iter();
    let host = match (hosts.next(), hosts.next()) {
        (Some(value), None) => match value.to_str() {
            Ok(host) => host,
            Err(_) => return Some(forbidden("malformed host")),
        },
        _ => return Some(forbidden("forbidden host")),
    };
    if !host_matches_listener(host, port) {
        return Some(forbidden("forbidden host"));
    }
    let mut origins = req.headers().get_all(header::ORIGIN).iter();
    if let Some(value) = origins.next() {
        let Ok(origin) = value.to_str() else {
            return Some(forbidden("malformed origin"));
        };
        if origins.next().is_some() || origin != format!("http://{host}") {
            return Some(forbidden("forbidden origin"));
        }
    }
    // Cross-site fetch metadata: only same-origin (or absent for
    // non-browser clients) is allowed. `none` is the direct
    // document navigation signal and is never allowed for the API
    // or SSE. This blocks cross-site POSTs and SSE even when
    // Origin is stripped.
    let mut sites = req.headers().get_all("sec-fetch-site").iter();
    if let Some(value) = sites.next() {
        let Ok(site) = value.to_str() else {
            return Some(forbidden("malformed fetch metadata"));
        };
        let allowed = sites.next().is_none()
            && (site == "same-origin"
                || (site == "none"
                    && is_static_document_request(req.method(), req.uri().path())));
        if !allowed {
            return Some(forbidden("cross-site request"));
        }
    }
    if req.method() == Method::POST && !is_json_content_type(req) {
        return Some(forbidden("POST requires application/json"));
    }
    // No CORS: preflight is never answered, so a cross-origin
    // browser cannot learn the API shape.
    if req.method() == Method::OPTIONS {
        return Some(forbidden("preflight not allowed"));
    }
    None
}

fn forbidden(msg: &'static str) -> Response {
    let mut resp = (StatusCode::FORBIDDEN, msg).into_response();
    stamp_security_headers(&mut resp);
    resp
}

fn stamp_security_headers(resp: &mut Response) {
    let h = resp.headers_mut();
    h.insert(
        header::X_FRAME_OPTIONS,
        HeaderValue::from_static("DENY"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(
            "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; \
             img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; \
             base-uri 'self'; form-action 'self'",
        ),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    h.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("same-origin"),
    );
}

// ---------------------------------------------------------------------------
// JSON helpers
// ---------------------------------------------------------------------------

fn json_response<T: Serialize>(value: &T) -> Response {
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "application/json")
        .body(axum::body::Body::from(
            serde_json::to_string(value).unwrap_or_else(|_| "{}".into()),
        ))
        .unwrap();
    stamp_security_headers(&mut resp);
    resp
}

fn err_string(msg: String) -> Response {
    let mut resp = Response::builder()
        .status(StatusCode::BAD_REQUEST)
        .header(header::CONTENT_TYPE, "application/json")
        .body(axum::body::Body::from(
            serde_json::to_string(&json!({ "error": msg })).unwrap(),
        ))
        .unwrap();
    stamp_security_headers(&mut resp);
    resp
}

fn err_operation(err: OperationError) -> Response {
    let mut resp = Response::builder()
        .status(StatusCode::CONFLICT)
        .header(header::CONTENT_TYPE, "application/json")
        .body(axum::body::Body::from(
            serde_json::to_string(&err).unwrap_or_else(|_| "{}".into()),
        ))
        .unwrap();
    stamp_security_headers(&mut resp);
    resp
}

/// Read a JSON object body; empty body becomes `{}`. Non-object
/// or invalid JSON is a 400, matching a malformed `invoke` payload.
async fn json_body(req: Request) -> Result<HashMap<String, Value>, Response> {
    let bytes = match axum::body::to_bytes(req.into_body(), 4 * 1024 * 1024).await {
        Ok(b) if b.is_empty() => return Ok(HashMap::new()),
        Ok(b) => b,
        Err(_) => return Err(err_string("request body too large".into())),
    };
    match serde_json::from_slice::<Value>(&bytes) {
        Ok(Value::Object(map)) => Ok(map
            .into_iter()
            .map(|(k, v)| (k, v))
            .collect()),
        Ok(_) => Err(err_string("request body must be a JSON object".into())),
        Err(e) => Err(err_string(format!("invalid JSON body: {e}"))),
    }
}

fn arg<'a>(body: &'a HashMap<String, Value>, key: &str) -> Option<&'a Value> {
    body.get(key)
}

fn arg_string(body: &HashMap<String, Value>, key: &str) -> Result<String, Response> {
    match arg(body, key) {
        Some(Value::String(s)) => Ok(s.clone()),
        Some(_) => Err(err_string(format!("argument `{key}` must be a string"))),
        None => Err(err_string(format!("missing argument `{key}`"))),
    }
}

fn arg_json<T: serde::de::DeserializeOwned>(
    body: &HashMap<String, Value>,
    key: &str,
) -> Result<T, Response> {
    match arg(body, key) {
        Some(v) => serde_json::from_value(v.clone())
            .map_err(|e| err_string(format!("invalid argument `{key}`: {e}"))),
        None => Err(err_string(format!("missing argument `{key}`"))),
    }
}

fn from_env_paths() -> Result<Paths, String> {
    Paths::from_env().map_err(|e| format!("resolve config paths: {e}"))
}

// ---------------------------------------------------------------------------
// Command handlers: one per Tauri command, same JS arg names.
// ---------------------------------------------------------------------------

async fn cmd_operation_plan(State(_s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let request: OperationRequest = match arg_json(&body, "request") {
        Ok(r) => r,
        Err(r) => return r,
    };
    // Unsupported requests must not resolve the host environment.
    if let Err(e) = require_plan_request(&request) {
        return err_string(e);
    }
    let paths = match from_env_paths() {
        Ok(p) => p,
        Err(e) => return err_string(e),
    };
    match compose_operation_plan(&paths, request) {
        Ok(plan) => json_response(&plan),
        Err(e) => err_string(e),
    }
}

async fn cmd_settings_status(State(_s): State<WebState>, _req: Request) -> Response {
    let response = match from_env_paths() {
        Ok(paths) => compose_settings_status(&paths),
        Err(e) => SettingsResponse {
            settings_file: String::new(),
            status: crate::SettingsStatus::Error {
                message: e,
            },
        },
    };
    json_response(&response)
}

async fn cmd_list_agents(State(_s): State<WebState>, _req: Request) -> Response {
    let response = match from_env_paths() {
        Ok(paths) => compose_agents_list(&paths),
        Err(e) => AgentsList {
            agents: vec![],
            error: Some(e),
        },
    };
    json_response(&response)
}

async fn cmd_apply_checkout(State(s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let checkout_path = match arg_string(&body, "checkoutPath") {
        Ok(v) => v,
        Err(r) => return r,
    };
    // Env-read inside the guarded closure, exactly as the Tauri
    // command, so the busy guard covers the full path.
    match guarded_short(s.registry.as_ref(), checkout_path, |input| {
        let paths = from_env_paths()?;
        compose_apply_checkout(&paths, &input)
    }) {
        Ok(v) => json_response(&v),
        Err(e) => err_string(format!("{e}")),
    }
}

async fn cmd_load_agent_for_edit(State(_s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let name = match arg_string(&body, "name") {
        Ok(v) => v,
        Err(r) => return r,
    };
    let paths = match from_env_paths() {
        Ok(p) => p,
        Err(e) => return err_string(e),
    };
    match compose_load_agent_for_edit(&paths, &name) {
        Ok((agent, context)) => json_response(&AgentEditLoadResponse { agent, context }),
        Err(e) => err_string(e),
    }
}

async fn cmd_load_new_agent_for_edit(State(_s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let name = match arg_string(&body, "name") {
        Ok(v) => v,
        Err(r) => return r,
    };
    let paths = match from_env_paths() {
        Ok(p) => p,
        Err(e) => return err_string(e),
    };
    match compose_load_new_agent_for_edit(&paths, &name) {
        Ok((agent, context)) => json_response(&AgentEditLoadResponse { agent, context }),
        Err(e) => err_string(e),
    }
}

async fn cmd_delete_agent_edit(State(s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let context: AgentEditContext = match arg_json(&body, "context") {
        Ok(v) => v,
        Err(r) => return r,
    };
    match guarded_short(s.registry.as_ref(), context, |context| {
        let paths = from_env_paths()?;
        compose_delete_agent_edit(&paths, context).map(|()| String::new())
    }) {
        Ok(_) => json_response(&()),
        Err(e) => err_string(format!("{e}")),
    }
}

async fn cmd_save_agent_edit(State(s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let context: AgentEditContext = match arg_json(&body, "context") {
        Ok(v) => v,
        Err(r) => return r,
    };
    let agent: AgentEditDto = match arg_json(&body, "agent") {
        Ok(v) => v,
        Err(r) => return r,
    };
    match guarded_short(s.registry.as_ref(), (context, agent), |(context, agent)| {
        let paths = from_env_paths()?;
        compose_save_agent_edit(&paths, context, agent)
    }) {
        Ok(v) => json_response(&v),
        Err(e) => err_string(format!("{e}")),
    }
}

async fn cmd_op_start(State(s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let request: OperationRequest = match arg_json(&body, "request") {
        Ok(r) => r,
        Err(r) => return r,
    };
    match start_operation(Arc::clone(&s.registry), s.emit.clone(), request) {
        Ok(outcome) => json_response(&outcome),
        Err(e) => err_operation(e),
    }
}

async fn cmd_op_current(State(s): State<WebState>, _req: Request) -> Response {
    json_response(&current_operation(s.registry.as_ref(), &s.emit))
}

async fn cmd_op_status(State(s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let job_id = match arg_string(&body, "jobId") {
        Ok(v) => v,
        Err(r) => return r,
    };
    match operation_status(s.registry.as_ref(), &s.emit, &job_id) {
        Ok(view) => json_response(&view),
        Err(e) => err_operation(e),
    }
}

async fn cmd_op_cancel(State(s): State<WebState>, req: Request) -> Response {
    let body = match json_body(req).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let job_id = match arg_string(&body, "jobId") {
        Ok(v) => v,
        Err(r) => return r,
    };
    match cancel_operation(s.registry.as_ref(), &s.emit, &job_id) {
        Ok(view) => json_response(&view),
        Err(e) => err_operation(e),
    }
}

async fn cmd_tool_catalog_status(State(_s): State<WebState>, _req: Request) -> Response {
    let paths = match from_env_paths() {
        Ok(p) => p,
        Err(e) => return err_string(e),
    };
    match tool_catalog_status(&paths) {
        Ok(rows) => json_response(&ToolStatusList {
            rows: rows
                .into_iter()
                .map(crate::jobs::ToolStatusRow::from)
                .collect(),
        }),
        Err(e) => err_string(e),
    }
}

async fn cmd_permission_keys(State(_s): State<WebState>, _req: Request) -> Response {
    json_response(&permission_keys())
}

// ---------------------------------------------------------------------------
// SSE: GET /events
// ---------------------------------------------------------------------------

use axum::response::sse::{Event, KeepAlive, Sse};
use futures_util::stream::{self, Stream};
use std::convert::Infallible;
use std::time::Duration;

fn seq_number(view: &crate::jobs::CurrentView) -> Option<u64> {
    view.seq.parse().ok()
}

fn is_newer_view(view: &crate::jobs::CurrentView, last_seq: Option<u64>) -> bool {
    match (seq_number(view), last_seq) {
        (Some(seq), Some(last)) => seq > last,
        (Some(_), None) => true,
        (None, _) => false,
    }
}

fn view_event(view: &crate::jobs::CurrentView) -> Event {
    Event::default()
        .id(&view.seq)
        .data(serde_json::to_string(view).unwrap_or_else(|_| "{}".into()))
}

/// Stream one snapshot event, then all subsequent broadcast
/// views in increasing `seq` order. The receiver is subscribed
/// before the snapshot is read, so events emitted in between are
/// buffered and then discarded by the seq filter rather than lost.
/// The same filter applies after a `Lagged` re-sync: stale queued
/// views and duplicate snapshots never move the stream backwards.
fn events_stream<F>(
    rx: broadcast::Receiver<crate::jobs::CurrentView>,
    snapshot: F,
    initial: crate::jobs::CurrentView,
) -> impl Stream<Item = Result<Event, Infallible>>
where
    F: Fn() -> crate::jobs::CurrentView + Send + Sync + 'static,
{
    use futures_util::StreamExt as _;
    let last_seq = seq_number(&initial);
    let initial_fut = async move { Ok::<_, Infallible>(view_event(&initial)) };
    stream::once(initial_fut).chain(stream::unfold(
        (rx, snapshot, last_seq),
        |(mut rx, snapshot, mut last_seq)| async move {
            loop {
                match rx.recv().await {
                    Ok(view) => {
                        if !is_newer_view(&view, last_seq) {
                            continue;
                        }
                        last_seq = seq_number(&view);
                        return Some((Ok(view_event(&view)), (rx, snapshot, last_seq)));
                    }
                    Err(broadcast::error::RecvError::Lagged(_)) => {
                        // Slow consumer: re-sync from the snapshot,
                        // then keep filtering queued/replayed views.
                        let view = snapshot();
                        if !is_newer_view(&view, last_seq) {
                            continue;
                        }
                        last_seq = seq_number(&view);
                        return Some((Ok(view_event(&view)), (rx, snapshot, last_seq)));
                    }
                    Err(broadcast::error::RecvError::Closed) => return None,
                }
            }
        },
    ))
}

fn instance_event(instance: &str) -> Event {
    Event::default()
        .event(INSTANCE_EVENT)
        .data(serde_json::to_string(&json!({ "instance": instance })).unwrap_or_else(|_| "{}".into()))
}

async fn cmd_events(State(s): State<WebState>) -> Sse<impl Stream<Item = Result<Event, Infallible>>> {
    use futures_util::StreamExt as _;
    // Subscribe BEFORE taking the snapshot so no publish between
    // the snapshot read and subscription can be lost.
    let rx = s.tx.subscribe();
    let initial = s.registry.current_view();
    let registry = Arc::clone(&s.registry);
    let instance = s.instance.clone();
    let history = events_stream(rx, move || registry.current_view(), initial);
    // Identify the server process before the first CurrentView so
    // the browser can detect a restart even when its seq resets to 0.
    let stream = stream::once(async move {
        Ok::<_, Infallible>(instance_event(&instance))
    })
    .chain(history);
    Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(15)))
}

// ---------------------------------------------------------------------------
// Static files: serve the Angular dist from the same origin.
// ---------------------------------------------------------------------------

fn mime_for(path: &Path) -> &'static str {
    match path.extension().and_then(|e| e.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        _ => "application/octet-stream",
    }
}

/// Resolve a URL path inside `dist`. Returns `None` for any
/// traversal (`..`, absolute, encoded separators handled by
/// the router's percent-decoding only if present — we reject
/// non-normal components outright).
fn resolve_static(dist: &Path, url_path: &str) -> Option<PathBuf> {
    let mut out = dist.to_path_buf();
    for part in url_path.split('/') {
        if part.is_empty() || part == "." {
            continue;
        }
        if part == ".." {
            return None;
        }
        out.push(part);
    }
    Some(out)
}

fn static_not_found() -> Response {
    let mut resp = (StatusCode::NOT_FOUND, "not found").into_response();
    stamp_security_headers(&mut resp);
    resp
}

/// Canonicalize `candidate` and only accept it when it stays
/// inside the already-canonical `root`. Reading the canonical path
/// prevents an internal symlink from escaping to an external file.
fn static_response_in_root(root: &Path, candidate: &Path) -> Option<Response> {
    let canonical = std::fs::canonicalize(candidate).ok()?;
    if !canonical.starts_with(root) || canonical.is_dir() {
        return None;
    }
    let bytes = std::fs::read(&canonical).ok()?;
    let mut resp = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime_for(&canonical))
        .body(axum::body::Body::from(bytes))
        .unwrap();
    stamp_security_headers(&mut resp);
    Some(resp)
}

async fn cmd_static(State(s): State<WebState>, req: Request) -> Response {
    let root = match std::fs::canonicalize(&s.dist) {
        Ok(root) => root,
        Err(_) => return static_not_found(),
    };
    let path = req.uri().path().to_string();
    if let Some(target) = resolve_static(&root, &path) {
        match std::fs::canonicalize(&target) {
            Ok(canonical) if !canonical.starts_with(&root) => return static_not_found(),
            Ok(canonical) => {
                let file = if canonical.is_dir() {
                    canonical.join("index.html")
                } else {
                    canonical
                };
                return match static_response_in_root(&root, &file) {
                    Some(resp) => resp,
                    None => static_not_found(),
                };
            }
            // Unknown SPA route: fall through to the index fallback.
            Err(_) => {}
        }
    }
    // The fallback is canonicalized and contained too, so a
    // `dist/index.html` symlink cannot escape the dist directory.
    match static_response_in_root(&root, &root.join("index.html")) {
        Some(resp) => resp,
        None => static_not_found(),
    }
}

// ---------------------------------------------------------------------------
// Router + serve
// ---------------------------------------------------------------------------

fn build_router(state: WebState) -> Router {
    Router::new()
        .route("/api/operation_plan", post(cmd_operation_plan))
        .route("/api/settings_status", post(cmd_settings_status))
        .route("/api/list_agents", post(cmd_list_agents))
        .route("/api/apply_checkout", post(cmd_apply_checkout))
        .route("/api/load_agent_for_edit", post(cmd_load_agent_for_edit))
        .route("/api/load_new_agent_for_edit", post(cmd_load_new_agent_for_edit))
        .route("/api/delete_agent_edit", post(cmd_delete_agent_edit))
        .route("/api/save_agent_edit", post(cmd_save_agent_edit))
        .route("/api/op_start", post(cmd_op_start))
        .route("/api/op_current", post(cmd_op_current))
        .route("/api/op_status", post(cmd_op_status))
        .route("/api/op_cancel", post(cmd_op_cancel))
        .route("/api/tool_catalog_status", post(cmd_tool_catalog_status))
        .route("/api/permission_keys", post(cmd_permission_keys))
        .route("/events", get(cmd_events))
        .fallback(cmd_static)
        .layer(axum::middleware::from_fn_with_state(
            state.clone(),
            validate_request,
        ))
        .with_state(state)
}

/// Bind `127.0.0.1:port` and serve until the process exits.
/// Loopback-only by construction; never `0.0.0.0`.
pub async fn serve(port: u16, dist: PathBuf) {
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .expect("bind 127.0.0.1");
    let port = listener.local_addr().expect("listener local addr").port();
    let registry = Arc::new(OperationRegistry::new());
    let (tx, _rx) = broadcast::channel(64);
    let emit = broadcast_emit(&tx);
    let state = WebState {
        registry,
        emit,
        dist,
        tx,
        port,
        instance: new_instance_id(),
    };
    let app = build_router(state);
    eprintln!("agenthd-web: listening on http://127.0.0.1:{port}");
    axum::serve(listener, app).await.expect("serve");
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::Request;
    use tower::ServiceExt;

    fn test_state_with_dist(dist: PathBuf) -> WebState {
        let registry = Arc::new(OperationRegistry::new());
        let (tx, _rx) = broadcast::channel(64);
        let emit = broadcast_emit(&tx);
        WebState {
            registry,
            emit,
            dist,
            tx,
            port: 14721,
            instance: "test-instance".into(),
        }
    }

    fn test_state() -> WebState {
        test_state_with_dist(PathBuf::from("/tmp/agenthd-web-test-dist"))
    }

    fn req_with(method: &str, uri: &str) -> Request<axum::body::Body> {
        let mut builder = Request::builder()
            .method(method)
            .uri(uri)
            .header(header::HOST, "127.0.0.1:14721");
        if method == "POST" {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        builder.body(axum::body::Body::empty()).unwrap()
    }

    fn current_view(seq: &str) -> crate::jobs::CurrentView {
        crate::jobs::CurrentView {
            seq: seq.to_string(),
            job: None,
        }
    }

    #[tokio::test]
    async fn host_non_loopback_is_forbidden() {
        let mut req = req_with("GET", "/events");
        req.headers_mut().insert(
            header::HOST,
            HeaderValue::from_static("evil.example.com"),
        );
        let resp = check_request(&req, 14721).expect("non-loopback host must be rejected");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
        assert_eq!(
            resp.headers()
                .get(header::X_FRAME_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
    }

    #[test]
    fn host_requires_loopback_listener_port() {
        for host in [
            "127.0.0.1:14722",
            "localhost",
            "localhost:14722",
            "[::1]:14721",
            "localhost:14721:1",
            "localhost:014721",
        ] {
            let mut req = req_with("GET", "/");
            req.headers_mut()
                .insert(header::HOST, HeaderValue::from_str(host).unwrap());
            assert!(
                check_request(&req, 14721).is_some(),
                "host {host:?} must be rejected"
            );
        }
        let mut req = req_with("GET", "/");
        req.headers_mut().remove(header::HOST);
        assert!(check_request(&req, 14721).is_some(), "missing host must be rejected");

        let mut req = req_with("GET", "/");
        req.headers_mut()
            .insert(header::HOST, HeaderValue::from_static("localhost:14721"));
        assert!(check_request(&req, 14721).is_none());
    }

    #[tokio::test]
    async fn origin_cross_site_is_forbidden() {
        let mut req = req_with("POST", "/api/op_start");
        req.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.example.com"),
        );
        let resp = check_request(&req, 14721).expect("cross-site origin must be rejected");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn origin_must_match_host_authority_and_listener_port() {
        for origin in [
            "http://localhost:14721",
            "http://127.0.0.1:14722",
            "https://127.0.0.1:14721",
            "http://127.0.0.1:14721/",
            "null",
            "",
        ] {
            let mut req = req_with("POST", "/api/permission_keys");
            req.headers_mut()
                .insert(header::ORIGIN, HeaderValue::from_str(origin).unwrap());
            assert!(
                check_request(&req, 14721).is_some(),
                "origin {origin:?} must be rejected"
            );
        }
        let mut req = req_with("POST", "/api/permission_keys");
        req.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:14721"),
        );
        assert!(check_request(&req, 14721).is_none());
    }

    #[tokio::test]
    async fn sec_fetch_site_cross_site_is_forbidden() {
        let mut req = req_with("POST", "/api/op_start");
        req.headers_mut().insert(
            "sec-fetch-site",
            HeaderValue::from_static("cross-site"),
        );
        let resp = check_request(&req, 14721).expect("cross-site fetch must be rejected");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn sec_fetch_site_none_only_for_static_document_get_head() {
        for (method, uri, allowed) in [
            ("GET", "/", true),
            ("HEAD", "/assets/app.js", true),
            ("GET", "/events", false),
            ("GET", "/events/", false),
            ("GET", "/api/list_agents", false),
            ("POST", "/api/permission_keys", false),
        ] {
            let mut req = req_with(method, uri);
            req.headers_mut()
                .insert("sec-fetch-site", HeaderValue::from_static("none"));
            assert_eq!(
                check_request(&req, 14721).is_none(),
                allowed,
                "{method} {uri} with Sec-Fetch-Site:none"
            );
        }
    }

    #[test]
    fn post_requires_json_content_type() {
        let mut req = req_with("POST", "/api/permission_keys");
        req.headers_mut().remove(header::CONTENT_TYPE);
        assert!(
            check_request(&req, 14721).is_some(),
            "POST without content-type must be rejected"
        );

        let mut req = req_with("POST", "/api/permission_keys");
        req.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("text/plain"),
        );
        assert!(
            check_request(&req, 14721).is_some(),
            "POST with non-JSON content-type must be rejected"
        );

        let mut req = req_with("POST", "/api/permission_keys");
        req.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        assert!(check_request(&req, 14721).is_none());
    }

    #[tokio::test]
    async fn options_preflight_is_rejected() {
        let req = req_with("OPTIONS", "/api/op_start");
        let resp = check_request(&req, 14721).expect("preflight must be rejected");
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }

    #[tokio::test]
    async fn loopback_host_and_same_origin_pass() {
        let req = req_with("POST", "/api/op_start");
        assert!(check_request(&req, 14721).is_none());
        let mut req = req_with("POST", "/api/op_start");
        req.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:14721"),
        );
        req.headers_mut().insert(
            "sec-fetch-site",
            HeaderValue::from_static("same-origin"),
        );
        assert!(check_request(&req, 14721).is_none());
    }

    #[test]
    fn resolve_static_rejects_traversal() {
        let dist = Path::new("/srv/dist");
        assert_eq!(
            resolve_static(dist, "/../secret.txt"),
            None,
            "path traversal must be rejected"
        );
        assert_eq!(
            resolve_static(dist, "/main.js").map(|p| p.to_string_lossy().into_owned()),
            Some("/srv/dist/main.js".to_string())
        );
    }

    #[tokio::test]
    async fn events_replays_current_view_then_streams() {
        let app = build_router(test_state());
        let resp = app
            .oneshot(req_with("GET", "/events"))
            .await
            .expect("router must respond");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok()),
            Some("text/event-stream")
        );
        assert_eq!(
            resp.headers()
                .get(INSTANCE_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("test-instance")
        );
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("SSE body readable");
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("event: agenthd-instance"),
            "SSE must identify the server instance first, got: {text}"
        );
        assert!(
            text.contains("\"instance\":\"test-instance\""),
            "SSE instance event must carry the process instance, got: {text}"
        );
        assert!(
            text.find("event: agenthd-instance").unwrap()
                < text.find("id: 0").unwrap(),
            "instance event must precede the CurrentView replay, got: {text}"
        );
        assert!(
            text.contains("id: 0"),
            "first CurrentView SSE event must replay the initial seq 0, got: {text}"
        );
        assert!(
            text.contains("\"seq\":\"0\""),
            "first CurrentView SSE event must carry the initial CurrentView, got: {text}"
        );
    }

    #[tokio::test]
    async fn http_identifies_instance_and_rejects_stale_instance_before_action() {
        let app = build_router(test_state());
        let resp = app
            .clone()
            .oneshot(req_with("POST", "/api/permission_keys"))
            .await
            .expect("router must respond");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(INSTANCE_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("test-instance")
        );

        // A stale web client must not be able to start a job on the
        // new process: reject before routing/handler execution.
        let mut stale = req_with("POST", "/api/op_start");
        stale.headers_mut().insert(
            HeaderName::from_static(INSTANCE_HEADER),
            HeaderValue::from_static("old-instance"),
        );
        *stale.body_mut() =
            axum::body::Body::from(r#"{"request":{"kind":"discover_models"}}"#);
        let resp = app
            .clone()
            .oneshot(stale)
            .await
            .expect("router must respond");
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        assert_eq!(
            resp.headers()
                .get(INSTANCE_HEADER)
                .and_then(|v| v.to_str().ok()),
            Some("test-instance")
        );
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("body readable");
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["kind"], "failed_preconditions");
        assert!(value["message"]
            .as_str()
            .unwrap()
            .contains("instance changed"));

        // The rejected request did not mutate the registry.
        let mut current = req_with("POST", "/api/op_current");
        current.headers_mut().insert(
            HeaderName::from_static(INSTANCE_HEADER),
            HeaderValue::from_static("test-instance"),
        );
        let resp = app.oneshot(current).await.expect("router must respond");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("body readable");
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(value["seq"], "0");
        assert!(value["job"].is_null());
    }

    #[tokio::test]
    async fn events_filter_stale_views() {
        let (tx, rx) = broadcast::channel(4);
        tx.send(current_view("1")).unwrap();
        tx.send(current_view("2")).unwrap();
        tx.send(current_view("3")).unwrap();
        drop(tx);
        let stream = events_stream(rx, || current_view("3"), current_view("2"));
        let resp = axum::response::sse::Sse::new(stream).into_response();
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body).into_owned();
        assert!(text.contains("id: 2"), "initial snapshot must be sent: {text}");
        assert!(text.contains("id: 3"), "newer event must be sent: {text}");
        assert!(!text.contains("id: 1"), "stale event must be skipped: {text}");
        assert_eq!(text.matches("id: ").count(), 2, "only 2 and 3: {text}");
    }

    #[tokio::test]
    async fn events_filter_stale_views_after_lagged_resync() {
        let (tx, rx) = broadcast::channel(1);
        tx.send(current_view("1")).unwrap();
        tx.send(current_view("2")).unwrap();
        drop(tx);
        let stream = events_stream(rx, || current_view("3"), current_view("0"));
        let resp = axum::response::sse::Sse::new(stream).into_response();
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body).into_owned();
        assert!(text.contains("id: 0"), "initial snapshot must be sent: {text}");
        assert!(text.contains("id: 3"), "lagged resync must be sent: {text}");
        assert!(!text.contains("id: 2"), "queued stale event after Lagged must be skipped: {text}");
        assert_eq!(text.matches("id: ").count(), 2, "only 0 and 3: {text}");
    }

    #[test]
    fn broadcast_emit_fans_out_to_subscribers() {
        let (tx, mut rx) = broadcast::channel::<crate::jobs::CurrentView>(4);
        let emit = broadcast_emit(&tx);
        let view = current_view("1");
        assert!(emit(&view), "emit must report success even with no other receivers");
        let received = rx.try_recv().expect("subscriber must receive the published view");
        assert_eq!(received.seq, "1");
    }

    #[tokio::test]
    async fn permission_keys_is_post_and_returns_json() {
        let app = build_router(test_state());
        let resp = app
            .oneshot(req_with("POST", "/api/permission_keys"))
            .await
            .expect("router must respond");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers()
                .get(header::X_FRAME_OPTIONS)
                .and_then(|v| v.to_str().ok()),
            Some("DENY")
        );
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .expect("body readable");
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        assert!(value.get("keys").and_then(|k| k.as_array()).is_some());
    }

    #[tokio::test]
    async fn static_serves_index_and_rejects_external_symlink() {
        let dir = tempfile::TempDir::new().unwrap();
        let dist = dir.path().join("dist");
        std::fs::create_dir(&dist).unwrap();
        std::fs::write(dist.join("index.html"), "index-body").unwrap();
        let outside = dir.path().join("secret.txt");
        std::fs::write(&outside, "secret-body").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, dist.join("leak.txt")).unwrap();

        #[cfg(unix)]
        {
            let app = build_router(test_state_with_dist(dist.clone()));
            let resp = app
                .oneshot(req_with("GET", "/leak.txt"))
                .await
                .expect("router must respond");
            assert_eq!(resp.status(), StatusCode::NOT_FOUND);
            let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
                .await
                .unwrap();
            assert!(
                !String::from_utf8_lossy(&body).contains("secret-body"),
                "external symlink content must never be served"
            );
        }

        let app = build_router(test_state_with_dist(dist));
        let resp = app
            .oneshot(req_with("GET", "/index.html"))
            .await
            .expect("router must respond");
        assert_eq!(resp.status(), StatusCode::OK);
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        assert!(String::from_utf8_lossy(&body).contains("index-body"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn static_spa_fallback_rejects_external_index_symlink() {
        let dir = tempfile::TempDir::new().unwrap();
        let dist = dir.path().join("dist");
        std::fs::create_dir(&dist).unwrap();
        let outside = dir.path().join("outside-index.html");
        std::fs::write(&outside, "external-index-body").unwrap();
        std::os::unix::fs::symlink(&outside, dist.join("index.html")).unwrap();

        let app = build_router(test_state_with_dist(dist));
        let resp = app
            .oneshot(req_with("GET", "/missing-route"))
            .await
            .expect("router must respond");
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        let body = axum::body::to_bytes(resp.into_body(), 1024 * 1024)
            .await
            .unwrap();
        assert!(
            !String::from_utf8_lossy(&body).contains("external-index-body"),
            "fallback index symlink must not escape dist"
        );
    }
}
