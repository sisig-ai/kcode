//! Guard and home rules for the isolated `--poc-smoke` and
//! `--poc-live-smoke` runs, plus the small driver state the root steps
//! through. Neither run may ever fall back to the real home: the demo
//! smoke invents its own `kcode-gpui-spike-` temp home when `HOME` is
//! not already one, and the live smoke refuses to run unless `HOME`
//! already is one (the harness sets `HOME` to the disposable server's
//! home, whose `.kcode/userdata/server-runtime.json` discovery reads).

use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

/// True when the path's basename carries the harness temp prefix.
/// Basename only (never an ancestor): a real home nested under some
/// temp-looking parent must not pass, and the harness temp root
/// itself is the disposable home.
pub fn is_temp_spike_home(path: &Path) -> bool {
    path.file_name()
        .and_then(|n| n.to_str())
        .is_some_and(|s| s.starts_with("kcode-gpui-spike-"))
}

/// Origin normalization for identity comparison: trim whitespace and
/// trailing slashes. No scheme guessing, no case folding.
pub fn normalize_origin(origin: &str) -> String {
    origin.trim().trim_end_matches('/').to_string()
}

/// Home for the offline demo smoke: the harness temp `HOME` when it
/// already carries the prefix, otherwise a fresh path under `temp_base`
/// (the caller creates it). Never returns a real home.
pub fn demo_smoke_home(home_env: Option<&str>, temp_base: &Path, uniquifier: u64) -> PathBuf {
    if let Some(home) = home_env {
        let candidate = PathBuf::from(home);
        if is_temp_spike_home(&candidate) {
            return candidate;
        }
    }
    temp_base.join(format!("kcode-gpui-spike-poc-{uniquifier}"))
}

#[derive(Clone)]
pub struct LiveSmokeGuard {
    pub home: PathBuf,
    pub origin: String,
    pub grant: String,
    pub thread_id: String,
}

/// Manual Debug: the grant is a credential and must never appear in a
/// log line through derived formatting.
impl std::fmt::Debug for LiveSmokeGuard {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("LiveSmokeGuard")
            .field("home", &self.home)
            .field("origin", &self.origin)
            .field("grant", &"<redacted>")
            .field("thread_id", &self.thread_id)
            .finish()
    }
}

/// Loopback-only `http://host:port` parse for the harness origin.
/// Credentials, paths, queries, fragments, and non-loopback hosts
/// are refused. Mirrors the poc-contract harness guard.
pub fn loopback_origin_port(origin: &str) -> Option<u16> {
    let rest = origin.strip_suffix('/').unwrap_or(origin);
    let authority = rest.strip_prefix("http://")?;
    if authority.contains(['@', '/', '?', '#']) {
        return None;
    }
    let (host, port_text) = authority.rsplit_once(':')?;
    if host != "127.0.0.1" && host != "localhost" {
        return None;
    }
    let port: u16 = port_text.parse().ok()?;
    (port > 0).then_some(port)
}

/// Minimal runtime-file identity check against the harness origin:
/// version 1, the exact port, and the exact origin string. Runs only
/// after the temp-home guard passes, so a real runtime file is never
/// read by a standalone invocation.
pub fn runtime_matches_origin(path: &Path, expected_origin: &str, expected_port: u16) -> bool {
    let Ok(contents) = std::fs::read(path) else {
        return false;
    };
    let Ok(value) = serde_json::from_slice::<serde_json::Value>(&contents) else {
        return false;
    };
    if value.get("version").and_then(serde_json::Value::as_u64) != Some(1) {
        return false;
    }
    if value.get("port").and_then(serde_json::Value::as_u64) != Some(u64::from(expected_port)) {
        return false;
    }
    match value.get("origin").and_then(serde_json::Value::as_str) {
        Some(origin) => origin.trim_end_matches('/') == expected_origin.trim_end_matches('/'),
        None => false,
    }
}

/// Pre-pairing verification for `--poc-live-smoke`: `SPIKE_ORIGIN`
/// must be a loopback http origin and must equal the origin/port in
/// `<home>/.kcode/userdata/server-runtime.json` (the harness assumed
/// `HOME` whose `.kcode/userdata` the disposable server owns). No
/// fallback: any mismatch is an error and pairing never starts.
pub fn verify_live_smoke_runtime(home: &Path, expected_origin: &str) -> Result<(), String> {
    let expected_port = loopback_origin_port(expected_origin)
        .ok_or_else(|| "SPIKE_ORIGIN is not a loopback http origin".to_string())?;
    let runtime_path = home
        .join(".kcode")
        .join("userdata")
        .join("server-runtime.json");
    if !runtime_matches_origin(&runtime_path, expected_origin, expected_port) {
        return Err("runtime file version/origin/port does not match SPIKE_ORIGIN".to_string());
    }
    Ok(())
}

/// Validate the live-smoke environment. Takes an env lookup so the guard
/// is testable without mutating process env. Errors name the missing
/// piece only — never values (the grant must never be printed).
pub fn live_smoke_guard_from(
    lookup: impl Fn(&str) -> Option<String>,
) -> Result<LiveSmokeGuard, String> {
    let home = lookup("HOME")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "HOME is unset".to_string())?;
    let home_path = PathBuf::from(&home);
    if !is_temp_spike_home(&home_path) {
        return Err(
            "HOME is not a kcode-gpui-spike- temp home; refusing to use the real home".to_string(),
        );
    }
    let origin_raw = lookup("SPIKE_ORIGIN")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "SPIKE_ORIGIN is unset".to_string())?;
    let origin = normalize_origin(&origin_raw);
    if origin.is_empty() {
        return Err("SPIKE_ORIGIN is empty after normalization".to_string());
    }
    if loopback_origin_port(&origin).is_none() {
        return Err("SPIKE_ORIGIN is not a loopback http origin".to_string());
    }
    let grant = lookup("SPIKE_GRANT")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "SPIKE_GRANT is unset".to_string())?;
    let thread_id = lookup("SPIKE_THREAD_ID")
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| "SPIKE_THREAD_ID is unset".to_string())?;
    Ok(LiveSmokeGuard {
        home: home_path,
        origin,
        grant,
        thread_id,
    })
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SmokeKind {
    Demo,
    Live,
}

#[derive(Clone, Debug)]
pub struct SmokeState {
    pub kind: SmokeKind,
    pub step: u32,
    /// Frames actually drawn through `Window::draw` for this run.
    pub draws: u64,
    pub deadline: Instant,
    pub expected_origin: Option<String>,
    pub expected_thread: Option<String>,
    pub failure: Option<String>,
    pub new_thread_id: Option<String>,
    pub draft_preserved: bool,
    pub sent_user_text: Option<String>,
    /// Set once the initial Connect panel frame has actually drawn.
    pub connect_drawn: bool,
}

impl SmokeState {
    pub fn new(kind: SmokeKind, timeout: Duration) -> Self {
        Self {
            kind,
            step: 0,
            draws: 0,
            deadline: Instant::now() + timeout,
            expected_origin: None,
            expected_thread: None,
            failure: None,
            new_thread_id: None,
            draft_preserved: false,
            sent_user_text: None,
            connect_drawn: false,
        }
    }

    pub fn expired(&self) -> bool {
        Instant::now() >= self.deadline
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn temp_prefix_detection() {
        assert!(is_temp_spike_home(Path::new(
            "/var/folders/ab/T/kcode-gpui-spike-Xy12"
        )));
        assert!(is_temp_spike_home(Path::new(
            "/tmp/kcode-gpui-spike-poc-42"
        )));
        assert!(!is_temp_spike_home(Path::new("/Users/kixpanganiban")));
        assert!(!is_temp_spike_home(Path::new(
            "/Users/kixpanganiban/.kcode"
        )));
        assert!(!is_temp_spike_home(Path::new("")));
        // Basename only: a prefixed ancestor does not qualify the child.
        assert!(!is_temp_spike_home(Path::new(
            "/tmp/kcode-gpui-spike-root/real-home"
        )));
        assert!(!is_temp_spike_home(Path::new(
            "/tmp/kcode-gpui-spike-root/.kcode"
        )));
    }

    #[test]
    fn origin_normalization() {
        assert_eq!(
            normalize_origin(" http://127.0.0.1:56707/ "),
            "http://127.0.0.1:56707"
        );
        assert_eq!(
            normalize_origin("http://127.0.0.1:56707"),
            "http://127.0.0.1:56707"
        );
        assert_eq!(normalize_origin("http://x///"), "http://x");
    }

    #[test]
    fn demo_home_never_real() {
        let temp = Path::new("/tmp/base");
        let chosen = demo_smoke_home(Some("/Users/kixpanganiban"), temp, 7);
        assert!(is_temp_spike_home(&chosen));
        assert!(chosen.starts_with("/tmp/base"));
        let harness = demo_smoke_home(Some("/var/folders/ab/T/kcode-gpui-spike-Harness1"), temp, 7);
        assert_eq!(
            harness,
            PathBuf::from("/var/folders/ab/T/kcode-gpui-spike-Harness1")
        );
        let unset = demo_smoke_home(None, temp, 9);
        assert!(is_temp_spike_home(&unset));
    }

    fn env_from(pairs: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let owned: Vec<(String, String)> = pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        move |key: &str| owned.iter().find(|(k, _)| k == key).map(|(_, v)| v.clone())
    }

    #[test]
    fn live_guard_happy_and_refusals() {
        let ok = live_smoke_guard_from(env_from(&[
            ("HOME", "/var/folders/ab/T/kcode-gpui-spike-Harness1"),
            ("SPIKE_ORIGIN", "http://127.0.0.1:56707/"),
            ("SPIKE_GRANT", "codeword"),
            ("SPIKE_THREAD_ID", "thread-1"),
        ]))
        .expect("guard happy path");
        assert_eq!(ok.origin, "http://127.0.0.1:56707");
        assert_eq!(ok.thread_id, "thread-1");

        // Real home: refused, no fallback.
        let real = live_smoke_guard_from(env_from(&[
            ("HOME", "/Users/kixpanganiban"),
            ("SPIKE_ORIGIN", "http://127.0.0.1:56707"),
            ("SPIKE_GRANT", "codeword"),
            ("SPIKE_THREAD_ID", "thread-1"),
        ]));
        assert!(real.is_err());

        // Missing origin: refused rather than trusting HOME alone.
        let no_origin = live_smoke_guard_from(env_from(&[
            ("HOME", "/tmp/kcode-gpui-spike-Harness1"),
            ("SPIKE_GRANT", "codeword"),
            ("SPIKE_THREAD_ID", "thread-1"),
        ]));
        assert!(no_origin.is_err());

        // Missing grant/thread: refused.
        let no_grant = live_smoke_guard_from(env_from(&[
            ("HOME", "/tmp/kcode-gpui-spike-Harness1"),
            ("SPIKE_ORIGIN", "http://127.0.0.1:56707"),
            ("SPIKE_THREAD_ID", "thread-1"),
        ]));
        assert!(no_grant.is_err());
        let no_thread = live_smoke_guard_from(env_from(&[
            ("HOME", "/tmp/kcode-gpui-spike-Harness1"),
            ("SPIKE_ORIGIN", "http://127.0.0.1:56707"),
            ("SPIKE_GRANT", "codeword"),
        ]));
        assert!(no_thread.is_err());

        // Non-loopback origins are refused by the guard itself.
        let remote = live_smoke_guard_from(env_from(&[
            ("HOME", "/tmp/kcode-gpui-spike-Harness1"),
            ("SPIKE_ORIGIN", "http://192.168.1.20:56707"),
            ("SPIKE_GRANT", "codeword"),
            ("SPIKE_THREAD_ID", "thread-1"),
        ]));
        assert!(remote.is_err());
    }

    #[test]
    fn guard_debug_redacts_grant() {
        let guard = LiveSmokeGuard {
            home: PathBuf::from("/tmp/kcode-gpui-spike-Harness1"),
            origin: "http://127.0.0.1:56707".to_string(),
            grant: "do-not-print-this".to_string(),
            thread_id: "thread-1".to_string(),
        };
        let rendered = format!("{guard:?}");
        assert!(!rendered.contains("do-not-print-this"), "{rendered}");
        assert!(rendered.contains("<redacted>"), "{rendered}");
    }

    #[test]
    fn loopback_and_runtime_identity() {
        assert_eq!(loopback_origin_port("http://127.0.0.1:56707"), Some(56707));
        assert_eq!(loopback_origin_port("http://localhost:8080/"), Some(8080));
        assert_eq!(loopback_origin_port("http://127.0.0.1:56707/path"), None);
        assert_eq!(loopback_origin_port("https://127.0.0.1:56707"), None);
        assert_eq!(loopback_origin_port("http://user@127.0.0.1:56707"), None);
        assert_eq!(loopback_origin_port("http://192.168.1.2:56707"), None);
        assert_eq!(loopback_origin_port("http://127.0.0.1:0"), None);
        assert_eq!(loopback_origin_port("http://127.0.0.1"), None);

        // Runtime file identity under a temp home (test-owned file).
        let uniq = format!(
            "kcode-gpui-spike-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let home = std::env::temp_dir().join(uniq);
        let dir = home.join(".kcode/userdata");
        std::fs::create_dir_all(&dir).expect("temp runtime dir");
        let file = dir.join("server-runtime.json");
        std::fs::write(
            &file,
            br#"{"version":1,"pid":1,"port":56707,"origin":"http://127.0.0.1:56707"}"#,
        )
        .expect("write runtime fixture");
        assert!(verify_live_smoke_runtime(&home, "http://127.0.0.1:56707").is_ok());
        assert!(verify_live_smoke_runtime(&home, "http://127.0.0.1:56707/").is_ok());
        assert!(verify_live_smoke_runtime(&home, "http://127.0.0.1:9999").is_err());
        assert!(verify_live_smoke_runtime(&home, "http://localhost:56707").is_err());
        let _ = std::fs::remove_dir_all(&home);
    }
}
