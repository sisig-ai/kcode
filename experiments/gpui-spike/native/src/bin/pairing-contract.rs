//! Permanent-pairing / auto-resume contract proof (PK-011) for the
//! GPUI spike's public `Session` API.
//!
//! Interactive mode (the normal path, driven by `node service/pairing.ts
//! <pairing-contract> <KCodeGPUI>`): this binary drives the exact actor
//! API — `ConnectLocal`, `SwitchServer`, `AutoResume`, `Disconnect` —
//! against a fresh disposable server whose runtime origin hint points
//! at the parent's counting reverse proxy, so every `POST
//! /oauth/token` the actor makes is counted by the parent (this binary
//! never sees the count). Phases, in order:
//!
//! 1. `Discover` on a fresh home: no saved session, no store files.
//! 2. Pair with a one-time code (`SPIKE_PAIRING_ONE_TIME`, env only):
//!    connected, `session.json` present, `pairing.json` absent, and no
//!    store file contains the one-time code in any form.
//! 3. `SwitchServer` (disconnect retaining saved credentials), then
//!    `AutoResume` in the same session: files byte-identical across
//!    the switch, reconnected with the still-valid token.
//! 4. Pair with a permanent code (`SPIKE_PAIRING_PERMANENT`, env
//!    only): `pairing.json` now stores the compact permanent code;
//!    neither code appears in `session.json`.
//! 5. Fresh session `AutoResume` after the parent revoked the bearer:
//!    the prepared actor re-exchanges the saved permanent code exactly
//!    once (parent-counted) and reconnects with a fresh token.
//! 6. Fresh session `AutoResume` after the parent revoked the bearer
//!    again and moved the loopback origin (new proxy port, same
//!    environment): the old entry bound to the previous loopback
//!    origin is still accepted on the same host/scheme.
//! 7. Park the port-move actor with `SwitchServer` (credentials
//!    retained, reconnect timer stopped) so the parent can revoke
//!    the bearer and cold-start the real app with exactly one
//!    re-exchange (app mode; in rust-only mode the establishment
//!    resume in phase 8 consumes it) with no live socket racing it.
//! 8. Establish a fresh actor from the saved files (`AutoResume`):
//!    app mode resumes the app-rotated bearer, rust-only mode
//!    re-exchanges the permanent code once.
//! 9. Same-origin `ForceReconnect` on the established actor after
//!    the parent revokes its bearer (coordinated at a checkpoint
//!    while the session is active): automatic `Connected` with a
//!    newly rotated, authenticated session file and no repeated
//!    exchange (parent-counted at the next checkpoint).
//! 10. After the parent revokes bearer and permanent code (app cold
//!     start consumes the single rejected exchange in app mode): a
//!     fresh `AutoResume` surfaces a visible error, never connects,
//!     and the rejected entry is gone from `pairing.json`.
//! 11. Pair with a second permanent code supplied by the parent in a
//!     0600 file (`SPIKE_PAIRING_NEXT_CODE_FILE`, deleted after read).
//! 12. Transient offline: with the server stopped, `AutoResume`
//!     errors visibly and both store files stay byte-identical; after
//!     the parent restarts the server, `AutoResume` reconnects with
//!     the retained token.
//! 13. `Disconnect` forgets: both `session.json` and `pairing.json`
//!     are removed. A final fresh `AutoResume` with nothing saved
//!     only discovers / reports `Saved(None)` — no connect, no error.
//!
//! Parent protocol: JSON lines on stdout (`pass` / `fail` /
//! `checkpoint` / `done` / `diagnostics`). At a checkpoint the binary
//! blocks reading one stdin line; the parent performs its server-side
//! action (revoke, proxy swap, app cold start, server restart, mint
//! the next code) and replies `go` (or `abort`). Checkpoints are
//! exactly the points where the parent's counted-exchange deltas for
//! the just-finished phase are judged.
//!
//! Standalone mode (`--standalone`): no parent, no checkpoints, no
//! revocations — discover, pair the one-time code, switch + resume,
//! pair the second code, cold-resume the valid token, forget, and
//! the no-saved resume. It runs the same guards and file audits, and
//! accepts either the `SPIKE_PAIRING_*` env names or the `run.ts
//! exec` names (`SPIKE_GRANT`, `SPIKE_GRANT_B`/`SPIKE_GRANT_REMOTE`,
//! `SPIKE_ORIGIN`), so `node service/run.ts exec <binary>
//! --standalone` works against a disposable server with no pairing
//! parent. Without a permanent-code env var the second code is
//! treated as another one-time code and `pairing.json` must stay
//! absent.
//!
//! Safety: refuses to run unless `HOME` is the harness disposable
//! temp home with `KCODE_HOME` resolving to exactly `HOME/.kcode`
//! and the runtime file naming the expected loopback origin. Codes
//! and tokens are never printed, formatted, or logged: diagnostics
//! carry phase names, counts, modes, and content hashes only. Every
//! wait is deadline-bounded. This binary launches no server and is
//! normally run only under the lead's disposable homes.

use std::collections::HashSet;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use kcode_gpui_spike::session::{Command, Event, Session};

const PHASE_TIMEOUT: Duration = Duration::from_secs(45);
const SETTLE: Duration = Duration::from_millis(750);

fn fnv1a64_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{hash:016x}")
}

fn json_escape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

fn emit(line: &str) {
    println!("{line}");
    let _ = std::io::stdout().flush();
}

fn emit_pass(step: &str, detail: &str) {
    emit(&format!(
        "{{\"type\":\"pass\",\"step\":\"{}\",\"detail\":\"{}\"}}",
        json_escape(step),
        json_escape(detail)
    ));
}

fn emit_checkpoint(step: &str) {
    emit(&format!(
        "{{\"type\":\"checkpoint\",\"step\":\"{}\"}}",
        json_escape(step)
    ));
}

/// Blocks for one parent reply. `None` is EOF / read error / abort.
fn read_reply() -> Option<String> {
    let stdin = std::io::stdin();
    let mut line = String::new();
    match stdin.lock().read_line(&mut line) {
        Ok(0) | Err(_) => None,
        Ok(_) => Some(line.trim().to_string()),
    }
}

/// One checkpoint in interactive mode. Standalone mode never blocks
/// and always proceeds. Returns false only on `abort` / EOF.
fn checkpoint(step: &str, interactive: bool) -> bool {
    if !interactive {
        return true;
    }
    emit_checkpoint(step);
    matches!(read_reply(), Some(line) if line == "go" || line.starts_with("go "))
}

/// Loopback-only `http://host:port` parse; credentials, paths,
/// queries, and non-loopback hosts are refused.
fn loopback_origin_port(origin: &str) -> Option<u16> {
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

/// Compact form of a pairing code as stored in `pairing.json`:
/// whitespace and hyphens removed, uppercased. The compacted string
/// is a transient local only (file comparison) and is never printed.
fn compact_code(raw: &str) -> String {
    let mut compact = String::with_capacity(raw.len());
    for ch in raw.chars() {
        if ch.is_whitespace() || ch == '-' {
            continue;
        }
        compact.extend(ch.to_uppercase());
    }
    compact
}

/// True when `text` holds `code` in its entered or compact form.
fn text_contains_code(text: &str, code: &str) -> bool {
    text.contains(code) || text.contains(&compact_code(code))
}

fn store_dir(home: &Path) -> PathBuf {
    home.join("Library")
        .join("Application Support")
        .join("KCode GPUI")
}

fn session_file(home: &Path) -> PathBuf {
    store_dir(home).join("session.json")
}

fn pairing_file(home: &Path) -> PathBuf {
    store_dir(home).join("pairing.json")
}

fn read_text(path: &Path) -> Option<String> {
    std::fs::read_to_string(path).ok()
}

/// Content hash (never the content) for byte-identity comparisons.
fn file_hash(path: &Path) -> Option<String> {
    std::fs::read(path).ok().map(|bytes| fnv1a64_hex(&bytes))
}

#[cfg(unix)]
fn mode_of(path: &Path) -> Option<u32> {
    use std::os::unix::fs::MetadataExt;
    std::fs::metadata(path).ok().map(|m| m.mode() & 0o777)
}

#[cfg(not(unix))]
fn mode_of(_path: &Path) -> Option<u32> {
    None
}

/// Mode proof: store dir 0700, credential files 0600 (unix only;
/// elsewhere the modes are not asserted).
fn modes_ok(home: &Path) -> bool {
    #[cfg(not(unix))]
    {
        let _ = home;
        return true;
    }
    #[cfg(unix)]
    {
        if mode_of(&store_dir(home)) != Some(0o700) {
            return false;
        }
        for file in [session_file(home), pairing_file(home)] {
            if file.exists() && mode_of(&file) != Some(0o600) {
                return false;
            }
        }
        true
    }
}

/// Scan every regular file in the store dir for `code` (exact or
/// compact form). Boolean only; contents are never printed.
fn store_contains_code(home: &Path, code: &str) -> bool {
    let compact = compact_code(code);
    let Ok(entries) = std::fs::read_dir(store_dir(home)) else {
        return false;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        if let Some(text) = read_text(&path) {
            if text.contains(code) || text.contains(&compact) {
                return true;
            }
        }
    }
    false
}

/// Backend origin recorded in `session.json` (a public loopback /
/// entered origin, never a secret). `None` when absent/unreadable.
fn saved_origin(home: &Path) -> Option<String> {
    let text = read_text(&session_file(home))?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("endpoint")
        .and_then(|endpoint| endpoint.get("origin"))
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

/// Runtime-file identity check against the expected loopback
/// origin: version 1, exact origin string, exact port. Runs only
/// after the temp-home guards pass.
fn runtime_matches_origin(path: &Path, expected_origin: &str, expected_port: u16) -> bool {
    let Some(contents) = std::fs::read(path).ok() else {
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

/// Origin currently hinted by the runtime file (the parent rewrites
/// it between proxy ports; the final value is a verifier input).
fn runtime_origin(home: &Path) -> Option<String> {
    let path = home
        .join(".kcode")
        .join("userdata")
        .join("server-runtime.json");
    let text = read_text(&path)?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    value
        .get("origin")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
}

#[derive(Default)]
struct Observed {
    discovered_events: usize,
    last_discovered: Option<Option<String>>,
    saved_events: usize,
    last_saved: Option<Option<String>>,
    connecting_count: usize,
    connected_count: usize,
    last_environment_id: String,
    reconnecting_count: usize,
    disconnected_count: usize,
    error_count: usize,
    last_error: String,
    shell_seen: bool,
    thread_ids: HashSet<String>,
    directory_events: usize,
    last_directory_suites: usize,
    last_directory_peers: usize,
}

/// Event counters captured at a phase boundary; phase assertions
/// compare against these baselines, never against absolute history.
#[derive(Clone, Copy)]
struct Marks {
    connected: usize,
    disconnected: usize,
    errors: usize,
    saved: usize,
}

impl Observed {
    fn apply(&mut self, event: Event) {
        match event {
            Event::Discovered(origin) => {
                self.discovered_events += 1;
                self.last_discovered = Some(origin);
            }
            Event::Saved(origin) => {
                self.saved_events += 1;
                self.last_saved = Some(origin);
            }
            Event::Connecting => self.connecting_count += 1,
            Event::Connected { environment_id, .. } => {
                self.connected_count += 1;
                self.last_environment_id = environment_id;
            }
            Event::Reconnecting => self.reconnecting_count += 1,
            Event::Disconnected => self.disconnected_count += 1,
            Event::Error(message) => {
                self.error_count += 1;
                self.last_error = message.chars().take(160).collect();
            }
            Event::Directory(directory) => {
                self.directory_events += 1;
                self.last_directory_suites = directory.suites.len();
                self.last_directory_peers = directory.peers.len();
            }
            Event::Shell { threads, .. } => {
                self.shell_seen = true;
                self.thread_ids = threads.iter().map(|t| t.id.clone()).collect();
            }
            Event::Created(_)
            | Event::History { .. }
            | Event::Update { .. }
            | Event::Working { .. }
            | Event::Metadata { .. }
            | Event::ThreadError { .. }
            | Event::Sent(_)
            | Event::Catalog { .. }
            | Event::Requests { .. }
            | Event::Response { .. }
            | Event::Uncertain { .. }
            | Event::Policy { .. }
            | Event::Rejected { .. } => {}
        }
    }

    fn marks(&self) -> Marks {
        Marks {
            connected: self.connected_count,
            disconnected: self.disconnected_count,
            errors: self.error_count,
            saved: self.saved_events,
        }
    }

    fn diagnostics(&self) -> String {
        format!(
            "{{\"type\":\"diagnostics\",\"detail\":\"connected={} disconnected={} reconnecting={} errors={} savedEvents={} discovered={} directoryEvents={} dirSuites={} dirPeers={} shellThreads={} connecting={}\"}}",
            self.connected_count,
            self.disconnected_count,
            self.reconnecting_count,
            self.error_count,
            self.saved_events,
            self.discovered_events,
            self.directory_events,
            self.last_directory_suites,
            self.last_directory_peers,
            self.thread_ids.len(),
            self.connecting_count,
        )
    }
}

/// Drain session events into `obs` until `done` holds or the deadline
/// passes. Bounded local polling of the event queue; never the server.
fn pump_until(
    session: &Session,
    obs: &mut Observed,
    timeout: Duration,
    done: impl Fn(&Observed) -> bool,
) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        for event in session.drain() {
            obs.apply(event);
        }
        if done(obs) {
            return true;
        }
        if Instant::now() >= deadline {
            return done(obs);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

fn fail(step: &str, detail: &str, obs: &Observed) -> i32 {
    emit(&format!(
        "{{\"type\":\"fail\",\"step\":\"{}\",\"detail\":\"{}\"}}",
        json_escape(step),
        json_escape(detail)
    ));
    emit(&obs.diagnostics());
    if !obs.last_error.is_empty() {
        emit(&format!(
            "{{\"type\":\"diagnostics\",\"detail\":\"lastError={}\"}}",
            json_escape(&obs.last_error)
        ));
    }
    2
}

/// Wait for the connected count to rise above `base`.
fn wait_connected(session: &Session, obs: &mut Observed, base: usize) -> bool {
    pump_until(session, obs, PHASE_TIMEOUT, |o| o.connected_count > base)
}

/// Wait for a visible failure after `base`: a fresh Error, or a
/// Disconnected transition (terminal paths emit both, in some order).
fn wait_error(session: &Session, obs: &mut Observed, base: Marks) -> bool {
    pump_until(session, obs, PHASE_TIMEOUT, |o| {
        o.error_count > base.errors || o.disconnected_count > base.disconnected
    })
}

fn run() -> i32 {
    let mut obs = Observed::default();
    let standalone = std::env::args().any(|arg| arg == "--standalone");
    let interactive = !standalone;

    // Opt-in: interactive mode needs the parent flag; standalone is
    // itself explicit, and both still need the temp-home guard.
    let opted_in =
        standalone || std::env::var("SPIKE_PAIRING_CONTRACT").ok().as_deref() == Some("1");
    if !opted_in {
        return fail(
            "opt-in",
            "refusing to run without SPIKE_PAIRING_CONTRACT=1 or --standalone",
            &obs,
        );
    }

    let env_code = |names: &[&str]| -> Option<String> {
        names
            .iter()
            .find_map(|name| std::env::var(name).ok())
            .filter(|value| !value.trim().is_empty())
    };
    let one_time = match env_code(&["SPIKE_PAIRING_ONE_TIME", "SPIKE_GRANT"]) {
        Some(code) => code,
        None => return fail("opt-in", "missing one-time pairing code env", &obs),
    };
    let permanent = env_code(&["SPIKE_PAIRING_PERMANENT"]);
    if interactive && permanent.is_none() {
        return fail("opt-in", "missing permanent pairing code env", &obs);
    }
    let second_code = match &permanent {
        Some(code) => code.clone(),
        None => match env_code(&["SPIKE_GRANT_B", "SPIKE_GRANT_REMOTE"]) {
            Some(code) => code,
            None => {
                return fail(
                    "opt-in",
                    "missing second pairing code env for standalone",
                    &obs,
                )
            }
        },
    };
    let second_is_permanent = permanent.is_some();
    let expected_origin = match env_code(&["SPIKE_PAIRING_ORIGIN", "SPIKE_ORIGIN"]) {
        Some(origin) => origin,
        None => return fail("opt-in", "missing expected origin env", &obs),
    };
    let Some(expected_port) = loopback_origin_port(&expected_origin) else {
        return fail(
            "harness-guard",
            "expected origin is not loopback http",
            &obs,
        );
    };
    let expected_environment = env_code(&["SPIKE_PAIRING_ENVIRONMENT_ID", "SPIKE_ENVIRONMENT_ID"]);
    let expected_thread = env_code(&["SPIKE_THREAD_ID"]);

    // Hard harness guard before any runtime-file read: HOME must be
    // a canonical harness temp home and KCODE_HOME must resolve to
    // exactly HOME/.kcode. A standalone run against a real home
    // refuses here and never reads a real runtime file.
    let Some(home_os) = std::env::var_os("HOME") else {
        return fail(
            "harness-guard",
            "refusing to run without harness HOME",
            &obs,
        );
    };
    if home_os.is_empty() {
        return fail("harness-guard", "refusing to run with empty HOME", &obs);
    }
    let Some(home) = PathBuf::from(home_os).canonicalize().ok() else {
        return fail("harness-guard", "HOME is not canonicalizable", &obs);
    };
    let home_basename_ok = home
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("kcode-gpui-spike-"));
    let temp_root_ok = std::env::temp_dir()
        .canonicalize()
        .is_ok_and(|temp| home.starts_with(&temp) || temp.parent() == Some(home.as_path()));
    if !home_basename_ok || !temp_root_ok {
        return fail(
            "harness-guard",
            "HOME is not a canonical kcode-gpui-spike temp home",
            &obs,
        );
    }
    let kcode_home_matches = std::env::var_os("KCODE_HOME")
        .map(|value| PathBuf::from(value).canonicalize().ok())
        .unwrap_or_default()
        .as_ref()
        == Some(&home.join(".kcode"));
    if !kcode_home_matches {
        return fail(
            "harness-guard",
            "KCODE_HOME does not match HOME/.kcode",
            &obs,
        );
    }
    let runtime_path = home
        .join(".kcode")
        .join("userdata")
        .join("server-runtime.json");
    if !runtime_matches_origin(&runtime_path, &expected_origin, expected_port) {
        return fail(
            "harness-guard",
            "runtime file version/origin/port does not match expected origin",
            &obs,
        );
    }

    let mut session = Session::new(home.clone());

    // Phase 1: discovery on a fresh home. No saved session may
    // exist and no credential file may be present yet.
    session.send(Command::Discover);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.discovered_events >= 1 && o.saved_events >= 1
    }) {
        return fail("discover-fresh", "no Discovered+Saved within timeout", &obs);
    }
    if obs.last_saved != Some(None) {
        return fail(
            "discover-fresh",
            "fresh harness home had a saved session",
            &obs,
        );
    }
    if session_file(&home).exists() || pairing_file(&home).exists() {
        return fail(
            "discover-fresh",
            "credential files present before any pairing",
            &obs,
        );
    }
    emit_pass(
        "discover-fresh",
        &format!(
            "savedInitially=0 filesInitially=0 origin={}",
            obs.last_discovered.clone().flatten().unwrap_or_default()
        ),
    );

    // Phase 2: pair with the one-time code and browse the shell.
    let base = obs.marks();
    session.send(Command::ConnectLocal(one_time.clone()));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.connected_count > base.connected && o.shell_seen
    }) {
        return fail(
            "pair-one-time",
            "no Connected+shell after one-time pairing",
            &obs,
        );
    }
    if let Some(expected) = &expected_environment {
        if &obs.last_environment_id != expected {
            return fail("pair-one-time", "environment mismatch after pairing", &obs);
        }
    }
    if let Some(thread_id) = &expected_thread {
        if !obs.thread_ids.contains(thread_id) {
            return fail(
                "pair-one-time",
                "harness thread not in shell after pairing",
                &obs,
            );
        }
    }
    if !session_file(&home).exists() || !modes_ok(&home) {
        return fail(
            "pair-one-time",
            "session file missing or permissions are not 0600/0700",
            &obs,
        );
    }
    if pairing_file(&home).exists() {
        return fail(
            "pair-one-time",
            "pairing file written for a one-time code",
            &obs,
        );
    }
    if store_contains_code(&home, &one_time) {
        return fail(
            "pair-one-time",
            "one-time code found in the credential store",
            &obs,
        );
    }
    let session_hash_one_time = file_hash(&session_file(&home));
    emit_pass(
        "pair-one-time",
        &format!(
            "connected={} shellThreads={} sessionFile=1 pairingFile=0 oneTimeStored=0 modesOk=1",
            obs.connected_count,
            obs.thread_ids.len()
        ),
    );

    if !checkpoint("one-time-paired", interactive) {
        return fail("one-time-paired", "harness aborted checkpoint", &obs);
    }

    // Phase 3: SwitchServer disconnects but retains the saved
    // credentials byte-for-byte; AutoResume in the same session
    // then reconnects on the still-valid token.
    let base = obs.marks();
    session.send(Command::SwitchServer);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.disconnected_count > base.disconnected
    }) {
        return fail("switch-retains", "no Disconnected after SwitchServer", &obs);
    }
    if file_hash(&session_file(&home)) != session_hash_one_time || pairing_file(&home).exists() {
        return fail(
            "switch-retains",
            "saved credentials changed across SwitchServer",
            &obs,
        );
    }
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail(
            "switch-autoresume",
            "no reconnect after switch AutoResume",
            &obs,
        );
    }
    emit_pass(
        "switch-retains",
        "disconnectedAfterSwitch=1 sessionFileUnchanged=1 pairingFile=0 autoresumed=1",
    );

    if !checkpoint("switched-resumed", interactive) {
        return fail("switched-resumed", "harness aborted checkpoint", &obs);
    }

    // Phase 4: pair with the second code. A permanent code is
    // remembered in pairing.json (compact form); any other code is
    // one-time and must leave the store untouched by it.
    let base = obs.marks();
    session.send(Command::ConnectLocal(second_code.clone()));
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail("pair-second", "no Connected after second pairing", &obs);
    }
    if !modes_ok(&home) {
        return fail(
            "pair-second",
            "permissions are not 0700/0600 after pairing",
            &obs,
        );
    }
    let pairing_text = read_text(&pairing_file(&home)).unwrap_or_default();
    if second_is_permanent {
        if !text_contains_code(&pairing_text, &second_code) {
            return fail(
                "pair-second",
                "permanent code not remembered in pairing file",
                &obs,
            );
        }
    } else if pairing_file(&home).exists() {
        return fail(
            "pair-second",
            "pairing file written for a non-permanent code",
            &obs,
        );
    }
    let session_text = read_text(&session_file(&home)).unwrap_or_default();
    if text_contains_code(&session_text, &second_code)
        || text_contains_code(&session_text, &one_time)
    {
        return fail(
            "pair-second",
            "a pairing code was stored in the session file",
            &obs,
        );
    }
    if store_contains_code(&home, &one_time) {
        return fail(
            "pair-second",
            "one-time code found in the credential store",
            &obs,
        );
    }
    let session_hash_paired = file_hash(&session_file(&home));
    let pairing_hash_paired = file_hash(&pairing_file(&home));
    emit_pass(
        "pair-second",
        &format!(
            "permanent={} pairingFile={} modesOk=1",
            second_is_permanent as u8,
            pairing_file(&home).exists() as u8
        ),
    );

    if !interactive {
        // Standalone: cold-resume the valid token, then forget.
        let previous = std::mem::replace(&mut session, Session::new(home.clone()));
        drop(previous);
        obs = Observed::default();
        let base = obs.marks();
        session.send(Command::AutoResume);
        if !wait_connected(&session, &mut obs, base.connected) {
            return fail("standalone-resume", "cold AutoResume did not connect", &obs);
        }
        emit_pass("standalone-resume", "coldValidTokenConnected=1");
        let base = obs.marks();
        session.send(Command::Disconnect);
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.disconnected_count > base.disconnected && o.saved_events > base.saved
        }) {
            return fail(
                "standalone-forget",
                "no Disconnected+Saved after Disconnect",
                &obs,
            );
        }
        if session_file(&home).exists() || pairing_file(&home).exists() {
            return fail(
                "standalone-forget",
                "credential files remain after Disconnect",
                &obs,
            );
        }
        emit_pass("standalone-forget", "sessionFile=0 pairingFile=0");
        // `AutoResume` is one-shot per session; the no-saved probe
        // needs a fresh session, exactly like a cold app launch.
        let previous = std::mem::replace(&mut session, Session::new(home.clone()));
        drop(previous);
        obs = Observed::default();
        return finish_no_saved(&session, &mut obs);
    }

    if !checkpoint("permanent-paired", interactive) {
        return fail("permanent-paired", "harness aborted checkpoint", &obs);
    }

    // Phase 5: the parent revoked the bearer. A fresh session's
    // AutoResume must re-exchange the saved permanent code once
    // (parent-counted) and land with a fresh token: session file
    // changes, pairing file does not.
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail(
            "reexchange-once",
            "no Connected after revoked-bearer AutoResume",
            &obs,
        );
    }
    if file_hash(&session_file(&home)) == session_hash_paired
        || file_hash(&pairing_file(&home)) != pairing_hash_paired
    {
        return fail(
            "reexchange-once",
            "token did not rotate or pairing file changed on re-exchange",
            &obs,
        );
    }
    emit_pass(
        "reexchange-once",
        "connectedAfterRevoke=1 tokenRotated=1 pairingFileUnchanged=1",
    );

    if !checkpoint("reexchanged", interactive) {
        return fail("reexchanged", "harness aborted checkpoint", &obs);
    }

    // Phase 6: the parent revoked the bearer again and moved the
    // loopback origin to a fresh proxy port (same environment). The
    // old entry bound to the previous loopback origin must still be
    // accepted, and the saved endpoint must follow the move.
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail(
            "port-move-old-credentials",
            "no Connected after loopback port move with old entry",
            &obs,
        );
    }
    match (saved_origin(&home), runtime_origin(&home)) {
        (Some(saved), Some(runtime)) if saved == runtime => {}
        _ => {
            return fail(
                "port-move-old-credentials",
                "saved endpoint did not follow the loopback port move",
                &obs,
            )
        }
    }
    emit_pass(
        "port-move-old-credentials",
        "connected=1 savedEndpointFollowedMove=1",
    );

    if !checkpoint("port-moved", interactive) {
        return fail("port-moved", "harness aborted checkpoint", &obs);
    }

    // Phase 7: park the port-move actor. The parent cold-started
    // the real app on the valid bearer at the port-moved checkpoint
    // (workspace, +0). `SwitchServer` retains the saved credentials
    // and stops the reconnect timer, so the parent can now revoke
    // the bearer and cold-start the app for exactly one
    // re-exchange (app mode) without a live socket racing it; in
    // rust-only mode the establishment resume next consumes that
    // single re-exchange instead.
    let base = obs.marks();
    session.send(Command::SwitchServer);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.disconnected_count > base.disconnected
    }) {
        return fail(
            "park-after-port-move",
            "no Disconnected after SwitchServer park",
            &obs,
        );
    }
    if !session_file(&home).exists() || !pairing_file(&home).exists() {
        return fail(
            "park-after-port-move",
            "saved credentials lost across SwitchServer park",
            &obs,
        );
    }
    emit_pass(
        "park-after-port-move",
        "disconnectedAfterSwitch=1 sessionFile=1 pairingFile=1",
    );

    if !checkpoint("app-reexchange-ready", interactive) {
        return fail("app-reexchange-ready", "harness aborted checkpoint", &obs);
    }

    // Phase 8: establish a fresh actor from the saved files. App
    // mode resumes the app-rotated bearer; rust-only mode
    // re-exchanges the permanent code once (parent-counted at the
    // established checkpoint).
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail(
            "establish-forced-actor",
            "no Connected establishing the forced-reconnect actor",
            &obs,
        );
    }
    let session_hash_established = file_hash(&session_file(&home));
    let pairing_hash_established = file_hash(&pairing_file(&home));
    emit_pass("establish-forced-actor", "connected=1 permanentCodeSaved=1");

    if !checkpoint("established", interactive) {
        return fail("established", "harness aborted checkpoint", &obs);
    }

    // Phase 9: same-origin forced reconnect on the established
    // actor. The parent revoked the bearer as its last action
    // before `go`, while this session stayed active. Drain what
    // already landed (a socket-loss `Reconnecting`, or at most one
    // timer-driven reconnect if the parent was slow), then force
    // the reconnect: the actor must come back automatically `Connected`
    // on a newly rotated session file, with the pairing file
    // untouched and no repeated exchange (the parent's exact
    // proxy delta at the next checkpoint is the exchange proof).
    let _ = pump_until(&session, &mut obs, Duration::from_millis(100), |_| false);
    let forced_base = obs.marks();
    session.send(Command::ForceReconnect);
    if !wait_connected(&session, &mut obs, forced_base.connected) {
        return fail(
            "forced-reconnect-reexchange",
            "no Connected after forced reconnect",
            &obs,
        );
    }
    let connected_after_forced = obs.connected_count;
    let settled_at = Instant::now();
    while Instant::now() < settled_at + SETTLE {
        for event in session.drain() {
            obs.apply(event);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    let settle_connected_delta = obs.connected_count - connected_after_forced;
    let token_rotated = file_hash(&session_file(&home)) != session_hash_established;
    if !token_rotated || file_hash(&pairing_file(&home)) != pairing_hash_established {
        return fail(
            "forced-reconnect-reexchange",
            "token did not rotate or pairing file changed on forced reconnect",
            &obs,
        );
    }
    if !modes_ok(&home) {
        return fail(
            "forced-reconnect-reexchange",
            "permissions are not 0700/0600 after forced reconnect",
            &obs,
        );
    }
    emit_pass(
        "forced-reconnect-reexchange",
        &format!(
            "connectedAfterForced=1 tokenRotated={} pairingFileUnchanged=1 connectedDelta={} settleConnectedDelta={}",
            token_rotated as u8,
            obs.connected_count - forced_base.connected,
            settle_connected_delta
        ),
    );

    if !checkpoint("forced-reconnected", interactive) {
        return fail("forced-reconnected", "harness aborted checkpoint", &obs);
    }

    // The parent may cold-start the real app at the next checkpoint
    // (both-revoked error proof). Drop the established actor first
    // so its reconnect timer cannot race that cold start.
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();

    if !checkpoint("app-error-ready", interactive) {
        return fail("app-error-ready", "harness aborted checkpoint", &obs);
    }

    // Phase 10: bearer and permanent code are both revoked. The
    // single (parent- or app-consumed) rejected exchange removed
    // the entry; a fresh AutoResume must now fail visibly without
    // connecting and without resurrecting the code.
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_error(&session, &mut obs, base) {
        return fail(
            "both-revoked-error",
            "no visible error after revoked credentials",
            &obs,
        );
    }
    if obs.connected_count > base.connected {
        return fail(
            "both-revoked-error",
            "connected with revoked credentials",
            &obs,
        );
    }
    let pairing_text = read_text(&pairing_file(&home)).unwrap_or_default();
    if second_is_permanent && text_contains_code(&pairing_text, &second_code) {
        return fail(
            "both-revoked-error",
            "rejected permanent code still stored",
            &obs,
        );
    }
    if !session_file(&home).exists() {
        return fail("both-revoked-error", "session file lost on rejection", &obs);
    }
    emit_pass(
        "both-revoked-error",
        "visibleError=1 connected=0 rejectedEntryRemoved=1 sessionRetained=1",
    );

    if !checkpoint("both-revoked", interactive) {
        return fail("both-revoked", "harness aborted checkpoint", &obs);
    }

    // Phase 11: pair with the parent's second permanent code,
    // delivered in a 0600 file that this binary deletes after read.
    let next_code = match std::env::var_os("SPIKE_PAIRING_NEXT_CODE_FILE") {
        Some(path_os) if !path_os.is_empty() => {
            let path = PathBuf::from(path_os);
            let read = read_text(&path);
            let _ = std::fs::remove_file(&path);
            match read {
                Some(code) if !code.trim().is_empty() => Some(code.trim().to_string()),
                _ => None,
            }
        }
        _ => None,
    };
    let Some(next_code) = next_code else {
        return fail(
            "repair-second-permanent",
            "parent-supplied next permanent code unavailable",
            &obs,
        );
    };
    let base = obs.marks();
    session.send(Command::ConnectLocal(next_code.clone()));
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail(
            "repair-second-permanent",
            "no Connected after pairing the new permanent code",
            &obs,
        );
    }
    let pairing_text = read_text(&pairing_file(&home)).unwrap_or_default();
    if !text_contains_code(&pairing_text, &next_code)
        || text_contains_code(&pairing_text, &second_code)
    {
        return fail(
            "repair-second-permanent",
            "pairing file does not hold exactly the new permanent code",
            &obs,
        );
    }
    if !modes_ok(&home) {
        return fail(
            "repair-second-permanent",
            "permissions are not 0700/0600 after repair pairing",
            &obs,
        );
    }
    emit_pass(
        "repair-second-permanent",
        "connected=1 newCodeRemembered=1 oldCodeGone=1 modesOk=1",
    );

    if !checkpoint("repaired", interactive) {
        return fail("repaired", "harness aborted checkpoint", &obs);
    }

    // Phase 12: transient offline retention. The parent stopped the
    // server; AutoResume must error visibly, connect nothing, and
    // leave both credential files byte-identical.
    let session_hash_before_offline = file_hash(&session_file(&home));
    let pairing_hash_before_offline = file_hash(&pairing_file(&home));
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_error(&session, &mut obs, base) {
        return fail("offline-retained", "no visible error while offline", &obs);
    }
    if obs.connected_count > base.connected {
        return fail(
            "offline-retained",
            "connected while server was stopped",
            &obs,
        );
    }
    if file_hash(&session_file(&home)) != session_hash_before_offline
        || file_hash(&pairing_file(&home)) != pairing_hash_before_offline
    {
        return fail(
            "offline-retained",
            "credential files changed during offline AutoResume",
            &obs,
        );
    }
    emit_pass(
        "offline-retained",
        "visibleError=1 connected=0 sessionFileUnchanged=1 pairingFileUnchanged=1",
    );

    if !checkpoint("offline-retained", interactive) {
        return fail("offline-retained", "harness aborted checkpoint", &obs);
    }

    // Phase 13: the parent restarted the server. The retained token
    // resumes with no pairing at all. `AutoResume` is a one-shot
    // startup command per session, so recovery runs in a fresh one.
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !wait_connected(&session, &mut obs, base.connected) {
        return fail(
            "offline-recovered",
            "no Connected after server restart with retained token",
            &obs,
        );
    }
    emit_pass("offline-recovered", "connectedAfterRestart=1");

    if !checkpoint("recovered", interactive) {
        return fail("recovered", "harness aborted checkpoint", &obs);
    }

    // Phase 14: Disconnect is the explicit forget — both files go.
    let base = obs.marks();
    session.send(Command::Disconnect);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.disconnected_count > base.disconnected && o.saved_events > base.saved
    }) {
        return fail(
            "forget-removes-both",
            "no Disconnected+Saved after Disconnect",
            &obs,
        );
    }
    if session_file(&home).exists() || pairing_file(&home).exists() {
        return fail(
            "forget-removes-both",
            "session.json and/or pairing.json remain after Disconnect",
            &obs,
        );
    }
    emit_pass(
        "forget-removes-both",
        "sessionFile=0 pairingFile=0 disconnected=1",
    );

    if !checkpoint("forgotten", interactive) {
        return fail("forgotten", "harness aborted checkpoint", &obs);
    }

    // Phase 15: cold AutoResume with nothing saved only discovers
    // and reports Saved(None): no connect attempt succeeds and no
    // error is raised for the missing save itself.
    let previous = std::mem::replace(&mut session, Session::new(home.clone()));
    drop(previous);
    obs = Observed::default();
    finish_no_saved(&session, &mut obs)
}

/// Final shared phase: fresh `AutoResume` with no saved session.
/// Waits for `Saved(None)`, then settles briefly to prove nothing
/// connected and no error was raised for the missing save.
fn finish_no_saved(session: &Session, obs: &mut Observed) -> i32 {
    let base = obs.marks();
    session.send(Command::AutoResume);
    if !pump_until(session, obs, PHASE_TIMEOUT, |o| {
        o.saved_events > base.saved && o.last_saved == Some(None)
    }) {
        return fail(
            "no-saved-autoresume",
            "no Saved(None) after AutoResume with nothing saved",
            obs,
        );
    }
    let settled_at = Instant::now();
    while Instant::now() < settled_at + SETTLE {
        for event in session.drain() {
            obs.apply(event);
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    if obs.connected_count > base.connected || obs.error_count > base.errors {
        return fail(
            "no-saved-autoresume",
            "AutoResume with nothing saved connected or errored",
            obs,
        );
    }
    emit_pass(
        "no-saved-autoresume",
        &format!(
            "savedNone=1 connectedDelta={} errorDelta={} settleMs={}",
            obs.connected_count - base.connected,
            obs.error_count - base.errors,
            settled_at.elapsed().as_millis()
        ),
    );
    emit("{\"type\":\"done\",\"detail\":\"pairing-contract complete\"}");
    0
}

fn main() {
    std::process::exit(run());
}
