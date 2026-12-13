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
//! poc::forget(Path::new(home))?; // Disconnect: forget credentials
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
//!   or the session file) refuses save, load and forget alike. Only the
//!   session token is stored, never the pairing code.
//!   `home` is the user's home directory (or a disposable fixture home in
//!   tests); this module never reads the pairing store of any other app.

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
/// The pairing code is never stored. `Debug` redacts the token.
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
    let code = check_code(code)?;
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
fn set_mode(path: &Path, mode: u32) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))
        .map_err(|_| "saved session could not be stored".to_string())
}

#[cfg(not(unix))]
fn set_mode(_path: &Path, _mode: u32) -> Result<(), String> {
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
    set_mode(&dir, 0o700)?;
    let file = dir.join("session.json");
    if is_symlink(&file) {
        return Err("saved session could not be stored".to_string());
    }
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
    // Unique temp name (pid + wall clock + counter). It is created with
    // create_new, so a collision refuses the save instead of deleting a
    // file another process may have created; only a temp this call
    // created is ever removed below.
    static TMP_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    let tmp = dir.join(format!(
        ".session.json.tmp-{}-{nanos}-{}",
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
    let mut f = options
        .open(&tmp)
        .map_err(|_| "saved session could not be stored".to_string())?;
    if f.write_all(payload.as_bytes())
        .and_then(|()| f.sync_all())
        .is_err()
    {
        drop(f);
        let _ = std::fs::remove_file(&tmp);
        return Err("saved session could not be stored".to_string());
    }
    drop(f);
    if std::fs::rename(&tmp, &file).is_err() {
        let _ = std::fs::remove_file(&tmp);
        return Err("saved session could not be stored".to_string());
    }
    set_mode(&file, 0o600)?;
    if let Ok(dir_file) = std::fs::File::open(&dir) {
        let _ = dir_file.sync_all();
    }
    Ok(())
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

/// True only for the canonical temp names `save` creates:
/// `.session.json.tmp-<pid>-<nanos>-<counter>`, each component a
/// decimal integer in the form this module writes it (no leading
/// zeros except the value zero itself).
fn is_own_session_temp_name(name: &str) -> bool {
    fn canonical_decimal(part: &str) -> bool {
        !part.is_empty()
            && part.bytes().all(|b| b.is_ascii_digit())
            && (part.len() == 1 || !part.starts_with('0'))
    }
    let Some(rest) = name.strip_prefix(".session.json.tmp-") else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    parts.len() == 3 && parts.iter().all(|part| canonical_decimal(part))
}

/// Forget the saved POC session for `home` (removing the file if
/// present), plus any leftover temp files of this module's own
/// interrupted saves in the same store directory. Only regular files
/// strictly matching the save temp pattern are removed; symlinks,
/// directories and every other entry are left untouched.
pub fn forget(home: &Path) -> Result<(), String> {
    let err = "saved session could not be removed";
    let dir = checked_store_dir(home, err)?;
    let file = dir.join("session.json");
    match std::fs::remove_file(&file) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => return Err(err.to_string()),
    }
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(err.to_string()),
    };
    let mut leftovers = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|_| err.to_string())?;
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if is_own_session_temp_name(&name) {
            leftovers.push(entry.path());
        }
    }
    for path in leftovers {
        // Re-validate at removal time: a strict own temp name, and a
        // regular file (not a symlink, directory or anything else)
        // under the already-checked store directory.
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        if !is_own_session_temp_name(name) {
            continue;
        }
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_file() => {}
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(_) => return Err(err.to_string()),
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(err.to_string()),
        }
    }
    Ok(())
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
        let own = [
            ".session.json.tmp-123-456789-0",
            ".session.json.tmp-1-0-42",
        ];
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

    // --- Disposable loopback HTTP/WebSocket fixture --------------------

    const FIXTURE_ENV: &str = "fixture-environment";

    struct Fixture {
        origin: String,
        env_id: Arc<StdMutex<String>>,
        handle: tokio::task::JoinHandle<()>,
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

    async fn handle_fixture_conn(mut stream: TcpStream, env_id: Arc<StdMutex<String>>) {
        let mut peek = [0u8; 2048];
        let n = match tokio::time::timeout(Duration::from_secs(5), stream.peek(&mut peek)).await {
            Ok(Ok(n)) => n,
            _ => return,
        };
        let head_text = String::from_utf8_lossy(&peek[..n]).to_lowercase();
        if head_text.contains("upgrade: websocket") {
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
            let env = env_id.lock().unwrap().clone();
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
            if body.contains("bad-code") {
                (
                    401,
                    "Unauthorized",
                    "{\"error\":\"marker-secret-body\"}".to_string(),
                )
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
        let env_id = Arc::new(StdMutex::new(FIXTURE_ENV.to_string()));
        let env_clone = env_id.clone();
        let handle = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let env = env_clone.clone();
                tokio::spawn(async move {
                    handle_fixture_conn(stream, env).await;
                });
            }
        });
        Fixture {
            origin: format!("http://127.0.0.1:{port}"),
            env_id,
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
}
