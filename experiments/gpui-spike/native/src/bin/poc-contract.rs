//! POC contract proof for the GPUI spike's public `Session` API.
//!
//! This binary drives the exact app path — `Session::new`, `Command` /
//! `Event` — against a fresh disposable server provided by the parent
//! `node service/run.ts poc` harness, and asserts, in order:
//!
//! 1. local discovery from `HOME/.kcode/userdata/server-runtime.json`,
//!    with the runtime file byte-identical before and after discovery;
//! 2. pairing as a session separate from the harness oracle session,
//!    browsing the shell, selecting the harness-created thread, and
//!    creating a thread in that same (devReplay-only) project;
//! 3. a sent message observed exactly once, streaming updates observed,
//!    then an interrupt accepted while the run is active — in `poc`
//!    mode the local working-cleared signal is not the proof: the
//!    independent oracle session (B) must report that first message's
//!    run `interrupted`/`cancelled` at the pre-ambiguous checkpoint
//!    (live-contract terminal statuses), with matching counts;
//! 4. an ambiguous `ForceReconnect` immediately after a second send,
//!    with exactly one copy of that message afterwards, verified again
//!    by the harness oracle session over its own socket (exactly one
//!    new run, one user message and one user turn for the ambiguous
//!    text, counted by message id like the rpc replay proof);
//! 5. after a harness-orchestrated server process restart on the same
//!    port and environment id (or, in `--move-port` mode, on a fresh
//!    loopback port with the same environment id, the new origin proven
//!    against the runtime file at the restart checkpoint), spontaneous
//!    auto-reconnect with no
//!    `Session` command sent at all: the `Connected` count must rise
//!    from its pre-restart value and both messages must be re-delivered
//!    exactly once into the automatically restored selected thread
//!    (locally held history is cleared before the restart is requested
//!    to prove re-delivery; no manual `Select` is sent until that is
//!    proven); then, in a fresh `Session` created after dropping the
//!    previous one, `Discover` reporting the saved session and a
//!    `Resume` reconnecting to the same thread history;
//! 6. `Disconnect` forgetting credentials (a later discover reports no
//!    saved session, the saved dir if present is empty, and a resume
//!    cannot reconnect);
//! 7. (`poc` mode only) the explicit remote path: `ConnectRemote` to
//!    the exact effective loopback origin (`SPIKE_ORIGIN`, or its
//!    moved-port successor proven at the restart checkpoint) with a
//!    fresh third grant
//!    (`SPIKE_GRANT_REMOTE`, env only, never printed), verifying the
//!    same environment, both messages exactly once after select, then
//!    `Disconnect` with the saved store empty again;
//! 8. dropping the session while the harness verifies server and
//!    oracle socket stay alive.
//!
//! Opt-in only: the binary refuses to run unless `SPIKE_POC_REPLAY=1`
//! (the `poc` harness mode) or `--poc-live-smoke` is passed (the plain
//! `exec` harness mode, where the binary sets that env for itself
//! before creating the session), and the harness env (`SPIKE_GRANT`,
//! `SPIKE_PROJECT_ID`, `SPIKE_THREAD_ID`) is present, and `HOME` is
//! supplied by the harness (it is never guessed; both harness modes
//! launch the binary with `HOME` set to the disposable root so
//! `HOME/.kcode/userdata/server-runtime.json` resolves exactly). It
//! launches no server, runs no CLI, and never touches a live KCode
//! home. Grants, tokens, and message texts are never printed;
//! diagnostics are ids, counts, and text hashes only. Every wait is
//! deadline-bounded.
//!
//! Parent protocol (`poc` mode): JSON lines on stdout (`pass` /
//! `fail` / `checkpoint` / `done`). At a checkpoint the binary blocks
//! reading one line on stdin; the harness replies `go ...` after its
//! oracle snapshot or server restart (in `--move-port` mode the restart
//! reply is `go origin=<new loopback origin>`, no credentials), and
//! `abort ...` on any
//! checkpoint failure so the binary fails fast instead of blocking
//! until the harness lifetime timeout. In `--poc-live-smoke` mode
//! there is no parent protocol: the harness oracle and restart
//! checkpoints are skipped (the interrupt proof there stays the local
//! working-cleared gate, and the remote phase is skipped entirely —
//! `exec` mode supplies no `SPIKE_GRANT_REMOTE`); duplicates are
//! instead verified against independent server state through a second
//! session over the same saved token, and the saved-session check
//! runs without a restart.
//! Run via the lead, e.g.:
//! `node service/run.ts poc native/target/debug/poc-contract`, or
//! `node service/run.ts exec native/target/debug/poc-contract --poc-live-smoke`

use std::collections::{HashMap, HashSet};
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use kcode_gpui_spike::model::{Message, Project, Role};
use kcode_gpui_spike::session::{Command, Event, Session, Thread, ThreadMeta};

const PHASE_TIMEOUT: Duration = Duration::from_secs(60);
const SETTLE_TIMEOUT: Duration = Duration::from_secs(10);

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

fn emit_checkpoint(step: &str, thread_id: Option<&str>, text_hash: Option<&str>) {
    let thread_part = thread_id.map_or_else(String::new, |id| {
        format!(",\"threadId\":\"{}\"", json_escape(id))
    });
    let hash_part = text_hash.map_or_else(String::new, |hash| {
        format!(",\"textHash\":\"{}\"", json_escape(hash))
    });
    emit(&format!(
        "{{\"type\":\"checkpoint\",\"step\":\"{}\"{}{}}}",
        json_escape(step),
        thread_part,
        hash_part
    ));
}

/// Blocks for one harness reply line. `None` on EOF / read error.
fn read_reply() -> Option<String> {
    let stdin = std::io::stdin();
    let mut line = String::new();
    match stdin.lock().read_line(&mut line) {
        Ok(0) | Err(_) => None,
        Ok(_) => Some(line.trim().to_string()),
    }
}

fn extract_i64_after(line: &str, key: &str) -> Option<i64> {
    let at = line.find(key)? + key.len();
    let rest = &line[at..];
    let mut end = 0usize;
    for (index, ch) in rest.char_indices() {
        if ch == '-' && index == 0 {
            continue;
        }
        if ch.is_ascii_digit() {
            end = index + ch.len_utf8();
        } else {
            break;
        }
    }
    if end == 0 {
        return None;
    }
    rest[..end].parse::<i64>().ok()
}

#[cfg(unix)]
fn inode_of(metadata: &std::fs::Metadata) -> u64 {
    use std::os::unix::fs::MetadataExt;
    metadata.ino()
}

#[cfg(not(unix))]
fn inode_of(_metadata: &std::fs::Metadata) -> u64 {
    0
}

#[cfg(unix)]
fn mode_of(metadata: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::MetadataExt;
    metadata.mode() & 0o777
}

#[cfg(not(unix))]
fn mode_of(_metadata: &std::fs::Metadata) -> u32 {
    0
}

/// Loopback-only `http://host:port` parse for the harness origin.
/// Credentials, paths, queries, and non-loopback hosts are refused.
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

/// Minimal runtime-file identity check against the harness origin:
/// version 1, the exact origin string, and the exact loopback port.
/// Runs only after the temp-home guards pass, so a real runtime file
/// is never read by a standalone invocation.
fn runtime_matches_origin(path: &Path, expected_origin: &str, expected_port: u16) -> bool {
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

/// First whitespace-delimited token after `key` in a harness reply line.
fn origin_token_after(line: &str, key: &str) -> Option<String> {
    let at = line.find(key)? + key.len();
    let token = line[at..].split_whitespace().next()?;
    (!token.is_empty()).then(|| token.to_string())
}

/// True only for two loopback http origins with the same scheme/host
/// part and different ports (the `--move-port` restart shape).
fn same_loopback_except_port(first: &str, second: &str) -> bool {
    let (Some(first_port), Some(second_port)) =
        (loopback_origin_port(first), loopback_origin_port(second))
    else {
        return false;
    };
    if first_port == second_port {
        return false;
    }
    let first_trimmed = first.trim_end_matches('/');
    let second_trimmed = second.trim_end_matches('/');
    matches!(
        (
            first_trimmed.rsplit_once(':'),
            second_trimmed.rsplit_once(':')
        ),
        (Some((first_host, _)), Some((second_host, _))) if first_host == second_host
    )
}

/// Identity of the runtime file: inode, size, mtime, mode and a content
/// hash. Compared before/after discovery to prove discovery is read-only.
fn runtime_fingerprint(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    let contents = std::fs::read(path).ok()?;
    let mtime_nanos = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0, |dur| dur.as_nanos());
    if contents.is_empty() {
        return None;
    }
    Some(format!(
        "ino={} size={} mtime={} mode={:o} fnv={}",
        inode_of(&metadata),
        metadata.len(),
        mtime_nanos,
        mode_of(&metadata),
        fnv1a64_hex(&contents)
    ))
}

/// Hard post-forget check: the saved-store dir under HOME holds no
/// entries (an absent dir also passes; an unreadable dir does not).
fn saved_dir_empty(home: &Path) -> bool {
    let dir = home
        .join("Library")
        .join("Application Support")
        .join("KCode GPUI");
    match std::fs::read_dir(&dir) {
        Ok(mut entries) => entries.next().is_none(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => true,
        Err(_) => false,
    }
}

#[derive(Default)]
struct Observed {
    discovered_events: usize,
    last_discovered: Option<Option<String>>,
    saved_events: usize,
    last_saved: Option<Option<String>>,
    connecting_seen: bool,
    connected_count: usize,
    last_origin: String,
    last_environment_id: String,
    last_server_version: String,
    reconnecting_count: usize,
    disconnected_count: usize,
    error_count: usize,
    last_error: String,
    projects: Vec<Project>,
    threads: Vec<Thread>,
    shell_seen: bool,
    created: Vec<String>,
    histories: HashMap<String, Vec<Message>>,
    history_seen: HashSet<String>,
    history_events: usize,
    updates_by_thread: HashMap<String, usize>,
    stream_updates_by_thread: HashMap<String, usize>,
    assistant_updates_by_thread: HashMap<String, usize>,
    last_assistant_text_len: HashMap<String, usize>,
    working_latest: HashMap<String, bool>,
    latest_meta: HashMap<String, ThreadMeta>,
    thread_errors: Vec<(String, String)>,
    ever_active: HashSet<String>,
    sent_by_thread: HashMap<String, usize>,
    rejected: Vec<(String, String, String)>,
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
            Event::Connecting => self.connecting_seen = true,
            Event::Connected {
                origin,
                environment_id,
                server_version,
            } => {
                self.connected_count += 1;
                self.last_origin = origin;
                self.last_environment_id = environment_id;
                self.last_server_version = server_version;
            }
            Event::Reconnecting => self.reconnecting_count += 1,
            Event::Disconnected => self.disconnected_count += 1,
            Event::Error(message) => {
                self.error_count += 1;
                self.last_error = message.chars().take(160).collect();
            }
            Event::Shell { projects, threads } => {
                self.projects = projects;
                self.threads = threads;
                self.shell_seen = true;
            }
            Event::Directory(_) => {}
            Event::Created(thread_id) => self.created.push(thread_id),
            Event::History {
                thread_id,
                messages,
                ..
            } => {
                self.history_events += 1;
                self.history_seen.insert(thread_id.clone());
                let held = self.histories.entry(thread_id).or_default();
                for message in messages {
                    upsert(held, message);
                }
            }
            Event::Update { thread_id, message } => {
                *self.updates_by_thread.entry(thread_id.clone()).or_insert(0) += 1;
                if message.role != Role::User {
                    *self
                        .stream_updates_by_thread
                        .entry(thread_id.clone())
                        .or_insert(0) += 1;
                }
                if message.role == Role::Assistant && !message.text.trim().is_empty() {
                    *self
                        .assistant_updates_by_thread
                        .entry(thread_id.clone())
                        .or_insert(0) += 1;
                    self.last_assistant_text_len
                        .insert(thread_id.clone(), message.text.chars().count());
                }
                let held = self.histories.entry(thread_id).or_default();
                upsert(held, message);
            }
            Event::Working { thread_id, active } => {
                self.working_latest.insert(thread_id.clone(), active);
                if active {
                    self.ever_active.insert(thread_id);
                }
            }
            Event::Metadata { thread_id, meta } => {
                self.latest_meta.insert(thread_id, meta);
            }
            Event::ThreadError { thread_id, reason } => {
                self.thread_errors.push((thread_id, reason));
            }
            Event::Sent(thread_id) => {
                *self.sent_by_thread.entry(thread_id).or_insert(0) += 1;
            }
            Event::Rejected {
                thread_id,
                text,
                reason,
            } => self.rejected.push((thread_id, text, reason)),
            Event::Catalog { .. }
            | Event::Requests { .. }
            | Event::Response { .. }
            | Event::Uncertain { .. }
            | Event::Policy { .. } => {}
        }
    }

    fn count_text(&self, thread_id: &str, text: &str) -> usize {
        self.histories.get(thread_id).map_or(0, |messages| {
            messages
                .iter()
                .filter(|m| m.role == Role::User && m.text == text)
                .count()
        })
    }

    fn rejected_for(&self, thread_id: &str, text: &str) -> usize {
        self.rejected
            .iter()
            .filter(|(id, held, _)| id == thread_id && held == text)
            .count()
    }

    fn sent_count(&self, thread_id: &str) -> usize {
        self.sent_by_thread.get(thread_id).copied().unwrap_or(0)
    }

    fn shell_thread(&self, thread_id: &str) -> Option<&Thread> {
        self.threads.iter().find(|t| t.id == thread_id)
    }

    fn diagnostics(&self) -> String {
        format!(
            "{{\"type\":\"diagnostics\",\"detail\":\"connected={} disconnected={} reconnecting={} errors={} shellThreads={} historyEvents={} created={} rejected={} metadatas={} threadErrors={}\"}}",
            self.connected_count,
            self.disconnected_count,
            self.reconnecting_count,
            self.error_count,
            self.threads.len(),
            self.history_events,
            self.created.len(),
            self.rejected.len(),
            self.latest_meta.len(),
            self.thread_errors.len()
        )
    }
}

fn upsert(messages: &mut Vec<Message>, incoming: Message) {
    if let Some(slot) = messages.iter_mut().find(|m| m.id == incoming.id) {
        *slot = incoming;
    } else {
        messages.push(incoming);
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
    if obs.error_count > 0 {
        emit(&format!(
            "{{\"type\":\"diagnostics\",\"detail\":\"lastError={}\"}}",
            json_escape(&obs.last_error)
        ));
    }
    2
}

fn unique_text(tag: &str) -> String {
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{tag}-{}-{nanos}", std::process::id())
}

fn run() -> i32 {
    let mut obs = Observed::default();

    let smoke = std::env::args().any(|arg| arg == "--poc-live-smoke");
    let replay_env = std::env::var("SPIKE_POC_REPLAY").ok().as_deref() == Some("1");
    if !smoke && !replay_env {
        return fail(
            "opt-in",
            "refusing to run without SPIKE_POC_REPLAY=1 or --poc-live-smoke",
            &obs,
        );
    }
    if smoke && !replay_env {
        // `exec` mode never sets the replay opt-in; the smoke binary
        // opts itself in before the session is created.
        std::env::set_var("SPIKE_POC_REPLAY", "1");
    }
    let interactive = !smoke;
    let Some(home_os) = std::env::var_os("HOME") else {
        return fail("opt-in", "refusing to run without harness HOME", &obs);
    };
    if home_os.is_empty() {
        return fail("opt-in", "refusing to run with empty HOME", &obs);
    }
    let home = PathBuf::from(home_os);
    // Hard harness guard, before any runtime-file read: HOME must be a
    // canonical temp directory created by the harness, KCODE_HOME must
    // resolve to exactly HOME/.kcode, and SPIKE_ORIGIN must be a
    // loopback origin. A standalone invocation fails here and never
    // reads a real runtime file.
    let Some(home) = home.canonicalize().ok() else {
        return fail("harness-guard", "HOME is not canonicalizable", &obs);
    };
    let home_basename_ok = home
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with("kcode-gpui-spike-"));
    // The harness sets TMPDIR=<root>/tmp for the child, so the temp
    // root is either temp_dir itself (standalone temp home) or its
    // parent (harness TMPDIR inside the disposable root).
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
    let expected_origin = match std::env::var("SPIKE_ORIGIN") {
        Ok(value) if !value.is_empty() => Some(value),
        _ => None,
    };
    let Some(expected_origin) = expected_origin else {
        return fail(
            "harness-guard",
            "missing SPIKE_ORIGIN from harness env",
            &obs,
        );
    };
    let Some(expected_port) = loopback_origin_port(&expected_origin) else {
        return fail(
            "harness-guard",
            "SPIKE_ORIGIN is not a loopback http origin",
            &obs,
        );
    };
    let runtime_path = home
        .join(".kcode")
        .join("userdata")
        .join("server-runtime.json");
    if !runtime_matches_origin(&runtime_path, &expected_origin, expected_port) {
        return fail(
            "harness-guard",
            "runtime file version/origin/port does not match SPIKE_ORIGIN",
            &obs,
        );
    }
    let Some(fingerprint_before) = runtime_fingerprint(&runtime_path) else {
        return fail(
            "discover",
            "server-runtime.json missing or unreadable under harness HOME",
            &obs,
        );
    };
    let grant = match std::env::var("SPIKE_GRANT") {
        Ok(grant) if !grant.is_empty() => grant,
        _ => return fail("opt-in", "missing SPIKE_GRANT from harness env", &obs),
    };
    let project_id = match std::env::var("SPIKE_PROJECT_ID") {
        Ok(value) if !value.is_empty() => value,
        _ => return fail("opt-in", "missing SPIKE_PROJECT_ID from harness env", &obs),
    };
    let existing_thread_id = match std::env::var("SPIKE_THREAD_ID") {
        Ok(value) if !value.is_empty() => value,
        _ => return fail("opt-in", "missing SPIKE_THREAD_ID from harness env", &obs),
    };
    let expected_environment = std::env::var("SPIKE_ENVIRONMENT_ID")
        .ok()
        .filter(|s| !s.is_empty());

    let mut session = Session::new(home.clone());

    // Phase 1: discovery only; runtime file must stay byte-identical.
    session.send(Command::Discover);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.discovered_events >= 1 && o.saved_events >= 1
    }) {
        return fail(
            "discover",
            "no Discovered+Saved events within timeout",
            &obs,
        );
    }
    let discovered_origin = obs.last_discovered.clone().flatten();
    let Some(discovered_origin) = discovered_origin else {
        return fail("discover", "discovery named no local server", &obs);
    };
    if discovered_origin != expected_origin {
        return fail(
            "discover",
            &format!("discovered origin={discovered_origin} != harness origin"),
            &obs,
        );
    }
    if obs.last_saved != Some(None) {
        return fail(
            "discover",
            "fresh harness home unexpectedly had a saved session",
            &obs,
        );
    }
    if runtime_fingerprint(&runtime_path).as_deref() != Some(fingerprint_before.as_str()) {
        return fail("discover", "runtime file changed during discovery", &obs);
    }
    emit_pass(
        "discover",
        &format!("origin={discovered_origin} runtimeFileUntouched=1 savedInitially=0"),
    );

    // Phase 2: pair with the harness grant, then browse the shell.
    session.send(Command::ConnectLocal(grant));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.connected_count >= 1
            && o.projects.iter().any(|p| p.id == project_id)
            && o.threads.iter().any(|t| t.id == existing_thread_id)
    }) {
        return fail(
            "pair-browse",
            "no Connected+shell with harness project/thread within timeout",
            &obs,
        );
    }
    if !obs.last_origin.is_empty() && obs.last_origin != discovered_origin {
        return fail(
            "pair-browse",
            "connected origin differs from discovered origin",
            &obs,
        );
    }
    if let Some(expected) = &expected_environment {
        if &obs.last_environment_id != expected {
            return fail(
                "pair-browse",
                &format!("environment mismatch: got={}", obs.last_environment_id),
                &obs,
            );
        }
    }
    match obs.shell_thread(&existing_thread_id) {
        Some(thread) if thread.project_id == project_id => {}
        _ => {
            return fail(
                "pair-browse",
                "existing thread not in harness project",
                &obs,
            )
        }
    }
    emit_pass(
        "pair-browse-shell",
        &format!(
            "origin={} environmentId={} serverVersion={} projects={} threads={} connecting={}",
            obs.last_origin,
            obs.last_environment_id,
            if obs.last_server_version.is_empty() {
                "?"
            } else {
                &obs.last_server_version
            },
            obs.projects.len(),
            obs.threads.len(),
            obs.connecting_seen as u8
        ),
    );

    // Phase 3: switch to the existing thread and read its history.
    session.send(Command::Select(existing_thread_id.clone()));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.history_seen.contains(&existing_thread_id)
            && o.histories
                .get(&existing_thread_id)
                .is_some_and(|m| !m.is_empty())
    }) {
        return fail(
            "switch-existing",
            "no history for selected thread within timeout",
            &obs,
        );
    }
    let existing_count = obs.histories.get(&existing_thread_id).map_or(0, Vec::len);
    emit_pass(
        "switch-existing",
        &format!("thread={existing_thread_id} messages={existing_count}"),
    );

    // Phase 4: create a thread in the same harness (devReplay) project.
    session.send(Command::NewThread(project_id.clone()));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.created.iter().any(|id| id != &existing_thread_id)
            && o.created
                .last()
                .is_some_and(|id| o.threads.iter().any(|t| &t.id == id))
    }) {
        return fail(
            "create-thread",
            "no Created event for a new shell thread",
            &obs,
        );
    }
    let new_thread_id = obs.created.last().cloned().unwrap_or_default();
    if new_thread_id.is_empty() || new_thread_id == existing_thread_id {
        return fail(
            "create-thread",
            "created id empty or duplicates existing thread",
            &obs,
        );
    }
    match obs.shell_thread(&new_thread_id) {
        Some(thread) if thread.project_id == project_id => {}
        _ => return fail("create-thread", "new thread not in harness project", &obs),
    }
    session.send(Command::Select(new_thread_id.clone()));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.history_seen.contains(&new_thread_id)
    }) {
        return fail(
            "create-thread",
            "no history event for new thread within timeout",
            &obs,
        );
    }
    emit_pass(
        "create-thread",
        &format!("thread={new_thread_id} project={project_id}"),
    );

    // Phase 5: send, observe the message echo plus actual assistant
    // stream text (not just the user echo), then interrupt.
    let text1 = unique_text("poc-contract-first");
    let hash1 = fnv1a64_hex(text1.as_bytes());
    let assistant_before1 = obs
        .assistant_updates_by_thread
        .get(&new_thread_id)
        .copied()
        .unwrap_or(0);
    session.send(Command::Send {
        thread_id: new_thread_id.clone(),
        text: text1.clone(),
    });
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.sent_count(&new_thread_id) >= 1
            && o.count_text(&new_thread_id, &text1) == 1
            && o.ever_active.contains(&new_thread_id)
            && o.assistant_updates_by_thread
                .get(&new_thread_id)
                .copied()
                .unwrap_or(0)
                > assistant_before1
    }) {
        return fail(
            "send-stream",
            &format!(
                "sent/assistant-stream not observed within timeout countText={} sent={} updates={} streamUpdates={} assistantUpdates={} rejected={}",
                obs.count_text(&new_thread_id, &text1),
                obs.sent_count(&new_thread_id),
                obs.updates_by_thread.get(&new_thread_id).copied().unwrap_or(0),
                obs.stream_updates_by_thread
                    .get(&new_thread_id)
                    .copied()
                    .unwrap_or(0),
                obs.assistant_updates_by_thread
                    .get(&new_thread_id)
                    .copied()
                    .unwrap_or(0),
                obs.rejected_for(&new_thread_id, &text1)
            ),
            &obs,
        );
    }
    emit_pass(
        "send-stream",
        &format!(
            "thread={new_thread_id} textHash={hash1} textCount={} updates={} streamUpdates={} assistantUpdates={} lastAssistantTextLen={}",
            obs.count_text(&new_thread_id, &text1),
            obs.updates_by_thread.get(&new_thread_id).copied().unwrap_or(0),
            obs.stream_updates_by_thread
                .get(&new_thread_id)
                .copied()
                .unwrap_or(0),
            obs.assistant_updates_by_thread
                .get(&new_thread_id)
                .copied()
                .unwrap_or(0)
                .saturating_sub(assistant_before1),
            obs.last_assistant_text_len
                .get(&new_thread_id)
                .copied()
                .unwrap_or(0)
        ),
    );

    // The shell snapshot's working flag can be stale, so neither gate
    // trusts it: the pre-cancel gate requires the actor's own latest
    // Working event to be active, and the post-cancel gate requires
    // that same latest Working event to be inactive. In `poc` mode
    // even that is only a local precondition — the interrupt proof
    // completes at the pre-ambiguous checkpoint, where oracle B must
    // report the first run interrupted/cancelled by server status.
    let still_working = obs.working_latest.get(&new_thread_id).copied() == Some(true);
    if !still_working {
        return fail(
            "interrupt",
            "run already finished before cancel; interrupt not exercised",
            &obs,
        );
    }
    session.send(Command::Cancel(new_thread_id.clone()));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.working_latest.get(&new_thread_id).copied() == Some(false)
    }) {
        return fail(
            "interrupt",
            "working did not clear within timeout after cancel",
            &obs,
        );
    }
    if obs.rejected_for(&new_thread_id, &text1) != 0 {
        return fail("interrupt", "first send was rejected", &obs);
    }
    if !interactive {
        // Smoke has no parent oracle; the local Working gate above is
        // the whole interrupt proof there (unchanged smoke strength).
        emit_pass(
            "interrupt",
            &format!(
                "thread={new_thread_id} wasWorking=1 workingNow=0 textCount={} oracleB=0 smoke=1",
                obs.count_text(&new_thread_id, &text1)
            ),
        );
    }

    // Phase 6: ambiguous disconnect. In `poc` mode the harness
    // snapshots the oracle session's view before the send, then again
    // after reconnect. In smoke mode there is no parent; the local
    // exactly-once check below is the whole proof.
    let mut baseline_runs: i64 = -1;
    let mut baseline_messages: i64 = -1;
    if interactive {
        // The checkpoint carries the first message's hash so oracle B
        // can name that message's run. B polls its own snapshot
        // (bounded, in the harness) until that run is server-reported
        // interrupted/cancelled with matching counts, then replies go
        // with the counts; any failure replies abort. The interrupt
        // pass is emitted only from B's verified counts below.
        emit_checkpoint("pre-ambiguous", Some(&new_thread_id), Some(&hash1));
        let Some(baseline_line) = read_reply() else {
            return fail(
                "pre-ambiguous",
                "harness oracle baseline unavailable (stdin closed)",
                &obs,
            );
        };
        if baseline_line.starts_with("abort") {
            return fail(
                "interrupt-oracle",
                "harness aborted pre-ambiguous checkpoint; first run not verified interrupted/cancelled by oracle B",
                &obs,
            );
        }
        baseline_runs = extract_i64_after(&baseline_line, "runs=").unwrap_or(-1);
        baseline_messages = extract_i64_after(&baseline_line, "messages=").unwrap_or(-1);
        let first_hash_count = extract_i64_after(&baseline_line, "\"hashCount\":").unwrap_or(-1);
        let first_turn_count = extract_i64_after(&baseline_line, "\"turnCount\":").unwrap_or(-1);
        let first_runs_for_message =
            extract_i64_after(&baseline_line, "\"runsForMessage\":").unwrap_or(-1);
        let interrupted_runs =
            extract_i64_after(&baseline_line, "\"interruptedRunsForMessage\":").unwrap_or(-1);
        let cancelled_runs =
            extract_i64_after(&baseline_line, "\"cancelledRunsForMessage\":").unwrap_or(-1);
        let terminal_runs =
            extract_i64_after(&baseline_line, "\"terminalRunsForMessage\":").unwrap_or(-1);
        let non_terminal_runs =
            extract_i64_after(&baseline_line, "\"nonTerminalRunsForMessage\":").unwrap_or(-1);
        let first_text_matches = baseline_line.contains("\"textMatches\":true");
        // Count matching, never relaxed: one user message, one user
        // turn, one run for that message, and that run alone is in a
        // terminal interrupt status (interrupted xor cancelled = the
        // one run), with no nonterminal run for the message.
        if first_hash_count != 1
            || first_turn_count != 1
            || first_runs_for_message != 1
            || terminal_runs != 1
            || interrupted_runs < 0
            || cancelled_runs < 0
            || interrupted_runs + cancelled_runs != 1
            || non_terminal_runs != 0
            || !first_text_matches
            || baseline_runs < 1
            || baseline_messages < 1
        {
            return fail(
                "interrupt-oracle",
                &format!(
                    "oracle B interrupt counts mismatch hashCount={first_hash_count} turnCount={first_turn_count} runsForMessage={first_runs_for_message} interrupted={interrupted_runs} cancelled={cancelled_runs} terminal={terminal_runs} nonTerminal={non_terminal_runs} textMatches={} baselineRuns={baseline_runs} baselineMessages={baseline_messages}",
                    first_text_matches as u8
                ),
                &obs,
            );
        }
        emit_pass(
            "interrupt",
            &format!(
                "thread={new_thread_id} wasWorking=1 workingNow=0 textHash={hash1} textCount={} hashCount=1 turnCount=1 runsForMessage=1 interrupted={interrupted_runs} cancelled={cancelled_runs} terminalRunsForMessage=1 oracleB=1",
                obs.count_text(&new_thread_id, &text1)
            ),
        );
    }
    emit_pass(
        "pre-ambiguous-oracle",
        &format!(
            "baselineRuns={baseline_runs} baselineMessages={baseline_messages} oracle={}",
            interactive as u8
        ),
    );

    let text2 = unique_text("poc-contract-ambiguous");
    let hash2 = fnv1a64_hex(text2.as_bytes());
    let sent_before2 = obs.sent_count(&new_thread_id);
    let connected_before2 = obs.connected_count;
    session.send(Command::Send {
        thread_id: new_thread_id.clone(),
        text: text2.clone(),
    });
    session.send(Command::ForceReconnect);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.connected_count > connected_before2
    }) {
        return fail(
            "ambiguous-reconnect",
            "no reconnect after ForceReconnect",
            &obs,
        );
    }
    // Re-select so the refreshed history is republished even if the
    // actor only resubscribes lazily; clear locally held copies first
    // so the count below is the server's post-reconnect view.
    obs.histories.remove(&new_thread_id);
    obs.history_seen.remove(&new_thread_id);
    session.send(Command::Select(new_thread_id.clone()));
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.count_text(&new_thread_id, &text2) == 1
    }) {
        return fail(
            "ambiguous-reconnect",
            &format!(
                "ambiguous message count={} sentDelta={} rejected={}",
                obs.count_text(&new_thread_id, &text2),
                obs.sent_count(&new_thread_id).saturating_sub(sent_before2),
                obs.rejected_for(&new_thread_id, &text2)
            ),
            &obs,
        );
    }
    // Settle: a duplicate dispatch, if any, should land promptly.
    for _ in 0..SETTLE_TIMEOUT.as_secs() {
        let _ = pump_until(&session, &mut obs, Duration::from_secs(1), |_| false);
        if obs.count_text(&new_thread_id, &text2) != 1 {
            break;
        }
    }
    if obs.count_text(&new_thread_id, &text2) != 1 {
        return fail(
            "ambiguous-reconnect",
            &format!(
                "ambiguous message duplicated or lost count={}",
                obs.count_text(&new_thread_id, &text2)
            ),
            &obs,
        );
    }
    if obs.rejected_for(&new_thread_id, &text2) != 0 {
        return fail(
            "ambiguous-reconnect",
            "ambiguous send was rejected after reconnect",
            &obs,
        );
    }
    emit_pass(
        "ambiguous-local",
        &format!(
            "thread={new_thread_id} textHash={hash2} textCount=1 sentDelta={} reconnectingSeen={}",
            obs.sent_count(&new_thread_id).saturating_sub(sent_before2),
            (obs.reconnecting_count > 0) as u8
        ),
    );

    if interactive {
        emit_checkpoint("post-ambiguous", Some(&new_thread_id), Some(&hash2));
        let Some(oracle_line) = read_reply() else {
            return fail(
                "post-ambiguous",
                "harness oracle result unavailable (stdin closed)",
                &obs,
            );
        };
        if oracle_line.starts_with("abort") {
            return fail(
                "ambiguous-oracle",
                "harness aborted post-ambiguous checkpoint; oracle B result unavailable",
                &obs,
            );
        }
        // Exactly-once, mirroring rpc replay_counts by message id: one
        // user message for the text, one user turn item for that
        // message, one run for that message, and exactly one new run
        // since the pre-send baseline. No weak range passes.
        let hash_count = extract_i64_after(&oracle_line, "\"hashCount\":").unwrap_or(-1);
        let turn_count = extract_i64_after(&oracle_line, "\"turnCount\":").unwrap_or(-1);
        let runs_delta = extract_i64_after(&oracle_line, "\"runsDelta\":").unwrap_or(-1);
        let runs_for_message = extract_i64_after(&oracle_line, "\"runsForMessage\":").unwrap_or(-1);
        let text_matches = oracle_line.contains("\"textMatches\":true");
        if hash_count != 1
            || turn_count != 1
            || runs_delta != 1
            || runs_for_message != 1
            || !text_matches
        {
            return fail(
                "ambiguous-oracle",
                &format!(
                    "oracle mismatch hashCount={hash_count} turnCount={turn_count} runsDelta={runs_delta} runsForMessage={runs_for_message} textMatches={}",
                    text_matches as u8
                ),
                &obs,
            );
        }
        emit_pass(
            "ambiguous-oracle",
            &format!(
                "hashCount=1 turnCount=1 runsDelta=1 runsForMessage=1 textMatches=1 baselineRuns={baseline_runs}"
            ),
        );
    } else {
        // Smoke mode has no harness oracle session, so duplicates are
        // verified against independent server state through a second
        // session (fresh socket, saved-token resume) over the same
        // home: its server-sourced history must hold each text once.
        let session2 = Session::new(home.clone());
        let mut obs2 = Observed::default();
        session2.send(Command::Discover);
        let discovered_ok = pump_until(&session2, &mut obs2, PHASE_TIMEOUT, |o| {
            o.discovered_events >= 1 && o.saved_events >= 1
        });
        if !discovered_ok {
            return fail(
                "ambiguous-oracle",
                "independent session discover timed out",
                &obs,
            );
        }
        if obs2.last_saved.clone().flatten().is_none() {
            return fail(
                "ambiguous-oracle",
                "independent session found no saved session",
                &obs,
            );
        }
        session2.send(Command::Resume);
        let resumed_ok = pump_until(&session2, &mut obs2, PHASE_TIMEOUT, |o| {
            o.connected_count >= 1
        });
        if !resumed_ok {
            return fail(
                "ambiguous-oracle",
                "independent session resume timed out",
                &obs,
            );
        }
        session2.send(Command::Select(new_thread_id.clone()));
        let history_ok = pump_until(&session2, &mut obs2, PHASE_TIMEOUT, |o| {
            o.count_text(&new_thread_id, &text2) == 1 && o.count_text(&new_thread_id, &text1) == 1
        });
        let independent_detail = format!(
            "independentSession=1 ambiguousCount={} firstCount={}",
            obs2.count_text(&new_thread_id, &text2),
            obs2.count_text(&new_thread_id, &text1)
        );
        drop(session2);
        if !history_ok {
            return fail("ambiguous-oracle", &independent_detail, &obs);
        }
        emit_pass("ambiguous-oracle", &independent_detail);
    }

    // Phase 7 (poc mode): harness restarts the server process (same
    // port/environment id, new pid; `--move-port`: fresh loopback port,
    // same environment id, new origin in the restart reply). Two proofs,
    // in order:
    // 7a. spontaneous auto-reconnect with NO Session command sent:
    //     locally held history is cleared before the restart request,
    //     then the actor must raise its Connected count from the
    //     pre-restart value and re-deliver both texts exactly once into
    //     the automatically restored selected thread (no Discover,
    //     Resume or Select until proven).
    // 7b. saved Resume in a FRESH Session after the previous one is
    //     dropped, so an already-connected session cannot pass it.
    // Smoke mode has no parent to restart the server, so it only
    // verifies the saved session is discoverable on the live session.
    let fingerprint_after_restart: String;
    let mut effective_origin = expected_origin.clone();
    if interactive {
        obs.histories.remove(&new_thread_id);
        obs.history_seen.remove(&new_thread_id);
        let connected_before_restart = obs.connected_count;
        emit_checkpoint("restart", None, None);
        let Some(restart_line) = read_reply() else {
            return fail(
                "restart",
                "harness restart unavailable (stdin closed)",
                &obs,
            );
        };
        if restart_line.starts_with("abort") {
            return fail("restart", "harness restart reported failure", &obs);
        }
        // `--move-port` reply: the new origin must differ from the
        // effective origin only by loopback port and must match the
        // current disposable runtime metadata. No Session command is
        // sent by this validation (the auto proof below still runs
        // command-free, and the existing environment match in the
        // Connected checks still applies).
        if let Some(new_origin) = origin_token_after(&restart_line, "origin=") {
            let Some(new_port) = loopback_origin_port(&new_origin) else {
                return fail(
                    "restart",
                    "restart reply origin is not a loopback http origin",
                    &obs,
                );
            };
            if !same_loopback_except_port(&effective_origin, &new_origin) {
                return fail(
                    "restart",
                    "restart reply origin differs by more than the loopback port",
                    &obs,
                );
            }
            if !runtime_matches_origin(&runtime_path, &new_origin, new_port) {
                return fail(
                    "restart",
                    "restart reply origin does not match current disposable runtime metadata",
                    &obs,
                );
            }
            effective_origin = new_origin;
        }
        let Some(fingerprint_now) = runtime_fingerprint(&runtime_path) else {
            return fail("restart", "runtime file unreadable after restart", &obs);
        };
        fingerprint_after_restart = fingerprint_now;
        // No Session command from here until the auto proof completes.
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.connected_count > connected_before_restart
                && o.count_text(&new_thread_id, &text1) == 1
                && o.count_text(&new_thread_id, &text2) == 1
        }) {
            return fail(
                "auto-reconnect-restart",
                &format!(
                    "no spontaneous reconnect+restore within timeout connectedBefore={connected_before_restart} connectedNow={} firstCount={} ambiguousCount={} selectedSeen={}",
                    obs.connected_count,
                    obs.count_text(&new_thread_id, &text1),
                    obs.count_text(&new_thread_id, &text2),
                    obs.history_seen.contains(&new_thread_id) as u8
                ),
                &obs,
            );
        }
        if obs.last_origin != effective_origin {
            return fail(
                "auto-reconnect-restart",
                "auto-reconnected origin differs from effective origin",
                &obs,
            );
        }
        if let Some(expected) = &expected_environment {
            if &obs.last_environment_id != expected {
                return fail(
                    "auto-reconnect-restart",
                    "environment changed across restart/auto-reconnect",
                    &obs,
                );
            }
        }
        if runtime_fingerprint(&runtime_path).as_deref() != Some(fingerprint_after_restart.as_str())
        {
            return fail(
                "auto-reconnect-restart",
                "runtime file changed during auto-reconnect proof",
                &obs,
            );
        }
        emit_pass(
            "auto-reconnect-restart",
            &format!(
                "autoCommandsSent=0 connectedBefore={connected_before_restart} connectedNow={} environmentId={} firstCount=1 ambiguousCount=1 selectedRestored=1 originSame={} originMoved={} runtimeFileUntouched=1",
                obs.connected_count,
                obs.last_environment_id,
                (effective_origin == discovered_origin) as u8,
                (effective_origin != discovered_origin) as u8
            ),
        );

        // 7b: fresh Session (previous dropped first), saved Resume only.
        let previous = std::mem::replace(&mut session, Session::new(home.clone()));
        drop(previous);
        obs = Observed::default();
        session.send(Command::Discover);
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.discovered_events >= 1 && o.saved_events >= 1
        }) {
            return fail(
                "saved-resume-discover",
                "fresh session got no Discovered+Saved within timeout",
                &obs,
            );
        }
        if obs.last_discovered.clone().flatten().as_deref() != Some(effective_origin.as_str()) {
            return fail(
                "saved-resume-discover",
                "fresh session discovered a different origin",
                &obs,
            );
        }
        match obs.last_saved.clone() {
            Some(Some(origin)) if origin == effective_origin => {}
            _ => {
                return fail(
                    "saved-resume-discover",
                    "saved session missing in fresh session after restart",
                    &obs,
                )
            }
        }
        if runtime_fingerprint(&runtime_path).as_deref() != Some(fingerprint_after_restart.as_str())
        {
            return fail(
                "saved-resume-discover",
                "runtime file changed during post-restart discovery",
                &obs,
            );
        }
        emit_pass(
            "saved-resume-discover",
            &format!(
                "freshSession=1 previousDropped=1 originSame={} originMoved={} savedPresent=1 runtimeFileUntouched=1",
                (effective_origin == discovered_origin) as u8,
                (effective_origin != discovered_origin) as u8
            ),
        );

        session.send(Command::Resume);
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.connected_count >= 1
        }) {
            return fail(
                "saved-resume",
                "fresh-session Resume did not connect within timeout",
                &obs,
            );
        }
        if obs.last_origin != effective_origin {
            return fail(
                "saved-resume",
                "fresh-session resume origin differs from effective origin",
                &obs,
            );
        }
        if let Some(expected) = &expected_environment {
            if &obs.last_environment_id != expected {
                return fail(
                    "saved-resume",
                    "environment changed across restart/resume",
                    &obs,
                );
            }
        }
        session.send(Command::Select(new_thread_id.clone()));
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.count_text(&new_thread_id, &text1) == 1 && o.count_text(&new_thread_id, &text2) == 1
        }) {
            return fail(
                "saved-resume",
                &format!(
                    "fresh-session post-resume history counts first={} ambiguous={}",
                    obs.count_text(&new_thread_id, &text1),
                    obs.count_text(&new_thread_id, &text2)
                ),
                &obs,
            );
        }
        emit_pass(
            "saved-resume",
            &format!(
                "freshSession=1 previousDropped=1 thread={new_thread_id} firstCount=1 ambiguousCount=1 messages={} environmentId={}",
                obs.histories.get(&new_thread_id).map_or(0, Vec::len),
                obs.last_environment_id
            ),
        );
    } else {
        let discovered_before = obs.discovered_events;
        let saved_before = obs.saved_events;
        session.send(Command::Discover);
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.discovered_events > discovered_before && o.saved_events > saved_before
        }) {
            return fail(
                "saved-resume",
                "no Discovered+Saved in smoke saved check",
                &obs,
            );
        }
        match obs.last_saved.clone() {
            Some(Some(origin)) if origin == discovered_origin => {}
            _ => return fail("saved-resume", "saved session missing in smoke check", &obs),
        }
        fingerprint_after_restart = fingerprint_before.clone();
        emit_pass(
            "saved-resume",
            "smoke=1 savedPresent=1 restartSkippedNoParent=1",
        );
    }

    // Phase 8: Disconnect forgets credentials; discovery then reports
    // nothing saved and a resume cannot reconnect.
    session.send(Command::Disconnect);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.disconnected_count >= 1
    }) {
        return fail("disconnect", "no Disconnected event within timeout", &obs);
    }
    let discovered_before_forget = obs.discovered_events;
    let saved_before_forget = obs.saved_events;
    session.send(Command::Discover);
    if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
        o.discovered_events > discovered_before_forget && o.saved_events > saved_before_forget
    }) {
        return fail(
            "disconnect-forget",
            "no Discovered+Saved after Disconnect",
            &obs,
        );
    }
    if obs.last_saved != Some(None) {
        return fail(
            "disconnect-forget",
            "saved session still present after Disconnect",
            &obs,
        );
    }
    let connected_before_forgotten_resume = obs.connected_count;
    session.send(Command::Resume);
    let reconnected = pump_until(&session, &mut obs, SETTLE_TIMEOUT, |o| {
        o.connected_count > connected_before_forgotten_resume
    });
    if reconnected {
        return fail("disconnect-forget", "Resume reconnected after forget", &obs);
    }
    if !saved_dir_empty(&home) {
        return fail(
            "disconnect-forget",
            "saved dir present and non-empty (or unreadable) after forget",
            &obs,
        );
    }
    if runtime_fingerprint(&runtime_path).as_deref() != Some(fingerprint_after_restart.as_str()) {
        return fail(
            "disconnect-forget",
            "runtime file changed during forget phase",
            &obs,
        );
    }
    emit_pass(
        "disconnect-forget",
        &format!(
            "savedAfterForget=0 resumedAfterForget=0 savedDirEmpty=1 runtimeFileUntouched=1 errorsSeen={}",
            obs.error_count
        ),
    );

    // Phase 9 (poc mode only): explicit remote path. ConnectRemote to
    // the exact effective harness loopback origin (SPIKE_ORIGIN, or the
    // moved-port origin proven at the restart checkpoint; already
    // proven loopback and runtime-matched, so this never leaves the
    // disposable server) with the fresh third grant. The grant is
    // read here, used once, and never printed or logged. Smoke mode
    // supplies no SPIKE_GRANT_REMOTE and skips this phase entirely.
    if interactive {
        let remote_grant = match std::env::var("SPIKE_GRANT_REMOTE") {
            Ok(value) if !value.is_empty() => value,
            _ => {
                return fail(
                    "remote-connect",
                    "missing SPIKE_GRANT_REMOTE from harness env",
                    &obs,
                )
            }
        };
        let connected_before_remote = obs.connected_count;
        let disconnected_before_remote = obs.disconnected_count;
        // Clear locally held history so the counts below are the
        // server's post-remote-connect view, not stale local copies.
        obs.histories.remove(&new_thread_id);
        obs.history_seen.remove(&new_thread_id);
        session.send(Command::ConnectRemote {
            url: effective_origin.clone(),
            code: remote_grant,
        });
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.connected_count > connected_before_remote
        }) {
            return fail(
                "remote-connect",
                "no Connected after ConnectRemote to the harness loopback origin within timeout",
                &obs,
            );
        }
        if obs.last_origin != effective_origin {
            return fail(
                "remote-connect",
                "remote-connected origin differs from effective harness origin",
                &obs,
            );
        }
        if let Some(expected) = &expected_environment {
            if &obs.last_environment_id != expected {
                return fail(
                    "remote-connect",
                    "environment changed on the remote path",
                    &obs,
                );
            }
        }
        session.send(Command::Select(new_thread_id.clone()));
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.count_text(&new_thread_id, &text1) == 1 && o.count_text(&new_thread_id, &text2) == 1
        }) {
            return fail(
                "remote-select",
                &format!(
                    "remote history counts first={} ambiguous={}",
                    obs.count_text(&new_thread_id, &text1),
                    obs.count_text(&new_thread_id, &text2)
                ),
                &obs,
            );
        }
        // Settle: a duplicated history entry, if any, should already
        // be in the delivered snapshot; give stragglers a bounded
        // chance to land and change a count before passing.
        for _ in 0..3 {
            let _ = pump_until(&session, &mut obs, Duration::from_secs(1), |_| false);
            if obs.count_text(&new_thread_id, &text1) != 1
                || obs.count_text(&new_thread_id, &text2) != 1
            {
                break;
            }
        }
        if obs.count_text(&new_thread_id, &text1) != 1
            || obs.count_text(&new_thread_id, &text2) != 1
        {
            return fail(
                "remote-select",
                &format!(
                    "remote history duplicated or lost a message first={} ambiguous={}",
                    obs.count_text(&new_thread_id, &text1),
                    obs.count_text(&new_thread_id, &text2)
                ),
                &obs,
            );
        }
        emit_pass(
            "remote-connect",
            &format!(
                "origin={} environmentId={} firstCount=1 ambiguousCount=1 firstHash={hash1} ambiguousHash={hash2} loopbackOriginSame=1 originMoved={} remotePath=1",
                obs.last_origin,
                obs.last_environment_id,
                (effective_origin != discovered_origin) as u8
            ),
        );
        session.send(Command::Disconnect);
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.disconnected_count > disconnected_before_remote
        }) {
            return fail(
                "remote-disconnect",
                "no Disconnected event after remote Disconnect within timeout",
                &obs,
            );
        }
        let discovered_before_remote_forget = obs.discovered_events;
        let saved_before_remote_forget = obs.saved_events;
        session.send(Command::Discover);
        if !pump_until(&session, &mut obs, PHASE_TIMEOUT, |o| {
            o.discovered_events > discovered_before_remote_forget
                && o.saved_events > saved_before_remote_forget
        }) {
            return fail(
                "remote-disconnect-forget",
                "no Discovered+Saved after remote Disconnect",
                &obs,
            );
        }
        if obs.last_saved != Some(None) {
            return fail(
                "remote-disconnect-forget",
                "saved session still present after remote Disconnect",
                &obs,
            );
        }
        if !saved_dir_empty(&home) {
            return fail(
                "remote-disconnect-forget",
                "saved dir present and non-empty (or unreadable) after remote forget",
                &obs,
            );
        }
        if runtime_fingerprint(&runtime_path).as_deref() != Some(fingerprint_after_restart.as_str())
        {
            return fail(
                "remote-disconnect-forget",
                "runtime file changed during remote phase",
                &obs,
            );
        }
        emit_pass(
            "remote-disconnect-forget",
            &format!(
                "savedAfterForget=0 savedDirEmpty=1 runtimeFileUntouched=1 originSame={} originMoved={} environmentSame=1",
                (effective_origin == discovered_origin) as u8,
                (effective_origin != discovered_origin) as u8
            ),
        );
    } else {
        emit_pass(
            "remote-connect",
            "smoke=1 skipped=1 reason=no-parent-grant remotePathSkippedInSmoke=1",
        );
    }

    emit_checkpoint("dropping", None, None);
    drop(session);
    emit(&format!(
        "{{\"type\":\"done\",\"detail\":\"thread={new_thread_id} firstHash={hash1} ambiguousHash={hash2} errors={}\"}}",
        obs.error_count
    ));
    0
}

fn main() {
    std::process::exit(run());
}
