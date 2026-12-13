//! PK-009 POC transport and storage.
//!
//! # Published API (for the session-actor and shell authors)
//!
//! ```ignore
//! use std::path::Path;
//! use kcode_rpc::poc::{self, Endpoint, Saved};
//!
//! let local: Endpoint = poc::discover(Path::new(home)).await?;
//! let remote_ep: Endpoint = poc::remote("https://server.example:43117").await?;
//! let saved_ep: Endpoint = poc::remote("http://192.168.1.5:43117").await?;
//!
//! let client = poc::pair(&local, pairing_code).await?;
//! poc::save(Path::new(home), &Saved { endpoint: local.clone(), token: client.token().to_string() })?;
//! let saved: Option<Saved> = poc::load(Path::new(home))?;
//! if let Some(saved) = saved {
//!     let client = poc::resume(&saved.endpoint, &saved.token).await?;
//! }
//! // PK-011 permanent pairing: remember a reusable code, then resume
//! // with the saved bearer first (exactly one OAuth exchange, only on
//! // a typed bearer 401 against a code bound to this server). The
//! // caller saves the returned token with `save` above, as with `pair`.
//! let client = poc::pair_remember(Path::new(home), &local, pairing_code).await?;
//! let client = poc::resume_saved(Path::new(home), &local, &saved.token).await?;
//! match poc::classify_error(&err) {
//!     poc::ErrorKind::PermanentCodeRejected => { /* prompt to pair again */ }
//!     _ => {}
//! }
//! poc::forget(Path::new(home))?; // Disconnect: forget the saved server
//! poc::forget_server(Path::new(home), &local)?; // Forget one named server
//! ```
//!
//! All functions in this module return `Result<T, String>` with safe UI
//! descriptions: server response bodies, transport error text, pairing
//! codes and tokens never appear in the strings.
//!
//! # Rules
//!
//! - No proxies (environment proxy variables are ignored), no redirects
//!   (any 3xx is an error), no credentials in URLs, no TLS downgrade: an
//!   `https` origin never falls back to `http`, and an https failure is
//!   final. HTTPS/WSS use native-tls with full certificate and hostname
//!   validation against the system trust store.
//! - Plain `http` is allowed only for explicitly entered loopback, LAN or
//!   Tailnet targets: loopback IPs and `localhost`, RFC1918/link-local
//!   addresses, the `100.64.0.0/10` Tailnet range, `*.ts.net` and `.local`
//!   names, and single-label LAN hostnames. A public host over plain http
//!   is rejected. A bare `host[:port]` without a scheme is treated as
//!   http only when the host qualifies above; there is no probing or
//!   scheme guessing beyond that deterministic rule.
//! - [`parse_server_url`] is the pure common policy helper shared with
//!   the connect panel: same parser, same host classification, no I/O.
//!   It returns the normalized origin and host [`HostKind`] (including
//!   `Public`, so the panel can warn); [`parse_origin`] additionally
//!   rejects plain HTTP to a public host for transport use. Only
//!   canonical dotted-quad IPv4 and ordinary IPv6 literals are accepted
//!   as IP hosts: shorthand, decimal-integer, hexadecimal and octal
//!   IPv4 spellings, and IPv4-mapped IPv6 (`::ffff:0:0/96`) forms, are
//!   rejected instead of being canonicalized into an eligible LAN or
//!   loopback destination.
//! - Local discovery reads only
//!   `<home>/.kcode/userdata/server-runtime.json` as a hint, constrains it
//!   to loopback http, requires version 1, a valid port and a live
//!   recorded pid (read-only liveness check only), then checks the
//!   public environment descriptor (orchestration protocol 2). A pid
//!   alone proves nothing and is not authentication: liveness only
//!   rules out a stale record left by a killed server, whose port
//!   another process may now own.
//! - `pair` and `resume` re-fetch the descriptor on every connection and
//!   require the environment id to match the endpoint; clients created
//!   here also re-validate on every `reconnect()`. The environment id
//!   is a public identifier from an unauthenticated descriptor fetch:
//!   matching it only detects a mismatch. It is not identity
//!   authentication, in particular not over LAN HTTP, where any host
//!   on that LAN can serve a descriptor carrying the same public id.
//! - Storage lives under `<home>/Library/Application Support/KCode GPUI/`
//!   (directory mode 0700, file mode 0600), written atomically via a
//!   uniquely named same-directory temp file and rename. Any symlink
//!   component under `home` (Library, Application Support, KCode GPUI,
//!   or the session file) refuses save, load and forget alike.
//!   `save` stores only the session token, never a pairing code.
//!   `home` is the user's home directory (or a disposable fixture home in
//!   tests); this module never reads the pairing store of any other app.
//! - Permanent pairing (PK-011): `pair_remember` persists a code only
//!   after a fully successful pairing and only when the entered code
//!   normalizes to a permanent code under the contracts rule
//!   (whitespace and hyphens removed, uppercase, the `KCP` prefix plus
//!   exactly 32 contract-alphabet characters). Lowercase, spaced and
//!   misgrouped spellings are normalized to the compact form before
//!   validation, exchange and storage. One-use codes are never
//!   persisted. Remembered codes live in a
//!   separate `pairing.json` as entries bound to environment id and
//!   exact normalized origin; pairing another server adds an entry
//!   and preserves prior ones, and any failed pairing leaves the file
//!   untouched. `resume_saved` tries the saved bearer first: only a
//!   typed bearer 401 (WebSocket upgrade) may trigger exactly one
//!   OAuth exchange, and only with an entry matching the
//!   descriptor-checked environment and origin (a discovered loopback
//!   entry may follow a port move on the same loopback host/scheme
//!   when the environment checks out; there is no other cross-origin
//!   fallback, so a remembered code is never sent to an arbitrary
//!   origin override). A 401 from that exchange is a permanent
//!   rejection: only the rejected entry is removed and the error is
//!   [`PERMANENT_PAIRING_CODE_REJECTED_MESSAGE`] (classifiable as
//!   [`ErrorKind::PermanentCodeRejected`]); if removing that entry
//!   fails, the distinct sanitized storage failure
//!   [`PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE`] advises
//!   forgetting the saved server to clean the rejected code up
//!   instead of claiming it was removed. Offline, 5xx, bearer 403,
//!   protocol and descriptor failures never exchange and never
//!   delete, and a pairing-storage read failure surfaces as a storage
//!   error instead of looking like an empty store. `forget` forgets
//!   the currently saved server (session plus its pairing entry),
//!   retaining other servers' codes; `forget_server` does the same
//!   for a named endpoint. Both also remove this module's own temp
//!   files.

use std::fmt;
use std::io::Write as _;
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::str::FromStr;

use serde_json::{Value, json};

use super::{Client, Descriptor, Error as RpcError};

/// A validated server endpoint. Contains no secrets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Endpoint {
    /// Normalized `http(s)://host[:port]` origin, no trailing slash.
    pub origin: String,
    pub environment_id: String,
    pub server_version: String,
    /// True when the origin host is loopback.
    pub local: bool,
}

/// A saved POC session: where to reconnect and the bearer token for it.
/// This shape never contains a pairing code (see `pair_remember` for
/// the separate permanent-code store). `Debug` redacts the token.
#[derive(Clone, PartialEq, Eq)]
pub struct Saved {
    pub endpoint: Endpoint,
    pub token: String,
}

impl fmt::Debug for Saved {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Saved")
            .field("endpoint", &self.endpoint)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// Map an internal client error to a safe UI description. Raw server
/// bodies and transport details (which can echo request data) are dropped.
fn safe(error: &RpcError) -> String {
    match error {
        RpcError::InvalidOrigin(_) => "server address is not valid".to_string(),
        RpcError::EnvironmentMismatch { .. } => {
            "server identity does not match the saved server".to_string()
        }
        RpcError::IncompatibleProtocol { .. } => {
            "server protocol is not supported by this app".to_string()
        }
        RpcError::Unauthorized { .. } => "server rejected the credentials".to_string(),
        RpcError::Forbidden { .. } => "server forbade the request".to_string(),
        RpcError::UpgradeRequired { .. } => "server protocol is out of date".to_string(),
        RpcError::Http { status, .. } => format!("server returned HTTP {status}"),
        RpcError::UnsupportedTokenType(_) => "server issued an unsupported credential".to_string(),
        RpcError::Protocol(_) => "server sent an invalid response".to_string(),
        RpcError::Transport(_) => "could not reach the server".to_string(),
        RpcError::Disconnected => "connection closed".to_string(),
        RpcError::SubscriptionEnded => "stream ended".to_string(),
        RpcError::Rpc { .. } => "server reported an error".to_string(),
        RpcError::Defect { .. } => "server reported an internal error".to_string(),
    }
}

fn invalid_address() -> String {
    "server address is not valid".to_string()
}

/// Exact user-facing message when a remembered permanent pairing code
/// is rejected by the server during [`resume_saved`]. Compare against
/// this constant, or use [`classify_error`].
pub const PERMANENT_PAIRING_CODE_REJECTED_MESSAGE: &str =
    "Permanent pairing code rejected. Pair again.";

/// Exact user-facing message when a remembered permanent pairing
/// code was rejected by the server during [`resume_saved`] but the
/// rejected entry could not be removed from pairing storage.
/// Classifiable as [`ErrorKind::StorageInvalid`]; unlike
/// [`PERMANENT_PAIRING_CODE_REJECTED_MESSAGE`] it never claims the
/// code at hand was forgotten, and it advises forgetting the saved
/// server to clean the rejected code up.
pub const PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE: &str =
    "rejected pairing code could not be removed; forget the saved server to clean it up";

/// Stable, safe classification of the `String` errors returned by this
/// module, for the session actor. Variants carry no server body,
/// transport detail, pairing code or token text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ErrorKind {
    /// Server address failed parsing or the plain-HTTP policy.
    InvalidAddress,
    /// A user-entered pairing code was empty or not well formed.
    InvalidCode,
    /// The endpoint carried no environment identity to check against.
    IdentityUnavailable,
    /// The live descriptor is a different environment than expected.
    EnvironmentMismatch,
    /// The live descriptor speaks an unsupported orchestration protocol.
    IncompatibleProtocol,
    /// Typed HTTP 401: a pairing code or bearer token was rejected.
    CredentialsRejected,
    /// The remembered permanent code itself was rejected (typed 401
    /// from the OAuth exchange in [`resume_saved`]); that entry alone
    /// has been removed. Prompt the user to pair again.
    PermanentCodeRejected,
    /// Typed HTTP 403.
    Forbidden,
    /// The server requires a protocol upgrade (HTTP 426).
    UpgradeRequired,
    /// Offline, timeout, connection loss, or HTTP 408/429/5xx. Safe to
    /// retry later; stored credentials are preserved.
    Transient,
    /// Any other non-success HTTP status from the server.
    ServerHttpError,
    /// The server sent a response this client cannot use, or issued an
    /// unsupported credential type.
    Protocol,
    /// Saved session or pairing storage is corrupt, unreadable, or
    /// could not be stored or removed.
    StorageInvalid,
    /// A message this module does not produce; treat it as opaque and
    /// show the string.
    Unknown,
}

impl ErrorKind {
    /// True only for [`ErrorKind::Transient`]: retrying later may work
    /// and no stored credential was consumed or removed.
    pub fn is_transient(&self) -> bool {
        matches!(self, ErrorKind::Transient)
    }

    /// True only for [`ErrorKind::PermanentCodeRejected`].
    pub fn requires_pairing(&self) -> bool {
        matches!(self, ErrorKind::PermanentCodeRejected)
    }
}

/// Classify a safe error string returned by this module into its
/// stable [`ErrorKind`]. Matching is on the exact sanitized messages
/// this module produces (plus the `server returned HTTP <status>`
/// prefix); anything else is [`ErrorKind::Unknown`].
pub fn classify_error(message: &str) -> ErrorKind {
    match message {
        "server address is not valid"
        | "server address must not contain credentials"
        | "plain HTTP is only allowed for loopback, LAN or Tailnet servers; use HTTPS"
        | "enter a full https:// address for a public server" => ErrorKind::InvalidAddress,
        "enter the pairing code" | "pairing code is not valid" => ErrorKind::InvalidCode,
        "server identity is not available" => ErrorKind::IdentityUnavailable,
        "server identity does not match the saved server" => ErrorKind::EnvironmentMismatch,
        "server protocol is not supported by this app" => ErrorKind::IncompatibleProtocol,
        "server rejected the credentials" => ErrorKind::CredentialsRejected,
        PERMANENT_PAIRING_CODE_REJECTED_MESSAGE => ErrorKind::PermanentCodeRejected,
        "server forbade the request" => ErrorKind::Forbidden,
        "server protocol is out of date" => ErrorKind::UpgradeRequired,
        "could not reach the server" | "connection closed" | "stream ended" => ErrorKind::Transient,
        "server issued an unsupported credential" | "server sent an invalid response" => {
            ErrorKind::Protocol
        }
        "saved session is not valid"
        | "saved session could not be stored"
        | "saved session could not be read"
        | "saved session could not be removed"
        | "saved pairing code is not valid"
        | "pairing code could not be stored"
        | PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE => ErrorKind::StorageInvalid,
        _ => match message.strip_prefix("server returned HTTP ") {
            Some(rest) => match rest.trim().parse::<u16>() {
                Ok(408) | Ok(429) | Ok(500..=599) => ErrorKind::Transient,
                Ok(426) => ErrorKind::UpgradeRequired,
                Ok(_) => ErrorKind::ServerHttpError,
                Err(_) => ErrorKind::Unknown,
            },
            None => ErrorKind::Unknown,
        },
    }
}

/// Host classification for the plain-HTTP policy. This is the one
/// classification the connect panel and the transport both use.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKind {
    Loopback,
    /// Private/LAN/Tailnet: plain http allowed for explicit entry.
    CleartextLan,
    Public,
}

fn parse_ip(host: &str) -> Option<IpAddr> {
    let bare = host
        .strip_prefix('[')
        .and_then(|h| h.strip_suffix(']'))
        .unwrap_or(host);
    IpAddr::from_str(bare).ok()
}

fn classify_host(host: &str) -> Result<HostKind, String> {
    if let Some(ip) = parse_ip(host) {
        return classify_ip(ip);
    }
    let name = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
    if name.is_empty()
        || name.len() > 253
        || !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.')
        || name.split('.').any(|label| {
            label.is_empty() || label.len() > 63 || label.starts_with('-') || label.ends_with('-')
        })
    {
        return Err(invalid_address());
    }
    if name == "localhost" {
        return Ok(HostKind::Loopback);
    }
    if name.ends_with(".ts.net") || name.ends_with(".local") || !name.contains('.') {
        return Ok(HostKind::CleartextLan);
    }
    Ok(HostKind::Public)
}

fn classify_ip(ip: IpAddr) -> Result<HostKind, String> {
    match ip {
        IpAddr::V4(v4) => {
            if v4.is_unspecified() || v4.is_multicast() || v4 == std::net::Ipv4Addr::BROADCAST {
                return Err(invalid_address());
            }
            if v4.is_loopback() {
                return Ok(HostKind::Loopback);
            }
            let octets = v4.octets();
            let tailnet_cgnat = octets[0] == 100 && (64..=127).contains(&octets[1]);
            if v4.is_private() || v4.is_link_local() || tailnet_cgnat {
                return Ok(HostKind::CleartextLan);
            }
            Ok(HostKind::Public)
        }
        IpAddr::V6(v6) => {
            if v6.is_unspecified() || v6.is_multicast() {
                return Err(invalid_address());
            }
            // IPv4-mapped IPv6 (`::ffff:0:0/96`) is never an eligible
            // destination in either spelling (dotted or hex groups):
            // it must not inherit the embedded IPv4 host's LAN or
            // loopback eligibility.
            let segments = v6.segments();
            if segments[..5] == [0, 0, 0, 0, 0] && segments[5] == 0xffff {
                return Err(invalid_address());
            }
            if v6.is_loopback() {
                return Ok(HostKind::Loopback);
            }
            let first = v6.segments()[0];
            let unique_local = first & 0xfe00 == 0xfc00;
            let link_local = first & 0xffc0 == 0xfe80;
            if unique_local || link_local {
                return Ok(HostKind::CleartextLan);
            }
            Ok(HostKind::Public)
        }
    }
}

/// A parsed, policy-checked origin. `origin` is the normalized
/// `scheme://host[:port]` form only: no credentials, path, query or
/// fragment can appear in it, so it is safe to `Debug`-format.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParsedOrigin {
    pub origin: String,
    pub https: bool,
    pub loopback: bool,
    pub host_kind: HostKind,
}

/// The host exactly as typed (before URL canonicalization), for spotting
/// non-canonical numeric IPv4 spellings the URL parser would rewrite.
fn typed_host(raw: &str) -> Option<String> {
    let authority = raw.split_once("://")?.1;
    let authority = authority.split(['/', '?', '#']).next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    if let Some(rest) = authority.strip_prefix('[') {
        rest.split(']').next().map(str::to_string)
    } else {
        Some(authority.split(':').next().unwrap_or("").to_string())
    }
}

/// Reject a host whose canonical form is an IPv4 address but whose typed
/// spelling is not that canonical dotted quad: shorthand (`127.1`,
/// `192.168.1`), decimal-integer (`2130706433`), hexadecimal
/// (`0x7f000001`) and octal/leading-zero forms. Canonical LAN and
/// loopback IPv4 literals are unaffected.
fn reject_noncanonical_ipv4(raw: &str, canonical_host: &str) -> Result<(), String> {
    if let Some(IpAddr::V4(v4)) = parse_ip(canonical_host) {
        let typed = typed_host(raw).unwrap_or_default().to_ascii_lowercase();
        if typed != v4.to_string() {
            return Err(invalid_address());
        }
    }
    Ok(())
}

/// Parse and policy-check a full `http(s)://` URL into its normalized
/// origin and host class. Pure: no I/O, no DNS. Plain HTTP to a public
/// host is *reported* (`host_kind == HostKind::Public`), not rejected,
/// so callers such as the connect panel can warn on it with the same
/// classification the transport enforces. Everything else the
/// transport rejects — credentials, query, fragment, path, bad port,
/// invalid or non-canonical numeric host forms — is rejected here too.
pub fn parse_server_url(raw: &str) -> Result<ParsedOrigin, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err(invalid_address());
    }
    let url = reqwest::Url::parse(trimmed).map_err(|_| invalid_address())?;
    let https = match url.scheme() {
        "http" => false,
        "https" => true,
        _ => return Err(invalid_address()),
    };
    if !url.username().is_empty() || url.password().is_some() {
        return Err("server address must not contain credentials".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(invalid_address());
    }
    let path = url.path();
    if !path.is_empty() && path != "/" {
        return Err(invalid_address());
    }
    let host = url.host_str().ok_or_else(invalid_address)?;
    if host.is_empty() || url.port() == Some(0) {
        return Err(invalid_address());
    }
    reject_noncanonical_ipv4(trimmed, host)?;
    let kind = classify_host(host)?;
    let display_host = match parse_ip(host) {
        Some(IpAddr::V6(v6)) => format!("[{v6}]"),
        Some(ip) => ip.to_string(),
        None => host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase(),
    };
    let scheme = if https { "https" } else { "http" };
    let origin = match url.port() {
        Some(port) => format!("{scheme}://{display_host}:{port}"),
        None => format!("{scheme}://{display_host}"),
    };
    Ok(ParsedOrigin {
        loopback: kind == HostKind::Loopback,
        origin,
        https,
        host_kind: kind,
    })
}

/// Parse a full `http(s)://` origin for transport use (explicit remote
/// entry and re-validating stored endpoints): [`parse_server_url`] plus
/// the transport rule that plain HTTP to a public host is rejected.
fn parse_origin(raw: &str) -> Result<ParsedOrigin, String> {
    let parsed = parse_server_url(raw)?;
    if !parsed.https && parsed.host_kind == HostKind::Public {
        return Err(
            "plain HTTP is only allowed for loopback, LAN or Tailnet servers; use HTTPS"
                .to_string(),
        );
    }
    Ok(parsed)
}

fn authority_host(authority: &str) -> &str {
    if let Some(rest) = authority.strip_prefix('[') {
        match rest.find(']') {
            Some(end) => &authority[..end + 2],
            None => authority,
        }
    } else {
        authority.split(':').next().unwrap_or(authority)
    }
}

/// Parse user-entered remote input. A bare `host[:port]` is treated as
/// plain http only for hosts that qualify for cleartext; public hosts
/// must be entered with an explicit `https://` scheme.
fn parse_remote_input(raw: &str) -> Result<ParsedOrigin, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err(invalid_address());
    }
    if trimmed.contains("://") {
        return parse_origin(trimmed);
    }
    let authority = trimmed.strip_suffix('/').unwrap_or(trimmed);
    if authority.contains(['/', '?', '#', '@']) {
        return Err(invalid_address());
    }
    match classify_host(authority_host(authority))? {
        HostKind::Loopback | HostKind::CleartextLan => parse_origin(&format!("http://{authority}")),
        HostKind::Public => Err("enter a full https:// address for a public server".to_string()),
    }
}

async fn fetch_validated(
    http: &reqwest::Client,
    parsed: &ParsedOrigin,
    expected_environment_id: &str,
) -> Result<Descriptor, String> {
    let result = if expected_environment_id.is_empty() {
        super::fetch_descriptor_any(http, &parsed.origin).await
    } else {
        super::fetch_descriptor(http, &parsed.origin, Some(expected_environment_id)).await
    };
    result.map_err(|e| safe(&e))
}

fn endpoint_from(parsed: &ParsedOrigin, descriptor: &Descriptor) -> Endpoint {
    Endpoint {
        origin: parsed.origin.clone(),
        environment_id: descriptor.environment_id.clone(),
        server_version: descriptor.server_version.clone().unwrap_or_default(),
        local: parsed.loopback,
    }
}

/// Read and parse `<home>/.kcode/userdata/server-runtime.json` once.
/// Every check in discovery (version, port, pid liveness, loopback
/// origin) runs against this single snapshot, so a record rewritten
/// mid-discovery cannot pair a live pid with a different port.
fn local_runtime_value(home: &Path) -> Result<Value, String> {
    let path = home
        .join(".kcode")
        .join("userdata")
        .join("server-runtime.json");
    if let Ok(meta) = std::fs::symlink_metadata(&path)
        && meta.file_type().is_symlink()
    {
        return Err("local server not found".to_string());
    }
    let text = std::fs::read_to_string(&path).map_err(|_| "local server not found".to_string())?;
    serde_json::from_str(&text).map_err(|_| "local server status is invalid".to_string())
}

/// Parse the loopback origin hinted by a parsed runtime record. Pure:
/// no I/O. The record is a hint only; the descriptor fetch in
/// [`discover`] checks the responding server.
fn parse_local_origin(value: &Value) -> Result<ParsedOrigin, String> {
    if let Some(version) = value.get("version").and_then(Value::as_u64)
        && version != 1
    {
        return Err("local server status is invalid".to_string());
    }
    if let Some(origin) = value
        .get("origin")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
    {
        // The hint is honoured only for an actual numeric loopback host
        // or the literal name `localhost` (mapped to 127.0.0.1). No
        // *.localhost or other DNS name is trusted from a local file.
        let url = reqwest::Url::parse(origin)
            .map_err(|_| "local server status is invalid".to_string())?;
        let host = url
            .host_str()
            .ok_or_else(|| "local server status is invalid".to_string())?;
        let origin_port = url
            .port_or_known_default()
            .ok_or_else(|| "local server status is invalid".to_string())?;
        if let Some(file_port) = value.get("port").and_then(Value::as_u64)
            && file_port != u64::from(origin_port)
        {
            return Err("local server status is invalid".to_string());
        }
        let parsed = parse_origin(origin)?;
        if parsed.https || !parsed.loopback {
            return Err("local server status is invalid".to_string());
        }
        if host.eq_ignore_ascii_case("localhost") {
            return parse_origin(&format!("http://127.0.0.1:{origin_port}"));
        }
        let numeric_loopback =
            parse_ip(host).is_some_and(|ip| matches!(classify_ip(ip), Ok(HostKind::Loopback)));
        if !numeric_loopback {
            return Err("local server status is invalid".to_string());
        }
        return Ok(parsed);
    }
    let port = value
        .get("port")
        .and_then(Value::as_u64)
        .ok_or_else(|| "local server status is invalid".to_string())?;
    if port == 0 || port > 65535 {
        return Err("local server status is invalid".to_string());
    }
    parse_origin(&format!("http://127.0.0.1:{port}"))
}

/// Whether `pid` names a live process, by read-only query only: no
/// signal is sent and no process is controlled. Says nothing about
/// which process it is; a pid is never authentication.
#[cfg(target_os = "macos")]
fn pid_exists(pid: i32) -> bool {
    #[link(name = "proc")]
    unsafe extern "C" {
        fn proc_pidpath(pid: i32, buffer: *mut std::ffi::c_void, buffersize: u32) -> i32;
    }
    let mut buffer = [0u8; 4096];
    // proc_pidpath returns the path length (> 0) for a live pid and 0
    // when no such process exists.
    unsafe {
        proc_pidpath(
            pid,
            buffer.as_mut_ptr().cast::<std::ffi::c_void>(),
            buffer.len() as u32,
        ) > 0
    }
}

#[cfg(not(target_os = "macos"))]
fn pid_exists(_pid: i32) -> bool {
    false
}

/// The loopback origin hinted by the runtime record for `home`,
/// parsed from a single read of that record. Test-only: production
/// discovery goes through [`live_local_origin`], which also requires
/// the recorded server to be live.
#[cfg(test)]
fn local_origin(home: &Path) -> Result<ParsedOrigin, String> {
    let value = local_runtime_value(home)?;
    parse_local_origin(&value)
}

/// Require a parsed runtime record to describe a still-live server:
/// version 1, a valid port and a positive pid naming a live process.
/// A killed server leaves its record behind and another process may
/// own its port by now, so a stale record must never be dialled.
/// Liveness is a stale-record check only, never authentication.
fn checked_live_record(value: &Value) -> Result<(), String> {
    if value.get("version").and_then(Value::as_u64) != Some(1) {
        return Err("local server status is invalid".to_string());
    }
    let port = value.get("port").and_then(Value::as_u64);
    if !matches!(port, Some(1..=65535)) {
        return Err("local server status is invalid".to_string());
    }
    let pid = value
        .get("pid")
        .and_then(Value::as_i64)
        .filter(|pid| *pid > 0 && *pid <= i64::from(i32::MAX))
        .ok_or_else(|| "local server status is invalid".to_string())?;
    if !pid_exists(pid as i32) {
        return Err("local server not found".to_string());
    }
    Ok(())
}

/// The validated loopback origin of the live local server for `home`:
/// one read of the runtime record, liveness-checked, then parsed.
fn live_local_origin(home: &Path) -> Result<ParsedOrigin, String> {
    let value = local_runtime_value(home)?;
    checked_live_record(&value)?;
    parse_local_origin(&value)
}

/// Discover the local KCode server for `home` (the user's home directory,
/// or a disposable fixture home in tests). Reads only
/// `<home>/.kcode/userdata/server-runtime.json`, requires its recorded
/// server process to be live, constrains the result to loopback, and
/// checks the responding server's environment descriptor and
/// orchestration protocol.
pub async fn discover(home: &Path) -> Result<Endpoint, String> {
    let parsed = live_local_origin(home)?;
    let http = super::http_client().map_err(|e| safe(&e))?;
    let descriptor = fetch_validated(&http, &parsed, "").await?;
    Ok(endpoint_from(&parsed, &descriptor))
}

/// Validate an explicitly entered remote server address and check its
/// environment descriptor. No guessing: the entered scheme and host
/// are used exactly as given. The descriptor id is a mismatch check,
/// not identity authentication (see the module docs).
pub async fn remote(url: &str) -> Result<Endpoint, String> {
    let parsed = parse_remote_input(url)?;
    let http = super::http_client().map_err(|e| safe(&e))?;
    let descriptor = fetch_validated(&http, &parsed, "").await?;
    Ok(endpoint_from(&parsed, &descriptor))
}

fn check_code(code: &str) -> Result<&str, String> {
    let code = code.trim();
    if code.is_empty() {
        return Err("enter the pairing code".to_string());
    }
    if code.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("pairing code is not valid".to_string());
    }
    Ok(code)
}

fn check_token(token: &str) -> Result<&str, String> {
    let token = token.trim();
    if token.is_empty() || token.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err("saved session is not valid".to_string());
    }
    Ok(token)
}

/// Contract alphabet for permanent pairing codes
/// (`PAIRING_CODE_ALPHABET` in packages/contracts/src/auth.ts).
const PERMANENT_CODE_ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

/// The compact canonical form of `input` when it is a permanent
/// pairing code per the contracts
/// (`normalizePermanentPairingCode` in
/// `packages/contracts/src/auth.ts`): remove whitespace and hyphens,
/// uppercase, then require the `KCP` prefix followed by exactly 32
/// contract-alphabet characters. Grouping, spacing and case are
/// cosmetic, so lowercase, spaced and misgrouped spellings normalize
/// to the same compact form. Anything else — a wrong prefix, a body
/// of any other length, off-alphabet characters, a bare body, or a
/// one-use code — is `None` and is never persisted by
/// `pair_remember`. This is the one shared permanent-code classifier:
/// the connect panel delegates to [`is_permanent_pairing_code`].
pub fn normalize_permanent_pairing_code(input: &str) -> Option<String> {
    let mut compact = String::new();
    for ch in input.chars() {
        if ch.is_whitespace() || ch == '-' {
            continue;
        }
        for upper in ch.to_uppercase() {
            compact.push(upper);
            if compact.len() > 35 {
                return None;
            }
        }
    }
    if compact.len() != 35 || !compact.starts_with("KCP") {
        return None;
    }
    let body = &compact.as_bytes()[3..];
    body.iter()
        .all(|b| PERMANENT_CODE_ALPHABET.contains(b))
        .then_some(compact)
}

/// Whether `input` normalizes to a permanent pairing code; see
/// [`normalize_permanent_pairing_code`]. The connect panel's code-kind
/// label delegates to this predicate, so the label and the RPC
/// persistence decision can never disagree.
pub fn is_permanent_pairing_code(input: &str) -> bool {
    normalize_permanent_pairing_code(input).is_some()
}

/// One remembered permanent pairing code, bound to one server. `code`
/// is the compact canonical form. `Debug` redacts the code.
#[derive(Clone, PartialEq, Eq)]
struct StoredPairing {
    environment_id: String,
    origin: String,
    code: String,
}

impl fmt::Debug for StoredPairing {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredPairing")
            .field("environment_id", &self.environment_id)
            .field("origin", &self.origin)
            .field("code", &"<redacted>")
            .finish()
    }
}

/// Pair with `endpoint` using a user-entered pairing code (direct code;
/// no URL grant parsing). The endpoint identity is re-validated against
/// the live descriptor before the code is exchanged, and the bearer
/// token is sent only in the Authorization header.
/// A blank endpoint identity is never adopted silently on pair/resume:
/// identity must have been established by discovery/remote entry first.
fn require_identity(endpoint: &Endpoint) -> Result<&str, String> {
    let id = endpoint.environment_id.trim();
    if id.is_empty() {
        return Err("server identity is not available".to_string());
    }
    Ok(id)
}

pub async fn pair(endpoint: &Endpoint, code: &str) -> Result<Client, String> {
    // Accepted permanent input is normalized before code validation,
    // so spaced, lowercase and misgrouped spellings pass; every other
    // code keeps the one-time validation in `check_code`.
    let permanent = normalize_permanent_pairing_code(code);
    let code = match &permanent {
        Some(compact) => compact.as_str(),
        None => check_code(code)?,
    };
    let expected_id = require_identity(endpoint)?;
    let parsed = parse_origin(&endpoint.origin)?;
    let http = super::http_client().map_err(|e| safe(&e))?;
    let descriptor = fetch_validated(&http, &parsed, expected_id).await?;
    let token = super::exchange_grant(&http, &parsed.origin, code, "KCode GPUI")
        .await
        .map_err(|e| safe(&e))?;
    Client::connect_validated(parsed.origin, descriptor, token, http)
        .await
        .map_err(|e| safe(&e))
}

/// Resume a saved session against `endpoint`. Identity is re-validated
/// against the live descriptor on this connection; the token is sent
/// only in the Authorization header.
pub async fn resume(endpoint: &Endpoint, token: &str) -> Result<Client, String> {
    let token = check_token(token)?;
    let expected_id = require_identity(endpoint)?;
    let parsed = parse_origin(&endpoint.origin)?;
    let http = super::http_client().map_err(|e| safe(&e))?;
    let descriptor = fetch_validated(&http, &parsed, expected_id).await?;
    Client::connect_validated(parsed.origin, descriptor, token.to_string(), http)
        .await
        .map_err(|e| safe(&e))
}

/// Error returned when remembered pairing storage cannot be written.
const PAIRING_STORE_ERROR: &str = "pairing code could not be stored";
/// Error used internally when stored pairing data fails validation.
/// The session actor only sees this through `classify_error` when a
/// storage failure surfaces; `resume_saved` never leaks it in place of
/// the bearer result.
const PAIRING_INVALID_ERROR: &str = "saved pairing code is not valid";

/// Remember `code` for `(environment_id, origin)` in `pairing.json`,
/// preserving entries for other servers. Any storage failure leaves
/// the prior file untouched.
fn remember_pairing_code(
    home: &Path,
    environment_id: &str,
    origin: &str,
    compact_code: &str,
) -> Result<(), String> {
    let mut entries = load_pairing_entries(home).map_err(|_| PAIRING_STORE_ERROR.to_string())?;
    entries.retain(|entry| !(entry.environment_id == environment_id && entry.origin == origin));
    entries.push(StoredPairing {
        environment_id: environment_id.to_string(),
        origin: origin.to_string(),
        code: compact_code.to_string(),
    });
    save_pairing_entries(home, &entries)
}

/// Remove exactly the rejected entry (same environment, stored origin
/// and code); every other entry is preserved. A removal failure is
/// returned for the caller to surface, never swallowed as a
/// successful removal.
fn remove_rejected_pairing_code(home: &Path, rejected: &StoredPairing) -> Result<(), String> {
    let mut entries = load_pairing_entries(home)?;
    let before = entries.len();
    entries.retain(|entry| {
        !(entry.environment_id == rejected.environment_id
            && entry.origin == rejected.origin
            && entry.code == rejected.code)
    });
    if entries.len() == before {
        return Ok(());
    }
    save_pairing_entries(home, &entries)
}

/// Pair with `endpoint` like [`pair`], and additionally remember the
/// code when it is a reusable permanent pairing code. The code is
/// persisted only after the pairing fully succeeds (descriptor check,
/// OAuth exchange and socket connect) and only when the entered code
/// normalizes to a permanent code under
/// [`normalize_permanent_pairing_code`] (lowercase, spaced and
/// misgrouped spellings normalize to the compact form before
/// validation and exchange); a one-use code pairs normally under the
/// unchanged one-time validation but is never persisted and leaves
/// any remembered codes untouched. The saved
/// entry is bound to the descriptor-checked environment id and the
/// exact normalized origin; entries for other servers are preserved,
/// as they are on every failure path. If remembering fails after a
/// successful pairing, the client is closed and the storage error is
/// returned instead of a session the caller would believe saved.
pub async fn pair_remember(home: &Path, endpoint: &Endpoint, code: &str) -> Result<Client, String> {
    // Accepted permanent input is normalized before code validation,
    // so spaced, lowercase and misgrouped spellings pass and persist
    // in compact form; every other code keeps the one-time validation
    // in `check_code` and is never persisted.
    let permanent = normalize_permanent_pairing_code(code);
    let exchange_code = match &permanent {
        Some(compact) => compact.as_str(),
        None => check_code(code)?,
    };
    let expected_id = require_identity(endpoint)?;
    let parsed = parse_origin(&endpoint.origin)?;
    let http = super::http_client().map_err(|e| safe(&e))?;
    let descriptor = fetch_validated(&http, &parsed, expected_id).await?;
    let token = super::exchange_grant(&http, &parsed.origin, exchange_code, "KCode GPUI")
        .await
        .map_err(|e| safe(&e))?;
    let client = Client::connect_validated(parsed.origin.clone(), descriptor.clone(), token, http)
        .await
        .map_err(|e| safe(&e))?;
    if let Some(compact) = permanent
        && let Err(error) =
            remember_pairing_code(home, &descriptor.environment_id, &parsed.origin, &compact)
    {
        let _ = client.close().await;
        return Err(error);
    }
    Ok(client)
}

/// Whether a stored `(environment_id, origin)` pair may be used for
/// `current` on the descriptor-checked environment
/// `environment_id`: exact normalized origin, or — for a discovered
/// loopback server only — the same scheme and host with a different
/// port. No other origin drift ever matches, so a remembered code is
/// never sent to an arbitrary origin override.
fn origin_matches_env(
    stored_environment_id: &str,
    stored_origin: &str,
    current: &ParsedOrigin,
    environment_id: &str,
) -> bool {
    if stored_environment_id != environment_id {
        return false;
    }
    if stored_origin == current.origin {
        return true;
    }
    if !current.loopback {
        return false;
    }
    let Ok(stored_parsed) = parse_origin(stored_origin) else {
        return false;
    };
    if !stored_parsed.loopback || stored_parsed.https != current.https {
        return false;
    }
    let (Ok(stored_url), Ok(current_url)) = (
        reqwest::Url::parse(&stored_parsed.origin),
        reqwest::Url::parse(&current.origin),
    ) else {
        return false;
    };
    stored_url.scheme() == current_url.scheme() && stored_url.host_str() == current_url.host_str()
}

/// Whether `stored` may be used for `current`; see `origin_matches_env`.
fn pairing_origin_matches(
    stored: &StoredPairing,
    current: &ParsedOrigin,
    environment_id: &str,
) -> bool {
    origin_matches_env(
        &stored.environment_id,
        &stored.origin,
        current,
        environment_id,
    )
}

/// The remembered entry to use for `current`, preferring an exact
/// origin match over a loopback port-move match.
fn find_pairing_entry<'a>(
    entries: &'a [StoredPairing],
    current: &ParsedOrigin,
    environment_id: &str,
) -> Option<&'a StoredPairing> {
    entries
        .iter()
        .find(|entry| entry.environment_id == environment_id && entry.origin == current.origin)
        .or_else(|| {
            entries
                .iter()
                .find(|entry| pairing_origin_matches(entry, current, environment_id))
        })
}

/// Resume the saved bearer `token` against `endpoint`, falling back to
/// a remembered permanent pairing code only when the bearer itself is
/// rejected. The endpoint and environment identity are re-validated
/// against the live descriptor first, exactly as in [`resume`]; the
/// bearer is attempted before any pairing storage is read. Only a
/// typed bearer 401 (WebSocket upgrade) triggers exactly one OAuth
/// exchange, using a remembered code whose environment id and origin
/// match this descriptor-checked endpoint (loopback port moves on the
/// same loopback host and scheme allowed; see
/// `pairing_origin_matches`). Offline and transport failures, HTTP
/// 5xx, a bearer 403, protocol errors, any other status, and every
/// descriptor failure never trigger an exchange and never remove a
/// remembered code. If the exchange itself is rejected with a typed
/// 401, only that rejected entry is removed and the error is
/// [`PERMANENT_PAIRING_CODE_REJECTED_MESSAGE`]; if that removal
/// itself fails, the error is the distinct storage failure
/// [`PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE`], advising the
/// saved server be forgotten to clean the rejected code up, never
/// the removed claim; any other exchange
/// failure preserves the entry and surfaces its safe description. A
/// pairing-storage read failure after a bearer 401 surfaces visibly
/// as a storage error (never as "no remembered code") and neither
/// exchanges nor deletes. A successful exchange connects with the
/// fresh token and never exchanges twice. The caller persists the
/// returned client's token with [`save`], as with [`pair`]. Failed
/// re-exchanges classify through [`classify_error`]: a transient
/// failure (offline, HTTP 5xx/429/408) is [`ErrorKind::Transient`]
/// with the code preserved for a later resume, a typed 401 is the
/// terminal [`ErrorKind::PermanentCodeRejected`], and every other
/// status keeps the code. Each call makes at most one exchange
/// attempt, so no failure here can loop inside the call; the actor
/// retries transient failures only on a later resume.
pub async fn resume_saved(home: &Path, endpoint: &Endpoint, token: &str) -> Result<Client, String> {
    let token = check_token(token)?;
    let expected_id = require_identity(endpoint)?;
    let parsed = parse_origin(&endpoint.origin)?;
    let http = super::http_client().map_err(|e| safe(&e))?;
    let descriptor = fetch_validated(&http, &parsed, expected_id).await?;
    // Bearer first. Only a typed 401 from the socket upgrade may fall
    // through to the pairing exchange below; every other failure is
    // final and leaves remembered codes untouched.
    let bearer_error = match Client::connect_validated(
        parsed.origin.clone(),
        descriptor.clone(),
        token.to_string(),
        http.clone(),
    )
    .await
    {
        Ok(client) => return Ok(client),
        Err(error @ RpcError::Unauthorized { status: 401, .. }) => error,
        Err(error) => return Err(safe(&error)),
    };
    // A storage read failure surfaces visibly: it is never silently
    // treated as "no remembered code", and it neither exchanges nor
    // deletes anything.
    let entries = load_pairing_entries(home)?;
    let Some(entry) = find_pairing_entry(&entries, &parsed, &descriptor.environment_id) else {
        return Err(safe(&bearer_error));
    };
    let rejected_candidate = entry.clone();
    // Exactly one exchange attempt, against the descriptor-checked
    // origin the bearer was just refused by.
    let fresh_token = match super::exchange_grant(
        &http,
        &parsed.origin,
        &rejected_candidate.code,
        "KCode GPUI",
    )
    .await
    {
        Ok(token) => token,
        Err(RpcError::Unauthorized { .. }) => {
            if remove_rejected_pairing_code(home, &rejected_candidate).is_err() {
                return Err(PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE.to_string());
            }
            return Err(PERMANENT_PAIRING_CODE_REJECTED_MESSAGE.to_string());
        }
        Err(error) => return Err(safe(&error)),
    };
    Client::connect_validated(parsed.origin, descriptor, fresh_token, http)
        .await
        .map_err(|e| safe(&e))
}

#[cfg(test)]
fn store_dir(home: &Path) -> PathBuf {
    home.join("Library")
        .join("Application Support")
        .join("KCode GPUI")
}

#[cfg(test)]
fn store_file(home: &Path) -> PathBuf {
    store_dir(home).join("session.json")
}

fn is_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

/// The store directory under `home`, refusing every component from
/// `Library` down when it is a symlink: a linked parent must never
/// redirect reads or writes outside the GPUI store.
fn checked_store_dir(home: &Path, message: &str) -> Result<PathBuf, String> {
    let mut cur = home.to_path_buf();
    for component in ["Library", "Application Support", "KCode GPUI"] {
        cur.push(component);
        if is_symlink(&cur) {
            return Err(message.to_string());
        }
    }
    Ok(cur)
}

#[cfg(unix)]
fn set_mode(path: &Path, mode: u32, message: &str) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
        .map_err(|_| message.to_string())
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32, _message: &str) -> Result<(), String> {
    Ok(())
}

/// Write `payload` to `file` atomically: a uniquely named same-directory
/// temp file (`tmp_prefix` + pid + wall clock + counter, each component
/// decimal) created with `create_new` at mode 0600, synced, renamed
/// over `file`, then mode-enforced and directory-synced (best effort).
/// A symlink destination is refused. Only a temp this call created is
/// ever removed on failure, so a collision never deletes another
/// process's file.
fn write_atomic(
    dir: &Path,
    file: &Path,
    tmp_prefix: &str,
    payload: &str,
    message: &str,
) -> Result<(), String> {
    if is_symlink(file) {
        return Err(message.to_string());
    }
    static TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(
        "{tmp_prefix}{}-{nanos}-{}",
        std::process::id(),
        TMP_COUNTER.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut f = options.open(&tmp).map_err(|_| message.to_string())?;
    if f.write_all(payload.as_bytes())
        .and_then(|()| f.sync_all())
        .is_err()
    {
        drop(f);
        let _ = std::fs::remove_file(&tmp);
        return Err(message.to_string());
    }
    drop(f);
    if std::fs::rename(&tmp, file).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err(message.to_string());
    }
    set_mode(file, 0o600, message)?;
    if let Ok(dir_file) = std::fs::File::open(dir) {
        let _ = dir_file.sync_all();
    }
    Ok(())
}

/// Persist `session` under `<home>/Library/Application Support/KCode
/// GPUI/session.json` with private permissions, atomically (temp file +
/// rename in the same directory). Symlink destinations are refused.
pub fn save(home: &Path, session: &Saved) -> Result<(), String> {
    parse_origin(&session.endpoint.origin)?;
    if session.endpoint.environment_id.is_empty() {
        return Err("saved session is not valid".to_string());
    }
    check_token(&session.token)?;
    let dir = checked_store_dir(home, "saved session could not be stored")?;
    std::fs::create_dir_all(&dir).map_err(|_| "saved session could not be stored".to_string())?;
    let dir = checked_store_dir(home, "saved session could not be stored")?;
    set_mode(&dir, 0o700, "saved session could not be stored")?;
    let file = dir.join("session.json");
    let payload = json!({
        "version": 1,
        "endpoint": {
            "origin": session.endpoint.origin,
            "environment_id": session.endpoint.environment_id,
            "server_version": session.endpoint.server_version,
            "local": session.endpoint.local,
        },
        "token": session.token,
    })
    .to_string();
    write_atomic(
        &dir,
        &file,
        ".session.json.tmp-",
        &payload,
        "saved session could not be stored",
    )
}

/// Unix checks for a remembered-pairing file before it is read or
/// replaced: a regular file with exactly one hard link and no
/// group/other permission bits. Anything else is refused, so a
/// world-readable, hard-linked, or otherwise tampered store is never
/// trusted or silently overwritten.
#[cfg(unix)]
fn pairing_file_metadata_ok(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.file_type().is_file() && meta.nlink() == 1 && meta.mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn pairing_file_metadata_ok(meta: &std::fs::Metadata) -> bool {
    meta.file_type().is_file()
}

/// Validate one entry for storage and return its normalized form:
/// non-blank environment id without whitespace or controls, origin
/// re-validated through the transport policy, and a code that
/// normalizes to a permanent code (stored compact).
fn validated_pairing_entry(entry: &StoredPairing) -> Result<StoredPairing, String> {
    let environment_id = entry.environment_id.trim();
    if environment_id.is_empty()
        || environment_id
            .chars()
            .any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(PAIRING_INVALID_ERROR.to_string());
    }
    let parsed = parse_origin(&entry.origin).map_err(|_| PAIRING_INVALID_ERROR.to_string())?;
    let code = normalize_permanent_pairing_code(&entry.code)
        .ok_or_else(|| PAIRING_INVALID_ERROR.to_string())?;
    Ok(StoredPairing {
        environment_id: environment_id.to_string(),
        origin: parsed.origin,
        code,
    })
}

/// Persist all remembered pairing entries to `pairing.json` (mode
/// 0600) under the 0700 store directory, atomically. A symlink
/// destination, a non-regular destination, or (on unix) a hard-linked
/// or group/other-readable destination is refused without touching
/// the existing file.
fn save_pairing_entries(home: &Path, entries: &[StoredPairing]) -> Result<(), String> {
    let mut normalized = Vec::with_capacity(entries.len());
    for entry in entries {
        normalized.push(validated_pairing_entry(entry)?);
    }
    let dir = checked_store_dir(home, PAIRING_STORE_ERROR)?;
    std::fs::create_dir_all(&dir).map_err(|_| PAIRING_STORE_ERROR.to_string())?;
    let dir = checked_store_dir(home, PAIRING_STORE_ERROR)?;
    set_mode(&dir, 0o700, PAIRING_STORE_ERROR)?;
    let file = dir.join("pairing.json");
    match std::fs::symlink_metadata(&file) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err(PAIRING_STORE_ERROR.to_string());
        }
        Ok(meta) if !pairing_file_metadata_ok(&meta) => {
            return Err(PAIRING_STORE_ERROR.to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(PAIRING_STORE_ERROR.to_string()),
    }
    let payload = json!({
        "version": 1,
        "entries": normalized
            .iter()
            .map(|entry| json!({
                "environment_id": entry.environment_id,
                "origin": entry.origin,
                "code": entry.code,
            }))
            .collect::<Vec<_>>(),
    })
    .to_string();
    write_atomic(
        &dir,
        &file,
        ".pairing.json.tmp-",
        &payload,
        PAIRING_STORE_ERROR,
    )
}

/// Load remembered pairing entries for `home`. A missing file is an
/// empty list. Symlink components or file, a non-regular or
/// hard-linked file, group/other-readable permissions, corrupt JSON,
/// a wrong version, or any entry failing validation is an error; no
/// entry from a refused file is ever used.
fn load_pairing_entries(home: &Path) -> Result<Vec<StoredPairing>, String> {
    let invalid = || PAIRING_INVALID_ERROR.to_string();
    let file = checked_store_dir(home, PAIRING_INVALID_ERROR)?.join("pairing.json");
    match std::fs::symlink_metadata(&file) {
        Ok(meta) if meta.file_type().is_symlink() => return Err(invalid()),
        Ok(meta) if !pairing_file_metadata_ok(&meta) => return Err(invalid()),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(invalid()),
    }
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err(invalid()),
    };
    let value: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    if value.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(invalid());
    }
    let raw_entries = value
        .get("entries")
        .and_then(Value::as_array)
        .ok_or_else(invalid)?;
    let mut entries = Vec::with_capacity(raw_entries.len());
    for raw in raw_entries {
        let environment_id = raw
            .get("environment_id")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let origin = raw
            .get("origin")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        let code = raw
            .get("code")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        entries.push(validated_pairing_entry(&StoredPairing {
            environment_id: environment_id.to_string(),
            origin: origin.to_string(),
            code: code.to_string(),
        })?);
    }
    Ok(entries)
}

/// Load the saved POC session for `home`, if any. A missing file is
/// `Ok(None)`; a corrupt or symlink file is an error. The stored origin
/// is re-validated and `local` recomputed from it.
pub fn load(home: &Path) -> Result<Option<Saved>, String> {
    let file = checked_store_dir(home, "saved session is not valid")?.join("session.json");
    match std::fs::symlink_metadata(&file) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return Err("saved session is not valid".to_string());
        }
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("saved session could not be read".to_string()),
    }
    let text = match std::fs::read_to_string(&file) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err("saved session could not be read".to_string()),
    };
    let invalid = || "saved session is not valid".to_string();
    let value: Value = serde_json::from_str(&text).map_err(|_| invalid())?;
    if value.get("version").and_then(Value::as_u64) != Some(1) {
        return Err(invalid());
    }
    let endpoint = value.get("endpoint").ok_or_else(invalid)?;
    let origin = endpoint
        .get("origin")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    let parsed = parse_origin(origin)?;
    let environment_id = endpoint
        .get("environment_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .ok_or_else(invalid)?;
    let server_version = endpoint
        .get("server_version")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let token = value
        .get("token")
        .and_then(Value::as_str)
        .ok_or_else(invalid)?;
    check_token(token)?;
    Ok(Some(Saved {
        endpoint: Endpoint {
            origin: parsed.origin,
            environment_id: environment_id.to_string(),
            server_version,
            local: parsed.loopback,
        },
        token: token.to_string(),
    }))
}

/// True only for the `<pid>-<nanos>-<counter>` suffix of the temp
/// names this module creates, each component a decimal integer in the
/// form `write_atomic` writes it (no leading zeros except zero).
fn has_canonical_temp_suffix(rest: &str) -> bool {
    fn canonical_decimal(part: &str) -> bool {
        !part.is_empty()
            && part.bytes().all(|b| b.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'))
    }
    let parts: Vec<&str> = rest.split('-').collect();
    parts.len() == 3 && parts.iter().all(|part| canonical_decimal(part))
}

/// True only for this module's own temp names:
/// `.session.json.tmp-<pid>-<nanos>-<counter>` and
/// `.pairing.json.tmp-<pid>-<nanos>-<counter>`.
fn is_own_temp_name(name: &str) -> bool {
    [".session.json.tmp-", ".pairing.json.tmp-"]
        .iter()
        .filter_map(|prefix| name.strip_prefix(prefix))
        .any(has_canonical_temp_suffix)
}

/// Remove one credential file by path, if present. A symlink is
/// unlinked itself, never followed; a regular file is unlinked; a
/// missing file is fine; anything else records a failure.
fn remove_credential_file(file: &Path, failed: &mut bool) {
    match std::fs::symlink_metadata(file) {
        Ok(meta) if meta.file_type().is_file() || meta.file_type().is_symlink() => {
            match std::fs::remove_file(file) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(_) => *failed = true,
            }
        }
        Ok(_) => *failed = true,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => *failed = true,
    }
}

/// Whether the saved session file is removed by a scoped forget:
/// always (the saved session is the scope source, or is corrupt and
/// being discarded by path), or only when it belongs to the scoped
/// server.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SessionForget {
    Always,
    OnlyIfMatches,
}

fn forget_impl(
    home: &Path,
    scope: Option<&(String, ParsedOrigin)>,
    session_mode: SessionForget,
    initial_failed: bool,
) -> Result<(), String> {
    let err = "saved session could not be removed";
    let dir = checked_store_dir(home, err)?;
    let mut failed = initial_failed;
    // Pairing codes are forgotten only for the scoped server: entries
    // for other environments (and other non-loopback origins) are
    // retained, and the file is removed only when nothing remains.
    // A storage read failure retains the file untouched and surfaces
    // as an error at the end.
    if let Some((environment_id, parsed)) = scope {
        match load_pairing_entries(home) {
            Ok(entries) => {
                let retained: Vec<StoredPairing> = entries
                    .iter()
                    .filter(|entry| !pairing_origin_matches(entry, parsed, environment_id))
                    .cloned()
                    .collect();
                if retained.len() != entries.len() {
                    if retained.is_empty() {
                        remove_credential_file(&dir.join("pairing.json"), &mut failed);
                    } else if save_pairing_entries(home, &retained).is_err() {
                        failed = true;
                    }
                }
            }
            Err(_) => failed = true,
        }
    }
    match session_mode {
        SessionForget::Always => {
            remove_credential_file(&dir.join("session.json"), &mut failed);
        }
        SessionForget::OnlyIfMatches => {
            if let Some((environment_id, parsed)) = scope {
                match load(home) {
                    Ok(Some(saved))
                        if origin_matches_env(
                            &saved.endpoint.environment_id,
                            &saved.endpoint.origin,
                            parsed,
                            environment_id,
                        ) =>
                    {
                        remove_credential_file(&dir.join("session.json"), &mut failed);
                    }
                    Ok(_) => {}
                    Err(_) => failed = true,
                }
            }
        }
    }
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return if failed { Err(err.to_string()) } else { Ok(()) };
        }
        Err(_) => return Err(err.to_string()),
    };
    let mut leftovers = Vec::new();
    for entry in entries {
        match entry {
            Ok(entry) => {
                let Some(name) = entry.file_name().to_str().map(str::to_string) else {
                    continue;
                };
                if is_own_temp_name(&name) {
                    leftovers.push(entry.path());
                }
            }
            Err(_) => failed = true,
        }
    }
    for path in leftovers {
        // Re-validate at removal time: a strict own temp name, and a
        // regular file (not a symlink, directory or anything else)
        // under the already-checked store directory.
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_own_temp_name(name) {
            continue;
        }
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_file() => {}
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => {
                failed = true;
                continue;
            }
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => failed = true,
        }
    }
    if failed { Err(err.to_string()) } else { Ok(()) }
}

/// Forget the currently saved server for `home`: the saved session
/// (`session.json`) and any remembered permanent pairing code for
/// that saved endpoint/environment (exact origin, or a loopback
/// port-move match on the same loopback host and scheme). Remembered
/// codes for other servers are retained; `pairing.json` is removed
/// only when no entries remain. Leftover temp files of this module's
/// own interrupted saves are removed as well. With no saved session
/// there is no current server to scope to, so remembered codes are
/// retained (use [`forget_server`] with a known endpoint instead).
/// A saved session that fails to load is removed by path, retains
/// every remembered code (its scope is unknowable), and is reported
/// as an error. Only regular files (and symlinks, unlinked
/// themselves, never followed) matching the credential or temp
/// patterns are removed; directories and every other entry are left
/// untouched, and a symlinked store-directory component refuses the
/// whole operation. Failures in one part do not stop the others;
/// the error is reported at the end.
pub fn forget(home: &Path) -> Result<(), String> {
    match load(home) {
        Ok(Some(saved)) => {
            let scope = parse_origin(&saved.endpoint.origin)
                .ok()
                .map(|parsed| (saved.endpoint.environment_id.clone(), parsed));
            match scope {
                Some(scope) => forget_impl(home, Some(&scope), SessionForget::Always, false),
                None => forget_impl(home, None, SessionForget::Always, true),
            }
        }
        Ok(None) => forget_impl(home, None, SessionForget::Always, false),
        Err(_) => forget_impl(home, None, SessionForget::Always, true),
    }
}

/// Forget one specific server for `home`, scoped to `endpoint`
/// (re-validated here: identity required, origin through the
/// transport policy; an invalid endpoint removes nothing). The
/// remembered pairing entry for that environment/origin (or its
/// loopback port-move match) is removed while other servers' codes
/// are retained, the `pairing.json` file goes away only when empty,
/// and the saved session file is removed only when it belongs to
/// this same server. Own leftover temp files are removed as well.
/// See [`forget`] for the file-handling rules.
pub fn forget_server(home: &Path, endpoint: &Endpoint) -> Result<(), String> {
    let environment_id = require_identity(endpoint)?.to_string();
    let parsed = parse_origin(&endpoint.origin)?;
    let scope = (environment_id, parsed);
    forget_impl(home, Some(&scope), SessionForget::OnlyIfMatches, false)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};
    use std::sync::{Arc, Mutex as StdMutex};
    use std::time::Duration;

    use futures_util::{SinkExt as _, StreamExt as _};
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
    use tokio::net::{TcpListener, TcpStream};
    use tokio_tungstenite::tungstenite::Message as WsMsg;

    fn origin_ok(raw: &str) -> ParsedOrigin {
        parse_origin(raw).unwrap_or_else(|e| panic!("{raw} should parse: {e}"))
    }

    #[test]
    fn origin_policy() {
        // Loopback plain http, normalized without trailing slash.
        let p = origin_ok("http://127.0.0.1:43117/");
        assert_eq!(p.origin, "http://127.0.0.1:43117");
        assert!(p.loopback && !p.https);
        let p = origin_ok("http://[::1]:43117");
        assert_eq!(p.origin, "http://[::1]:43117");
        assert!(p.loopback);
        assert!(origin_ok("http://localhost:43117").loopback);

        // Explicit LAN / Tailnet plain http.
        for raw in [
            "http://192.168.1.5:43117",
            "http://10.0.0.2:43117",
            "http://172.16.0.2:43117",
            "http://172.31.255.2:43117",
            "http://169.254.1.2:43117",
            "http://100.64.1.2:43117", // Tailnet CGNAT /10
            "http://100.127.1.2:43117",
            "http://macmini.tail1234.ts.net:43117",
            "http://Mini.local:43117",
            "http://macmini:43117",
            "http://[fd00::1]:43117",
            "http://[fe80::1]:43117",
        ] {
            let p = origin_ok(raw);
            assert!(!p.loopback && !p.https, "{raw}");
        }

        // HTTPS to any host (native trust; no downgrade path exists).
        let p = origin_ok("https://example.com");
        assert_eq!(p.origin, "https://example.com");
        assert!(p.https);
        assert_eq!(
            origin_ok("https://example.com:8443").origin,
            "https://example.com:8443"
        );
        assert_eq!(
            origin_ok("https://192.168.1.5:43117").origin,
            "https://192.168.1.5:43117"
        );

        // Rejections: public plain http, credentials, paths, queries,
        // foreign schemes, wildcard and port zero.
        for raw in [
            "http://8.8.8.8:43117",
            "http://172.32.0.2:43117",  // just outside 172.16/12
            "http://100.128.0.1:43117", // just outside 100.64/10
            "http://example.com:43117",
            "http://foo.localhost:43117", // no DNS trust from *.localhost
            "http://user:pass@127.0.0.1:43117",
            "https://example.com/path",
            "http://127.0.0.1:43117?x=1",
            "http://127.0.0.1:43117#frag",
            "ftp://127.0.0.1:43117",
            "http://0.0.0.0:43117",
            "http://[::]:43117",
            "http://127.0.0.1:0",
            "http://127.0.0.1:99999",
            "http://",
            "",
        ] {
            assert!(parse_origin(raw).is_err(), "{raw} should be rejected");
        }

        // Non-canonical numeric IPv4 spellings are rejected, never
        // canonicalized into a loopback/LAN destination: shorthand,
        // decimal-integer, hexadecimal and octal forms, over either
        // scheme, through both entry points.
        for raw in [
            "http://127.1:43117",
            "https://127.1:43117",
            "http://192.168.1:43117",
            "http://2130706433:43117",
            "https://3232235521:43117",
            "http://0x7f000001:43117",
            "https://0xc0a80105:43117",
            "http://0x7f.0.0.1:43117",
            "http://0177.0.0.1:43117",
            "http://0300.0250.01.05:43117",
            "http://127.000.0.1:43117",
        ] {
            assert!(parse_origin(raw).is_err(), "{raw} should be rejected");
            assert!(
                parse_server_url(raw).is_err(),
                "{raw} should be rejected by the common helper"
            );
        }

        // IPv4-mapped IPv6 is rejected in dotted and hex-group spelling,
        // over either scheme; it never inherits LAN/loopback eligibility.
        for raw in [
            "http://[::ffff:127.0.0.1]:43117",
            "https://[::ffff:192.168.1.5]:43117",
            "http://[::ffff:7f00:1]:43117",
            "https://[0:0:0:0:0:ffff:c0a8:105]:43117",
        ] {
            assert!(parse_origin(raw).is_err(), "{raw} should be rejected");
            assert!(parse_server_url(raw).is_err(), "{raw} via helper");
        }
    }

    #[test]
    fn common_helper_reports_host_kind_without_transport_rejection() {
        // One parser, one classification: the helper reports Public for
        // plain HTTP (panel warns/blocks) where transport refuses.
        let p = parse_server_url("http://example.com:43117").unwrap();
        assert_eq!(p.host_kind, HostKind::Public);
        assert!(!p.https && !p.loopback);
        assert!(parse_origin("http://example.com:43117").is_err());
        let p = parse_server_url("https://example.com:43117").unwrap();
        assert_eq!(p.host_kind, HostKind::Public);
        assert!(p.https);

        // Panel-trusted spellings the transport has always refused stay
        // Public here: *.localhost and non-allowlisted LAN suffixes.
        for raw in [
            "http://dev.localhost:43117",
            "http://foo.lan:43117",
            "http://foo.home:43117",
            "http://foo.internal:43117",
            "http://foo.intranet:43117",
        ] {
            let p = parse_server_url(raw).unwrap();
            assert_eq!(p.host_kind, HostKind::Public, "{raw}");
            assert!(parse_origin(raw).is_err(), "{raw} transport");
        }

        // Normal LAN/Tailnet/loopback classification is unchanged.
        for (raw, kind) in [
            ("http://localhost:43117", HostKind::Loopback),
            ("http://127.0.0.1:43117", HostKind::Loopback),
            ("http://[::1]:43117", HostKind::Loopback),
            ("http://192.168.1.5:43117", HostKind::CleartextLan),
            ("http://100.64.1.2:43117", HostKind::CleartextLan),
            ("http://macmini.tail1.ts.net:43117", HostKind::CleartextLan),
            ("http://Mini.local:43117", HostKind::CleartextLan),
            ("http://macmini:43117", HostKind::CleartextLan),
            ("http://[fd00::1]:43117", HostKind::CleartextLan),
            ("http://[fe80::1]:43117", HostKind::CleartextLan),
        ] {
            let p = parse_server_url(raw).unwrap();
            assert_eq!(p.host_kind, kind, "{raw}");
            assert!(parse_origin(raw).is_ok(), "{raw} transport");
        }

        // Ordinary IPv6 literals are normalized by the URL parser.
        assert_eq!(
            parse_server_url("https://[2001:DB8::1]").unwrap().origin,
            "https://[2001:db8::1]"
        );
    }

    #[test]
    fn bare_remote_input() {
        assert_eq!(
            parse_remote_input("192.168.1.5:43117").unwrap().origin,
            "http://192.168.1.5:43117"
        );
        assert!(parse_remote_input("127.0.0.1:43117").unwrap().loopback);
        assert!(parse_remote_input("macmini.tail1.ts.net:43117").is_ok());
        // Public hosts require an explicit https scheme; no guessing.
        assert!(parse_remote_input("example.com:43117").is_err());
        assert!(parse_remote_input("example.com").is_err());
        assert!(parse_remote_input("8.8.8.8:43117").is_err());
        assert!(parse_remote_input("user@192.168.1.5:43117").is_err());
        assert!(parse_remote_input("192.168.1.5:43117/ws").is_err());
    }

    struct TempHome(PathBuf);

    impl TempHome {
        fn new(tag: &str) -> Self {
            static COUNTER: AtomicU64 = AtomicU64::new(0);
            let n = COUNTER.fetch_add(1, AtomicOrdering::SeqCst);
            let dir = std::env::temp_dir()
                .join(format!("kcode-poc-test-{}-{tag}-{n}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            Self(dir)
        }
        fn path(&self) -> &Path {
            &self.0
        }
    }

    impl Drop for TempHome {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_runtime(home: &TempHome, contents: &str) {
        let userdata = home.path().join(".kcode").join("userdata");
        std::fs::create_dir_all(&userdata).unwrap();
        std::fs::write(userdata.join("server-runtime.json"), contents).unwrap();
    }

    #[test]
    fn local_runtime_file_hints() {
        let home = TempHome::new("runtime");
        assert_eq!(
            local_origin(home.path()).unwrap_err(),
            "local server not found"
        );

        write_runtime(&home, "{\"version\":1,\"pid\":42,\"port\":43117}");
        assert_eq!(
            local_origin(home.path()).unwrap().origin,
            "http://127.0.0.1:43117"
        );

        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://127.0.0.1:43117/\"}",
        );
        assert_eq!(
            local_origin(home.path()).unwrap().origin,
            "http://127.0.0.1:43117"
        );

        // A non-loopback hint is never honoured for local discovery.
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://192.168.1.5:43117\"}",
        );
        assert!(local_origin(home.path()).is_err());
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"https://127.0.0.1:43117\"}",
        );
        assert!(local_origin(home.path()).is_err());
        write_runtime(&home, "not json");
        assert_eq!(
            local_origin(home.path()).unwrap_err(),
            "local server status is invalid"
        );
        write_runtime(&home, "{\"version\":2,\"port\":43117}");
        assert!(local_origin(home.path()).is_err());
        write_runtime(&home, "{\"version\":1,\"port\":0}");
        assert!(local_origin(home.path()).is_err());

        // `localhost` maps to 127.0.0.1; numeric IPv6 loopback is kept.
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://localhost:43117\"}",
        );
        assert_eq!(
            local_origin(home.path()).unwrap().origin,
            "http://127.0.0.1:43117"
        );
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://[::1]:43117\"}",
        );
        assert_eq!(
            local_origin(home.path()).unwrap().origin,
            "http://[::1]:43117"
        );

        // DNS names and port mismatches in the hint are refused.
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://foo.localhost:43117\"}",
        );
        assert!(local_origin(home.path()).is_err());
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://macmini.local:43117\"}",
        );
        assert!(local_origin(home.path()).is_err());
        write_runtime(
            &home,
            "{\"version\":1,\"port\":43117,\"origin\":\"http://127.0.0.1:9999\"}",
        );
        assert!(local_origin(home.path()).is_err());
        write_runtime(&home, "{\"version\":1}");
        assert!(local_origin(home.path()).is_err());
    }

    fn sample_saved() -> Saved {
        Saved {
            endpoint: Endpoint {
                origin: "http://192.168.1.5:43117".to_string(),
                environment_id: "env-1".to_string(),
                server_version: "1.2.3".to_string(),
                local: false,
            },
            token: "secret-token-value".to_string(),
        }
    }

    fn pairing_file(home: &Path) -> PathBuf {
        store_dir(home).join("pairing.json")
    }

    fn stored_pairing(environment_id: &str, origin: &str, code: &str) -> StoredPairing {
        StoredPairing {
            environment_id: environment_id.to_string(),
            origin: origin.to_string(),
            code: code.to_string(),
        }
    }

    fn write_pairing_raw(home: &Path, contents: &str) {
        std::fs::create_dir_all(store_dir(home)).unwrap();
        std::fs::write(pairing_file(home), contents).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(pairing_file(home), std::fs::Permissions::from_mode(0o600))
                .unwrap();
        }
    }

    #[test]
    fn storage_roundtrip_and_privacy() {
        let home = TempHome::new("storage");
        assert!(load(home.path()).unwrap().is_none());
        forget(home.path()).unwrap(); // missing is fine

        let saved = sample_saved();
        save(home.path(), &saved).unwrap();
        let loaded = load(home.path()).unwrap().expect("saved session");
        assert_eq!(loaded, saved);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let dir_mode = std::fs::metadata(store_dir(home.path()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700);
            let file_mode = std::fs::metadata(store_file(home.path()))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(file_mode, 0o600);
        }

        // Debug must never reveal the token.
        let debug = format!("{saved:?}");
        assert!(!debug.contains("secret-token-value"), "{debug}");

        // Overwrite works (same token rotation path).
        let mut rotated = sample_saved();
        rotated.token = "rotated-token".to_string();
        save(home.path(), &rotated).unwrap();
        assert_eq!(load(home.path()).unwrap().unwrap().token, "rotated-token");

        forget(home.path()).unwrap();
        assert!(load(home.path()).unwrap().is_none());
        forget(home.path()).unwrap();
    }

    #[test]
    fn forget_removes_only_own_session_temps() {
        let home = TempHome::new("forget-temps");
        save(home.path(), &sample_saved()).unwrap();
        let dir = store_dir(home.path());

        // Strict own interrupted-save leftovers must go.
        let own = [".session.json.tmp-123-456789-0", ".session.json.tmp-1-0-42"];
        for name in own {
            std::fs::write(dir.join(name), "leftover").unwrap();
        }
        // Everything else must survive, near misses included.
        let keep = [
            ".session.json.tmp-123-456",       // missing component
            ".session.json.tmp-123-456-7-x",   // extra component
            ".session.json.tmp-12a-456-7",     // non-decimal pid
            ".session.json.tmp--456-7",        // empty pid
            ".session.json.tmp-123-456-7.txt", // trailing suffix
            ".session.json.tmp-0123-456-7",    // non-canonical pid
            "session.json.tmp-123-456-7",      // missing leading dot
            ".session.json.old",
            "keep.txt",
        ];
        for name in keep {
            std::fs::write(dir.join(name), "keep me").unwrap();
        }
        // A directory and (on unix) a symlink with own-temp names are
        // not regular files and must also survive.
        std::fs::create_dir(dir.join(".session.json.tmp-9-9-9")).unwrap();
        #[cfg(unix)]
        let link_target = {
            let target = dir.join("link-target.txt");
            std::fs::write(&target, "keep me").unwrap();
            std::os::unix::fs::symlink(&target, dir.join(".session.json.tmp-8-8-8")).unwrap();
            target
        };

        forget(home.path()).unwrap();

        assert!(!store_file(home.path()).exists(), "session forgotten");
        for name in own {
            assert!(!dir.join(name).exists(), "{name} should be removed");
        }
        for name in keep {
            assert_eq!(
                std::fs::read_to_string(dir.join(name)).unwrap(),
                "keep me",
                "{name} should survive"
            );
        }
        assert!(dir.join(".session.json.tmp-9-9-9").is_dir());
        #[cfg(unix)]
        {
            let link = dir.join(".session.json.tmp-8-8-8");
            assert!(
                std::fs::symlink_metadata(&link)
                    .unwrap()
                    .file_type()
                    .is_symlink(),
                "symlink temp should survive"
            );
            assert_eq!(std::fs::read_to_string(&link_target).unwrap(), "keep me");
        }

        // Forgetting again (nothing left to remove) stays fine.
        forget(home.path()).unwrap();
    }

    #[test]
    fn storage_rejects_corrupt_and_symlinks() {
        let home = TempHome::new("storage-corrupt");
        std::fs::create_dir_all(store_dir(home.path())).unwrap();
        std::fs::write(store_file(home.path()), "garbage").unwrap();
        assert_eq!(load(home.path()).unwrap_err(), "saved session is not valid");

        std::fs::write(
            store_file(home.path()),
            "{\"version\":1,\"endpoint\":{\"origin\":\"http://8.8.8.8:43117\",\"environment_id\":\"e\",\"server_version\":\"\",\"local\":false},\"token\":\"t\"}",
        )
        .unwrap();
        assert!(
            load(home.path()).is_err(),
            "public plain-http origin must not load"
        );

        #[cfg(unix)]
        {
            let victim = TempHome::new("victim");
            let victim_file = victim.path().join("victim.txt");
            std::fs::write(&victim_file, "keep me").unwrap();
            let _ = std::fs::remove_file(store_file(home.path()));
            std::os::unix::fs::symlink(&victim_file, store_file(home.path())).unwrap();
            assert!(save(home.path(), &sample_saved()).is_err());
            assert_eq!(std::fs::read_to_string(&victim_file).unwrap(), "keep me");
            assert!(load(home.path()).is_err());

            // A symlinked Library component redirects nothing: save,
            // load and forget all refuse, and the target is untouched.
            let linked_home = TempHome::new("linked-home");
            let victim_dir = TempHome::new("linked-target");
            let keep = victim_dir.path().join("keep.txt");
            std::fs::write(&keep, "keep me").unwrap();
            std::os::unix::fs::symlink(victim_dir.path(), linked_home.path().join("Library"))
                .unwrap();
            assert!(save(linked_home.path(), &sample_saved()).is_err());
            assert!(load(linked_home.path()).is_err());
            assert!(forget(linked_home.path()).is_err());
            assert_eq!(std::fs::read_to_string(&keep).unwrap(), "keep me");
        }
    }

    #[test]
    fn permanent_code_normalization_follows_contracts() {
        let compact = permanent_compact();
        let grouped = permanent_grouped();
        assert_eq!(
            normalize_permanent_pairing_code(&compact),
            Some(compact.clone())
        );
        assert_eq!(
            normalize_permanent_pairing_code(&grouped),
            Some(compact.clone())
        );
        assert_eq!(
            normalize_permanent_pairing_code(OTHER_PERMANENT_COMPACT),
            Some(OTHER_PERMANENT_COMPACT.to_string())
        );
        // Case, spacing and grouping are cosmetic under the contracts
        // rule: every spelling below is the same permanent code, and
        // the shared predicate agrees with the normalizer.
        let misgrouped = {
            let body = &compact[3..];
            let mut out = compact[..5].to_string();
            out.push('-');
            out.push_str(&body[2..9]);
            out.push_str("--");
            out.push_str(&body[9..]);
            out
        };
        for accepted in [
            grouped.to_lowercase(),
            compact.to_lowercase(),
            format!("KCP{}", PERMANENT_BODY.to_lowercase()),
            grouped.replace('-', " "),
            format!(" \t{grouped}\n"),
            format!("{} {}", &compact[..8], &compact[8..]),
            misgrouped,
            format!("{}-{}", compact[..3].to_lowercase(), &compact[3..]),
        ] {
            assert_eq!(
                normalize_permanent_pairing_code(&accepted),
                Some(compact.clone()),
                "{accepted} must normalize to the compact permanent code"
            );
            assert!(is_permanent_pairing_code(&accepted), "{accepted}");
        }

        let off_alphabet = |from: &str, to: &str| -> String {
            format!("KCP{}", PERMANENT_BODY.replacen(from, to, 1))
        };
        let grouped_groups: Vec<&str> = grouped.split('-').collect();
        let wrong_group = {
            let mut parts = grouped_groups.clone();
            parts[1] = "234";
            parts.join("-")
        };
        let missing_group = grouped_groups[..grouped_groups.len() - 1].join("-");
        let extra_group = format!("{grouped}-2345");
        for rejected in [
            format!("KCP {}", &PERMANENT_BODY[..4]),
            off_alphabet("2", "0"),
            off_alphabet("6", "1"),
            off_alphabet("A", "I"),
            off_alphabet("B", "O"),
            off_alphabet("A", "i"),
            off_alphabet("B", "o"),
            grouped.to_lowercase().replacen('a', "0", 1),
            grouped.replace('-', " ").replacen('2', "1", 1),
            compact[..compact.len() - 1].to_string(),
            format!("{compact}2"),
            wrong_group,
            missing_group,
            extra_group,
            PERMANENT_BODY.to_string(),
            format!("XXX{PERMANENT_BODY}"),
            "good-code".to_string(),
            "Q8RZ3NWD5KTC".to_string(),
            "KCP".to_string(),
            String::new(),
            "  \t\n".to_string(),
            "-".to_string(),
        ] {
            assert_eq!(
                normalize_permanent_pairing_code(&rejected),
                None,
                "{rejected} must not normalize to a permanent code"
            );
            assert!(!is_permanent_pairing_code(&rejected), "{rejected}");
        }
    }

    #[test]
    fn pairing_origin_matching_rules() {
        let stored = |env: &str, origin: &str| stored_pairing(env, origin, &permanent_compact());
        // Exact origin plus environment always matches.
        assert!(pairing_origin_matches(
            &stored("env", "https://example.com:8443"),
            &origin_ok("https://example.com:8443"),
            "env"
        ));
        // Environment mismatch never matches, even on the exact origin.
        assert!(!pairing_origin_matches(
            &stored("env-a", "https://example.com:8443"),
            &origin_ok("https://example.com:8443"),
            "env-b"
        ));
        // Non-loopback port moves never match.
        assert!(!pairing_origin_matches(
            &stored("env", "https://example.com:8443"),
            &origin_ok("https://example.com:9443"),
            "env"
        ));
        assert!(!pairing_origin_matches(
            &stored("env", "http://192.168.1.5:43117"),
            &origin_ok("http://192.168.1.5:9999"),
            "env"
        ));
        // Loopback port moves on the same scheme and host match.
        assert!(pairing_origin_matches(
            &stored("env", "http://127.0.0.1:43117"),
            &origin_ok("http://127.0.0.1:9999"),
            "env"
        ));
        // Loopback host or scheme changes do not.
        assert!(!pairing_origin_matches(
            &stored("env", "http://localhost:43117"),
            &origin_ok("http://127.0.0.1:43117"),
            "env"
        ));
        assert!(!pairing_origin_matches(
            &stored("env", "http://127.0.0.1:43117"),
            &origin_ok("https://127.0.0.1:43117"),
            "env"
        ));
    }

    #[test]
    fn error_classification_is_stable() {
        assert_eq!(
            classify_error(PERMANENT_PAIRING_CODE_REJECTED_MESSAGE),
            ErrorKind::PermanentCodeRejected
        );
        assert!(
            ErrorKind::PermanentCodeRejected.requires_pairing()
                && !ErrorKind::Transient.requires_pairing()
        );
        assert_eq!(
            classify_error("server rejected the credentials"),
            ErrorKind::CredentialsRejected
        );
        assert_eq!(
            classify_error("could not reach the server"),
            ErrorKind::Transient
        );
        assert_eq!(
            classify_error("server returned HTTP 503"),
            ErrorKind::Transient
        );
        assert_eq!(
            classify_error("server returned HTTP 429"),
            ErrorKind::Transient
        );
        assert!(ErrorKind::Transient.is_transient());
        assert!(!ErrorKind::PermanentCodeRejected.is_transient());
        assert_eq!(
            classify_error("server returned HTTP 400"),
            ErrorKind::ServerHttpError
        );
        assert_eq!(
            classify_error("server returned HTTP 426"),
            ErrorKind::UpgradeRequired
        );
        assert_eq!(
            classify_error("server forbade the request"),
            ErrorKind::Forbidden
        );
        assert_eq!(
            classify_error("server identity does not match the saved server"),
            ErrorKind::EnvironmentMismatch
        );
        assert_eq!(
            classify_error("server protocol is not supported by this app"),
            ErrorKind::IncompatibleProtocol
        );
        assert_eq!(
            classify_error("server address is not valid"),
            ErrorKind::InvalidAddress
        );
        assert_eq!(
            classify_error("pairing code is not valid"),
            ErrorKind::InvalidCode
        );
        assert_eq!(
            classify_error("saved session is not valid"),
            ErrorKind::StorageInvalid
        );
        assert_eq!(
            classify_error("saved pairing code is not valid"),
            ErrorKind::StorageInvalid
        );
        assert_eq!(
            classify_error(PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE),
            ErrorKind::StorageInvalid
        );
        assert_ne!(
            PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE,
            PERMANENT_PAIRING_CODE_REJECTED_MESSAGE
        );
        assert_eq!(classify_error("something unforeseen"), ErrorKind::Unknown);
    }

    #[test]
    fn pairing_storage_roundtrip_privacy_and_preservation() {
        let home = TempHome::new("pairing-storage");
        assert!(load_pairing_entries(home.path()).unwrap().is_empty());

        let entry_a = stored_pairing("env-a", "http://192.168.1.5:43117", &permanent_compact());
        let entry_b = stored_pairing("env-b", "https://example.com:8443", OTHER_PERMANENT_COMPACT);
        save_pairing_entries(home.path(), &[entry_a.clone(), entry_b.clone()]).unwrap();
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![entry_a.clone(), entry_b.clone()]
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(store_dir(home.path()))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o700
            );
            assert_eq!(
                std::fs::metadata(pairing_file(home.path()))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o777,
                0o600
            );
        }

        // Debug must never reveal a remembered code.
        let debug = format!("{:?}", entry_a);
        assert!(!debug.contains(&permanent_compact()), "{debug}");

        // Remembering a rotated code for one server preserves the other.
        remember_pairing_code(
            home.path(),
            "env-a",
            "http://192.168.1.5:43117",
            OTHER_PERMANENT_COMPACT,
        )
        .unwrap();
        let entries = load_pairing_entries(home.path()).unwrap();
        assert_eq!(entries.len(), 2);
        assert!(
            entries.contains(&stored_pairing(
                "env-a",
                "http://192.168.1.5:43117",
                OTHER_PERMANENT_COMPACT
            )),
            "rotated code replaces only the env-a entry"
        );
        assert!(entries.contains(&entry_b), "the env-b entry is preserved");

        // An invalid entry is refused and the file is left untouched.
        let before = std::fs::read(pairing_file(home.path())).unwrap();
        assert!(
            save_pairing_entries(
                home.path(),
                &[stored_pairing("env-x", "https://example.com", "good-code")]
            )
            .is_err()
        );
        assert_eq!(std::fs::read(pairing_file(home.path())).unwrap(), before);
    }

    #[cfg(unix)]
    #[test]
    fn pairing_storage_rejects_symlink_hardlink_mode_and_corrupt() {
        use std::os::unix::fs::PermissionsExt;

        let home = TempHome::new("pairing-reject");
        let valid = vec![stored_pairing(
            "env-a",
            "http://127.0.0.1:43117",
            &permanent_compact(),
        )];

        // Symlink destination: load and save both refuse, victim intact.
        let victim_home = TempHome::new("pairing-victim");
        let victim = victim_home.path().join("victim.txt");
        std::fs::write(&victim, "keep me").unwrap();
        std::fs::create_dir_all(store_dir(home.path())).unwrap();
        std::os::unix::fs::symlink(&victim, pairing_file(home.path())).unwrap();
        assert_eq!(
            load_pairing_entries(home.path()).unwrap_err(),
            PAIRING_INVALID_ERROR
        );
        assert!(save_pairing_entries(home.path(), &valid).is_err());
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "keep me");
        std::fs::remove_file(pairing_file(home.path())).unwrap();

        // Hard-linked file: refused until the extra link is gone.
        save_pairing_entries(home.path(), &valid).unwrap();
        let copy = store_dir(home.path()).join("link-copy.json");
        std::fs::hard_link(pairing_file(home.path()), &copy).unwrap();
        assert!(load_pairing_entries(home.path()).is_err());
        assert!(save_pairing_entries(home.path(), &valid).is_err());
        std::fs::remove_file(&copy).unwrap();
        assert_eq!(load_pairing_entries(home.path()).unwrap(), valid);

        // Group/other-readable mode: refused until tightened.
        std::fs::set_permissions(
            pairing_file(home.path()),
            std::fs::Permissions::from_mode(0o644),
        )
        .unwrap();
        assert!(load_pairing_entries(home.path()).is_err());
        std::fs::set_permissions(
            pairing_file(home.path()),
            std::fs::Permissions::from_mode(0o600),
        )
        .unwrap();
        assert_eq!(load_pairing_entries(home.path()).unwrap(), valid);

        // Corrupt or invalid contents: refused wholesale.
        write_pairing_raw(home.path(), "garbage");
        assert!(load_pairing_entries(home.path()).is_err());
        write_pairing_raw(
            home.path(),
            &json!({"version": 2, "entries": []}).to_string(),
        );
        assert!(load_pairing_entries(home.path()).is_err());
        let bad_code = permanent_compact().replacen('2', "0", 1);
        write_pairing_raw(
            home.path(),
            &json!({
                "version": 1,
                "entries": [{
                    "environment_id": "env-a",
                    "origin": "http://127.0.0.1:43117",
                    "code": bad_code,
                }],
            })
            .to_string(),
        );
        assert!(load_pairing_entries(home.path()).is_err());
        write_pairing_raw(
            home.path(),
            &json!({
                "version": 1,
                "entries": [{
                    "environment_id": "env-a",
                    "origin": "http://8.8.8.8:43117",
                    "code": permanent_compact(),
                }],
            })
            .to_string(),
        );
        assert!(load_pairing_entries(home.path()).is_err());
    }

    #[test]
    fn forget_is_scoped_to_saved_server() {
        let home = TempHome::new("forget-scoped");
        let saved_a = Saved {
            endpoint: Endpoint {
                origin: "http://127.0.0.1:43117".to_string(),
                environment_id: "env-a".to_string(),
                server_version: String::new(),
                local: true,
            },
            token: "token-a".to_string(),
        };
        save(home.path(), &saved_a).unwrap();
        let entry_a_moved =
            stored_pairing("env-a", "http://127.0.0.1:9999", OTHER_PERMANENT_COMPACT);
        let entry_b = stored_pairing("env-b", "https://example.com:8443", OTHER_PERMANENT_COMPACT);
        save_pairing_entries(
            home.path(),
            &[
                stored_pairing("env-a", "http://127.0.0.1:43117", &permanent_compact()),
                entry_a_moved,
                entry_b.clone(),
            ],
        )
        .unwrap();
        let dir = store_dir(home.path());
        std::fs::write(dir.join(".pairing.json.tmp-123-456-0"), "leftover").unwrap();
        std::fs::write(dir.join(".session.json.tmp-123-456-0"), "leftover").unwrap();
        std::fs::write(dir.join(".pairing.json.tmp-123-456"), "keep me").unwrap();
        std::fs::write(dir.join("keep.txt"), "keep me").unwrap();

        forget(home.path()).unwrap();

        assert!(
            load(home.path()).unwrap().is_none(),
            "saved session forgotten"
        );
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![entry_b.clone()],
            "only the saved server entries are forgotten"
        );
        assert!(!dir.join(".pairing.json.tmp-123-456-0").exists());
        assert!(!dir.join(".session.json.tmp-123-456-0").exists());
        assert_eq!(
            std::fs::read_to_string(dir.join(".pairing.json.tmp-123-456")).unwrap(),
            "keep me"
        );
        assert_eq!(
            std::fs::read_to_string(dir.join("keep.txt")).unwrap(),
            "keep me"
        );

        // With no saved session there is no scope: codes are retained.
        forget(home.path()).unwrap();
        assert_eq!(load_pairing_entries(home.path()).unwrap(), vec![entry_b]);

        // forget_server scopes explicitly and removes the file when empty.
        forget_server(
            home.path(),
            &Endpoint {
                origin: "https://example.com:8443".to_string(),
                environment_id: "env-b".to_string(),
                server_version: String::new(),
                local: false,
            },
        )
        .unwrap();
        assert!(!pairing_file(home.path()).exists());
    }

    #[test]
    fn forget_server_keeps_other_servers_session_and_code() {
        let home = TempHome::new("forget-server-scoped");
        let saved_a = Saved {
            endpoint: Endpoint {
                origin: "https://a.example:8443".to_string(),
                environment_id: "env-a".to_string(),
                server_version: String::new(),
                local: false,
            },
            token: "token-a".to_string(),
        };
        save(home.path(), &saved_a).unwrap();
        let entry_a = stored_pairing("env-a", "https://a.example:8443", &permanent_compact());
        let entry_b = stored_pairing("env-b", "https://b.example:8443", OTHER_PERMANENT_COMPACT);
        save_pairing_entries(home.path(), &[entry_a.clone(), entry_b]).unwrap();

        let endpoint_b = Endpoint {
            origin: "https://b.example:8443".to_string(),
            environment_id: "env-b".to_string(),
            server_version: String::new(),
            local: false,
        };
        forget_server(home.path(), &endpoint_b).unwrap();
        assert_eq!(
            load(home.path()).unwrap(),
            Some(saved_a.clone()),
            "another server's session is retained"
        );
        assert_eq!(load_pairing_entries(home.path()).unwrap(), vec![entry_a]);

        // An invalid scope removes nothing.
        let before = std::fs::read(pairing_file(home.path())).unwrap();
        let mut blank = endpoint_b.clone();
        blank.environment_id = String::new();
        assert!(forget_server(home.path(), &blank).is_err());
        assert_eq!(std::fs::read(pairing_file(home.path())).unwrap(), before);
        assert!(load(home.path()).unwrap().is_some());

        // Forgetting the saved server itself clears both stores.
        forget_server(home.path(), &saved_a.endpoint).unwrap();
        assert!(load(home.path()).unwrap().is_none());
        assert!(!pairing_file(home.path()).exists());
    }

    // --- Disposable loopback HTTP/WebSocket fixture --------------------

    const FIXTURE_ENV: &str = "fixture-environment";
    /// A canonical permanent code body (the contract alphabet itself,
    /// 32 characters). Grouped/compact forms are built from it at
    /// runtime; no hyphenated example literal appears in this source.
    const PERMANENT_BODY: &str = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const OTHER_PERMANENT_COMPACT: &str = "KCP98765432ZYXWVUTSRQPNMLKJHGFEDCBA";

    fn permanent_compact() -> String {
        format!("KCP{PERMANENT_BODY}")
    }

    fn permanent_grouped() -> String {
        let groups: Vec<&str> = PERMANENT_BODY
            .as_bytes()
            .chunks(4)
            .map(|chunk| std::str::from_utf8(chunk).unwrap())
            .collect();
        ["KCP", &groups.join("-")].join("-")
    }

    struct FixtureShared {
        env_id: Arc<StdMutex<String>>,
        exchanges: Arc<AtomicU64>,
        accepted_tokens: Arc<StdMutex<Vec<String>>>,
        ws_force_status: Arc<StdMutex<Option<u16>>>,
        permanent_exchange_status: Arc<AtomicU64>,
        pairing_link_copy: Arc<StdMutex<Option<PathBuf>>>,
    }

    struct Fixture {
        origin: String,
        env_id: Arc<StdMutex<String>>,
        shared: Arc<FixtureShared>,
        handle: tokio::task::JoinHandle<()>,
    }

    impl Fixture {
        fn exchanges(&self) -> u64 {
            self.shared.exchanges.load(AtomicOrdering::SeqCst)
        }
        fn set_accepted_tokens(&self, tokens: &[&str]) {
            *self.shared.accepted_tokens.lock().unwrap() =
                tokens.iter().map(|t| t.to_string()).collect();
        }
        fn set_ws_force_status(&self, status: Option<u16>) {
            *self.shared.ws_force_status.lock().unwrap() = status;
        }
        fn set_permanent_exchange_status(&self, status: u64) {
            self.shared
                .permanent_exchange_status
                .store(status, AtomicOrdering::SeqCst);
        }
        fn set_pairing_link_copy(&self, copy: PathBuf) {
            *self.shared.pairing_link_copy.lock().unwrap() = Some(copy);
        }
        fn endpoint(&self) -> Endpoint {
            Endpoint {
                origin: self.origin.clone(),
                environment_id: self.env_id.lock().unwrap().clone(),
                server_version: "9.9.9".to_string(),
                local: true,
            }
        }
    }

    fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
        haystack.windows(needle.len()).position(|w| w == needle)
    }

    async fn read_http_request(stream: &mut TcpStream) -> Option<(String, String)> {
        let mut buf = Vec::new();
        let mut chunk = [0u8; 4096];
        loop {
            match tokio::time::timeout(Duration::from_secs(2), stream.read(&mut chunk)).await {
                Ok(Ok(0)) | Ok(Err(_)) | Err(_) => return None,
                Ok(Ok(n)) => buf.extend_from_slice(&chunk[..n]),
            }
            if let Some(pos) = find_subslice(&buf, b"\r\n\r\n") {
                let head = String::from_utf8_lossy(&buf[..pos]).into_owned();
                let want: usize = head
                    .lines()
                    .find_map(|l| {
                        let lower = l.to_ascii_lowercase();
                        lower
                            .strip_prefix("content-length:")
                            .and_then(|v| v.trim().parse().ok())
                    })
                    .unwrap_or(0);
                if buf.len() >= pos + 4 + want {
                    let body = String::from_utf8_lossy(&buf[pos + 4..pos + 4 + want]).into_owned();
                    return Some((head, body));
                }
            }
            if buf.len() > 65_536 {
                return None;
            }
        }
    }

    fn extract_request_id(text: &str) -> u64 {
        let digits = text
            .split("\"id\":")
            .nth(1)
            .unwrap_or("0")
            .trim_start_matches(|c: char| !c.is_ascii_digit());
        let num: String = digits.chars().take_while(|c| c.is_ascii_digit()).collect();
        num.parse().unwrap_or(0)
    }

    async fn handle_fixture_conn(mut stream: TcpStream, shared: Arc<FixtureShared>) {
        let mut peek = [0u8; 2048];
        let n = match tokio::time::timeout(Duration::from_secs(5), stream.peek(&mut peek)).await {
            Ok(Ok(n)) => n,
            _ => return,
        };
        let head_text = String::from_utf8_lossy(&peek[..n]).to_lowercase();
        if head_text.contains("upgrade: websocket") {
            let bearer = head_text
                .split("authorization: bearer ")
                .nth(1)
                .and_then(|rest| rest.split_whitespace().next())
                .unwrap_or("")
                .to_string();
            let forced = *shared.ws_force_status.lock().unwrap();
            let accepted = shared.accepted_tokens.lock().unwrap().contains(&bearer);
            let reject_status = forced.or_else(|| (!accepted).then_some(401));
            if let Some(status) = reject_status {
                let reason = match status {
                    401 => "Unauthorized",
                    403 => "Forbidden",
                    _ => "Internal Server Error",
                };
                let response = format!(
                    "HTTP/1.1 {status} {reason}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                );
                let _ = stream.write_all(response.as_bytes()).await;
                return;
            }
            let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                return;
            };
            loop {
                match tokio::time::timeout(Duration::from_secs(5), ws.next()).await {
                    Ok(Some(Ok(WsMsg::Text(text)))) => {
                        if text.contains("server.probe") {
                            let id = extract_request_id(&text);
                            let msg = format!(
                                "{{\"_tag\":\"Exit\",\"requestId\":{id},\"exit\":{{\"_tag\":\"Success\",\"value\":{{\"ok\":true}}}}}}"
                            );
                            let _ = ws.send(WsMsg::Text(msg.into())).await;
                        } else if text.contains("\"Ping\"") {
                            let _ = ws.send(WsMsg::Text("{\"_tag\":\"Pong\"}".into())).await;
                        }
                    }
                    Ok(Some(Ok(WsMsg::Close(_)))) | Ok(None) | Ok(Some(Err(_))) | Err(_) => break,
                    Ok(Some(Ok(_))) => {}
                }
            }
            return;
        }
        let Some((head, body)) = read_http_request(&mut stream).await else {
            return;
        };
        let path = head.split_whitespace().nth(1).unwrap_or("").to_string();
        let (status, reason, payload) = if path.starts_with("/.well-known/kcode/environment") {
            let env = shared.env_id.lock().unwrap().clone();
            (
                200,
                "OK",
                json!({
                    "environmentId": env,
                    "orchestrationProtocolVersion": 2,
                    "serverVersion": "9.9.9",
                })
                .to_string(),
            )
        } else if path.starts_with("/oauth/token") {
            shared.exchanges.fetch_add(1, AtomicOrdering::SeqCst);
            let permanent_status = shared
                .permanent_exchange_status
                .load(AtomicOrdering::SeqCst);
            if body.contains("bad-code") {
                (
                    401,
                    "Unauthorized",
                    "{\"error\":\"marker-secret-body\"}".to_string(),
                )
            } else if body.contains(&permanent_compact()) {
                if permanent_status == 200 {
                    (
                        200,
                        "OK",
                        "{\"access_token\":\"fresh-token\",\"token_type\":\"Bearer\"}".to_string(),
                    )
                } else if permanent_status == 401 {
                    // Test hook: break pairing storage at the exact
                    // moment the rejected exchange lands, so the
                    // client's removal attempt fails deterministically
                    // (the hard-linked file is refused).
                    let copy = shared.pairing_link_copy.lock().unwrap().take();
                    if let Some(copy) = copy
                        && let Some(parent) = copy.parent()
                    {
                        let _ = std::fs::hard_link(parent.join("pairing.json"), &copy);
                    }
                    (
                        401,
                        "Unauthorized",
                        "{\"error\":\"marker-secret-body\"}".to_string(),
                    )
                } else {
                    (
                        u16::try_from(permanent_status).unwrap_or(500),
                        "Internal Server Error",
                        "{}".to_string(),
                    )
                }
            } else if body.contains("good-code") {
                (
                    200,
                    "OK",
                    "{\"access_token\":\"fixture-token\",\"token_type\":\"Bearer\"}".to_string(),
                )
            } else {
                (400, "Bad Request", "{}".to_string())
            }
        } else {
            (404, "Not Found", "{}".to_string())
        };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{payload}",
            payload.len()
        );
        let _ = stream.write_all(response.as_bytes()).await;
    }

    async fn start_fixture() -> Fixture {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let shared = Arc::new(FixtureShared {
            env_id: Arc::new(StdMutex::new(FIXTURE_ENV.to_string())),
            exchanges: Arc::new(AtomicU64::new(0)),
            accepted_tokens: Arc::new(StdMutex::new(vec![
                "fixture-token".to_string(),
                "fresh-token".to_string(),
            ])),
            ws_force_status: Arc::new(StdMutex::new(None)),
            permanent_exchange_status: Arc::new(AtomicU64::new(200)),
            pairing_link_copy: Arc::new(StdMutex::new(None)),
        });
        let env_id = shared.env_id.clone();
        let shared_clone = shared.clone();
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let conn_shared = shared_clone.clone();
                tokio::spawn(async move {
                    handle_fixture_conn(stream, conn_shared).await;
                });
            }
        });
        Fixture {
            origin: format!("http://127.0.0.1:{port}"),
            env_id,
            shared,
            handle,
        }
    }

    #[tokio::test]
    async fn discover_rejects_stale_or_missing_pid() {
        // A closed loopback port: if the pid gate ever let a record
        // through, discovery would fail with "could not reach the
        // server" instead of the asserted stale-record errors.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let origin = format!("http://127.0.0.1:{port}");
        let home = TempHome::new("stale-pid");
        let live = std::process::id();

        // Missing pid.
        write_runtime(
            &home,
            &format!("{{\"version\":1,\"port\":{port},\"origin\":\"{origin}\"}}"),
        );
        assert_eq!(
            discover(home.path()).await.unwrap_err(),
            "local server status is invalid"
        );

        // Stale pid: well-formed, but no such live process.
        write_runtime(
            &home,
            &format!(
                "{{\"version\":1,\"pid\":{},\"port\":{port},\"origin\":\"{origin}\"}}",
                i32::MAX
            ),
        );
        assert_eq!(
            discover(home.path()).await.unwrap_err(),
            "local server not found"
        );

        // Non-positive pid.
        write_runtime(
            &home,
            &format!("{{\"version\":1,\"pid\":0,\"port\":{port},\"origin\":\"{origin}\"}}"),
        );
        assert_eq!(
            discover(home.path()).await.unwrap_err(),
            "local server status is invalid"
        );

        // Wrong version and invalid port are rejected with a live pid.
        write_runtime(
            &home,
            &format!("{{\"version\":2,\"pid\":{live},\"port\":{port},\"origin\":\"{origin}\"}}"),
        );
        assert_eq!(
            discover(home.path()).await.unwrap_err(),
            "local server status is invalid"
        );
        write_runtime(
            &home,
            &format!("{{\"version\":1,\"pid\":{live},\"port\":0,\"origin\":\"{origin}\"}}"),
        );
        assert_eq!(
            discover(home.path()).await.unwrap_err(),
            "local server status is invalid"
        );

        // A live pid passes the gate and discovery proceeds to the
        // (closed) loopback origin.
        write_runtime(
            &home,
            &format!("{{\"version\":1,\"pid\":{live},\"port\":{port},\"origin\":\"{origin}\"}}"),
        );
        assert_eq!(
            discover(home.path()).await.unwrap_err(),
            "could not reach the server"
        );
    }

    #[tokio::test]
    async fn discover_pair_resume_and_identity() {
        let fx = start_fixture().await;
        let home = TempHome::new("e2e");
        let port = fx.origin.rsplit(':').next().unwrap().to_string();
        write_runtime(
            &home,
            &format!(
                "{{\"version\":1,\"pid\":{},\"port\":{port},\"origin\":\"{}\"}}",
                std::process::id(),
                fx.origin
            ),
        );

        let discovered = discover(home.path()).await.unwrap();
        assert_eq!(discovered.origin, fx.origin);
        assert_eq!(discovered.environment_id, FIXTURE_ENV);
        assert_eq!(discovered.server_version, "9.9.9");
        assert!(discovered.local);

        // Runtime file untouched by discovery (read-only hint).
        let before =
            std::fs::read_to_string(home.path().join(".kcode/userdata/server-runtime.json"))
                .unwrap();
        let _ = discover(home.path()).await.unwrap();
        let after =
            std::fs::read_to_string(home.path().join(".kcode/userdata/server-runtime.json"))
                .unwrap();
        assert_eq!(before, after);

        let remote_ep = remote(&format!("{}/", fx.origin)).await.unwrap();
        assert_eq!(remote_ep.origin, fx.origin);

        // Blank identity is never adopted on pair/resume.
        let mut blank = discovered.clone();
        blank.environment_id = String::new();
        assert!(pair(&blank, "good-code").await.is_err());
        assert!(resume(&blank, "fixture-token").await.is_err());

        let client = pair(&discovered, "good-code").await.unwrap();
        let probe = client.call("server.probe", json!({})).await.unwrap();
        assert_eq!(probe["ok"], json!(true));
        assert_eq!(client.token(), "fixture-token");

        // Bad pairing code: error is sanitized (no body, no code echo).
        let err = match pair(&discovered, "bad-code").await {
            Ok(_) => panic!("bad pairing code must be rejected"),
            Err(e) => e,
        };
        assert!(!err.contains("marker-secret"), "{err}");
        assert!(!err.contains("bad-code"), "{err}");
        assert!(!err.contains("fixture-token"), "{err}");

        // Resume against a mismatched environment identity is refused.
        let mut wrong = discovered.clone();
        wrong.environment_id = "other-env".to_string();
        let err = match resume(&wrong, "fixture-token").await {
            Ok(_) => panic!("mismatched environment must be rejected"),
            Err(e) => e,
        };
        assert!(err.contains("identity"), "{err}");
        assert!(!err.contains("fixture-token"), "{err}");

        // Identity is re-proven on reconnect: a swapped server on the
        // same address cannot inherit the session.
        let client2 = resume(&discovered, "fixture-token").await.unwrap();
        *fx.env_id.lock().unwrap() = "swapped-env".to_string();
        assert!(client2.reconnect().await.is_err());

        fx.handle.abort();
    }

    #[tokio::test]
    async fn pair_remember_persists_only_permanent_and_preserves_prior() {
        let fx = start_fixture().await;
        let home = TempHome::new("pair-remember");
        let ep = fx.endpoint();

        // A grouped canonical permanent code pairs and is remembered
        // in compact form, bound to this environment and origin.
        let before = fx.exchanges();
        let client = pair_remember(home.path(), &ep, &permanent_grouped())
            .await
            .unwrap();
        assert_eq!(fx.exchanges() - before, 1);
        assert_eq!(client.token(), "fresh-token");
        let probe = client.call("server.probe", json!({})).await.unwrap();
        assert_eq!(probe["ok"], json!(true));
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![stored_pairing(
                FIXTURE_ENV,
                &fx.origin,
                &permanent_compact()
            )]
        );
        let remembered_bytes = std::fs::read(pairing_file(home.path())).unwrap();

        // A one-use code pairs but is never persisted, and the prior
        // remembered code is preserved byte for byte.
        let before = fx.exchanges();
        let client = pair_remember(home.path(), &ep, "good-code").await.unwrap();
        assert_eq!(client.token(), "fixture-token");
        assert_eq!(fx.exchanges() - before, 1);
        assert_eq!(
            std::fs::read(pairing_file(home.path())).unwrap(),
            remembered_bytes
        );

        // On a fresh home a one-use pairing creates no pairing file.
        let home2 = TempHome::new("pair-remember-one-use");
        pair_remember(home2.path(), &ep, "good-code").await.unwrap();
        assert!(!pairing_file(home2.path()).exists());

        // A rejected code preserves the remembered entry.
        let before = fx.exchanges();
        let err = pair_remember(home.path(), &ep, "bad-code")
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::CredentialsRejected);
        assert!(!err.contains("marker-secret"), "{err}");
        assert!(!err.contains("bad-code"), "{err}");
        assert_eq!(fx.exchanges() - before, 1);
        assert_eq!(
            std::fs::read(pairing_file(home.path())).unwrap(),
            remembered_bytes
        );

        // A transient exchange failure also preserves it.
        fx.set_permanent_exchange_status(500);
        let before = fx.exchanges();
        let err = pair_remember(home.path(), &ep, &permanent_compact())
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::Transient);
        assert_eq!(fx.exchanges() - before, 1);
        assert_eq!(
            std::fs::read(pairing_file(home.path())).unwrap(),
            remembered_bytes
        );
        fx.set_permanent_exchange_status(200);

        // A descriptor mismatch never reaches the exchange at all.
        let mut wrong = ep.clone();
        wrong.environment_id = "other-env".to_string();
        let before = fx.exchanges();
        let err = pair_remember(home.path(), &wrong, &permanent_compact())
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::EnvironmentMismatch);
        assert_eq!(fx.exchanges(), before);
        assert_eq!(
            std::fs::read(pairing_file(home.path())).unwrap(),
            remembered_bytes
        );

        // A typed lowercase grouped permanent code is normalized
        // before validation and exchange, and the compact form is
        // what gets persisted.
        let lower_home = TempHome::new("pair-remember-lower-grouped");
        let before = fx.exchanges();
        let client = pair_remember(lower_home.path(), &ep, &permanent_grouped().to_lowercase())
            .await
            .unwrap();
        assert_eq!(client.token(), "fresh-token");
        assert_eq!(fx.exchanges() - before, 1);
        assert_eq!(
            load_pairing_entries(lower_home.path()).unwrap(),
            vec![stored_pairing(
                FIXTURE_ENV,
                &fx.origin,
                &permanent_compact()
            )]
        );

        // The spaced spelling of a permanent code normalizes the
        // same way, in `pair_remember` and in plain `pair`.
        let spaced = permanent_grouped().replace('-', " ");
        let spaced_home = TempHome::new("pair-remember-spaced");
        let before = fx.exchanges();
        pair_remember(spaced_home.path(), &ep, &spaced)
            .await
            .unwrap();
        assert_eq!(fx.exchanges() - before, 1);
        assert_eq!(
            load_pairing_entries(spaced_home.path()).unwrap(),
            vec![stored_pairing(
                FIXTURE_ENV,
                &fx.origin,
                &permanent_compact()
            )]
        );
        let client = pair(&ep, &spaced).await.unwrap();
        assert_eq!(client.token(), "fresh-token");

        // One-time validation is unchanged: a spaced one-time code
        // is rejected before any exchange and persists nothing.
        let one_time_home = TempHome::new("pair-remember-spaced-one-time");
        let before = fx.exchanges();
        let err = pair_remember(one_time_home.path(), &ep, "good code")
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::InvalidCode);
        assert_eq!(fx.exchanges(), before);
        assert!(!pairing_file(one_time_home.path()).exists());

        fx.handle.abort();
    }

    #[tokio::test]
    async fn resume_saved_bearer_first_401_once_and_port_move() {
        let fx = start_fixture().await;
        let fx2 = start_fixture().await;
        let home = TempHome::new("resume-saved");
        let ep = fx.endpoint();

        pair_remember(home.path(), &ep, &permanent_grouped())
            .await
            .unwrap();

        // A valid bearer resumes with no exchange at all.
        let before = fx.exchanges();
        let client = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap();
        assert_eq!(client.token(), "fixture-token");
        assert_eq!(fx.exchanges(), before);

        // A rejected bearer (typed 401) triggers exactly one exchange
        // with the remembered code, and the fresh client carries the
        // newly issued token for the actor to save via `save`.
        fx.set_accepted_tokens(&["fresh-token"]);
        let before = fx.exchanges();
        let client = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap();
        assert_eq!(client.token(), "fresh-token");
        assert_eq!(fx.exchanges() - before, 1);
        save(
            home.path(),
            &Saved {
                endpoint: ep.clone(),
                token: client.token().to_string(),
            },
        )
        .unwrap();
        assert_eq!(load(home.path()).unwrap().unwrap().token, "fresh-token");
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![stored_pairing(
                FIXTURE_ENV,
                &fx.origin,
                &permanent_compact()
            )]
        );

        // A discovered loopback port move (same host, same checked
        // environment, different port) may use the remembered code.
        fx2.set_accepted_tokens(&["fresh-token"]);
        let ep2 = fx2.endpoint();
        assert_ne!(ep2.origin, ep.origin);
        assert_eq!(ep2.environment_id, ep.environment_id);
        let before2 = fx2.exchanges();
        let before1 = fx.exchanges();
        let client = resume_saved(home.path(), &ep2, "fixture-token")
            .await
            .unwrap();
        assert_eq!(client.token(), "fresh-token");
        assert_eq!(fx2.exchanges() - before2, 1);
        assert_eq!(fx.exchanges(), before1);
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![stored_pairing(
                FIXTURE_ENV,
                &fx.origin,
                &permanent_compact()
            )],
            "the stored origin is not rewritten by a port-move resume"
        );

        fx.handle.abort();
        fx2.handle.abort();
    }

    #[tokio::test]
    async fn resume_saved_valid_bearer_never_reads_pairing_storage() {
        let fx = start_fixture().await;
        let home = TempHome::new("resume-bearer-first");
        write_pairing_raw(home.path(), "garbage");
        let before_bytes = std::fs::read(pairing_file(home.path())).unwrap();

        let before = fx.exchanges();
        let client = resume_saved(home.path(), &fx.endpoint(), "fixture-token")
            .await
            .unwrap();
        assert_eq!(client.token(), "fixture-token");
        assert_eq!(fx.exchanges(), before);
        assert_eq!(
            std::fs::read(pairing_file(home.path())).unwrap(),
            before_bytes
        );

        fx.handle.abort();
    }

    #[tokio::test]
    async fn resume_saved_transient_mismatch_scope_and_storage_never_exchange_or_delete() {
        let fx = start_fixture().await;
        let fx2 = start_fixture().await;
        let home = TempHome::new("resume-transient");
        let ep = fx.endpoint();
        let entry_b = stored_pairing("env-b", "https://example.com:8443", OTHER_PERMANENT_COMPACT);
        save_pairing_entries(
            home.path(),
            &[
                stored_pairing(FIXTURE_ENV, &fx.origin, &permanent_compact()),
                entry_b,
            ],
        )
        .unwrap();
        let before_bytes = std::fs::read(pairing_file(home.path())).unwrap();
        let unchanged = |home: &std::path::Path| {
            assert_eq!(
                std::fs::read(pairing_file(home)).unwrap(),
                before_bytes,
                "pairing storage must be untouched"
            );
        };

        // Bearer 403: never triggers an exchange.
        fx.set_ws_force_status(Some(403));
        let before = fx.exchanges();
        let err = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::Forbidden, "{err}");
        assert_eq!(fx.exchanges(), before);
        unchanged(home.path());
        fx.set_ws_force_status(None);

        // Bearer 500: never triggers an exchange.
        fx.set_ws_force_status(Some(500));
        let before = fx.exchanges();
        let err = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(err, "server returned HTTP 500");
        assert_eq!(classify_error(&err), ErrorKind::Transient);
        assert_eq!(fx.exchanges(), before);
        unchanged(home.path());
        fx.set_ws_force_status(None);

        // Bearer 401 followed by a transient (500) exchange failure:
        // exactly one exchange, code preserved.
        fx.set_accepted_tokens(&["fresh-token"]);
        fx.set_permanent_exchange_status(500);
        let before = fx.exchanges();
        let err = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::Transient, "{err}");
        assert_eq!(fx.exchanges() - before, 1);
        unchanged(home.path());
        fx.set_permanent_exchange_status(200);
        fx.set_accepted_tokens(&["fixture-token", "fresh-token"]);

        // Descriptor mismatch: the bearer is never even attempted.
        let mut wrong = ep.clone();
        wrong.environment_id = "swapped-env".to_string();
        let before = fx.exchanges();
        let err = resume_saved(home.path(), &wrong, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(classify_error(&err), ErrorKind::EnvironmentMismatch);
        assert_eq!(fx.exchanges(), before);
        unchanged(home.path());

        // Offline (closed loopback port): descriptor fetch fails first.
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed_port = listener.local_addr().unwrap().port();
        drop(listener);
        let offline_ep = Endpoint {
            origin: format!("http://127.0.0.1:{closed_port}"),
            environment_id: FIXTURE_ENV.to_string(),
            server_version: String::new(),
            local: true,
        };
        let before = fx.exchanges();
        let err = resume_saved(home.path(), &offline_ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(err, "could not reach the server");
        assert_eq!(classify_error(&err), ErrorKind::Transient);
        assert_eq!(fx.exchanges(), before);
        unchanged(home.path());

        // Corrupt pairing storage after a bearer 401: visible storage
        // error, no exchange, corrupt file untouched.
        let storage_home = TempHome::new("resume-storage-error");
        write_pairing_raw(storage_home.path(), "garbage");
        let corrupt_bytes = std::fs::read(pairing_file(storage_home.path())).unwrap();
        fx.set_accepted_tokens(&["fresh-token"]);
        let before = fx.exchanges();
        let err = resume_saved(storage_home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(err, PAIRING_INVALID_ERROR);
        assert_eq!(classify_error(&err), ErrorKind::StorageInvalid);
        assert_eq!(fx.exchanges(), before);
        assert_eq!(
            std::fs::read(pairing_file(storage_home.path())).unwrap(),
            corrupt_bytes
        );
        fx.set_accepted_tokens(&["fixture-token", "fresh-token"]);

        // Another server (different environment and origin): the
        // remembered code is out of scope, so no exchange happens on
        // either fixture and the store is preserved.
        *fx2.env_id.lock().unwrap() = "env-b-server".to_string();
        fx2.set_accepted_tokens(&["fresh-token"]);
        let ep2 = Endpoint {
            origin: fx2.origin.clone(),
            environment_id: "env-b-server".to_string(),
            server_version: "9.9.9".to_string(),
            local: true,
        };
        let before2 = fx2.exchanges();
        let before1 = fx.exchanges();
        let err = resume_saved(home.path(), &ep2, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(
            classify_error(&err),
            ErrorKind::CredentialsRejected,
            "{err}"
        );
        assert_eq!(fx2.exchanges(), before2);
        assert_eq!(fx.exchanges(), before1);
        unchanged(home.path());

        fx.handle.abort();
        fx2.handle.abort();
    }

    #[tokio::test]
    async fn resume_saved_permanent_rejection_removes_only_own_code() {
        let fx = start_fixture().await;
        let home = TempHome::new("resume-rejected");
        let ep = fx.endpoint();
        let entry_b = stored_pairing("env-b", "https://example.com:8443", OTHER_PERMANENT_COMPACT);
        save_pairing_entries(
            home.path(),
            &[
                stored_pairing(FIXTURE_ENV, &fx.origin, &permanent_compact()),
                entry_b.clone(),
            ],
        )
        .unwrap();
        fx.set_accepted_tokens(&["fresh-token"]);
        fx.set_permanent_exchange_status(401);

        let before = fx.exchanges();
        let err = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(err, PERMANENT_PAIRING_CODE_REJECTED_MESSAGE);
        assert_eq!(classify_error(&err), ErrorKind::PermanentCodeRejected);
        assert!(
            ErrorKind::PermanentCodeRejected.requires_pairing(),
            "the stable marker must be usable by the actor"
        );
        assert!(!err.contains(&permanent_compact()), "{err}");
        assert!(!err.contains("marker-secret"), "{err}");
        assert!(!err.contains("fixture-token"), "{err}");
        assert_eq!(fx.exchanges() - before, 1, "exactly one exchange attempt");
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![entry_b],
            "only the rejected code is removed"
        );

        // A later resume makes no further exchange attempt for the
        // removed code, and the surviving entry is still preserved.
        let before = fx.exchanges();
        let err = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(err, "server rejected the credentials");
        assert_eq!(fx.exchanges(), before);
        assert_eq!(load_pairing_entries(home.path()).unwrap().len(), 1);

        fx.handle.abort();
    }

    #[tokio::test]
    async fn resume_saved_rejected_code_removal_failure_surfaces_storage_error() {
        let fx = start_fixture().await;
        let home = TempHome::new("resume-rejected-removal-fails");
        let ep = fx.endpoint();
        let rejected = stored_pairing(FIXTURE_ENV, &fx.origin, &permanent_compact());
        let entry_b = stored_pairing("env-b", "https://example.com:8443", OTHER_PERMANENT_COMPACT);
        save_pairing_entries(home.path(), &[rejected.clone(), entry_b.clone()]).unwrap();
        // The fixture hard-links pairing.json the moment the
        // rejected exchange lands, so the removal attempt fails.
        let copy = store_dir(home.path()).join("pairing-copy.json");
        fx.set_pairing_link_copy(copy.clone());
        fx.set_accepted_tokens(&["fresh-token"]);
        fx.set_permanent_exchange_status(401);

        let before = fx.exchanges();
        let err = resume_saved(home.path(), &ep, "fixture-token")
            .await
            .unwrap_err();
        assert_eq!(err, PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE);
        assert_eq!(classify_error(&err), ErrorKind::StorageInvalid);
        assert_ne!(err, PERMANENT_PAIRING_CODE_REJECTED_MESSAGE);
        assert!(!err.contains(&permanent_compact()), "{err}");
        assert!(!err.contains("marker-secret"), "{err}");
        assert!(!err.contains("fixture-token"), "{err}");
        assert_eq!(fx.exchanges() - before, 1, "exactly one exchange attempt");
        // Removal was never claimed: once the hard link is gone,
        // both entries are still stored untouched.
        std::fs::remove_file(&copy).unwrap();
        assert_eq!(
            load_pairing_entries(home.path()).unwrap(),
            vec![rejected, entry_b]
        );

        fx.handle.abort();
    }
}
