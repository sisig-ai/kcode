//! Gate 4 live test: two authenticated viewers on one disposable loopback
//! server, exercised through `terminal.attach` / `write` / `resize` /
//! `close` only. Run by the lead against a fresh temp project, e.g.
//!
//! ```text
//! SPIKE_ORIGIN=... SPIKE_ENVIRONMENT_ID=... SPIKE_GRANT=... \
//! SPIKE_GRANT_B=... SPIKE_THREAD_ID=... SPIKE_CWD=<fresh temp dir> \
//! experiments/gpui-spike/terminal/target/debug/gate4-terminal
//! ```
//!
//! Grants are never printed. PTY input is only fixed invocation lines for
//! sections of one literal script file written under `SPIKE_CWD`; no
//! environment value reaches the shell. A readiness probe proves the
//! interactive line editor is accepting input before any checked phase.

use gate4_terminal::{
    canonical_or_lexical, diagnostic_lines, flood_line, load_env, paths_equal,
    sanitize_screen_line, script_content, script_invocation, BoundedTail, FloodTracker,
    SpikeEnv, TermModel, ALT_MARKER, CLIPBOARD_MARKER, COLOR_MARKER, DEFAULT_TERMINAL_ID,
    ECHO_MARKER, FLOOD_LINE_COUNT, MAX_HISTORY_BYTES, READY_MARKER, SCROLLBACK_CAP_LINES,
    SCRIPT_FILE_NAME, WIDE_MARKER, WIDE_MARKER_HEAD,
};
use kcode_rpc::{Client, Subscription};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::Write;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

const RAW_CAP_BYTES: usize = 4 * 1024 * 1024;
const COLLECT_IDLE: Duration = Duration::from_millis(50);

type GateResult<T> = Result<T, String>;

// ---------------------------------------------------------------------------
// Subscription pumps: one task per viewer owns the Subscription, forwards
// events to the driver, and interrupts on command.
// ---------------------------------------------------------------------------

enum PumpCmd {
    Interrupt,
}

struct Pump {
    cmd: mpsc::Sender<PumpCmd>,
    rx: mpsc::Receiver<Value>,
    task: JoinHandle<()>,
}

fn start_pump(mut sub: Subscription) -> Pump {
    let (cmd_tx, mut cmd_rx) = mpsc::channel::<PumpCmd>(1);
    let (event_tx, event_rx) = mpsc::channel::<Value>(8192);
    let task = tokio::spawn(async move {
        loop {
            tokio::select! {
                event = sub.next() => match event {
                    Ok(value) => {
                        if event_tx.send(value).await.is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                },
                cmd = cmd_rx.recv() => match cmd {
                    Some(PumpCmd::Interrupt) => {
                        let _ = sub.interrupt().await;
                        break;
                    }
                    None => break,
                },
            }
        }
    });
    Pump {
        cmd: cmd_tx,
        rx: event_rx,
        task,
    }
}

async fn stop_pump(mut pump: Pump) -> GateResult<()> {
    let _ = pump.cmd.send(PumpCmd::Interrupt).await;
    match tokio::time::timeout(Duration::from_secs(5), &mut pump.task).await {
        Ok(_) => Ok(()),
        Err(_) => {
            pump.task.abort();
            Err("subscription interrupt timed out".to_string())
        }
    }
}

// ---------------------------------------------------------------------------
// Viewer: one paired client, its attach stream, and its alacritty model.
// ---------------------------------------------------------------------------

struct Viewer {
    name: &'static str,
    thread_id: String,
    client: Client,
    pump: Option<Pump>,
    model: TermModel,
    raw: BoundedTail,
    event_count: usize,
    snapshot_count: usize,
    snapshot_seq_state: bool,
    snapshot_cwd: Option<String>,
    snapshot_dims: Option<(usize, usize)>,
    process_status: Option<String>,
    pid_present: bool,
    exit_code_present: bool,
    event_type_counts: BTreeMap<String, usize>,
    last_sequence: Option<i64>,
    sequence_violation: bool,
    error_event: Option<String>,
    /// Incremental `SCROLL1..=SCROLL100000` checker, fed only output that
    /// arrives after it is armed for the flood phase.
    flood: FloodTracker,
    flood_armed: bool,
}

impl Viewer {
    fn new(name: &'static str, thread_id: &str, client: Client) -> Self {
        Self {
            name,
            thread_id: thread_id.to_string(),
            client,
            pump: None,
            model: TermModel::new(80, 24, SCROLLBACK_CAP_LINES),
            raw: BoundedTail::new(RAW_CAP_BYTES),
            event_count: 0,
            snapshot_count: 0,
            snapshot_seq_state: false,
            snapshot_cwd: None,
            snapshot_dims: None,
            process_status: None,
            pid_present: false,
            exit_code_present: false,
            event_type_counts: BTreeMap::new(),
            last_sequence: None,
            sequence_violation: false,
            error_event: None,
            flood: FloodTracker::new(),
            flood_armed: false,
        }
    }

    fn dims(&self) -> (usize, usize) {
        (self.model.cols(), self.model.rows())
    }

    fn apply(&mut self, event: &Value) {
        self.event_count += 1;
        let event_type = event.get("type").and_then(Value::as_str);
        let counted_type = event_type
            .filter(|t| {
                matches!(
                    *t,
                    "snapshot"
                        | "output"
                        | "activity"
                        | "cleared"
                        | "restarted"
                        | "started"
                        | "error"
                        | "exited"
                        | "closed"
                )
            })
            .unwrap_or("other");
        *self
            .event_type_counts
            .entry(counted_type.to_string())
            .or_insert(0) += 1;
        if let Some(sequence) = event.get("sequence").and_then(Value::as_i64) {
            if let Some(previous) = self.last_sequence {
                if sequence < previous {
                    self.sequence_violation = true;
                }
            }
            self.last_sequence = Some(sequence);
        }
        match event_type {
            Some("snapshot") | Some("restarted") | Some("started") => {
                let snapshot = event.get("snapshot");
                let snap_cols = snapshot
                    .and_then(|s| s.get("cols"))
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
                let snap_rows = snapshot
                    .and_then(|s| s.get("rows"))
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
                // Recorded separately from the model fallback so attach
                // phases can require the server's own grid, not our default.
                self.snapshot_dims = match (snap_cols, snap_rows) {
                    (Some(cols), Some(rows)) => Some((cols, rows)),
                    _ => None,
                };
                let cols = snap_cols.unwrap_or_else(|| self.model.cols());
                let rows = snap_rows.unwrap_or_else(|| self.model.rows());
                let history = snapshot
                    .and_then(|s| s.get("history"))
                    .and_then(Value::as_str)
                    .unwrap_or("");
                self.process_status = snapshot
                    .and_then(|s| s.get("status"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                self.pid_present = snapshot
                    .and_then(|s| s.get("pid"))
                    .and_then(Value::as_i64)
                    .is_some();
                self.exit_code_present = snapshot
                    .and_then(|s| s.get("exitCode"))
                    .and_then(Value::as_i64)
                    .is_some();
                if let Some(sequence) = snapshot
                    .and_then(|s| s.get("sequence"))
                    .and_then(Value::as_i64)
                {
                    if let Some(previous) = self.last_sequence {
                        if sequence < previous {
                            self.sequence_violation = true;
                        }
                    }
                    self.last_sequence = Some(sequence);
                }
                self.snapshot_seq_state = snapshot
                    .and_then(|s| s.get("historySequenceState"))
                    .and_then(Value::as_i64)
                    .is_some();
                self.snapshot_cwd = snapshot
                    .and_then(|s| s.get("cwd"))
                    .and_then(Value::as_str)
                    .map(str::to_string);
                self.model.reset_with_history(cols, rows, history);
                self.snapshot_count += 1;
            }
            Some("output") => {
                if let Some(data) = event.get("data").and_then(Value::as_str) {
                    self.model.feed_str(data);
                    self.raw.push_str(data);
                    if self.flood_armed {
                        self.flood.feed_str(data);
                    }
                }
            }
            Some("activity") => {
                let cols = event
                    .get("cols")
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
                let rows = event
                    .get("rows")
                    .and_then(Value::as_u64)
                    .map(|v| v as usize);
                if let (Some(cols), Some(rows)) = (cols, rows) {
                    self.model.resize(cols, rows);
                }
            }
            Some("cleared") => {
                let (cols, rows) = self.dims();
                self.model.reset_with_history(cols, rows, "");
                if let Some(pending) = event.get("pendingControlSequence").and_then(Value::as_str) {
                    self.model.feed_str(pending);
                }
            }
            Some("exited") => {
                self.process_status = Some("exited".to_string());
                self.exit_code_present = event
                    .get("exitCode")
                    .and_then(Value::as_i64)
                    .is_some()
                    || self.exit_code_present;
            }
            Some("closed") => {
                self.process_status = Some("closed".to_string());
            }
            Some("error") => {
                self.error_event = event
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string);
            }
            _ => {}
        }
    }

    async fn attach(&mut self, payload: Value) -> GateResult<()> {
        let sub = self
            .client
            .subscribe("terminal.attach", payload)
            .await
            .map_err(|e| {
                format!(
                    "viewer {} subscribe terminal.attach failed: {e:?}",
                    self.name
                )
            })?;
        self.pump = Some(start_pump(sub));
        Ok(())
    }

    async fn detach(&mut self) -> GateResult<()> {
        if let Some(pump) = self.pump.take() {
            stop_pump(pump).await?;
        }
        Ok(())
    }

    async fn write_input(&self, data: &str) -> GateResult<()> {
        self.client
            .call(
                "terminal.write",
                json!({
                    "threadId": self.thread_id,
                    "terminalId": DEFAULT_TERMINAL_ID,
                    "data": data,
                }),
            )
            .await
            .map_err(|e| format!("viewer {} terminal.write failed: {e:?}", self.name))?;
        Ok(())
    }

    async fn resize_call(&self, cols: u64, rows: u64) -> GateResult<()> {
        self.client
            .call(
                "terminal.resize",
                json!({
                    "threadId": self.thread_id,
                    "terminalId": DEFAULT_TERMINAL_ID,
                    "cols": cols,
                    "rows": rows,
                }),
            )
            .await
            .map_err(|e| format!("viewer {} terminal.resize failed: {e:?}", self.name))?;
        Ok(())
    }
}

fn attach_payload(env: &SpikeEnv, cols: u64, rows: u64, cwd: Option<&str>, resume: bool) -> Value {
    let mut payload = json!({
        "threadId": env.thread_id,
        "terminalId": DEFAULT_TERMINAL_ID,
        "cols": cols,
        "rows": rows,
        "resume": resume,
        "maxHistoryBytes": MAX_HISTORY_BYTES,
        "supportsSnapshotSequenceState": true,
    });
    if let Some(cwd) = cwd {
        payload["cwd"] = json!(cwd);
    }
    payload
}

// ---------------------------------------------------------------------------
// Event collection helpers.
// ---------------------------------------------------------------------------

async fn poll_viewer(viewer: &mut Viewer, wait: Duration) -> GateResult<bool> {
    let Some(pump) = viewer.pump.as_mut() else {
        return Ok(false);
    };
    match tokio::time::timeout(wait, pump.rx.recv()).await {
        Ok(Some(event)) => {
            viewer.apply(&event);
            Ok(true)
        }
        Ok(None) => Err(format!(
            "viewer {} attach stream ended; {}",
            viewer.name,
            viewer_diag(viewer)
        )),
        Err(_) => Ok(false),
    }
}

async fn wait_until<F>(
    a: &mut Viewer,
    mut b: Option<&mut Viewer>,
    timeout: Duration,
    what: &str,
    mut pred: F,
) -> GateResult<()>
where
    F: FnMut(&Viewer, Option<&Viewer>) -> bool,
{
    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        if let Some(message) = &a.error_event {
            return Err(format!(
                "viewer {} reported terminal error: {}",
                a.name,
                sanitize_screen_line(message, 160)
            ));
        }
        if let Some(b) = b.as_deref() {
            if let Some(message) = &b.error_event {
                return Err(format!(
                    "viewer {} reported terminal error: {}",
                    b.name,
                    sanitize_screen_line(message, 160)
                ));
            }
        }
        // A flood tracking failure (missing, duplicate, or out-of-order
        // numbered line on either viewer) fails at once instead of waiting
        // out the flood deadline for a marker that can no longer arrive.
        if a.flood_armed {
            if let Some(error) = a.flood.error() {
                return Err(format!(
                    "viewer {} flood tracking failed: {}; {}",
                    a.name,
                    sanitize_screen_line(error, 160),
                    viewer_diag(a)
                ));
            }
        }
        if let Some(b) = b.as_deref() {
            if b.flood_armed {
                if let Some(error) = b.flood.error() {
                    return Err(format!(
                        "viewer {} flood tracking failed: {}; {}",
                        b.name,
                        sanitize_screen_line(error, 160),
                        viewer_diag(b)
                    ));
                }
            }
        }
        if pred(a, b.as_deref()) {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            let mut message = format!("timed out waiting for {what}; {}", viewer_diag(a));
            if let Some(b_viewer) = b.as_deref() {
                message.push_str(&format!("; {}", viewer_diag(b_viewer)));
            }
            return Err(message);
        }
        poll_viewer(a, COLLECT_IDLE).await?;
        if let Some(b_viewer) = b.as_mut() {
            poll_viewer(b_viewer, Duration::from_millis(1)).await?;
        }
    }
}

/// Collect events until both streams are quiet for `idle` (bounded total).
async fn drain_until_quiet(
    a: &mut Viewer,
    mut b: Option<&mut Viewer>,
    idle: Duration,
    max: Duration,
) -> GateResult<()> {
    let deadline = tokio::time::Instant::now() + max;
    let mut quiet_since = tokio::time::Instant::now();
    loop {
        let progressed_a = poll_viewer(a, idle.min(Duration::from_millis(50))).await?;
        let progressed_b = match b.as_deref_mut() {
            Some(b_viewer) => poll_viewer(b_viewer, Duration::from_millis(1)).await?,
            None => false,
        };
        if progressed_a || progressed_b {
            quiet_since = tokio::time::Instant::now();
        } else if quiet_since.elapsed() >= idle {
            return Ok(());
        }
        if tokio::time::Instant::now() >= deadline {
            return Err("streams did not go quiet".to_string());
        }
    }
}

/// Settle the stream until quiet, then invoke one fixed script section.
/// The settle only avoids typing into a still-redrawing prompt; a settle
/// timeout is noted and invocation proceeds, because every phase still has
/// to meet its own output predicate afterwards.
async fn invoke_section(
    a: &mut Viewer,
    b: Option<&mut Viewer>,
    section: &str,
) -> GateResult<()> {
    match drain_until_quiet(a, b, Duration::from_millis(400), Duration::from_secs(6))
    .await
    {
        Ok(()) => {}
        Err(e) if e.contains("did not go quiet") => {
            eprintln!("note: settle before section {section} timed out; invoking anyway");
        }
        Err(e) => return Err(e),
    }
    a.write_input(&script_invocation(section)).await
}

/// Settle both streams, arm each viewer's flood tracker, then invoke the
/// flood section once. Arming happens after the settle and immediately
/// before the single invocation write, so the trackers see only output
/// produced by this invocation onward. The settle timeout keeps the same
/// invoke-anyway semantics as [`invoke_section`]; every flood line is still
/// checked afterwards.
async fn invoke_flood(a: &mut Viewer, b: &mut Viewer) -> GateResult<()> {
    match drain_until_quiet(
        a,
        Some(b),
        Duration::from_millis(400),
        Duration::from_secs(6),
    )
    .await
    {
        Ok(()) => {}
        Err(e) if e.contains("did not go quiet") => {
            eprintln!("note: settle before section flood timed out; invoking anyway");
        }
        Err(e) => return Err(e),
    }
    a.flood.reset();
    a.flood_armed = true;
    b.flood.reset();
    b.flood_armed = true;
    a.write_input(&script_invocation("flood")).await
}

/// Shell readiness gate.
///
/// A `running` snapshot only means the server spawned the shell process:
/// rc files and the line editor (zle for zsh) may still be starting, and
/// short input typed in that window is written straight to the PTY in
/// canonical mode and can be flushed away when the line editor starts.
/// The server only holds back over-long lines, so readiness is proven
/// here instead: the stream goes quiet, then the script's `ready` section
/// must actually print its marker. A lost probe line is retried (it can
/// only print the readiness marker, never a checked-phase marker);
/// checked phases are never retried.
async fn wait_shell_ready(a: &mut Viewer) -> GateResult<()> {
    match drain_until_quiet(
        a,
        None,
        Duration::from_millis(750),
        Duration::from_secs(20),
    )
    .await
    {
        Ok(()) => {}
        Err(e) if e.contains("did not go quiet") => {
            eprintln!("note: initial shell settle timed out; probing anyway");
        }
        Err(e) => return Err(e),
    }
    for attempt in 1..=10 {
        if let Some(message) = &a.error_event {
            return Err(format!(
                "viewer {} reported terminal error: {}",
                a.name,
                sanitize_screen_line(message, 160)
            ));
        }
        let baseline = a.raw.count(READY_MARKER);
        a.write_input(&script_invocation("ready")).await?;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(6);
        loop {
            if a.raw.count(READY_MARKER) > baseline {
                eprintln!("note: shell-ready probe succeeded on attempt {attempt}");
                return Ok(());
            }
            if let Some(message) = &a.error_event {
                return Err(format!(
                    "viewer {} reported terminal error: {}",
                    a.name,
                    sanitize_screen_line(message, 160)
                ));
            }
            if tokio::time::Instant::now() >= deadline {
                break;
            }
            poll_viewer(a, COLLECT_IDLE).await?;
        }
        eprintln!(
            "note: shell-ready probe attempt {attempt} produced no marker; retrying"
        );
        let _ = drain_until_quiet(
            a,
            None,
            Duration::from_millis(400),
            Duration::from_secs(5),
        )
        .await;
    }
    Err(format!(
        "shell-ready: probe produced no {READY_MARKER} marker after 10 attempts; {}",
        viewer_diag(a)
    ))
}

fn pass(name: &str) {
    eprintln!("PASS {name}");
}

fn first_differing_line(left: &str, right: &str) -> Option<usize> {
    left.lines()
        .zip(right.lines())
        .position(|(a, b)| a != b)
        .or_else(|| {
            if left.lines().count() != right.lines().count() {
                Some(left.lines().count().min(right.lines().count()))
            } else {
                None
            }
        })
}

/// One bounded failure-diagnostic line for a viewer: event-type counts,
/// process status and presence flags, dims, cursor, mode flags, expected
/// marker counts, and the last sanitized screen lines. Grants, tokens, and
/// raw stream bytes are never included.
fn viewer_diag(viewer: &Viewer) -> String {
    let flood_tail = flood_line(FLOOD_LINE_COUNT);
    let wide_line = format!("{WIDE_MARKER_HEAD}{WIDE_MARKER}CD");
    let clipboard_texts = viewer.model.clipboard_texts();
    let clipboard_matches = clipboard_texts
        .iter()
        .filter(|text| text.as_str() == CLIPBOARD_MARKER)
        .count();
    let error_note = match &viewer.error_event {
        Some(message) => sanitize_screen_line(message, 160),
        None => String::new(),
    };
    format!(
        "viewer {} events={} types={:?} status={:?} pid_present={} exit_code_present={} \
         dims={:?} snapshot_dims={:?} cursor={:?} alt={} mouse(click={},sgr={}) \
         clipboard_matches={} clipboard_total={} last_sequence={:?} sequence_violation={} \
         raw_bytes={} markers[READY raw={} line={}; ECHO raw={} line={}; \
         COLOR raw={} line={} styled={}; WIDE raw={} line={}; ALT raw={} line={}; \
         FLOODTAIL raw={} line={}] flood[armed={} begun={} seen={} expected={} done={} error={:?}] error={:?} screen={:?}",
        viewer.name,
        viewer.event_count,
        viewer.event_type_counts,
        viewer.process_status,
        viewer.pid_present,
        viewer.exit_code_present,
        viewer.dims(),
        viewer.snapshot_dims,
        viewer.model.cursor(),
        viewer.model.alt_screen(),
        viewer.model.mouse_modes().0,
        viewer.model.mouse_modes().1,
        clipboard_matches,
        clipboard_texts.len(),
        viewer.last_sequence,
        viewer.sequence_violation,
        viewer.raw.len(),
        viewer.raw.count(READY_MARKER),
        viewer.model.has_exact_line(READY_MARKER),
        viewer.raw.count(ECHO_MARKER),
        viewer.model.has_exact_line(ECHO_MARKER),
        viewer.raw.count(COLOR_MARKER),
        viewer.model.has_exact_line(COLOR_MARKER),
        viewer.model.has_styled_run(COLOR_MARKER),
        viewer.raw.count(&wide_line),
        viewer.model.has_exact_line(&wide_line),
        viewer.raw.count(ALT_MARKER),
        viewer.model.has_exact_line(ALT_MARKER),
        viewer.raw.count(&flood_tail),
        viewer.model.has_exact_line(&flood_tail),
        viewer.flood_armed,
        viewer.flood.begun(),
        viewer.flood.seen(),
        viewer.flood.expected(),
        viewer.flood.done(),
        viewer
            .flood
            .error()
            .map(|error| sanitize_screen_line(error, 160)),
        error_note,
        diagnostic_lines(&viewer.model, 6, 80),
    )
}

// ---------------------------------------------------------------------------
// Phases.
// ---------------------------------------------------------------------------

async fn run() -> GateResult<()> {
    let env = load_env().map_err(|e| format!("env-validation: {e}"))?;
    pass("env-validation");
    eprintln!(
        "loopback origin host: {}",
        gate4_terminal::loopback_host(&env.origin).unwrap_or_default()
    );

    let client_a = Client::pair(&env.origin, &env.environment_id, &env.grant)
        .await
        .map_err(|e| format!("pair viewer A failed: {e:?}"))?;
    let client_b = Client::pair(&env.origin, &env.environment_id, &env.grant_b)
        .await
        .map_err(|e| format!("pair viewer B failed: {e:?}"))?;
    pass("pair-two-viewers");

    let mut a = Viewer::new("A", &env.thread_id, client_a);
    let mut b = Viewer::new("B", &env.thread_id, client_b);

    // A opens the terminal in the fresh project cwd.
    a.attach(attach_payload(&env, 80, 24, Some(&env.cwd), false))
        .await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "viewer A snapshot",
        |a, _| {
            a.snapshot_count >= 1
                && a.snapshot_dims == Some((80, 24))
                && a.process_status.as_deref() == Some("running")
        },
    )
    .await?;
    match &a.snapshot_cwd {
        Some(cwd) if paths_equal(&env.cwd_canonical, &canonical_or_lexical(cwd)) => {}
        _ => {
            return Err(format!(
                "attach-snapshot: snapshot cwd does not match SPIKE_CWD; {}",
                viewer_diag(&a)
            ))
        }
    }
    pass("attach-snapshot");

    // One fixed script under SPIKE_CWD drives every shell-output phase.
    // Its bytes never cross the PTY; only plain invocation lines do.
    let script_path = std::path::Path::new(&env.cwd_canonical).join(SCRIPT_FILE_NAME);
    // create_new: a pre-existing file under SPIKE_CWD is never overwritten,
    // truncated, or later removed by this run. Only a file this run creates
    // is removed during cleanup (see cleanup-close below).
    let script_created: bool;
    {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&script_path)
            .map_err(|e| {
                if e.kind() == std::io::ErrorKind::AlreadyExists {
                    format!(
                        "script-write: {SCRIPT_FILE_NAME} already exists under SPIKE_CWD; \
                         refusing to overwrite it; {}",
                        viewer_diag(&a)
                    )
                } else {
                    format!(
                        "script-write: could not create {SCRIPT_FILE_NAME} under SPIKE_CWD: {e}; {}",
                        viewer_diag(&a)
                    )
                }
            })?;
        script_created = true;
        file.write_all(script_content().as_bytes())
            .map_err(|e| {
                format!(
                    "script-write: could not write {SCRIPT_FILE_NAME} under SPIKE_CWD: {e}; {}",
                    viewer_diag(&a)
                )
            })?;
    }
    wait_shell_ready(&mut a).await?;

    // Input echo exactly once: the script's echo section prints the marker
    // from a `%s` form, and the invocation line echoed by the shell
    // contains no marker, so only real output matches, exactly one time.
    let echo_before = a.raw.count(ECHO_MARKER);
    invoke_section(&mut a, None, "echo").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "echo marker output",
        |a, _| a.raw.count(ECHO_MARKER) == echo_before + 1 && a.model.has_exact_line(ECHO_MARKER),
    )
    .await?;
    let echo_delta = a.raw.count(ECHO_MARKER) - echo_before;
    pass(&format!(
        "input-echo-exactly-once (marker occurrences: {echo_delta})"
    ));

    // Styled (color) and wide-glyph output, emitted by the script sections
    // via printf octal escapes — never raw ESC bytes to the line editor.
    let wide_line = format!("{WIDE_MARKER_HEAD}{WIDE_MARKER}CD");
    invoke_section(&mut a, None, "colorwide").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "styled and wide output",
        |a, _| a.model.has_styled_run(COLOR_MARKER) && a.model.has_exact_line(&wide_line),
    )
    .await?;
    match a.model.run_cell_width(WIDE_MARKER) {
        Some(4) => {}
        other => {
            return Err(format!(
                "wide-glyphs: expected run width 4 for {WIDE_MARKER}, got {other:?}; {}",
                viewer_diag(&a)
            ));
        }
    }
    pass("color-and-wide-output");

    // Alternate screen: enter, show marker, exit, main screen restored.
    invoke_section(&mut a, None, "altenter").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "alt screen marker",
        |a, _| a.model.alt_screen() && a.model.has_exact_line(ALT_MARKER),
    )
    .await?;
    invoke_section(&mut a, None, "altexit").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "alt screen exit restores main screen",
        |a, _| {
            !a.model.alt_screen()
                && !a.model.has_exact_line(ALT_MARKER)
                && a.model.has_styled_run(COLOR_MARKER)
        },
    )
    .await?;
    pass("fullscreen-alternate-screen");

    // Resize ownership: B joins smaller, shared grid is the per-axis min.
    b.attach(attach_payload(&env, 40, 10, None, true)).await?;
    wait_until(
        &mut a,
        Some(&mut b),
        Duration::from_secs(20),
        "shared min grid 40x10",
        |a, b| a.dims() == (40, 10) && b.is_some_and(|b| b.dims() == (40, 10)),
    )
    .await?;
    pass("resize-shared-min-grid");

    // A growing its own grid cannot grow the shared grid while B is smaller.
    a.resize_call(100, 30).await?;
    drain_until_quiet(
        &mut a,
        Some(&mut b),
        Duration::from_millis(800),
        Duration::from_secs(10),
    )
    .await?;
    if a.dims() != (40, 10) || b.dims() != (40, 10) {
        return Err(format!(
            "resize-larger-viewer-cannot-grow: grids became {:?} / {:?}; {}; {}",
            a.dims(),
            b.dims(),
            viewer_diag(&a),
            viewer_diag(&b)
        ));
    }
    pass("resize-larger-viewer-cannot-grow");

    // B (the smaller viewer) raising its grid raises the shared grid, still
    // bounded by A's grid.
    b.resize_call(90, 20).await?;
    wait_until(
        &mut a,
        Some(&mut b),
        Duration::from_secs(20),
        "shared grid 90x20 after B resize",
        |a, b| a.dims() == (90, 20) && b.is_some_and(|b| b.dims() == (90, 20)),
    )
    .await?;
    pass("resize-owner-min-applies");

    // B detaching releases the grid back to A's size.
    b.detach().await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "grid grows to A size after B detaches",
        |a, _| a.dims() == (100, 30),
    )
    .await?;
    pass("resize-detach-releases-grid");

    a.resize_call(80, 24).await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "sole viewer resize 80x24",
        |a, _| a.dims() == (80, 24),
    )
    .await?;
    pass("resize-sole-viewer");

    // OSC 52 clipboard through the alacritty model. The script section
    // emits ESC ] 52 ; c ; <base64(GATE4OK)> BEL via printf octal escapes.
    invoke_section(&mut a, None, "clipboard").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "osc52 clipboard store",
        |a, _| {
            a.model
                .clipboard_texts()
                .iter()
                .any(|t| t == CLIPBOARD_MARKER)
        },
    )
    .await?;
    pass("clipboard-osc52");

    // Mouse reporting modes via the model (report encoding is unit-tested
    // in the library; see README gaps for the live-report note).
    invoke_section(&mut a, None, "mouseon").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "mouse modes enabled in model",
        |a, _| a.model.mouse_modes().0 && a.model.mouse_modes().1,
    )
    .await?;
    pass("mouse-modes-via-model");
    invoke_section(&mut a, None, "mouseoff").await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "mouse modes disabled",
        |a, _| !a.model.mouse_modes().0 && !a.model.mouse_modes().1,
    )
    .await?;

    // Resume: interrupt A, reattach with resume, compare cell snapshots.
    drain_until_quiet(
        &mut a,
        None,
        Duration::from_millis(600),
        Duration::from_secs(10),
    )
    .await?;
    let saved_text = a.model.visible_text();
    let saved_cursor = a.model.cursor();
    let snapshots_before = a.snapshot_count;
    a.detach().await?;
    tokio::time::sleep(Duration::from_millis(250)).await;
    a.attach(attach_payload(&env, 80, 24, None, true)).await?;
    wait_until(
        &mut a,
        None,
        Duration::from_secs(20),
        "resume snapshot",
        |a, _| a.snapshot_count > snapshots_before && a.snapshot_dims == Some((80, 24)),
    )
    .await?;
    if a.snapshot_seq_state {
        return Err(format!(
            "resume-compare: snapshot was trimmed mid-sequence (historySequenceState present); {}",
            viewer_diag(&a)
        ));
    }
    let resumed_text = a.model.visible_text();
    if resumed_text != saved_text {
        return Err(format!(
            "resume-compare: visible grids differ at line {:?}; {}",
            first_differing_line(&saved_text, &resumed_text),
            viewer_diag(&a)
        ));
    }
    if a.model.cursor() != saved_cursor {
        return Err(format!(
            "resume-compare: cursor {:?} != live {:?}; {}",
            a.model.cursor(),
            saved_cursor,
            viewer_diag(&a)
        ));
    }
    pass("resume-snapshot-matches-live");

    // Two viewers, same stream: B attaches and lands on the same grid.
    let b_snapshots_before = b.snapshot_count;
    b.attach(attach_payload(&env, 80, 24, None, true)).await?;
    wait_until(
        &mut a,
        Some(&mut b),
        Duration::from_secs(30),
        "second viewer grid equals first",
        |a, b| {
            b.is_some_and(|b| b.snapshot_count > b_snapshots_before)
                && b.is_some_and(|b| b.snapshot_dims == Some((80, 24)))
                && b.is_some_and(|b| b.model.visible_text() == a.model.visible_text())
        },
    )
    .await?;
    pass("two-viewers-identical-grid");

    // Scrollback flood: one awk program emits the begin marker, 100k
    // numbered lines, and the done marker through both viewers. Each
    // viewer's tracker consumes only output after the invocation and
    // checks every line incrementally, so the wait predicates below are
    // O(1) counter reads instead of rescanning retained raw output after
    // every event. The begin wait proves the invocation reached the
    // interactive shell; a tracker error on either viewer fails at once.
    let flood_tail = flood_line(FLOOD_LINE_COUNT);
    invoke_flood(&mut a, &mut b).await?;
    wait_until(
        &mut a,
        Some(&mut b),
        Duration::from_secs(20),
        "flood begin marker on both viewers",
        |a, b| {
            a.flood.begun() && b.is_some_and(|b| b.flood.begun())
        },
    )
    .await?;
    eprintln!(
        "note: flood script began on both viewers (seen A={}, B={})",
        a.flood.seen(),
        b.flood.seen()
    );
    wait_until(
        &mut a,
        Some(&mut b),
        Duration::from_secs(240),
        "flood completion on both viewers",
        |a, b| a.flood.complete() && b.is_some_and(|b| b.flood.complete()),
    )
    .await?;
    drain_until_quiet(
        &mut a,
        Some(&mut b),
        Duration::from_millis(1000),
        Duration::from_secs(30),
    )
    .await?;
    // Output arriving during the drain (the prompt after the done marker)
    // is still tracked output; a late duplicate or malformed line fails.
    for viewer in [&a, &b] {
        if let Some(error) = viewer.flood.error() {
            return Err(format!(
                "scrollback-100k-bounded: viewer {} flood tracking failed: {}; {}",
                viewer.name,
                sanitize_screen_line(error, 160),
                viewer_diag(viewer)
            ));
        }
        if !viewer.flood.complete() {
            return Err(format!(
                "scrollback-100k-bounded: viewer {} flood incomplete \
                 (begun={} seen={}/{} done={}); {}",
                viewer.name,
                viewer.flood.begun(),
                viewer.flood.seen(),
                FLOOD_LINE_COUNT,
                viewer.flood.done(),
                viewer_diag(viewer)
            ));
        }
    }
    for viewer in [&a, &b] {
        let cap = SCROLLBACK_CAP_LINES + viewer.model.rows();
        if viewer.model.total_lines() > cap {
            return Err(format!(
                "scrollback-100k-bounded: viewer {} total_lines {} exceeds cap {}; {}",
                viewer.name,
                viewer.model.total_lines(),
                cap,
                viewer_diag(viewer)
            ));
        }
        if !viewer.model.has_exact_line(&flood_tail) {
            return Err(format!(
                "scrollback-100k-bounded: viewer {} lacks final flood line; {}",
                viewer.name,
                viewer_diag(viewer)
            ));
        }
    }
    pass(&format!(
        "scrollback-100k-bounded (total_lines A={}, B={}, cap={}, flood_seen A={}/{}, B={}/{}, begun A={}, B={}, done A={}, B={})",
        a.model.total_lines(),
        b.model.total_lines(),
        SCROLLBACK_CAP_LINES + a.model.rows(),
        a.flood.seen(),
        FLOOD_LINE_COUNT,
        b.flood.seen(),
        FLOOD_LINE_COUNT,
        a.flood.begun(),
        b.flood.begun(),
        a.flood.done(),
        b.flood.done(),
    ));
    wait_until(
        &mut a,
        Some(&mut b),
        Duration::from_secs(30),
        "viewers equal after flood",
        |a, b| b.is_some_and(|b| b.model.visible_text() == a.model.visible_text()),
    )
    .await?;
    pass("viewers-equal-after-flood");

    if a.sequence_violation || b.sequence_violation {
        return Err(format!(
            "sequence-monotonic: an event sequence decreased; {}; {}",
            viewer_diag(&a),
            viewer_diag(&b)
        ));
    }
    pass("sequence-monotonic");

    // Cleanup: remove only the check script this run created, close the
    // terminal with history deleted, detach both. A failed close fails the
    // phase instead of passing silently.
    if script_created {
        let _ = std::fs::remove_file(&script_path);
    }
    a.client
        .call(
            "terminal.close",
            json!({
                "threadId": env.thread_id,
                "terminalId": DEFAULT_TERMINAL_ID,
                "deleteHistory": true,
            }),
        )
        .await
        .map_err(|e| {
            format!(
                "cleanup-close: terminal.close failed: {e:?}; {}; {}",
                viewer_diag(&a),
                viewer_diag(&b)
            )
        })?;
    a.detach().await?;
    b.detach().await?;
    pass("cleanup-close");

    eprintln!(
        "SUMMARY events A={} B={} raw_bytes A={} B={} total_lines A={} B={}",
        a.event_count,
        b.event_count,
        a.raw.len(),
        b.raw.len(),
        a.model.total_lines(),
        b.model.total_lines()
    );
    Ok(())
}

#[tokio::main(flavor = "multi_thread")]
async fn main() -> std::process::ExitCode {
    match tokio::time::timeout(Duration::from_secs(900), run()).await {
        Ok(Ok(())) => {
            eprintln!("ALL GATE 4 CHECKS PASSED");
            std::process::ExitCode::SUCCESS
        }
        Ok(Err(message)) => {
            eprintln!("FAIL {message}");
            std::process::ExitCode::FAILURE
        }
        Err(_) => {
            eprintln!("FAIL global timeout (900s)");
            std::process::ExitCode::FAILURE
        }
    }
}
