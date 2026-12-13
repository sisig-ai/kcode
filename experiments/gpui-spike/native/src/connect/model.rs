//! Pure connect-panel state and validation.
//!
//! This module has no GPUI, AppKit, session, or network dependencies so the
//! security-relevant decisions — what may be emitted, when the secure
//! pairing-code field is cleared, and how user input is validated — can be
//! unit-tested headlessly. URL parsing and host policy are not duplicated
//! here: they come from the one pure helper in the RPC crate
//! (`kcode_rpc::poc::parse_server_url`), so the panel can never emit an
//! address the transport would refuse (or warn differently about it).
//! The GPUI view in `super` owns the native fields and mirrors their text
//! into [`ConnectModel`]; every intent the shell can act on is produced
//! here, already validated.

use kcode_rpc::poc::{
    is_permanent_pairing_code, normalize_permanent_pairing_code, parse_server_url, HostKind,
};

/// What the user asked the shell to do. The shell maps these to session
/// commands; the panel never touches the session itself.
///
/// `Debug` is variant-only, implemented manually so neither a pairing
/// code nor the URL can ever leak into a log line through derived
/// formatting: a pasted URL may carry credentials or a pairing
/// fragment, so no field of any variant is ever shown.
#[derive(Clone, PartialEq, Eq)]
pub enum Intent {
    /// (Re)run local-server discovery.
    Discover,
    /// Pair with the detected local server using this pairing code.
    Local(String),
    /// Pair with a remote server at this normalized origin using this code.
    Remote { url: String, code: String },
    /// Resume the saved live connection (no code involved).
    Resume,
    /// Forget the saved server. The root owns removing the saved
    /// credentials; the panel only emits this when a saved server exists.
    Forget,
    /// Start the explicitly-labeled demo with synthetic data.
    Demo,
}

impl std::fmt::Debug for Intent {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Intent::Discover => "Discover",
            Intent::Local(_) => "Local",
            Intent::Remote { .. } => "Remote",
            Intent::Resume => "Resume",
            Intent::Forget => "Forget",
            Intent::Demo => "Demo",
        })
    }
}

/// The three explicit choices. `Local` is preselected so the common path is
/// one click away, but nothing is emitted or connected until the user
/// confirms with a button (or Enter in the pairing-code field).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Local,
    Remote,
    Demo,
}

/// Which native field should hold focus next. Returned by the model, applied
/// by the view (only the view has a `Window`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum FieldKind {
    Url,
    Code,
}

/// Per-field validation errors for the remote form.
#[derive(Clone, PartialEq, Eq, Debug, Default)]
pub struct RemoteFieldErrors {
    pub url: Option<String>,
    pub code: Option<String>,
}

/// How a successfully paired code is treated afterwards. Permanent codes
/// are the exception to the old "used once, never saved" rule: the shell
/// keeps them so the server can be resumed without re-pairing.
#[cfg(test)]
pub const PAIRING_CODE_SAVE_NOTE: &str =
    "Permanent codes are saved automatically. One-time codes are never saved.";

/// Guidance shown under the local/remote pairing-code field. Pairing codes
/// are created on the intended host, never invented here.
pub const PAIRING_CODE_GUIDANCE_LOCAL: &str =
    "On this Mac, open Settings → Sharing & access and create a pairing code, then paste it here. Permanent codes are saved automatically. One-time codes are never saved.";
pub const PAIRING_CODE_GUIDANCE_REMOTE: &str =
    "On the server Mac, open Settings → Sharing & access and create a pairing code, then paste it here. Permanent codes are saved automatically. One-time codes are never saved.";

/// Whether a pairing code is a permanent code (saved automatically after
/// pairing) or a one-time code (never saved). Only the kind is ever
/// shown; classification reads the secure field's mirror and exposes
/// nothing about its contents.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum CodeKind {
    Permanent,
    OneTime,
}

/// Classify a pairing code with the one shared classifier in the RPC
/// crate (`is_permanent_pairing_code`, which follows the contracts'
/// permanent-code normalization: drop whitespace and hyphens,
/// uppercase, then require the permanent prefix followed by exactly
/// 32 alphabet characters), so the label shown here and the RPC
/// persistence decision can never disagree. Anything else non-empty
/// is a one-time code; input with nothing but whitespace and hyphens
/// has no kind.
pub fn classify_pairing_code(raw: &str) -> Option<CodeKind> {
    if raw.chars().all(|c| c.is_whitespace() || c == '-') {
        return None;
    }
    Some(if is_permanent_pairing_code(raw) {
        CodeKind::Permanent
    } else {
        CodeKind::OneTime
    })
}

/// Shown when the entered URL is plain HTTP to a LAN or tailnet host, where
/// HTTP is permitted but the traffic really is unencrypted.
pub const PLAIN_HTTP_WARNING: &str =
    "This address uses plain HTTP on your local or tailnet network. Traffic is not encrypted, so anyone who can observe that network path could read your pairing code and session. Prefer an https:// address when the server offers one.";
/// Shown — and enforced — for plain HTTP to a public host. Encryption is
/// never silently disabled: the panel refuses to emit such a connection.
pub const PUBLIC_HTTP_HEADING: &str = "Plain HTTP to a public server is blocked";
pub const PUBLIC_HTTP_BODY: &str =
    "This address would send your pairing code across the internet without encryption, so this panel will not connect to it. Enter the server's https:// address instead. Plain HTTP is only permitted for loopback, LAN, and tailnet servers.";
pub const PUBLIC_HTTP_ERROR: &str =
    "Plain HTTP to a public server is blocked. Use the https:// address — a pairing code must never cross the internet unencrypted.";

/// The plain-HTTP decision for an entered URL.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum PlainHttpWarning {
    /// Permitted (LAN/tailnet), but warn visibly.
    LanOrTailnet,
    /// Public host: show the blocking explanation and refuse to submit.
    PublicBlocked,
}

const MAX_CODE_LEN: usize = 1024;

/// Panel state. Holds a transient mirror of the secure field's text only so
/// it can be validated and handed to the shell exactly once; the mirror is
/// cleared on submit and on every mode switch, and is never persisted or
/// printed.
#[derive(Clone, PartialEq, Eq)]
pub struct ConnectModel {
    pub mode: Mode,
    /// Detected local server origin, as reported by the shell (`None` until
    /// discovery succeeds).
    pub local_origin: Option<String>,
    /// Saved server origin, if the shell has one to resume or forget.
    pub saved_origin: Option<String>,
    pub busy: bool,
    /// Safe, shell-provided error text shown in the banner.
    pub shell_error: Option<String>,
    pub url_text: String,
    pub code_text: String,
    pub url_error: Option<String>,
    pub code_error: Option<String>,
}

impl Default for ConnectModel {
    fn default() -> Self {
        Self {
            mode: Mode::Local,
            local_origin: None,
            saved_origin: None,
            busy: false,
            shell_error: None,
            url_text: String::new(),
            code_text: String::new(),
            url_error: None,
            code_error: None,
        }
    }
}

impl std::fmt::Debug for ConnectModel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // The code mirror is deliberately omitted, and the URL field text
        // is redacted: it is raw pasted input and may carry credentials
        // or a pairing fragment. Shell-provided origins are validated
        // normalized origins, so they stay visible.
        f.debug_struct("ConnectModel")
            .field("mode", &self.mode)
            .field("local_origin", &self.local_origin)
            .field("saved_origin", &self.saved_origin)
            .field("busy", &self.busy)
            .field("shell_error", &self.shell_error)
            .field("url_text", &"<redacted>")
            .field("code_present", &!self.code_text.is_empty())
            .field("url_error", &self.url_error)
            .field("code_error", &self.code_error)
            .finish()
    }
}

impl ConnectModel {
    pub fn new() -> Self {
        Self::default()
    }

    /// Apply shell state. Field text, mode, and validation errors are
    /// preserved so an in-flight edit is never clobbered by a background
    /// status update; a fresh shell error supersedes stale field errors.
    pub fn set_state(
        &mut self,
        local: Option<String>,
        saved: Option<String>,
        busy: bool,
        error: Option<String>,
    ) {
        self.local_origin = local;
        self.saved_origin = saved;
        self.busy = busy;
        if error.is_some() {
            self.url_error = None;
            self.code_error = None;
        }
        self.shell_error = error;
    }

    /// Switch the explicit choice. Switching clears the secure pairing-code
    /// field (a code typed for one destination must never be sent to
    /// another) but keeps the non-secret URL. Re-selecting the current mode
    /// is a no-op and keeps the typed code.
    pub fn select(&mut self, mode: Mode) {
        if mode == self.mode {
            return;
        }
        self.mode = mode;
        self.clear_code();
        self.url_error = None;
        self.code_error = None;
    }

    pub fn set_url_text(&mut self, text: &str) {
        self.url_text = text.to_string();
        self.url_error = None;
    }

    pub fn set_code_text(&mut self, text: &str) {
        self.code_text = text.to_string();
        self.code_error = None;
    }

    pub fn clear_code(&mut self) {
        self.code_text.clear();
    }

    /// The kind of code currently in the secure field, classified from
    /// its mirror without exposing any of its contents. `None` when the
    /// field is empty — including right after a mode switch, submit,
    /// resume, or forget cleared it.
    pub fn code_kind(&self) -> Option<CodeKind> {
        classify_pairing_code(&self.code_text)
    }

    /// The plain-HTTP decision for the entered URL, if any.
    pub fn plain_http_warning(&self) -> Option<PlainHttpWarning> {
        plain_http_warning(&self.url_text)
    }

    pub fn can_connect_local(&self) -> bool {
        !self.busy && self.local_origin.is_some() && !self.code_text.trim().is_empty()
    }

    pub fn can_connect_remote(&self) -> bool {
        // The button state uses the same common helper as submit: the
        // address must parse under transport policy and, for plain HTTP,
        // must not be a public destination. LAN/tailnet HTTP stays
        // connectable (with the visible warning); anything the helper
        // rejects — bad host/port, credentials, exotic numeric forms —
        // disables connect instead of failing only after the click.
        !self.busy
            && !self.code_text.trim().is_empty()
            && matches!(
                parse_server_url(&self.url_text),
                Ok(policy) if policy.https || policy.host_kind != HostKind::Public
            )
    }

    pub fn can_resume(&self) -> bool {
        !self.busy && self.saved_origin.is_some()
    }

    /// Forget is offered wherever a saved server exists — including
    /// while a shell error (auth failure, offline server) is showing, so
    /// a dead saved server can always be removed. Like resume, it is
    /// unavailable while an operation is in flight.
    pub fn can_forget(&self) -> bool {
        !self.busy && self.saved_origin.is_some()
    }

    /// Validate the current mode's form and, only when valid, produce the
    /// intent to emit. On success the code mirror is cleared before the
    /// caller emits, so the code exists in exactly one owned `String` (the
    /// intent) from that point on. On failure, per-field errors are set and
    /// `None` is returned; the caller moves focus to `first_invalid_field`.
    pub fn submit(&mut self) -> Option<Intent> {
        if self.busy {
            return None;
        }
        match self.mode {
            Mode::Local => {
                if self.local_origin.is_none() {
                    self.code_error = Some(
                        "No local server is detected yet. Start KCode on this Mac, use Retry, then try again."
                            .to_string(),
                    );
                    return None;
                }
                match validate_pairing_code(&self.code_text) {
                    Ok(code) => {
                        self.code_error = None;
                        self.clear_code();
                        Some(Intent::Local(code))
                    }
                    Err(message) => {
                        self.code_error = Some(message);
                        None
                    }
                }
            }
            Mode::Remote => match validate_remote(&self.url_text, &self.code_text) {
                Ok((url, code)) => {
                    self.url_error = None;
                    self.code_error = None;
                    self.clear_code();
                    Some(Intent::Remote { url, code })
                }
                Err(errors) => {
                    self.url_error = errors.url;
                    self.code_error = errors.code;
                    None
                }
            },
            Mode::Demo => {
                self.clear_code();
                Some(Intent::Demo)
            }
        }
    }

    /// Enter pressed in the URL field: move to the pairing-code field rather
    /// than submitting with a possibly half-typed address.
    pub fn url_enter_focus(&self) -> FieldKind {
        FieldKind::Code
    }

    pub fn resume(&mut self) -> Option<Intent> {
        if !self.can_resume() {
            return None;
        }
        self.clear_code();
        Some(Intent::Resume)
    }

    /// Ask the root to forget the saved server. The saved origin itself
    /// is shell-owned state: it stays until the root syncs the removal
    /// back through [`Self::set_state`]. The code mirror is cleared
    /// before the intent is emitted, exactly like every other path.
    pub fn forget(&mut self) -> Option<Intent> {
        if !self.can_forget() {
            return None;
        }
        self.clear_code();
        Some(Intent::Forget)
    }

    pub fn discover(&self) -> Option<Intent> {
        if self.busy {
            None
        } else {
            Some(Intent::Discover)
        }
    }

    /// What the error banner's "Try again" does. In local mode it re-runs
    /// discovery. In remote/demo mode there is no safe automatic retry (a
    /// failed pairing code was already cleared and must be re-entered), so
    /// the caller just moves focus to the field that needs attention.
    pub fn retry(&self) -> Option<Intent> {
        match self.mode {
            Mode::Local => self.discover(),
            Mode::Remote | Mode::Demo => None,
        }
    }

    /// The field focus should move to after a failed submit or a "Try
    /// again" press in remote mode.
    pub fn first_invalid_field(&self) -> FieldKind {
        match self.mode {
            Mode::Remote => {
                if self.url_error.is_some() || self.url_text.trim().is_empty() {
                    FieldKind::Url
                } else {
                    FieldKind::Code
                }
            }
            Mode::Local | Mode::Demo => FieldKind::Code,
        }
    }
}

/// Validate a remote server URL and normalize it to an origin. The UI
/// keeps its explicit-scheme requirement (no scheme is ever guessed for
/// a bare host, even though the transport accepts bare LAN hosts), then
/// delegates parsing, normalization and host policy to the one common
/// pure helper in the RPC crate. The returned origin is that helper's
/// normalized form, so the panel emits exactly what the transport
/// would accept. Plain HTTP to a public host is *not* rejected here —
/// [`validate_remote`] maps it to [`PUBLIC_HTTP_ERROR`] — so warning
/// and submit share this single classification.
pub fn normalize_server_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter the server URL.".to_string());
    }
    let Some((scheme_raw, _)) = trimmed.split_once("://") else {
        return Err("Enter a URL that starts with https:// or http://.".to_string());
    };
    let scheme = scheme_raw.to_ascii_lowercase();
    if scheme != "https" && scheme != "http" {
        return Err(
            "The server URL must start with https:// (or http:// on a trusted local network)."
                .to_string(),
        );
    }
    parse_server_url(trimmed).map(|policy| policy.origin).map_err(|error| {
        if error.contains("credentials") {
            "Remove the username or password from the URL. Pairing uses the code below, not URL credentials."
                .to_string()
        } else {
            "Enter a valid server URL with only the server address and an optional port, for example https://my-mac.local:3210."
                .to_string()
        }
    })
}

/// Preview of the plain-HTTP policy for the entered URL, from the same
/// common helper submit uses: loopback HTTP stays quiet (traffic never
/// leaves this Mac), LAN/tailnet HTTP warns, and public HTTP is reported
/// as blocked. An address the helper rejects (incomplete, invalid, or a
/// non-canonical numeric / IPv4-mapped spelling) yields no warning here;
/// [`ConnectModel::can_connect_remote`] and submit still refuse it, so
/// it is never silently eligible.
pub fn plain_http_warning(raw: &str) -> Option<PlainHttpWarning> {
    let policy = parse_server_url(raw).ok()?;
    if policy.https {
        return None;
    }
    match policy.host_kind {
        HostKind::Loopback => None,
        HostKind::CleartextLan => Some(PlainHttpWarning::LanOrTailnet),
        HostKind::Public => Some(PlainHttpWarning::PublicBlocked),
    }
}

/// Validate a pairing code. Accepted permanent input is normalized
/// first (the shared RPC classifier: whitespace and hyphens removed,
/// uppercase, compact form), so a spaced, lowercase or misgrouped
/// permanent code validates and submits in compact form. Every other
/// code keeps the one-time rules below: surrounding whitespace from
/// a paste is trimmed, and interior whitespace is treated as a copy
/// mistake and rejected.
pub fn validate_pairing_code(raw: &str) -> Result<String, String> {
    if let Some(compact) = normalize_permanent_pairing_code(raw) {
        return Ok(compact);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("Enter the pairing code from the server.".to_string());
    }
    if trimmed.chars().any(|c| c.is_whitespace()) {
        return Err(
            "The pairing code cannot contain spaces. Copy it again from Settings → Sharing & access."
                .to_string(),
        );
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err(
            "The pairing code contains characters that cannot be right. Copy it again from Settings → Sharing & access."
                .to_string(),
        );
    }
    if trimmed.len() > MAX_CODE_LEN {
        return Err(
            "That pairing code looks too long. Copy it again from Settings → Sharing & access."
                .to_string(),
        );
    }
    Ok(trimmed.to_string())
}

/// Validate both remote fields, reporting each field's error independently.
/// Plain HTTP to a public host is rejected here as well as in the live
/// preview, so no caller path can emit it.
pub fn validate_remote(url: &str, code: &str) -> Result<(String, String), RemoteFieldErrors> {
    let normalized = normalize_server_url(url);
    let validated_code = validate_pairing_code(code);
    let url_error = match &normalized {
        Ok(clean) if plain_http_warning(clean) == Some(PlainHttpWarning::PublicBlocked) => {
            Some(PUBLIC_HTTP_ERROR.to_string())
        }
        _ => normalized.as_ref().err().cloned(),
    };
    match (url_error, validated_code) {
        (None, Ok(code)) => Ok((normalized.unwrap(), code)),
        (url_error, validated_code) => Err(RemoteFieldErrors {
            url: url_error,
            code: validated_code.err(),
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_url_is_normalized() {
        assert_eq!(
            normalize_server_url("  HTTPS://My-Mac.Tailnet.ts.net:3210/  ").unwrap(),
            "https://my-mac.tailnet.ts.net:3210"
        );
        assert_eq!(
            normalize_server_url("https://example.com").unwrap(),
            "https://example.com"
        );
    }

    #[test]
    fn http_loopback_needs_no_warning() {
        assert_eq!(plain_http_warning("http://localhost:56707"), None);
        assert_eq!(plain_http_warning("http://127.0.0.1:56707"), None);
        assert_eq!(plain_http_warning("http://[::1]:3210"), None);
    }

    #[test]
    fn http_off_loopback_warns() {
        assert!(plain_http_warning("http://192.168.1.10:3210").is_some());
        assert!(plain_http_warning("http://my-mac.local:3210").is_some());
        assert!(plain_http_warning("http://example.com").is_some());
        assert!(plain_http_warning("HTTP://10.0.0.2").is_some());
        assert_eq!(plain_http_warning("https://192.168.1.10:3210"), None);
        assert_eq!(plain_http_warning("http://"), None);
        assert_eq!(plain_http_warning("not a url"), None);
    }

    #[test]
    fn http_classification_matches_transport_permitted_set() {
        // Loopback: quiet, submittable over plain HTTP.
        for raw in [
            "http://localhost:3210",
            "http://127.0.0.1:3210",
            "http://[::1]:3210",
        ] {
            assert_eq!(plain_http_warning(raw), None, "{raw}");
            assert!(validate_remote(raw, "code1").is_ok(), "{raw}");
        }
        // LAN/Tailnet: visible warning, still submittable over plain HTTP.
        for raw in [
            "http://192.168.1.10:3210",
            "http://10.0.0.2:3210",
            "http://172.20.0.2:3210",
            "http://172.31.255.2:3210",
            "http://169.254.1.2:3210",
            "http://100.64.1.2:3210",
            "http://100.127.1.2:3210",
            "http://my-mac.local:3210",
            "http://my-mac:3210",
            "http://macbook.tailnet.ts.net:3210",
            "http://[fd00::1]:3210",
            "http://[fe80::1]:3210",
        ] {
            assert_eq!(
                plain_http_warning(raw),
                Some(PlainHttpWarning::LanOrTailnet),
                "{raw}"
            );
            assert!(validate_remote(raw, "code1").is_ok(), "{raw}");
        }
        // Public plain HTTP: blocked by the panel exactly as the
        // transport refuses it, including spellings the old panel
        // hand-classifier trusted as LAN/loopback (see the discrepancy
        // table in `panel_matches_transport_on_former_discrepancies`).
        for raw in [
            "http://172.32.0.2:3210",
            "http://100.128.0.1:3210",
            "http://8.8.8.8:3210",
            "http://example.com:3210",
            "http://[2001:db8::1]:3210",
        ] {
            assert_eq!(
                plain_http_warning(raw),
                Some(PlainHttpWarning::PublicBlocked),
                "{raw}"
            );
            let errors = validate_remote(raw, "code1").unwrap_err();
            assert_eq!(errors.url.as_deref(), Some(PUBLIC_HTTP_ERROR), "{raw}");
        }
        // HTTPS to any of the above stays warning-free and submittable.
        for raw in [
            "https://192.168.1.10:3210",
            "https://example.com:3210",
            "https://[2001:db8::1]:3210",
        ] {
            assert_eq!(plain_http_warning(raw), None, "{raw}");
            assert!(validate_remote(raw, "code1").is_ok(), "{raw}");
        }
    }

    #[test]
    fn panel_matches_transport_on_former_discrepancies() {
        // *.localhost and .lan/.home/.internal/.intranet names: the old
        // panel treated these as loopback/LAN; transport policy treats
        // them as public, so plain HTTP is blocked here too. HTTPS to
        // them is unaffected.
        for raw in [
            "http://dev.localhost:3210",
            "http://foo.lan:3210",
            "http://foo.home:3210",
            "http://foo.internal:3210",
            "http://foo.intranet:3210",
        ] {
            assert_eq!(
                plain_http_warning(raw),
                Some(PlainHttpWarning::PublicBlocked),
                "{raw}"
            );
            let errors = validate_remote(raw, "code1").unwrap_err();
            assert_eq!(errors.url.as_deref(), Some(PUBLIC_HTTP_ERROR), "{raw}");
            let https = raw.replacen("http://", "https://", 1);
            assert!(validate_remote(&https, "code1").is_ok(), "{https}");
        }

        // Exotic numeric and IPv4-mapped spellings are never treated as
        // ordinary LAN DNS (single-label fallback) or as silent loopback:
        // both schemes are rejected at submit and cannot connect.
        for raw in [
            "http://127.1:3210",
            "https://127.1:3210",
            "http://192.168.1:3210",
            "http://2130706433:3210",
            "https://3232235521:3210",
            "http://0x7f000001:3210",
            "https://0xc0a80105:3210",
            "http://0x7f.0.0.1:3210",
            "http://0177.0.0.1:3210",
            "http://[::ffff:127.0.0.1]:3210",
            "https://[::ffff:192.168.1.5]:3210",
            "http://[::ffff:7f00:1]:3210",
        ] {
            assert!(normalize_server_url(raw).is_err(), "{raw}");
            assert!(validate_remote(raw, "code1").is_err(), "{raw}");
            let mut model = ConnectModel::new();
            model.select(Mode::Remote);
            model.set_url_text(raw);
            model.set_code_text("code1");
            assert!(!model.can_connect_remote(), "{raw}");
            assert_eq!(model.submit(), None, "{raw}");
        }

        // Hosts the old panel parser accepted but transport rejects:
        // underscores, unspecified/multicast/broadcast literals, IPv6
        // zone ids, and malformed bracketed IPv6.
        for raw in [
            "https://my_mac.local:3210",
            "https://0.0.0.0:3210",
            "https://224.0.0.1:3210",
            "https://255.255.255.255:3210",
            "https://[::]:3210",
            "https://[fe80::1%25en0]:3210",
            "https://[12345::1]:3210",
        ] {
            assert!(normalize_server_url(raw).is_err(), "{raw}");
            assert!(validate_remote(raw, "code1").is_err(), "{raw}");
        }
    }

    #[test]
    fn public_http_is_blocked_but_lan_http_only_warns() {
        assert_eq!(
            plain_http_warning("http://192.168.1.10:3210"),
            Some(PlainHttpWarning::LanOrTailnet)
        );
        assert_eq!(
            plain_http_warning("http://example.com:3210"),
            Some(PlainHttpWarning::PublicBlocked)
        );
        assert_eq!(plain_http_warning("http://localhost:3210"), None);
        assert_eq!(plain_http_warning("https://example.com"), None);
        let errors = validate_remote("http://example.com:3210", "code1").unwrap_err();
        assert_eq!(errors.url.as_deref(), Some(PUBLIC_HTTP_ERROR));
        assert!(errors.code.is_none());
        let mut model = ConnectModel::new();
        model.select(Mode::Remote);
        model.set_url_text("http://example.com:3210");
        model.set_code_text("code1");
        assert!(!model.can_connect_remote());
        assert_eq!(model.submit(), None);
        model.set_url_text("http://192.168.1.10:3210");
        assert!(model.can_connect_remote());
        assert_eq!(
            model.submit(),
            Some(Intent::Remote {
                url: "http://192.168.1.10:3210".into(),
                code: "code1".into(),
            })
        );
    }

    #[test]
    fn url_requires_scheme_and_host() {
        assert!(normalize_server_url("").is_err());
        assert!(normalize_server_url("my-mac.local:3210").is_err());
        assert!(normalize_server_url("ftp://example.com").is_err());
        assert!(normalize_server_url("https://").is_err());
        assert!(normalize_server_url("https://:3210").is_err());
    }

    #[test]
    fn url_rejects_spaces_credentials_query_and_path() {
        assert!(normalize_server_url("https://exa mple.com").is_err());
        assert!(normalize_server_url("https://user:pass@example.com").is_err());
        assert!(normalize_server_url("https://example.com/?pair=1").is_err());
        assert!(normalize_server_url("https://example.com/#frag").is_err());
        assert!(normalize_server_url("https://example.com/dashboard").is_err());
        // Only the empty path (one optional trailing slash) is an origin;
        // repeated slashes are a path the transport rejects too.
        assert!(normalize_server_url("https://example.com///").is_err());
    }

    #[test]
    fn url_rejects_bad_ports() {
        // An empty port is the URL parser's absent port (the transport
        // normalizes it away); zero, out-of-range and non-numeric fail.
        assert_eq!(
            normalize_server_url("https://example.com:").unwrap(),
            "https://example.com"
        );
        assert!(normalize_server_url("https://example.com:0").is_err());
        assert!(normalize_server_url("https://example.com:65536").is_err());
        assert!(normalize_server_url("https://example.com:abc").is_err());
        assert_eq!(
            normalize_server_url("https://example.com:65535").unwrap(),
            "https://example.com:65535"
        );
    }

    #[test]
    fn ipv6_urls_parse() {
        assert_eq!(
            normalize_server_url("http://[::1]:3210").unwrap(),
            "http://[::1]:3210"
        );
        assert_eq!(
            normalize_server_url("https://[2001:DB8::1]").unwrap(),
            "https://[2001:db8::1]"
        );
        // The panel emits the common parser's canonical form, exactly as
        // the transport would normalize it.
        assert_eq!(
            normalize_server_url("https://[2001:0DB8:0000:0000:0000:0000:0000:0001]").unwrap(),
            "https://[2001:db8::1]"
        );
        assert!(normalize_server_url("http://::1:3210").is_err());
        assert!(normalize_server_url("http://[::1").is_err());
    }

    #[test]
    fn code_validation() {
        assert!(validate_pairing_code("").is_err());
        assert!(validate_pairing_code("   \n").is_err());
        assert_eq!(validate_pairing_code("  abc-123\n").unwrap(), "abc-123");
        assert!(validate_pairing_code("abc 123").is_err());
        assert!(validate_pairing_code("abc\t123").is_err());
        assert!(validate_pairing_code(&"x".repeat(1025)).is_err());
        assert!(validate_pairing_code(&"x".repeat(1024)).is_ok());
    }

    #[test]
    fn remote_validation_aggregates_field_errors() {
        let errors = validate_remote("example.com", "").unwrap_err();
        assert!(errors.url.is_some());
        assert!(errors.code.is_some());
        let ok = validate_remote("https://Example.com:3210/", " code1 ").unwrap();
        assert_eq!(
            ok,
            ("https://example.com:3210".to_string(), "code1".to_string())
        );
    }

    #[test]
    fn local_submit_requires_detected_server() {
        let mut model = ConnectModel::new();
        model.set_code_text("abc123");
        assert_eq!(model.submit(), None);
        assert!(model.code_error.is_some());
        model.set_state(Some("http://127.0.0.1:3210".into()), None, false, None);
        // set_state preserved the typed code.
        assert_eq!(model.submit(), Some(Intent::Local("abc123".into())));
        assert!(model.code_text.is_empty(), "code mirror cleared on submit");
    }

    #[test]
    fn remote_submit_normalizes_and_clears_code() {
        let mut model = ConnectModel::new();
        model.select(Mode::Remote);
        model.set_url_text("https://EXAMPLE.com:3210/");
        model.set_code_text("secret-code");
        assert_eq!(
            model.submit(),
            Some(Intent::Remote {
                url: "https://example.com:3210".into(),
                code: "secret-code".into(),
            })
        );
        assert!(model.code_text.is_empty());
        assert_eq!(model.url_text, "https://EXAMPLE.com:3210/");
    }

    #[test]
    fn switching_modes_clears_code_but_keeps_url() {
        let mut model = ConnectModel::new();
        model.select(Mode::Remote);
        model.set_url_text("https://example.com");
        model.set_code_text("abc123");
        model.select(Mode::Local);
        assert!(model.code_text.is_empty());
        assert_eq!(model.url_text, "https://example.com");
        model.set_code_text("keepme");
        model.select(Mode::Local);
        assert_eq!(
            model.code_text, "keepme",
            "re-selecting same mode is a no-op"
        );
    }

    #[test]
    fn resume_requires_saved_origin_and_clears_code() {
        let mut model = ConnectModel::new();
        assert_eq!(model.resume(), None);
        model.set_code_text("abc123");
        model.set_state(None, Some("https://example.com".into()), false, None);
        assert_eq!(model.resume(), Some(Intent::Resume));
        assert!(model.code_text.is_empty());
    }

    #[test]
    fn busy_blocks_every_submit_path() {
        let mut model = ConnectModel::new();
        model.set_state(
            Some("http://127.0.0.1:3210".into()),
            Some("https://x".into()),
            true,
            None,
        );
        model.set_code_text("abc123");
        assert_eq!(model.submit(), None);
        assert_eq!(model.resume(), None);
        assert_eq!(model.forget(), None);
        assert_eq!(model.discover(), None);
        assert_eq!(model.retry(), None);
        assert_eq!(
            model.code_text, "abc123",
            "busy submit must not clear the code"
        );
    }

    #[test]
    fn demo_submit_and_retry_semantics() {
        let mut model = ConnectModel::new();
        assert_eq!(model.retry(), Some(Intent::Discover));
        model.select(Mode::Remote);
        assert_eq!(model.retry(), None);
        model.select(Mode::Demo);
        assert_eq!(model.retry(), None);
        assert_eq!(model.submit(), Some(Intent::Demo));
    }

    #[test]
    fn editing_a_field_clears_only_its_error() {
        let mut model = ConnectModel::new();
        model.select(Mode::Remote);
        assert_eq!(model.submit(), None);
        assert!(model.url_error.is_some() && model.code_error.is_some());
        model.set_url_text("https://example.com");
        assert!(model.url_error.is_none() && model.code_error.is_some());
        assert_eq!(model.first_invalid_field(), FieldKind::Code);
    }

    #[test]
    fn shell_error_supersedes_field_errors_but_keeps_text() {
        let mut model = ConnectModel::new();
        model.select(Mode::Remote);
        model.set_url_text("nope");
        model.set_code_text("abc123");
        assert_eq!(model.submit(), None);
        assert!(model.url_error.is_some());
        model.set_state(
            None,
            None,
            false,
            Some("Could not reach the server.".into()),
        );
        assert!(model.url_error.is_none());
        assert_eq!(model.url_text, "nope");
        assert_eq!(model.code_text, "abc123");
        assert_eq!(model.mode, Mode::Remote);
    }

    #[test]
    fn intent_debug_never_shows_the_code() {
        let local = format!("{:?}", Intent::Local("topsecret".into()));
        let remote = format!(
            "{:?}",
            Intent::Remote {
                url: "https://example.com".into(),
                code: "topsecret".into(),
            }
        );
        // Variant-only: no field of either code-bearing variant shows.
        assert_eq!(local, "Local");
        assert_eq!(remote, "Remote");
        let model_debug = format!("{:?}", {
            let mut model = ConnectModel::new();
            model.set_code_text("topsecret");
            model
        });
        assert!(!model_debug.contains("topsecret"));
    }

    #[test]
    fn intent_and_model_debug_never_echo_pasted_url_secrets() {
        // A pasted URL carrying credentials and a pairing fragment must
        // not survive Debug formatting of an intent or the model, even
        // when constructed directly (bypassing submit-time validation).
        let pasted = "https://user:p4ssw0rd-marker@evil.example:3210/#pairing-fragment-marker";
        let remote = format!(
            "{:?}",
            Intent::Remote {
                url: pasted.into(),
                code: "topsecret".into(),
            }
        );
        for marker in [
            "p4ssw0rd-marker",
            "pairing-fragment-marker",
            "evil.example",
            "topsecret",
        ] {
            assert!(!remote.contains(marker), "{remote}");
        }
        let model_debug = format!("{:?}", {
            let mut model = ConnectModel::new();
            model.select(Mode::Remote);
            model.set_url_text(pasted);
            model.set_code_text("topsecret");
            model
        });
        for marker in [
            "p4ssw0rd-marker",
            "pairing-fragment-marker",
            "evil.example",
            "topsecret",
        ] {
            assert!(!model_debug.contains(marker), "{model_debug}");
        }
    }

    /// Test-only copies of the contract alphabet and prefix, used to
    /// build sample codes. Production classification lives in the RPC
    /// crate; these never ship in the executable.
    const PAIRING_CODE_ALPHABET: &str = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    const PERMANENT_PREFIX: [char; 3] = ['K', 'C', 'P'];

    /// A canonical permanent code built from char pieces, so the
    /// hyphenated prefix never appears as a literal in this file. The
    /// alphabet itself is a valid 32-character body.
    fn permanent_code() -> String {
        let prefix: String = PERMANENT_PREFIX.iter().collect();
        format!("{prefix}{PAIRING_CODE_ALPHABET}")
    }

    /// The display form: groups of four separated by single hyphens.
    fn formatted_permanent_code() -> String {
        let canonical = permanent_code();
        let groups: Vec<String> = canonical.as_bytes()[PERMANENT_PREFIX.len()..]
            .chunks(4)
            .map(|chunk| String::from_utf8(chunk.to_vec()).unwrap())
            .collect();
        format!(
            "{}-{}",
            &canonical[..PERMANENT_PREFIX.len()],
            groups.join("-")
        )
    }

    #[test]
    fn permanent_code_forms_classify_as_permanent() {
        assert_eq!(
            classify_pairing_code(&permanent_code()),
            Some(CodeKind::Permanent)
        );
        assert_eq!(
            classify_pairing_code(&formatted_permanent_code()),
            Some(CodeKind::Permanent)
        );
        // Case and grouping are cosmetic: normalization drops hyphens
        // and whitespace and uppercases, exactly like the contracts.
        assert_eq!(
            classify_pairing_code(&formatted_permanent_code().to_lowercase()),
            Some(CodeKind::Permanent)
        );
    }

    #[test]
    fn spaced_permanent_code_classifies_as_permanent() {
        // The shared classifier strips whitespace like the contracts'
        // normalization does, and submit validation now normalizes
        // accepted permanent input the same way (see
        // `permanent_input_is_normalized_before_validation`) instead
        // of rejecting its interior spaces.
        let spaced = formatted_permanent_code().replace('-', " ");
        assert_eq!(classify_pairing_code(&spaced), Some(CodeKind::Permanent));
        assert_eq!(
            classify_pairing_code(&format!(" \t{}\n", permanent_code())),
            Some(CodeKind::Permanent)
        );
    }

    #[test]
    fn permanent_input_is_normalized_before_validation() {
        // Lowercase, spaced and misgrouped spellings of a permanent
        // code validate to the one compact form the RPC layer
        // persists, in both local and remote submit paths.
        let compact = permanent_code();
        for raw in [
            formatted_permanent_code().to_lowercase(),
            formatted_permanent_code().replace('-', " "),
            format!(" \t{}\n", formatted_permanent_code().to_lowercase()),
            format!("{}-{}", &compact[..4], &compact[4..]),
            format!("{} {}", compact[..7].to_lowercase(), &compact[7..]),
        ] {
            assert_eq!(validate_pairing_code(&raw).unwrap(), compact, "{raw}");
        }

        let mut model = ConnectModel::new();
        model.set_state(Some("http://127.0.0.1:3210".into()), None, false, None);
        model.set_code_text(&formatted_permanent_code().to_lowercase());
        assert_eq!(model.code_kind(), Some(CodeKind::Permanent));
        assert_eq!(model.submit(), Some(Intent::Local(compact.clone())));

        let mut model = ConnectModel::new();
        model.select(Mode::Remote);
        model.set_url_text("https://example.com:3210");
        model.set_code_text(&formatted_permanent_code().replace('-', " "));
        assert_eq!(
            model.submit(),
            Some(Intent::Remote {
                url: "https://example.com:3210".into(),
                code: compact.clone(),
            })
        );

        // One-time validation is unchanged: interior whitespace in a
        // non-permanent code is still a copy mistake, and a
        // permanent-shaped code with an off-alphabet character or a
        // wrong body length is not normalized either.
        assert!(validate_pairing_code("abc 123").is_err());
        assert!(validate_pairing_code("abc\t123").is_err());
        let off_alphabet = format!("{} 0{}", &compact[..3], &compact[4..]);
        assert!(validate_pairing_code(&off_alphabet).is_err());
        let short = format!("{} {}", &compact[..10], &compact[10..20]);
        assert!(validate_pairing_code(&short).is_err());
    }

    #[test]
    fn one_time_and_malformed_codes_classify_as_one_time() {
        assert_eq!(classify_pairing_code(""), None);
        assert_eq!(classify_pairing_code("  \n\t "), None);
        assert_eq!(classify_pairing_code("-"), None);
        // A 12-character one-time code from the same alphabet.
        assert_eq!(
            classify_pairing_code("Q8RZ3NWD5KTC"),
            Some(CodeKind::OneTime)
        );
        assert_eq!(classify_pairing_code("abc123"), Some(CodeKind::OneTime));
        let prefix: String = PERMANENT_PREFIX.iter().collect();
        // Permanent-shaped but wrong body length.
        assert_eq!(
            classify_pairing_code(&format!("{prefix}{}", &PAIRING_CODE_ALPHABET[..31])),
            Some(CodeKind::OneTime)
        );
        assert_eq!(
            classify_pairing_code(&format!("{prefix}{PAIRING_CODE_ALPHABET}2")),
            Some(CodeKind::OneTime)
        );
        // Permanent-shaped but a body character outside the alphabet.
        for bad in ['0', '1', 'I', 'O'] {
            let code = format!("{prefix}{bad}{}", &PAIRING_CODE_ALPHABET[..31]);
            assert_eq!(
                classify_pairing_code(&code),
                Some(CodeKind::OneTime),
                "body char {bad}"
            );
        }
        // Right body, wrong prefix.
        assert_eq!(
            classify_pairing_code(&format!("XXX{PAIRING_CODE_ALPHABET}")),
            Some(CodeKind::OneTime)
        );
    }

    #[test]
    fn guidance_states_how_codes_are_saved() {
        assert_eq!(
            PAIRING_CODE_SAVE_NOTE,
            "Permanent codes are saved automatically. One-time codes are never saved."
        );
        assert!(PAIRING_CODE_GUIDANCE_LOCAL.contains(PAIRING_CODE_SAVE_NOTE));
        assert!(PAIRING_CODE_GUIDANCE_REMOTE.contains(PAIRING_CODE_SAVE_NOTE));
    }

    #[test]
    fn code_kind_tracks_the_secure_field_and_switching() {
        let mut model = ConnectModel::new();
        assert_eq!(model.code_kind(), None);
        model.set_code_text(&formatted_permanent_code());
        assert_eq!(model.code_kind(), Some(CodeKind::Permanent));
        // Switching modes clears the code, so the kind resets too.
        model.select(Mode::Remote);
        assert_eq!(model.code_kind(), None);
        model.set_code_text("Q8RZ3NWD5KTC");
        assert_eq!(model.code_kind(), Some(CodeKind::OneTime));
        model.select(Mode::Local);
        assert_eq!(model.code_kind(), None);
        // Re-selecting the current mode keeps the typed code and kind.
        model.set_code_text(&permanent_code());
        model.select(Mode::Local);
        assert_eq!(model.code_kind(), Some(CodeKind::Permanent));
    }

    #[test]
    fn submit_clears_code_kind() {
        let mut model = ConnectModel::new();
        model.set_state(Some("http://127.0.0.1:3210".into()), None, false, None);
        model.set_code_text(&formatted_permanent_code());
        assert_eq!(model.code_kind(), Some(CodeKind::Permanent));
        // Submit normalizes the grouped spelling to compact form.
        assert_eq!(model.submit(), Some(Intent::Local(permanent_code())));
        assert_eq!(model.code_kind(), None);
    }

    #[test]
    fn forget_requires_saved_server_and_clears_code() {
        let mut model = ConnectModel::new();
        model.set_code_text("abc123");
        assert!(!model.can_forget());
        assert_eq!(model.forget(), None);
        assert_eq!(
            model.code_text, "abc123",
            "a refused forget must not clear the typed code"
        );

        // A saved server plus a shell error (auth/offline) still offers
        // forget, and emitting it clears the code mirror like resume.
        model.set_state(
            None,
            Some("https://example.com".into()),
            false,
            Some("The server rejected the saved credentials.".into()),
        );
        assert!(model.can_forget());
        assert!(model.can_resume(), "resume is unchanged by forget");
        assert_eq!(model.forget(), Some(Intent::Forget));
        assert!(model.code_text.is_empty());
        assert_eq!(model.code_kind(), None);
        // The origin is shell-owned: it remains until the root syncs
        // the removal back through set_state.
        assert!(model.saved_origin.is_some());
        model.set_state(None, None, false, None);
        assert!(!model.can_forget());
        assert_eq!(model.forget(), None);
    }

    #[test]
    fn code_errors_and_debug_never_echo_a_code() {
        // Validation errors are generic: a rejected code, permanent or
        // not, never appears in the message shown for it.
        let spaced = format!("{} MARKERWORD", permanent_code());
        let error = validate_pairing_code(&spaced).unwrap_err();
        assert!(!error.contains("MARKERWORD"), "{error}");
        assert!(!error.contains(&permanent_code()), "{error}");
        let too_long = format!("{}MARKERWORD", "x".repeat(1024));
        let error = validate_pairing_code(&too_long).unwrap_err();
        assert!(!error.contains("MARKERWORD"), "{error}");

        // Debug shows the kind decision, never the classified contents.
        let model_debug = format!("{:?}", {
            let mut model = ConnectModel::new();
            model.set_code_text(&formatted_permanent_code());
            model
        });
        assert!(!model_debug.contains(&formatted_permanent_code()));
        assert!(!model_debug.contains(PAIRING_CODE_ALPHABET));
        assert_eq!(format!("{:?}", Intent::Forget), "Forget");
    }
}
