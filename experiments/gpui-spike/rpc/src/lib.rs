//! KCode orchestration RPC client for the GPUI spike (PK-008).
//!
//! # Published API (for the native, terminal, and browser authors)
//!
//! ```ignore
//! let client = kcode_rpc::Client::pair(origin, environment_id, grant).await?;
//! let probe: serde_json::Value = client.call("server.probe", serde_json::json!({})).await?;
//! let mut sub = client.subscribe("orchestration.subscribeThread", payload).await?;
//! let item: serde_json::Value = sub.next().await?;
//! sub.interrupt().await?;
//! let token: &str = client.token(); // bearer access token, same-origin media only
//! client.reconnect().await?;        // saved session, no new OAuth exchange
//! ```
//!
//! `Client::pair` validates the origin is plain HTTP on `127.0.0.1` with an
//! explicit port, fetches `/.well-known/kcode/environment`, checks the
//! descriptor's environment id and orchestration protocol (2), exchanges the
//! pairing grant at `/oauth/token` (no redirects, no proxies), then opens
//! `ws://127.0.0.1:<port>/ws?orchestrationProtocol=2&frameParts=1` with the
//! bearer token. `Client::resume` skips the exchange and reuses a saved
//! access token. `client.reconnect()` reopens the socket on the same session.
//!
//! Wire format is Effect's `RpcSerialization.layerJson`: one JSON message per
//! WebSocket text frame or a JSON array batch of messages. Incoming batches
//! decode item by item. Outgoing requests are single objects.
//!
//! Frame parts: with `frameParts=1` the server splits text frames larger than
//! 48 KiB into consecutive parts; every part but the last starts with U+001E.
//! Reassembly is bounded at [`MAX_REASSEMBLED_BYTES`].
//!
//! Streaming flow control: the server windows chunked streams and waits for
//! an `Ack` per chunk once its window fills. This client accepts each chunk
//! into the subscription's bounded queue first, then sends
//! `{"_tag":"Ack","requestId":N}`.
//!
//! Keepalive mirrors the TypeScript client: a `{"_tag":"Ping"}` every 5s and
//! a 15s ceiling on silence from any inbound frame before the socket drops.
//!
//! Errors: HTTP 401/403/426 map to typed variants wherever they occur (token
//! exchange, descriptor fetch, WebSocket upgrade). A server `Exit` failure
//! maps to [`Error::Rpc`] carrying the raw `cause` array (`Fail`/`Die`/
//! `Interrupt` entries).
//!
//! The PK-009 POC transport (explicit local discovery, explicit remote
//! entry, HTTPS/WSS via native TLS, isolated session storage) lives in the
//! [`poc`] module. [`Client::pair`] and [`Client::resume`] above keep their
//! strict loopback-only behaviour for the Phase 0 harness.

use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt as _, StreamExt as _};
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::protocol::Message as WsMessage;

/// Orchestration protocol spoken by this client.
pub const ORCHESTRATION_PROTOCOL_VERSION: u64 = 2;

/// Size ceiling for one reassembled frame-parts message (16 MiB, the Effect
/// NDJSON parser default).
pub const MAX_REASSEMBLED_BYTES: usize = 16 * 1024 * 1024;

/// Bound on values buffered per subscription before the reader applies
/// backpressure (the server window stops at 8 unacked chunks).
pub const SUBSCRIPTION_QUEUE_CAPACITY: usize = 32;

const PING_INTERVAL: Duration = Duration::from_secs(5);
const PING_TIMEOUT: Duration = Duration::from_secs(15);
const HTTP_TIMEOUT: Duration = Duration::from_secs(10);
const PART_PREFIX: char = '\u{1e}';

pub type Result<T> = std::result::Result<T, Error>;

/// PK-009 POC transport and storage: discovery, explicit remote entry,
/// identity-validated pairing/resume, and private session persistence.
pub mod poc;

/// The server environment descriptor served at `/.well-known/kcode/environment`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Descriptor {
    pub environment_id: String,
    /// Absent on older servers; validated as version 1 there, which this
    /// client refuses.
    pub orchestration_protocol_version: u64,
    pub label: Option<String>,
    pub server_version: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Error {
    /// Origin is not `http://127.0.0.1:<explicit-port>` with no path/query.
    InvalidOrigin(String),
    EnvironmentMismatch { expected: String, found: String },
    IncompatibleProtocol { found: u64 },
    Unauthorized { status: u16, body: String },
    Forbidden { status: u16, body: String },
    UpgradeRequired { status: u16, body: String },
    Http { status: u16, body: String },
    /// The `token_type` is not `Bearer` (e.g. a DPoP-bound token).
    UnsupportedTokenType(String),
    /// Malformed descriptor, token response, or RPC envelope.
    Protocol(String),
    Transport(String),
    /// No live socket (closed, dropped, or never connected).
    Disconnected,
    /// The subscription ended cleanly (`Exit` success or local interrupt).
    SubscriptionEnded,
    /// Server `Exit` with `_tag":"Failure"`; `causes` is the raw cause array.
    Rpc { request_id: u64, causes: Vec<Value> },
    /// A connection-level server `Defect` frame.
    Defect { defect: Value },
}

impl Error {
    pub fn status(&self) -> Option<u16> {
        match self {
            Error::Unauthorized { status, .. }
            | Error::Forbidden { status, .. }
            | Error::UpgradeRequired { status, .. }
            | Error::Http { status, .. } => Some(*status),
            _ => None,
        }
    }

    /// The `_tag` of the first `Fail` cause's error, if any.
    pub fn fail_tag(&self) -> Option<&str> {
        if let Error::Rpc { causes, .. } = self {
            for cause in causes {
                if cause.get("_tag").and_then(Value::as_str) == Some("Fail")
                    && let Some(tag) =
                        cause.get("error").and_then(|e| e.get("_tag")).and_then(Value::as_str)
                    {
                        return Some(tag);
                    }
            }
        }
        None
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::InvalidOrigin(msg) => write!(f, "invalid origin: {msg}"),
            Error::EnvironmentMismatch { expected, found } => {
                write!(f, "environment mismatch: expected {expected}, found {found}")
            }
            Error::IncompatibleProtocol { found } => {
                write!(f, "incompatible orchestration protocol {found}")
            }
            Error::Unauthorized { body, .. } => write!(f, "unauthorized: {body}"),
            Error::Forbidden { body, .. } => write!(f, "forbidden: {body}"),
            Error::UpgradeRequired { body, .. } => write!(f, "upgrade required: {body}"),
            Error::Http { status, body } => write!(f, "http {status}: {body}"),
            Error::UnsupportedTokenType(kind) => write!(f, "unsupported token type {kind}"),
            Error::Protocol(msg) => write!(f, "protocol error: {msg}"),
            Error::Transport(msg) => write!(f, "transport error: {msg}"),
            Error::Disconnected => write!(f, "disconnected"),
            Error::SubscriptionEnded => write!(f, "subscription ended"),
            Error::Rpc { causes, .. } => write!(f, "rpc failure: {causes:?}"),
            Error::Defect { defect } => write!(f, "server defect: {defect}"),
        }
    }
}

impl std::error::Error for Error {}

fn http_error(status: u16, body: String) -> Error {
    let body = body.chars().take(512).collect();
    match status {
        401 => Error::Unauthorized { status, body },
        403 => Error::Forbidden { status, body },
        426 => Error::UpgradeRequired { status, body },
        _ => Error::Http { status, body },
    }
}

/// Point-in-time counters; proof of liveness and flow-control behavior.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Stats {
    pub frames_received: u64,
    pub split_parts_received: u64,
    pub frames_reassembled: u64,
    pub chunks_received: u64,
    pub acks_sent: u64,
    pub pings_sent: u64,
    pub pongs_received: u64,
    pub unknown_frames: u64,
}

#[derive(Default)]
struct StatsInner {
    frames_received: AtomicU64,
    split_parts_received: AtomicU64,
    frames_reassembled: AtomicU64,
    chunks_received: AtomicU64,
    acks_sent: AtomicU64,
    pings_sent: AtomicU64,
    pongs_received: AtomicU64,
    unknown_frames: AtomicU64,
}

impl StatsInner {
    fn snapshot(&self) -> Stats {
        Stats {
            frames_received: self.frames_received.load(Ordering::Relaxed),
            split_parts_received: self.split_parts_received.load(Ordering::Relaxed),
            frames_reassembled: self.frames_reassembled.load(Ordering::Relaxed),
            chunks_received: self.chunks_received.load(Ordering::Relaxed),
            acks_sent: self.acks_sent.load(Ordering::Relaxed),
            pings_sent: self.pings_sent.load(Ordering::Relaxed),
            pongs_received: self.pongs_received.load(Ordering::Relaxed),
            unknown_frames: self.unknown_frames.load(Ordering::Relaxed),
        }
    }
}

/// Validate `http://127.0.0.1:<port>` (optional single trailing `/`) and
/// return the normalized origin.
fn validate_origin(origin: &str) -> Result<String> {
    let invalid = || Error::InvalidOrigin(origin.to_string());
    let rest = origin.strip_prefix("http://").ok_or_else(invalid)?;
    if rest.contains('@')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains(char::is_whitespace)
    {
        return Err(invalid());
    }
    let host_port = rest.strip_suffix('/').unwrap_or(rest);
    if host_port.contains('/') {
        return Err(invalid());
    }
    let (host, port) = host_port.rsplit_once(':').ok_or_else(invalid)?;
    if host != "127.0.0.1" {
        return Err(invalid());
    }
    let port: u16 = port.parse().map_err(|_| invalid())?;
    if port == 0 {
        return Err(invalid());
    }
    // Reject non-canonical ports such as "080" is unnecessary; parse covers it,
    // but a host with brackets (IPv6) never equals 127.0.0.1 above.
    Ok(format!("http://127.0.0.1:{port}"))
}

fn http_client() -> Result<reqwest::Client> {
    reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| Error::Transport(format!("http client: {e}")))
}

#[derive(Deserialize)]
struct RawDescriptor {
    #[serde(rename = "environmentId")]
    environment_id: String,
    #[serde(rename = "orchestrationProtocolVersion", default)]
    orchestration_protocol_version: Option<u64>,
    #[serde(rename = "label", default)]
    label: Option<String>,
    #[serde(rename = "serverVersion", default)]
    server_version: Option<String>,
}

fn validate_descriptor(
    raw: RawDescriptor,
    expected_environment_id: Option<&str>,
) -> Result<Descriptor> {
    if let Some(expected) = expected_environment_id
        && raw.environment_id != expected
    {
        return Err(Error::EnvironmentMismatch {
            expected: expected.to_string(),
            found: raw.environment_id,
        });
    }
    let protocol = raw.orchestration_protocol_version.unwrap_or(1);
    if protocol != ORCHESTRATION_PROTOCOL_VERSION {
        return Err(Error::IncompatibleProtocol { found: protocol });
    }
    Ok(Descriptor {
        environment_id: raw.environment_id,
        orchestration_protocol_version: protocol,
        label: raw.label,
        server_version: raw.server_version,
    })
}

async fn fetch_descriptor(
    http: &reqwest::Client,
    origin: &str,
    expected_environment_id: Option<&str>,
) -> Result<Descriptor> {
    let response = http
        .get(format!("{origin}/.well-known/kcode/environment"))
        .send()
        .await
        .map_err(|e| Error::Transport(format!("descriptor fetch: {e}")))?;
    let status = response.status().as_u16();
    if status != 200 {
        let body = response.text().await.unwrap_or_default();
        return Err(http_error(status, body));
    }
    let raw: RawDescriptor = response
        .json()
        .await
        .map_err(|e| Error::Protocol(format!("descriptor decode: {e}")))?;
    validate_descriptor(raw, expected_environment_id)
}

/// Fetch and protocol-validate the descriptor without an expected
/// environment id (identity is adopted from the response). Used by the
/// POC discovery/remote entry points.
async fn fetch_descriptor_any(http: &reqwest::Client, origin: &str) -> Result<Descriptor> {
    fetch_descriptor(http, origin, None).await
}

#[derive(Deserialize)]
struct RawToken {
    access_token: String,
    token_type: String,
}

fn form_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

async fn exchange_grant(
    http: &reqwest::Client,
    origin: &str,
    grant: &str,
    client_label: &str,
) -> Result<String> {
    let body = [
        ("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"),
        ("subject_token", grant),
        (
            "subject_token_type",
            "urn:kcode:params:oauth:token-type:environment-bootstrap",
        ),
        (
            "requested_token_type",
            "urn:ietf:params:oauth:token-type:access_token",
        ),
        ("client_label", client_label),
        ("client_device_type", "desktop"),
        ("client_os", "macOS"),
    ]
    .iter()
    .map(|(k, v)| format!("{}={}", form_encode(k), form_encode(v)))
    .collect::<Vec<_>>()
    .join("&");
    let response = http
        .post(format!("{origin}/oauth/token"))
        .header("content-type", "application/x-www-form-urlencoded")
        .body(body)
        .send()
        .await
        .map_err(|e| Error::Transport(format!("token exchange: {e}")))?;
    let status = response.status().as_u16();
    if status != 200 {
        let body = response.text().await.unwrap_or_default();
        return Err(http_error(status, body));
    }
    let token: RawToken = response
        .json()
        .await
        .map_err(|e| Error::Protocol(format!("token response decode: {e}")))?;
    if !token.token_type.eq_ignore_ascii_case("Bearer") {
        return Err(Error::UnsupportedTokenType(token.token_type));
    }
    if token.access_token.trim().is_empty() {
        return Err(Error::Protocol("empty access token".into()));
    }
    Ok(token.access_token)
}

/// Reassembles `frameParts=1` parts. A frame starting with U+001E is a
/// non-final part; the first frame without the prefix completes the message.
#[derive(Default)]
struct FrameReassembler {
    pending: String,
}

impl FrameReassembler {
    fn has_pending(&self) -> bool {
        !self.pending.is_empty()
    }

    /// Returns the whole frame when this input completes one.
    fn push(&mut self, frame: &str) -> Result<Option<String>> {
        if let Some(rest) = frame.strip_prefix(PART_PREFIX) {
            self.pending.push_str(rest);
            if self.pending.len() > MAX_REASSEMBLED_BYTES {
                self.pending.clear();
                return Err(Error::Protocol(format!(
                    "reassembled frame exceeds {MAX_REASSEMBLED_BYTES} bytes"
                )));
            }
            return Ok(None);
        }
        if self.pending.is_empty() {
            return Ok(Some(frame.to_string()));
        }
        if self.pending.len() + frame.len() > MAX_REASSEMBLED_BYTES {
            self.pending.clear();
            return Err(Error::Protocol(format!(
                "reassembled frame exceeds {MAX_REASSEMBLED_BYTES} bytes"
            )));
        }
        let mut whole = std::mem::take(&mut self.pending);
        whole.push_str(frame);
        Ok(Some(whole))
    }
}

/// Decode one `layerJson` frame: a JSON array is a batch, anything else is a
/// single message.
fn decode_batch(text: &str) -> Result<Vec<Value>> {
    let value: Value =
        serde_json::from_str(text).map_err(|e| Error::Protocol(format!("frame decode: {e}")))?;
    Ok(match value {
        Value::Array(items) => items,
        single => vec![single],
    })
}

fn encode_request(id: u64, tag: &str, payload: Value) -> String {
    json!({
        "_tag": "Request",
        "id": id,
        "tag": tag,
        "payload": payload,
        "headers": [],
    })
    .to_string()
}

fn encode_ack(request_id: u64) -> String {
    json!({ "_tag": "Ack", "requestId": request_id }).to_string()
}

fn encode_interrupt(request_id: u64) -> String {
    json!({ "_tag": "Interrupt", "requestId": request_id }).to_string()
}

const ENCODED_PING: &str = "{\"_tag\":\"Ping\"}";
const ENCODED_PONG: &str = "{\"_tag\":\"Pong\"}";

fn request_id_of(message: &Value) -> Option<u64> {
    match message.get("requestId") {
        Some(Value::Number(n)) => n.as_u64(),
        Some(Value::String(s)) => s.parse().ok(),
        _ => None,
    }
}

/// Map an `Exit` envelope value to a call result or an [`Error::Rpc`].
fn exit_result(request_id: u64, exit: &Value) -> Result<Value> {
    match exit.get("_tag").and_then(Value::as_str) {
        Some("Success") => Ok(exit.get("value").cloned().unwrap_or(Value::Null)),
        Some("Failure") => {
            let causes = exit
                .get("cause")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            Err(Error::Rpc { request_id, causes })
        }
        _ => Err(Error::Protocol(format!("unrecognized exit: {exit}"))),
    }
}

enum OutCmd {
    Text(String),
    Close,
}

async fn send_on(out: &mpsc::Sender<OutCmd>, text: String) -> Result<()> {
    out.send(OutCmd::Text(text))
        .await
        .map_err(|_| Error::Transport("connection writer closed".into()))
}

enum ConnState {
    Connected {
        out: mpsc::Sender<OutCmd>,
        abort: tokio::task::AbortHandle,
        generation: u64,
    },
    Disconnected,
    Closed,
}

type CallSink = oneshot::Sender<Result<Value>>;
type SubSink = mpsc::Sender<Result<Value>>;

struct ClientInner {
    origin: String,
    ws_url: String,
    token: String,
    descriptor: Descriptor,
    /// POC clients re-validate the environment descriptor on every
    /// reconnect; Phase 0 loopback clients keep the historical behaviour.
    identity_check: bool,
    http: reqwest::Client,
    state: Mutex<ConnState>,
    // Pending entries carry their connection generation. A stale connection
    // task's teardown drains only its own generation, so it can never fail
    // work registered on the reconnected socket.
    calls: Mutex<HashMap<u64, (u64, CallSink)>>,
    subs: Mutex<HashMap<u64, (u64, SubSink)>>,
    next_id: AtomicU64,
    generation: AtomicU64,
    stats: StatsInner,
}

impl ClientInner {
    fn success_stats(&self) -> Stats {
        self.stats.snapshot()
    }

    /// Fail every pending call/subscription registered on `generation`.
    /// Entries from a newer connection are untouched.
    async fn fail_generation(&self, generation: u64, error: Error) {
        let calls: Vec<CallSink> = {
            let mut map = self.calls.lock().await;
            let mine: Vec<u64> = map
                .iter()
                .filter(|(_, (g, _))| *g == generation)
                .map(|(id, _)| *id)
                .collect();
            mine.iter()
                .filter_map(|id| map.remove(id))
                .map(|(_, sink)| sink)
                .collect()
        };
        for sink in calls {
            let _ = sink.send(Err(error.clone()));
        }
        let subs: Vec<SubSink> = {
            let mut map = self.subs.lock().await;
            let mine: Vec<u64> = map
                .iter()
                .filter(|(_, (g, _))| *g == generation)
                .map(|(id, _)| *id)
                .collect();
            mine.iter()
                .filter_map(|id| map.remove(id))
                .map(|(_, sink)| sink)
                .collect()
        };
        for sink in subs {
            // Bounded wait: a saturated subscription queue must not stall
            // teardown (or the connection task) indefinitely.
            let _ = tokio::time::timeout(Duration::from_secs(1), sink.send(Err(error.clone())))
                .await;
        }
    }

    async fn out_sender(&self) -> Result<(mpsc::Sender<OutCmd>, u64)> {
        let state = self.state.lock().await;
        match &*state {
            ConnState::Connected { out, generation, .. } => Ok((out.clone(), *generation)),
            ConnState::Closed | ConnState::Disconnected => Err(Error::Disconnected),
        }
    }

    async fn is_current_generation(&self, generation: u64) -> bool {
        matches!(
            &*self.state.lock().await,
            ConnState::Connected { generation: current, .. } if *current == generation
        )
    }

    async fn send_text(&self, text: String) -> Result<()> {
        let (out, _) = self.out_sender().await?;
        send_on(&out, text).await
    }
}

/// Map a normalized `http(s)` origin to the orchestration WebSocket URL
/// (`ws` for http, `wss` for https; TLS is terminated by native-tls with
/// full certificate and hostname validation, never downgraded).
fn ws_url_for_origin(origin: &str) -> String {
    let (scheme, rest) = if let Some(rest) = origin.strip_prefix("https://") {
        ("wss", rest)
    } else if let Some(rest) = origin.strip_prefix("http://") {
        ("ws", rest)
    } else {
        ("ws", origin)
    };
    format!(
        "{scheme}://{rest}/ws?orchestrationProtocol={ORCHESTRATION_PROTOCOL_VERSION}&frameParts=1"
    )
}

/// A paired session: descriptor-validated, token-exchanged, socket-connected.
#[derive(Clone)]
pub struct Client {
    inner: Arc<ClientInner>,
}

impl fmt::Debug for Client {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Client")
            .field("origin", &self.inner.origin)
            .field("descriptor", &self.inner.descriptor)
            .field("token", &"<redacted>")
            .finish()
    }
}

impl Client {
    /// Pair with a fresh pairing grant: validate the origin and descriptor,
    /// exchange the grant for a bearer access token, open the socket.
    pub async fn pair(origin: &str, environment_id: &str, grant: &str) -> Result<Client> {
        let origin = validate_origin(origin)?;
        let http = http_client()?;
        let descriptor = fetch_descriptor(&http, &origin, Some(environment_id)).await?;
        let token = exchange_grant(&http, &origin, grant, "gpui-spike").await?;
        let client = Client::from_parts(origin, descriptor, token, http, false);
        client.connect_ws().await?;
        Ok(client)
    }

    /// Reconnect with a saved access token; no grant exchange.
    pub async fn resume(origin: &str, environment_id: &str, access_token: &str) -> Result<Client> {
        let origin = validate_origin(origin)?;
        if access_token.trim().is_empty() {
            return Err(Error::Protocol("empty access token".into()));
        }
        let http = http_client()?;
        let descriptor = fetch_descriptor(&http, &origin, Some(environment_id)).await?;
        let client = Client::from_parts(origin, descriptor, access_token.to_string(), http, false);
        client.connect_ws().await?;
        Ok(client)
    }

    fn from_parts(
        origin: String,
        descriptor: Descriptor,
        token: String,
        http: reqwest::Client,
        identity_check: bool,
    ) -> Client {
        let ws_url = ws_url_for_origin(&origin);
        Client {
            inner: Arc::new(ClientInner {
                origin,
                ws_url,
                token,
                descriptor,
                identity_check,
                http,
                state: Mutex::new(ConnState::Disconnected),
                calls: Mutex::new(HashMap::new()),
                subs: Mutex::new(HashMap::new()),
                next_id: AtomicU64::new(1),
                generation: AtomicU64::new(0),
                stats: StatsInner::default(),
            }),
        }
    }

    /// Connect a client whose descriptor the caller has just validated
    /// against the expected environment identity (POC transport). The
    /// resulting client re-validates the descriptor on every
    /// [`Client::reconnect`].
    pub(crate) async fn connect_validated(
        origin: String,
        descriptor: Descriptor,
        token: String,
        http: reqwest::Client,
    ) -> Result<Client> {
        let client = Client::from_parts(origin, descriptor, token, http, true);
        client.connect_ws().await?;
        Ok(client)
    }

    /// The bearer access token for same-origin HTTP media requests.
    pub fn token(&self) -> &str {
        &self.inner.token
    }

    pub fn origin(&self) -> &str {
        &self.inner.origin
    }

    pub fn descriptor(&self) -> &Descriptor {
        &self.inner.descriptor
    }

    pub fn stats(&self) -> Stats {
        self.inner.success_stats()
    }

    /// The no-redirect/no-proxy HTTP client used for pairing, for
    /// same-origin media requests.
    pub fn http(&self) -> &reqwest::Client {
        &self.inner.http
    }

    async fn connect_ws(&self) -> Result<()> {
        let mut request = self
            .inner
            .ws_url
            .as_str()
            .into_client_request()
            .map_err(|e| Error::Transport(format!("ws request: {e}")))?;
        let header: tokio_tungstenite::tungstenite::http::HeaderValue =
            format!("Bearer {}", self.inner.token)
                .parse()
                .map_err(|e| Error::Protocol(format!("authorization header: {e}")))?;
        request.headers_mut().insert("authorization", header);
        let connected = tokio::time::timeout(
            HTTP_TIMEOUT,
            tokio_tungstenite::connect_async(request),
        )
        .await
        .map_err(|_| {
            Error::Transport(format!(
                "ws connect timed out after {}s",
                HTTP_TIMEOUT.as_secs()
            ))
        })?;
        let (socket, _response) = connected
            .map_err(|e| match e {
                tokio_tungstenite::tungstenite::Error::Http(resp) => {
                    http_error(resp.status().as_u16(), String::new())
                }
                other => Error::Transport(format!("ws connect: {other}")),
            })?;
        let generation = self.inner.generation.fetch_add(1, Ordering::SeqCst) + 1;
        let (out_tx, out_rx) = mpsc::channel::<OutCmd>(1024);
        // Hold the state lock across spawn+publish: a connection task that
        // fails immediately can only run its teardown after `Connected` is
        // visible, and its generation-tagged drain cannot touch newer work.
        let mut state = self.inner.state.lock().await;
        let task = tokio::spawn(run_connection(socket, self.inner.clone(), out_rx, generation));
        *state = ConnState::Connected {
            out: out_tx,
            abort: task.abort_handle(),
            generation,
        };
        drop(state);
        Ok(())
    }

    /// Drop the current socket without a close frame and open a fresh one on
    /// the same session. In-flight calls and subscriptions fail.
    pub async fn reconnect(&self) -> Result<()> {
        if self.inner.identity_check {
            // POC clients prove identity on every connection: a server
            // swapped in on the same address (restart, different home)
            // must not inherit this session.
            let check = fetch_descriptor(
                &self.inner.http,
                &self.inner.origin,
                Some(&self.inner.descriptor.environment_id),
            )
            .await;
            if let Err(error) = check {
                self.drop_socket().await;
                return Err(error);
            }
        }
        self.drop_socket().await;
        self.connect_ws().await
    }

    /// Abruptly drop the socket (spike test hook). Pending work fails with a
    /// transport error; the session token is kept for [`Client::reconnect`].
    pub async fn force_disconnect(&self) -> Result<()> {
        self.drop_socket().await;
        Ok(())
    }

    async fn drop_socket(&self) {
        // State first: registrations after this point fail generation
        // revalidation instead of orphaning on the dead connection. The
        // generation-tagged drain then fails exactly the old work.
        let previous = {
            let mut state = self.inner.state.lock().await;
            std::mem::replace(&mut *state, ConnState::Disconnected)
        };
        if let ConnState::Connected {
            abort, generation, ..
        } = previous
        {
            abort.abort();
            self.inner
                .fail_generation(generation, Error::Transport("socket dropped".into()))
                .await;
        }
    }

    /// Gracefully close the socket and fail pending work. The client cannot
    /// be reused afterwards; use [`Client::resume`] for a fresh session.
    pub async fn close(&self) -> Result<()> {
        let previous = {
            let mut state = self.inner.state.lock().await;
            std::mem::replace(&mut *state, ConnState::Closed)
        };
        if let ConnState::Connected {
            out, generation, ..
        } = previous
        {
            let _ = out.send(OutCmd::Close).await;
            self.inner
                .fail_generation(generation, Error::Disconnected)
                .await;
        }
        Ok(())
    }

    fn next_request_id(&self) -> u64 {
        self.inner.next_id.fetch_add(1, Ordering::SeqCst)
    }

    /// Unary RPC call. A server `Exit` failure is [`Error::Rpc`].
    pub async fn call(&self, tag: &str, payload: Value) -> Result<Value> {
        let (out, generation) = self.inner.out_sender().await?;
        let id = self.next_request_id();
        let (tx, rx) = oneshot::channel();
        // Register before sending so a fast reply cannot race the maps, then
        // revalidate the generation: a drop between capture and insert must
        // not orphan this entry on a dead connection.
        self.inner.calls.lock().await.insert(id, (generation, tx));
        if !self.inner.is_current_generation(generation).await {
            self.inner.calls.lock().await.remove(&id);
            return Err(Error::Disconnected);
        }
        if let Err(error) = send_on(&out, encode_request(id, tag, payload)).await {
            self.inner.calls.lock().await.remove(&id);
            return Err(error);
        }
        match rx.await {
            Ok(result) => result,
            Err(_) => Err(Error::Disconnected),
        }
    }

    /// Streaming RPC subscription. Values arrive through [`Subscription::next`].
    pub async fn subscribe(&self, tag: &str, payload: Value) -> Result<Subscription> {
        let (out, generation) = self.inner.out_sender().await?;
        let id = self.next_request_id();
        let (tx, rx) = mpsc::channel::<Result<Value>>(SUBSCRIPTION_QUEUE_CAPACITY);
        self.inner.subs.lock().await.insert(id, (generation, tx));
        if !self.inner.is_current_generation(generation).await {
            self.inner.subs.lock().await.remove(&id);
            return Err(Error::Disconnected);
        }
        if let Err(error) = send_on(&out, encode_request(id, tag, payload)).await {
            self.inner.subs.lock().await.remove(&id);
            return Err(error);
        }
        Ok(Subscription {
            inner: self.inner.clone(),
            request_id: id,
            rx,
            ended: false,
        })
    }
}

/// One streaming subscription. Dropping it without [`Subscription::interrupt`]
/// detaches locally; the server keeps its stream until the socket closes.
pub struct Subscription {
    inner: Arc<ClientInner>,
    request_id: u64,
    rx: mpsc::Receiver<Result<Value>>,
    ended: bool,
}

impl Subscription {
    /// Next streamed value. Clean server end and local interrupt both report
    /// [`Error::SubscriptionEnded`]; a failure `Exit` reports [`Error::Rpc`].
    pub async fn next(&mut self) -> Result<Value> {
        if self.ended {
            return Err(Error::SubscriptionEnded);
        }
        match self.rx.recv().await {
            Some(Ok(value)) => Ok(value),
            Some(Err(error)) => {
                self.ended = true;
                Err(error)
            }
            None => {
                self.ended = true;
                Err(Error::SubscriptionEnded)
            }
        }
    }

    /// Interrupt the server stream and detach locally (best-effort send).
    pub async fn interrupt(&mut self) -> Result<()> {
        if self.ended {
            return Ok(());
        }
        self.ended = true;
        self.inner.subs.lock().await.remove(&self.request_id);
        // Effect's client races the interrupt write against 1s; the server
        // stream exits on socket teardown regardless.
        let _ = tokio::time::timeout(
            Duration::from_secs(1),
            self.inner.send_text(encode_interrupt(self.request_id)),
        )
        .await;
        Ok(())
    }

    pub fn request_id(&self) -> u64 {
        self.request_id
    }
}

#[allow(unused_assignments)]
async fn run_connection(
    socket: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    inner: Arc<ClientInner>,
    mut out_rx: mpsc::Receiver<OutCmd>,
    generation: u64,
) {
    use tokio_tungstenite::tungstenite::protocol::frame::coding::CloseCode;
    let mut socket = socket;
    let mut reassembler = FrameReassembler::default();
    let mut last_frame_at = tokio::time::Instant::now();
    let mut ping_timer = tokio::time::interval(PING_INTERVAL);
    let mut watchdog = tokio::time::interval(Duration::from_secs(1));
    let _ = ping_timer.tick().await;
    let _ = watchdog.tick().await;
    let mut teardown: Option<Error> = None;

    'outer: loop {
        tokio::select! {
            incoming = socket.next() => {
                match incoming {
                    Some(Ok(message)) => {
                        last_frame_at = tokio::time::Instant::now();
                        match message {
                            WsMessage::Text(text) => {
                                inner.stats.frames_received.fetch_add(1, Ordering::Relaxed);
                                if text.starts_with(PART_PREFIX) {
                                    inner.stats.split_parts_received.fetch_add(1, Ordering::Relaxed);
                                }
                                let had_pending = reassembler.has_pending();
                                match reassembler.push(&text) {
                                    Ok(Some(whole)) => {
                                        if had_pending {
                                            inner.stats.frames_reassembled.fetch_add(1, Ordering::Relaxed);
                                        }
                                        if let Err(error) =
                                            handle_frame(&mut socket, &inner, generation, &whole).await
                                        {
                                            teardown = Some(error);
                                            break 'outer;
                                        }
                                    }
                                    Ok(None) => {}
                                    Err(error) => {
                                        teardown = Some(error);
                                        break 'outer;
                                    }
                                }
                            }
                            WsMessage::Ping(data) => {
                                if socket.send(WsMessage::Pong(data)).await.is_err() {
                                    teardown = Some(Error::Transport("pong write failed".into()));
                                    break 'outer;
                                }
                            }
                            WsMessage::Pong(_) => {
                                inner.stats.pongs_received.fetch_add(1, Ordering::Relaxed);
                            }
                            WsMessage::Close(_) => {
                                teardown = Some(Error::Transport("server closed socket".into()));
                                break 'outer;
                            }
                            WsMessage::Binary(_) => {
                                teardown = Some(Error::Protocol("binary frame".into()));
                                break 'outer;
                            }
                            WsMessage::Frame(_) => {}
                        }
                    }
                    Some(Err(e)) => {
                        teardown = Some(Error::Transport(format!("socket read: {e}")));
                        break 'outer;
                    }
                    None => {
                        teardown = Some(Error::Transport("socket ended".into()));
                        break 'outer;
                    }
                }
            }
            command = out_rx.recv() => {
                match command {
                    Some(OutCmd::Text(text)) => {
                        if socket.send(WsMessage::Text(text.into())).await.is_err() {
                            teardown = Some(Error::Transport("socket write failed".into()));
                            break 'outer;
                        }
                    }
                    Some(OutCmd::Close) => {
                        let _ = socket
                            .send(WsMessage::Close(Some(
                                tokio_tungstenite::tungstenite::protocol::frame::CloseFrame {
                                    code: CloseCode::Normal,
                                    reason: "client closing".into(),
                                },
                            )))
                            .await;
                        teardown = Some(Error::Disconnected);
                        break 'outer;
                    }
                    None => {
                        teardown = Some(Error::Transport("writer dropped".into()));
                        break 'outer;
                    }
                }
            }
            _ = ping_timer.tick() => {
                inner.stats.pings_sent.fetch_add(1, Ordering::Relaxed);
                if socket.send(WsMessage::Text(ENCODED_PING.into())).await.is_err() {
                    teardown = Some(Error::Transport("ping write failed".into()));
                    break 'outer;
                }
            }
            _ = watchdog.tick() => {
                if last_frame_at.elapsed() > PING_TIMEOUT {
                    teardown = Some(Error::Transport("ping timeout".into()));
                    break 'outer;
                }
            }
        }
    }

    let error = teardown.unwrap_or_else(|| Error::Transport("socket ended".into()));
    // Generation-tagged: if a reconnect already replaced this task, only this
    // generation's leftovers fail. An aborted task never reaches here at all;
    // drop_socket owns that drain.
    inner.fail_generation(generation, error).await;
    let mut state = inner.state.lock().await;
    if let ConnState::Connected { generation: current, .. } = &*state
        && *current == generation {
            *state = ConnState::Disconnected;
        }
}

/// Handle one whole JSON frame (single message or batch).
async fn handle_frame(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    inner: &Arc<ClientInner>,
    generation: u64,
    text: &str,
) -> Result<()> {
    let messages = decode_batch(text)?;
    for message in &messages {
        handle_message(socket, inner, generation, message).await?;
    }
    Ok(())
}

async fn handle_message(
    socket: &mut tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    inner: &Arc<ClientInner>,
    generation: u64,
    message: &Value,
) -> Result<()> {
    match message.get("_tag").and_then(Value::as_str) {
        Some("Pong") => {
            inner.stats.pongs_received.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
        Some("Ping") => socket
            .send(WsMessage::Text(ENCODED_PONG.into()))
            .await
            .map_err(|e| Error::Transport(format!("pong write: {e}"))),
        Some("Chunk") => {
            let Some(request_id) = request_id_of(message) else {
                return Ok(());
            };
            let values: Vec<Value> = message
                .get("values")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default();
            let sink = inner
                .subs
                .lock()
                .await
                .get(&request_id)
                .map(|(_, sink)| sink.clone());
            let Some(sink) = sink else { return Ok(()) };
            inner.stats.chunks_received.fetch_add(1, Ordering::Relaxed);
            // Ack only after every value is accepted into the bounded queue.
            // The wait is bounded: a consumer that stops reading saturates
            // only its own subscription (dropped without ack, so the server
            // window stalls that stream), never the whole connection task.
            // 32 slots vs the server's 8-chunk window means a merely slow
            // consumer never reaches this path.
            for value in values {
                match tokio::time::timeout(Duration::from_secs(5), sink.send(Ok(value))).await {
                    Ok(Ok(())) => {}
                    Ok(Err(_)) => return Ok(()),
                    Err(_) => {
                        inner.subs.lock().await.remove(&request_id);
                        return Ok(());
                    }
                }
            }
            inner.stats.acks_sent.fetch_add(1, Ordering::Relaxed);
            socket
                .send(WsMessage::Text(encode_ack(request_id).into()))
                .await
                .map_err(|e| Error::Transport(format!("ack write: {e}")))
        }
        Some("Exit") => {
            let Some(request_id) = request_id_of(message) else {
                return Ok(());
            };
            let exit = message.get("exit").cloned().unwrap_or(Value::Null);
            let result = exit_result(request_id, &exit);
            if let Some((_, tx)) = inner.calls.lock().await.remove(&request_id) {
                let _ = tx.send(result);
                return Ok(());
            }
            if let Some((_, sink)) = inner.subs.lock().await.remove(&request_id) {
                // Success closes the channel (consumer sees SubscriptionEnded
                // after draining); failure delivers the Rpc error first.
                if let Err(error) = result {
                    let _ =
                        tokio::time::timeout(Duration::from_secs(1), sink.send(Err(error))).await;
                }
            }
            Ok(())
        }
        Some("Defect") => {
            let error = Error::Defect {
                defect: message.get("defect").cloned().unwrap_or(Value::Null),
            };
            inner.fail_generation(generation, error).await;
            Ok(())
        }
        Some("ClientProtocolError") => {
            let detail = message
                .get("error")
                .map(|e| e.to_string())
                .unwrap_or_else(|| "client protocol error".into());
            inner
                .fail_generation(generation, Error::Protocol(detail))
                .await;
            Ok(())
        }
        _ => {
            inner.stats.unknown_frames.fetch_add(1, Ordering::Relaxed);
            Ok(())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn origin_validation() {
        assert_eq!(
            validate_origin("http://127.0.0.1:43117").unwrap(),
            "http://127.0.0.1:43117"
        );
        assert_eq!(
            validate_origin("http://127.0.0.1:43117/").unwrap(),
            "http://127.0.0.1:43117"
        );
        for bad in [
            "https://127.0.0.1:43117",
            "http://localhost:43117",
            "http://[::1]:43117",
            "http://127.0.0.1",
            "http://127.0.0.1:0",
            "http://127.0.0.1:43117/ws",
            "http://127.0.0.1:43117?x=1",
            "http://user@127.0.0.1:43117",
            "127.0.0.1:43117",
            "",
        ] {
            assert!(matches!(validate_origin(bad), Err(Error::InvalidOrigin(_))), "{bad}");
        }
    }

    #[test]
    fn descriptor_validation() {
        let raw = |id: &str, protocol: Option<u64>| RawDescriptor {
            environment_id: id.to_string(),
            orchestration_protocol_version: protocol,
            label: None,
            server_version: None,
        };
        assert!(validate_descriptor(raw("env-a", Some(2)), Some("env-a")).is_ok());
        assert!(validate_descriptor(raw("env-a", Some(2)), None).is_ok());
        assert!(matches!(
            validate_descriptor(raw("env-b", Some(2)), Some("env-a")),
            Err(Error::EnvironmentMismatch { .. })
        ));
        // Absent protocol reads as version 1, which this client refuses.
        assert!(matches!(
            validate_descriptor(raw("env-a", None), Some("env-a")),
            Err(Error::IncompatibleProtocol { found: 1 })
        ));
        assert!(matches!(
            validate_descriptor(raw("env-a", Some(3)), Some("env-a")),
            Err(Error::IncompatibleProtocol { found: 3 })
        ));
    }

    #[test]
    fn http_status_mapping() {
        assert!(matches!(http_error(401, String::new()), Error::Unauthorized { .. }));
        assert!(matches!(http_error(403, String::new()), Error::Forbidden { .. }));
        assert!(matches!(http_error(426, String::new()), Error::UpgradeRequired { .. }));
        assert!(matches!(http_error(500, String::new()), Error::Http { status: 500, .. }));
    }

    #[test]
    fn reassembly() {
        let mut r = FrameReassembler::default();
        assert_eq!(r.push("whole").unwrap(), Some("whole".to_string()));
        assert_eq!(r.push("\u{1e}{\"_tag\":").unwrap(), None);
        assert_eq!(r.push("\u{1e}\"Chunk\"").unwrap(), None);
        assert_eq!(
            r.push(",\"values\":[]}").unwrap(),
            Some("{\"_tag\":\"Chunk\",\"values\":[]}".to_string())
        );
        // A fresh message after completion passes through untouched.
        assert_eq!(r.push("next").unwrap(), Some("next".to_string()));
    }

    #[test]
    fn reassembly_bound() {
        let mut r = FrameReassembler::default();
        let part = format!("\u{1e}{}", "x".repeat(MAX_REASSEMBLED_BYTES / 2));
        assert!(r.push(&part).is_ok());
        assert!(r.push(&part).is_ok());
        // One more byte of pending parts crosses the bound.
        assert!(matches!(r.push("\u{1e}y"), Err(Error::Protocol(_))));
    }

    #[test]
    fn batch_and_single_decode() {
        let single = decode_batch("{\"_tag\":\"Pong\"}").unwrap();
        assert_eq!(single.len(), 1);
        let batch = decode_batch("[{\"_tag\":\"Pong\"},{\"_tag\":\"Ping\"}]").unwrap();
        assert_eq!(batch.len(), 2);
        assert!(decode_batch("not json").is_err());
    }

    #[test]
    fn request_encoding_is_single_object() {
        let encoded: Value =
            serde_json::from_str(&encode_request(7, "server.probe", json!({}))).unwrap();
        assert_eq!(
            encoded,
            json!({"_tag":"Request","id":7,"tag":"server.probe","payload":{},"headers":[]})
        );
        let ack: Value = serde_json::from_str(&encode_ack(7)).unwrap();
        assert_eq!(ack, json!({"_tag":"Ack","requestId":7}));
        let interrupt: Value = serde_json::from_str(&encode_interrupt(7)).unwrap();
        assert_eq!(interrupt, json!({"_tag":"Interrupt","requestId":7}));
    }

    #[test]
    fn exit_decoding() {
        let ok = exit_result(1, &json!({"_tag":"Success","value":{"sequence":9}})).unwrap();
        assert_eq!(ok["sequence"], 9);

        let failure = json!({
            "_tag":"Failure",
            "cause":[
                {"_tag":"Fail","error":{"_tag":"OrchestrationV2DispatchCommandError","message":"bad"}},
                {"_tag":"Die","defect":"boom"},
                {"_tag":"Interrupt","fiberId":3},
            ]
        });
        let err = exit_result(4, &failure).unwrap_err();
        assert_eq!(err.fail_tag(), Some("OrchestrationV2DispatchCommandError"));
        match &err {
            Error::Rpc { request_id, causes } => {
                assert_eq!(*request_id, 4);
                assert_eq!(causes.len(), 3);
            }
            other => panic!("expected Rpc, got {other:?}"),
        }
    }
}
