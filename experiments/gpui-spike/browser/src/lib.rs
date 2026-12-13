//! Pure helpers shared by the Gate 5 browser spike binaries.
//!
//! The sandbox binary (`kcode-browser-sandbox`) never reads credentials.
//! The live binary (`kcode-browser-live`) reads them from the environment,
//! passes them only to `kcode-rpc` / the preview-stream ticket, and never
//! logs them.

use serde_json::{json, Value};

pub mod sandbox;

/// Environment variable names the lead passes via `service/run.ts`.
pub const ENV_ORIGIN: &str = "SPIKE_ORIGIN";
pub const ENV_ENVIRONMENT_ID: &str = "SPIKE_ENVIRONMENT_ID";
pub const ENV_GRANT: &str = "SPIKE_GRANT";
pub const ENV_THREAD_ID: &str = "SPIKE_THREAD_ID";
pub const ENV_CWD: &str = "SPIKE_CWD";
/// Optional override: a pre-minted media ticket. Never logged when present.
pub const ENV_WS_TICKET: &str = "SPIKE_WS_TICKET";
/// Optional first page for a newly opened live tab.
pub const ENV_URL: &str = "SPIKE_URL";
/// Optional total live-run budget in seconds (default 25, clamped 5..=120).
pub const ENV_LIVE_SECS: &str = "SPIKE_LIVE_SECS";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpikeConfig {
    pub origin: String,
    pub environment_id: String,
    pub grant: String,
    pub thread_id: String,
    pub cwd: Option<String>,
}

impl SpikeConfig {
    /// Reads the required spike variables. Error strings name the variable
    /// only; they never include values.
    pub fn from_env() -> Result<Self, String> {
        let required = |name: &str| -> Result<String, String> {
            match std::env::var(name) {
                Ok(v) if !v.trim().is_empty() => Ok(v),
                _ => Err(format!("missing required environment variable {name}")),
            }
        };
        let origin = required(ENV_ORIGIN)?;
        validate_loopback_origin(&origin)?;
        Ok(Self {
            origin,
            environment_id: required(ENV_ENVIRONMENT_ID)?,
            grant: required(ENV_GRANT)?,
            thread_id: required(ENV_THREAD_ID)?,
            cwd: std::env::var(ENV_CWD).ok().filter(|v| !v.trim().is_empty()),
        })
    }

    /// Presence booleans only; safe to log.
    pub fn presence(&self) -> Value {
        json!({
            "origin_present": !self.origin.is_empty(),
            "environment_id_present": !self.environment_id.is_empty(),
            "grant_present": !self.grant.is_empty(),
            "thread_id_present": !self.thread_id.is_empty(),
            "cwd_present": self.cwd.is_some(),
        })
    }
}

/// Accepts only `http://` / `https://` origins whose host is loopback
/// (`127.0.0.1`, `[::1]`, `localhost`). The spike runs against disposable
/// loopback servers only.
pub fn validate_loopback_origin(origin: &str) -> Result<(), String> {
    let rest = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"))
        .ok_or_else(|| "origin must start with http:// or https://".to_string())?;
    let authority = rest.split('/').next().unwrap_or("");
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let host = if let Some(v6) = authority.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    match host {
        "127.0.0.1" | "::1" | "localhost" => Ok(()),
        _ => Err("origin host is not loopback (127.0.0.1, [::1], or localhost)".to_string()),
    }
}

pub fn percent_encode(value: &str) -> String {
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

/// Builds the preview-stream WebSocket URL. The returned string contains the
/// ticket; never log it. Use [`redacted_stream_url`] for logs.
pub fn build_stream_url(origin: &str, thread_id: &str, tab_id: &str, ticket: &str) -> String {
    let ws_origin = if let Some(rest) = origin.strip_prefix("https://") {
        format!("wss://{rest}")
    } else if let Some(rest) = origin.strip_prefix("http://") {
        format!("ws://{rest}")
    } else {
        origin.trim_end_matches('/').to_string()
    };
    let base = ws_origin.trim_end_matches('/');
    format!(
        "{base}/api/preview-stream/ws?threadId={}&tabId={}&wsTicket={}&maxWidth=1280&maxHeight=800",
        percent_encode(thread_id),
        percent_encode(tab_id),
        percent_encode(ticket),
    )
}

/// Log-safe form of the stream URL: same shape, ticket replaced.
pub fn redacted_stream_url(thread_id: &str, tab_id: &str) -> String {
    format!(
        "/api/preview-stream/ws?threadId={}&tabId={}&wsTicket=<redacted>&maxWidth=1280&maxHeight=800",
        percent_encode(thread_id),
        percent_encode(tab_id),
    )
}

/// The exact acknowledgement the preview-stream server expects for every
/// binary frame, including the empty latency probe.
pub fn ack_payload() -> String {
    "{\"type\":\"ack\"}".to_string()
}

/// True when `bytes` looks like one complete JPEG (`FF D8` .. `FF D9`).
pub fn looks_like_jpeg(bytes: &[u8]) -> bool {
    bytes.len() >= 4
        && bytes[0] == 0xFF
        && bytes[1] == 0xD8
        && bytes[bytes.len() - 2] == 0xFF
        && bytes[bytes.len() - 1] == 0xD9
}

/// The exact request URL of the one navigation the sandbox window allows:
/// the host's initial `loadHTMLString` with a nil base URL. WebKit reports
/// that inline load as an `about:blank` main-frame navigation.
pub const INITIAL_INLINE_URL: &str = "about:blank";

/// Content-Security-Policy the host injects (as a `<meta>` element, first in
/// `<head>`) into the trusted local fixture before the inline load. The
/// fixture is host-owned and needs only its own inline script/style, so
/// every other source class is denied: no remote or file network loads
/// (`default-src`/`connect-src`/`img-src`/`media-src`/`font-src`), no
/// framing (`frame-src`/`child-src`), no objects/workers/manifests, no
/// form submission (`form-action`), and no `<base>` retargeting.
/// `frame-ancestors` is deliberately omitted: it is ignored in a `<meta>`
/// policy, and this top-level window is not embedding anything.
pub const FIXTURE_CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; \
style-src 'unsafe-inline'; img-src 'none'; media-src 'none'; font-src 'none'; \
connect-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; \
worker-src 'none'; manifest-src 'none'; form-action 'none'; base-uri 'none'";

/// Returns `fixture` with the restrictive CSP `<meta>` inserted as the
/// first thing in `<head>` (or prepended when there is no `<head>`), so the
/// policy is in force before any fixture script runs. Host-side only: this
/// is applied to the host-owned fixture string, never to fetched content.
pub fn apply_fixture_csp(fixture: &str) -> String {
    let meta = format!(
        "<meta http-equiv=\"Content-Security-Policy\" content=\"{FIXTURE_CSP}\">"
    );
    let lower = fixture.to_ascii_lowercase();
    if let Some(head_open) = lower.find("<head") {
        if let Some(close) = fixture[head_open..].find('>') {
            let at = head_open + close + 1;
            let mut out = String::with_capacity(fixture.len() + meta.len());
            out.push_str(&fixture[..at]);
            out.push_str(&meta);
            out.push_str(&fixture[at..]);
            return out;
        }
    }
    format!("{meta}{fixture}")
}

/// Outcome of the one-shot navigation gate for the sandbox window. The
/// window allows exactly one navigation in its lifetime: the host's armed
/// initial inline load (`about:blank`, main frame). Every later navigation
/// — link activation, redirect, form submission, reload, script-assigned
/// `location` — is denied, as are all subframe and new-window navigations
/// and any navigation asked to become a download. This is a statement
/// about the host-owned fixture in a top-level `WKWebView`; it does not
/// make arbitrary HTML safe to load (see the crate README limitations).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavigationGate {
    AllowInitial,
    DenyDownload,
    DenyNewWindow,
    DenySubframe,
    DenyForm,
    DenySubsequent,
    DenyUnexpectedUrl,
}

/// Pure form of the `WKNavigationDelegate` decision. `target_is_main` is
/// `None` for a new-window navigation (`targetFrame == nil`), `Some(true)`
/// for the main frame, and `Some(false)` for a subframe. `armed` is the
/// host's one-shot allowance, consumed by the first main-frame decision.
pub fn navigation_gate(
    armed: bool,
    target_is_main: Option<bool>,
    is_form_submission: bool,
    should_download: bool,
    url: &str,
) -> NavigationGate {
    if should_download {
        return NavigationGate::DenyDownload;
    }
    let is_main = match target_is_main {
        None => return NavigationGate::DenyNewWindow,
        Some(is_main) => is_main,
    };
    if !is_main {
        return NavigationGate::DenySubframe;
    }
    if is_form_submission {
        return NavigationGate::DenyForm;
    }
    if !armed {
        return NavigationGate::DenySubsequent;
    }
    if url != INITIAL_INLINE_URL {
        return NavigationGate::DenyUnexpectedUrl;
    }
    NavigationGate::AllowInitial
}

/// Mirrors `createPreviewStreamClient.send` gating in
/// `packages/client-runtime/src/preview/serverBrowserStream.ts`: input is
/// sent only when the viewer can operate, and (except for `takeControl`)
/// only while this viewer holds control.
pub fn can_send_input(can_operate: bool, controller: &str, input_type: &str) -> bool {
    if !can_operate {
        return false;
    }
    input_type == "takeControl" || controller == "you"
}

/// RPC tags (`packages/contracts/src/rpc.ts` `WS_METHODS`) used by the live
/// binary. Payloads follow the contract schemas in `preview.ts`.
pub mod rpc_tags {
    pub const PREVIEW_LIST: &str = "preview.list";
    pub const PREVIEW_OPEN: &str = "preview.open";
    pub const PREVIEW_CLOSE: &str = "preview.close";
}

pub fn preview_list_payload(thread_id: &str) -> Value {
    json!({ "threadId": thread_id })
}

pub fn preview_open_payload(thread_id: &str, url: Option<&str>) -> Value {
    let mut payload = json!({
        "threadId": thread_id,
        "runtime": "server",
        "reveal": false,
    });
    if let Some(url) = url {
        payload["url"] = Value::String(url.to_string());
    }
    payload
}

pub fn preview_close_payload(thread_id: &str, tab_id: &str) -> Value {
    json!({ "threadId": thread_id, "tabId": tab_id })
}

/// Extracts a ticket string from the HTTP media-ticket mint response
/// (`POST /api/auth/websocket-ticket/media`) without logging it. Accepts
/// `{ticket}`, `{value:{ticket}}`, or a bare string. This HTTP mint is the
/// only minting mechanism the live binary uses (besides an explicit
/// operator-supplied `SPIKE_WS_TICKET`); there are no RPC-call fallbacks.
pub fn extract_ticket(value: &Value) -> Option<String> {
    match value {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        Value::Object(map) => {
            if let Some(Value::String(s)) = map.get("ticket") {
                if !s.trim().is_empty() {
                    return Some(s.clone());
                }
            }
            map.get("value").and_then(extract_ticket)
        }
        _ => None,
    }
}

/// Finds `tabId` in a `preview.list` result (`{sessions:[...]}`), preferring
/// server-runtime / headless tabs.
pub fn tab_id_from_list(value: &Value) -> Option<String> {
    let sessions = value.get("sessions")?.as_array()?;
    let pick = |pred: &dyn Fn(&Value) -> bool| {
        sessions
            .iter()
            .find(|s| pred(s))
            .and_then(|s| s.get("tabId"))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    pick(&|s| s.get("runtime").and_then(Value::as_str) == Some("server"))
        .or_else(|| pick(&|s| s.get("headless").and_then(Value::as_bool) == Some(true)))
        .or_else(|| pick(&|_| true))
}

/// Finds `tabId` in a `preview.open` result (a `PreviewSessionSnapshot`).
pub fn tab_id_from_open(value: &Value) -> Option<String> {
    value
        .get("tabId")
        .and_then(Value::as_str)
        .map(str::to_string)
}

pub fn live_budget_secs() -> u64 {
    std::env::var(ENV_LIVE_SECS)
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .unwrap_or(25)
        .clamp(5, 120)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_origins_pass() {
        for ok in [
            "http://127.0.0.1:4096",
            "http://localhost:3000",
            "https://127.0.0.1:8443",
            "http://[::1]:4096",
            "http://user@127.0.0.1:4096/path",
        ] {
            assert!(validate_loopback_origin(ok).is_ok(), "{ok}");
        }
    }

    #[test]
    fn non_loopback_origins_fail() {
        for bad in [
            "https://example.com",
            "http://192.168.1.5:4096",
            "http://127.0.0.1.evil.test",
            "ws://127.0.0.1:4096",
            "127.0.0.1:4096",
            "",
        ] {
            assert!(validate_loopback_origin(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn stream_url_encodes_and_redacts() {
        let url = build_stream_url("http://127.0.0.1:4096/", "th/1", "tab 1", "t+k=");
        assert!(url.starts_with("ws://127.0.0.1:4096/api/preview-stream/ws?"));
        assert!(url.contains("threadId=th%2F1"), "{url}");
        assert!(url.contains("tabId=tab%201"), "{url}");
        assert!(url.contains("wsTicket=t%2Bk%3D"), "{url}");
        let redacted = redacted_stream_url("th", "tab");
        assert!(redacted.contains("wsTicket=<redacted>"));
        assert!(!redacted.contains("t+k="));
    }

    #[test]
    fn ack_and_jpeg_marker() {
        assert_eq!(ack_payload(), "{\"type\":\"ack\"}");
        assert!(looks_like_jpeg(&[0xFF, 0xD8, 0x00, 0xFF, 0xD9]));
        assert!(!looks_like_jpeg(&[0xFF, 0xD8, 0x00]));
        assert!(!looks_like_jpeg(b"hello world"));
        assert!(!looks_like_jpeg(&[]));
    }

    #[test]
    fn input_gating_matches_client_runtime() {
        assert!(can_send_input(true, "agent", "takeControl"));
        assert!(!can_send_input(false, "you", "mouse"));
        assert!(!can_send_input(true, "agent", "mouse"));
        assert!(can_send_input(true, "you", "mouse"));
        assert!(can_send_input(true, "unclaimed", "takeControl"));
        assert!(!can_send_input(true, "unclaimed", "navigate"));
    }

    #[test]
    fn ticket_extraction() {
        assert_eq!(
            extract_ticket(&json!({"ticket": "abc"})).as_deref(),
            Some("abc")
        );
        assert_eq!(
            extract_ticket(&json!({"value": {"ticket": "xyz"}})).as_deref(),
            Some("xyz")
        );
        assert_eq!(extract_ticket(&json!("bare")).as_deref(), Some("bare"));
        assert_eq!(extract_ticket(&json!({"ticket": "  "})), None);
        assert_eq!(extract_ticket(&json!({"nope": 1})), None);
        assert_eq!(extract_ticket(&Value::Null), None);
    }

    #[test]
    fn tab_picking_prefers_server_runtime() {
        let list = json!({"sessions": [
            {"tabId": "desktop-tab", "runtime": "desktop"},
            {"tabId": "server-tab", "runtime": "server"}
        ]});
        assert_eq!(tab_id_from_list(&list).as_deref(), Some("server-tab"));
        let desktop_only = json!({"sessions": [{"tabId": "only"}]});
        assert_eq!(tab_id_from_list(&desktop_only).as_deref(), Some("only"));
        assert_eq!(tab_id_from_list(&json!({"sessions": []})), None);
        assert_eq!(tab_id_from_list(&json!({})), None);
    }

    #[test]
    fn open_payload_shape() {
        let p = preview_open_payload("thread-1", None);
        assert_eq!(p["threadId"], "thread-1");
        assert_eq!(p["runtime"], "server");
        assert_eq!(p["reveal"], false);
        assert!(p.get("url").is_none());
        let with_url = preview_open_payload("thread-1", Some("http://127.0.0.1:5173/"));
        assert_eq!(with_url["url"], "http://127.0.0.1:5173/");
        assert_eq!(preview_close_payload("t", "tab")["tabId"], "tab");
        assert_eq!(preview_list_payload("t")["threadId"], "t");
    }

    #[test]
    fn csp_meta_is_first_in_head_and_denies_everything_but_inline() {
        let fixture = "<!doctype html><html><head><title>t</title></head><body>x</body></html>";
        let out = apply_fixture_csp(fixture);
        let head_at = out.find("<head>").unwrap() + "<head>".len();
        assert!(out[head_at..].starts_with("<meta http-equiv=\"Content-Security-Policy\""), "{out}");
        assert!(out.contains("default-src 'none'"), "{out}");
        assert!(out.contains("script-src 'unsafe-inline'"), "{out}");
        assert!(out.contains("style-src 'unsafe-inline'"), "{out}");
        for directive in [
            "img-src 'none'",
            "media-src 'none'",
            "font-src 'none'",
            "connect-src 'none'",
            "object-src 'none'",
            "frame-src 'none'",
            "child-src 'none'",
            "worker-src 'none'",
            "manifest-src 'none'",
            "form-action 'none'",
            "base-uri 'none'",
        ] {
            assert!(out.contains(directive), "{directive} in {out}");
        }
        // Only the two inline allowances for the trusted fixture; no
        // remote, file, data, blob, eval, or wildcard source is granted.
        for forbidden in ["https:", "http:", "file:", "data:", "blob:", "'unsafe-eval'", "*"] {
            assert!(!FIXTURE_CSP.contains(forbidden), "{forbidden}");
        }
        assert!(apply_fixture_csp("<p>no head</p>").starts_with("<meta http-equiv="));
        let with_attrs = apply_fixture_csp("<HEAD data-x=\"1\"><title>t</title>");
        let after_head_tag = with_attrs.find('>').unwrap() + 1;
        assert!(with_attrs[after_head_tag..].starts_with("<meta"), "{with_attrs}");
    }

    #[test]
    fn navigation_gate_allows_only_the_armed_initial_inline_load() {
        use NavigationGate::*;
        // The one allowed navigation.
        assert_eq!(navigation_gate(true, Some(true), false, false, "about:blank"), AllowInitial);
        // Every later main-frame navigation is denied, even to about:blank.
        assert_eq!(navigation_gate(false, Some(true), false, false, "about:blank"), DenySubsequent);
        assert_eq!(navigation_gate(false, Some(true), false, false, "https://example.com/"), DenySubsequent);
        // An armed first navigation to anything but the inline load fails closed.
        assert_eq!(navigation_gate(true, Some(true), false, false, "https://example.com/"), DenyUnexpectedUrl);
        assert_eq!(navigation_gate(true, Some(true), false, false, "file:///etc/passwd"), DenyUnexpectedUrl);
        // Subframes are denied regardless of arm state or URL.
        assert_eq!(navigation_gate(true, Some(false), false, false, "about:blank"), DenySubframe);
        assert_eq!(navigation_gate(false, Some(false), false, false, "https://example.com/"), DenySubframe);
        // New-window (no target frame) navigations are denied.
        assert_eq!(navigation_gate(true, None, false, false, "https://example.com/"), DenyNewWindow);
        // Form submissions never navigate, even armed and to about:blank.
        assert_eq!(navigation_gate(true, Some(true), true, false, "about:blank"), DenyForm);
        assert_eq!(navigation_gate(false, Some(true), true, false, "https://example.com/"), DenyForm);
        // Downloads are refused outright, never handed to Download policy.
        assert_eq!(navigation_gate(true, Some(true), false, true, "about:blank"), DenyDownload);
    }
}
