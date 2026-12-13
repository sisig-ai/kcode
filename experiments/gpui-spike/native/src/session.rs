//! Session actor: owns the RPC client, subscriptions, reconnects, and
//! the pending-send queue. GPUI sends [`Command`]s and drains [`Event`]s;
//! wire decoding lives in `decode`, command payloads in `commands`.
//!
//! The actor starts idle and never connects on its own: pairing and
//! resume happen only on explicit commands. While connected it
//! auto-reconnects after a server restart (same environment only) and
//! resubscribes the shell and the selected thread. Dispatches run in
//! spawned tasks so a `ForceReconnect` can preempt an in-flight
//! socket and a `Cancel` never waits on the actor. Sends and creates
//! are single-flight FIFO per the queue; cancels ride a separate lane
//! so a stalled send cannot block an interrupt. Only a definite
//! refusal (see `commands::definitely_refused`) returns send text via
//! [`Event::Rejected`] (the UI's Retry-send offer); every other
//! attempted failure replays the identical frozen payload, at most
//! [`MAX_ATTEMPTS`] dispatches, then surfaces as an uncertain-delivery
//! `Error`. Terminal failures (revoked credentials, environment
//! mismatch, unsupported protocol) close the session instead of
//! retrying forever. Local endpoints fail closed when runtime
//! discovery is unavailable instead of falling back to a saved port;
//! the reconnect timer retries discovery. Raw server errors never
//! reach events.

mod commands;
mod decode;
mod metadata;

use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kcode_rpc::poc::{self, Endpoint, Saved};
use serde_json::{json, Value};
use tokio::sync::mpsc;

use crate::live::{TAG_SUBSCRIBE_SHELL, TAG_SUBSCRIBE_THREAD};
use crate::model::{Message, Project};

/// Provider/session metadata for one thread, decoded from shell rows,
/// thread projections, and thread/run events. Every string field is
/// `None` until a wire payload actually names it; patches preserve
/// fields they do not name. `waiting` marks a pending user-facing
/// runtime request (approval or user input); `settled` mirrors the
/// server settlement state.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadMeta {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub waiting: bool,
    pub settled: bool,
}

/// One thread row in the shell. `updated_at` is ISO UTC text.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Thread {
    pub id: String,
    pub project_id: String,
    pub title: String,
    pub updated_at: String,
    pub working: bool,
    pub meta: ThreadMeta,
}

#[derive(Clone)]
pub enum Command {
    Discover,
    ConnectLocal(String),
    ConnectRemote { url: String, code: String },
    Resume,
    Select(String),
    NewThread(String),
    Send { thread_id: String, text: String },
    Cancel(String),
    Older(String),
    Retry,
    Disconnect,
    ForceReconnect,
}

#[derive(Clone)]
pub enum Event {
    Discovered(Option<String>),
    Saved(Option<String>),
    Connecting,
    Connected {
        origin: String,
        environment_id: String,
        server_version: String,
    },
    Reconnecting,
    Disconnected,
    Error(String),
    Shell {
        projects: Vec<Project>,
        threads: Vec<Thread>,
    },
    Created(String),
    History {
        thread_id: String,
        messages: Vec<Message>,
        has_more: bool,
    },
    Update {
        thread_id: String,
        message: Message,
    },
    Working {
        thread_id: String,
        active: bool,
    },
    Metadata {
        thread_id: String,
        meta: ThreadMeta,
    },
    ThreadError {
        thread_id: String,
        reason: String,
    },
    Sent(String),
    Rejected {
        thread_id: String,
        text: String,
        reason: String,
    },
}

/// Variant-only Debug: pairing codes, raw URLs, and message text in
/// the fields must never reach logs through `{:?}` formatting.
impl std::fmt::Debug for Command {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Command::Discover => "Discover",
            Command::ConnectLocal(_) => "ConnectLocal",
            Command::ConnectRemote { .. } => "ConnectRemote",
            Command::Resume => "Resume",
            Command::Select(_) => "Select",
            Command::NewThread(_) => "NewThread",
            Command::Send { .. } => "Send",
            Command::Cancel(_) => "Cancel",
            Command::Older(_) => "Older",
            Command::Retry => "Retry",
            Command::Disconnect => "Disconnect",
            Command::ForceReconnect => "ForceReconnect",
        })
    }
}

/// Variant-only Debug: message text and error strings in the fields
/// must never reach logs through `{:?}` formatting.
impl std::fmt::Debug for Event {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Event::Discovered(_) => "Discovered",
            Event::Saved(_) => "Saved",
            Event::Connecting => "Connecting",
            Event::Connected { .. } => "Connected",
            Event::Reconnecting => "Reconnecting",
            Event::Disconnected => "Disconnected",
            Event::Error(_) => "Error",
            Event::Shell { .. } => "Shell",
            Event::Created(_) => "Created",
            Event::History { .. } => "History",
            Event::Update { .. } => "Update",
            Event::Working { .. } => "Working",
            Event::Metadata { .. } => "Metadata",
            Event::ThreadError { .. } => "ThreadError",
            Event::Sent(_) => "Sent",
            Event::Rejected { .. } => "Rejected",
        })
    }
}

const MAX_QUEUED_EVENTS: usize = 1024;
const INITIAL_BACKOFF: Duration = Duration::from_millis(500);
const MAX_BACKOFF: Duration = Duration::from_secs(5);
/// Total dispatches of one frozen payload (first try plus replays).
/// A generic `Rpc`/`Defect`/`Protocol` failure can follow a server
/// commit, so replays resend the identical payload (the server dedups
/// by `commandId`); after this many attempts the send is reported
/// uncertain instead of being offered as a fresh retry.
const MAX_ATTEMPTS: u32 = 3;
const UNCERTAIN_SEND: &str = "Delivery uncertain. Check this thread before sending again.";
const UNCERTAIN_CANCEL: &str =
    "Stop request delivery uncertain. Check this thread before sending again.";
/// Bounded wait for a thread subscription's first response. On expiry
/// the selected thread surfaces a `ThreadError` once (retry is a fresh
/// `Select` of the same id) instead of loading forever.
const THREAD_LOAD_TIMEOUT: Duration = Duration::from_secs(15);
const THREAD_LOAD_TIMEOUT_REASON: &str = "thread did not load in time; try again";

/// Handle to the actor. Send commands in, drain events out. Dropping
/// the handle stops the actor and closes the socket only; saved
/// credentials are forgotten solely on [`Command::Disconnect`].
pub struct Session {
    tx: mpsc::UnboundedSender<Command>,
    events: Arc<Mutex<VecDeque<Event>>>,
    _runtime: tokio::runtime::Runtime,
}

impl Session {
    pub fn new(home: PathBuf) -> Self {
        let events: Arc<Mutex<VecDeque<Event>>> = Arc::new(Mutex::new(VecDeque::new()));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime for session actor");
        let (tx, cmd_rx) = mpsc::unbounded_channel::<Command>();
        let (dispatch_tx, dispatch_rx) = mpsc::unbounded_channel::<DispatchOutcome>();
        let queue = events.clone();
        runtime.spawn(async move {
            let actor = Actor {
                home,
                cmd_rx,
                events: queue,
                dispatch_tx,
                dispatch_rx,
                client: None,
                endpoint: None,
                shell_sub: None,
                thread_sub: None,
                thread_sub_id: String::new(),
                state: decode::State::default(),
                selected: None,
                shell_threads: Vec::new(),
                thread_load_due: None,
                thread_load_id: None,
                awaiting_first: false,
                want_connected: false,
                down: false,
                reconnect_due: None,
                backoff: INITIAL_BACKOFF,
                queue: VecDeque::new(),
                inflight: Vec::new(),
                next_seq: 0,
            };
            actor.run().await;
        });
        Self {
            tx,
            events,
            _runtime: runtime,
        }
    }

    pub fn send(&self, command: Command) {
        let _ = self.tx.send(command);
    }

    pub fn drain(&self) -> Vec<Event> {
        let mut queue = self
            .events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        queue.drain(..).collect()
    }
}

/// Map a client error to a safe UI description. Raw server bodies and
/// transport details never appear (mirrors the poc transport strings).
fn safe_error(error: &kcode_rpc::Error) -> String {
    use kcode_rpc::Error;
    match error {
        Error::InvalidOrigin(_) => "server address is not valid".to_string(),
        Error::EnvironmentMismatch { .. } => {
            "server identity does not match the saved server".to_string()
        }
        Error::IncompatibleProtocol { .. } => {
            "server protocol is not supported by this app".to_string()
        }
        Error::Unauthorized { .. } => "server rejected the credentials".to_string(),
        Error::Forbidden { .. } => "server forbade the request".to_string(),
        Error::UpgradeRequired { .. } => "server protocol is out of date".to_string(),
        Error::Http { status, .. } => format!("server returned HTTP {status}"),
        Error::UnsupportedTokenType(_) => "server issued an unsupported credential".to_string(),
        Error::Protocol(_) => "server sent an invalid response".to_string(),
        Error::Transport(_) => "could not reach the server".to_string(),
        Error::Disconnected => "connection closed".to_string(),
        Error::SubscriptionEnded => "stream ended".to_string(),
        Error::Rpc { .. } => "server reported an error".to_string(),
        Error::Defect { .. } => "server reported an internal error".to_string(),
    }
}

/// Transport-class failures are ambiguous: the server may or may not
/// have applied the command, so the identical payload replays after
/// reconnect and the server dedups by command/message id.
fn ambiguous(error: &kcode_rpc::Error) -> bool {
    matches!(
        error,
        kcode_rpc::Error::Disconnected
            | kcode_rpc::Error::Transport(_)
            | kcode_rpc::Error::SubscriptionEnded
    )
}

/// Session-terminal failures: retrying the same credentials or
/// environment can never succeed (revoked authorization, HTTP
/// 401/403/426, environment mismatch, unsupported protocol). The
/// actor closes the client and waits for an explicit re-pair instead
/// of reconnecting forever or issuing commands in the wrong
/// environment.
fn terminal(error: &kcode_rpc::Error) -> bool {
    use kcode_rpc::Error;
    matches!(
        error,
        Error::Unauthorized { .. }
            | Error::Forbidden { .. }
            | Error::UpgradeRequired { .. }
            | Error::EnvironmentMismatch { .. }
            | Error::IncompatibleProtocol { .. }
    ) || matches!(error.status(), Some(401 | 403 | 426))
}

/// Safe re-pair wording for a terminal failure. Never echoes raw
/// server bodies (built from [`safe_error`] only).
fn repair_message(error: &kcode_rpc::Error) -> String {
    match error {
        kcode_rpc::Error::IncompatibleProtocol { .. }
        | kcode_rpc::Error::UpgradeRequired { .. } => safe_error(error),
        _ => format!("{}; pair again to reconnect", safe_error(error)),
    }
}

/// What a dispatch failure means for its frozen payload.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FailureAction {
    /// The server refused before commit: the text was never sent, so
    /// a Send may be restored for a fresh retry.
    Definite,
    /// Keep the identical payload and dispatch it again.
    RetryPending,
    /// Attempts exhausted: report uncertain delivery, never a
    /// definite refusal.
    Exhausted,
    /// The session itself is dead; close it and ask for a re-pair.
    Terminal,
}

/// Classify one dispatch failure. Terminal wins over refusal (an
/// expired session must never surface as a retryable rejection), and
/// only `commands::definitely_refused` counts as definite: a generic
/// `Rpc`/`Defect`/`Protocol` error can follow a commit, so it stays
/// ambiguous and replays identically until attempts run out.
fn failure_action(error: &kcode_rpc::Error, attempts: u32) -> FailureAction {
    if terminal(error) {
        return FailureAction::Terminal;
    }
    if commands::definitely_refused(error) {
        return FailureAction::Definite;
    }
    if attempts >= MAX_ATTEMPTS {
        return FailureAction::Exhausted;
    }
    FailureAction::RetryPending
}

fn is_dev_replay(model: &Value) -> bool {
    ["instanceId", "providerId"]
        .iter()
        .any(|key| model.get(*key).and_then(Value::as_str) == Some("devReplay"))
}

fn replay_opt_in() -> bool {
    std::env::var("SPIKE_POC_REPLAY").ok().as_deref() == Some("1")
}

#[derive(Clone)]
enum PendingKind {
    Send {
        thread_id: String,
        text: String,
    },
    Create {
        thread_id: String,
    },
    /// A stop request with its run id frozen at command time. It
    /// rides its own dispatch lane so it can go out while a send to
    /// the same thread is stalled. The ids are the frozen identity
    /// record; the wire form rides in `Pending::payload`.
    #[allow(dead_code)]
    Cancel {
        thread_id: String,
        run_id: String,
    },
}

#[derive(Clone)]
struct Pending {
    kind: PendingKind,
    /// Frozen at build time; replays resend it verbatim (ids are
    /// never regenerated on reconnect).
    payload: Value,
    /// Dispatches already launched for this payload.
    attempts: u32,
}

fn is_cancel(kind: &PendingKind) -> bool {
    matches!(kind, PendingKind::Cancel { .. })
}

/// The visible message when an attempted dispatch's outcome is
/// unknowable. Sends/creates share one wording; cancels name the
/// stop request instead of telling the user not to send again.
fn uncertain_message(kind: &PendingKind) -> &'static str {
    match kind {
        PendingKind::Cancel { .. } => UNCERTAIN_CANCEL,
        PendingKind::Send { .. } | PendingKind::Create { .. } => UNCERTAIN_SEND,
    }
}

/// Take the first queued item matching `lane` (FIFO within a lane).
fn take_first(queue: &mut VecDeque<Pending>, lane: fn(&PendingKind) -> bool) -> Option<Pending> {
    let pos = queue.iter().position(|p| lane(&p.kind))?;
    queue.remove(pos)
}

/// Which queued high-frequency event a newer event supersedes.
/// Control events (`Connected`, `Created`, `Rejected`, …) return
/// `None` and are never coalesced away.
#[derive(PartialEq, Eq)]
enum CoalesceKey {
    Shell,
    History(String),
    Working(String),
    Metadata(String),
    Update(String, String),
}

fn coalesce_key(event: &Event) -> Option<CoalesceKey> {
    match event {
        Event::Shell { .. } => Some(CoalesceKey::Shell),
        Event::History { thread_id, .. } => Some(CoalesceKey::History(thread_id.clone())),
        Event::Working { thread_id, .. } => Some(CoalesceKey::Working(thread_id.clone())),
        Event::Metadata { thread_id, .. } => Some(CoalesceKey::Metadata(thread_id.clone())),
        Event::Update { thread_id, message } => {
            Some(CoalesceKey::Update(thread_id.clone(), message.id.clone()))
        }
        _ => None,
    }
}

/// Append one event without ever discarding a control event to make
/// room. Below the cap everything appends verbatim. At the cap, a
/// superseded high-frequency event (same coalesce key) is replaced
/// in place; otherwise the oldest coalescible event makes room. A
/// control event is preserved even past the cap, and a coalescible
/// event arriving at an all-control queue is dropped instead.
fn push_event(queue: &mut VecDeque<Event>, event: Event) {
    if queue.len() < MAX_QUEUED_EVENTS {
        queue.push_back(event);
        return;
    }
    let key = coalesce_key(&event);
    if let Some(key) = &key {
        if let Some(slot) = queue
            .iter()
            .position(|queued| coalesce_key(queued).as_ref() == Some(key))
        {
            queue[slot] = event;
            return;
        }
    }
    if let Some(pos) = queue
        .iter()
        .position(|queued| coalesce_key(queued).is_some())
    {
        queue.remove(pos);
        queue.push_back(event);
        return;
    }
    if key.is_none() {
        queue.push_back(event);
    }
}

/// Whether decoded thread events settle the initial load for
/// `thread_id`: only a matching `History` (a decoded snapshot for
/// this thread) or a matching `ThreadError` (missing projection)
/// count. Junk values, `synchronized` markers, owner-mismatched
/// snapshots (which decode to no events), and updates for other
/// threads never disarm the deadline.
fn load_settled(events: &[Event], thread_id: &str) -> bool {
    events.iter().any(|event| match event {
        Event::History { thread_id: id, .. } | Event::ThreadError { thread_id: id, .. } => {
            id == thread_id
        }
        _ => false,
    })
}

/// True when the selected thread is absent from an authoritative
/// shell list (archived or deleted): its subscription is stale.
fn selection_is_stale(selected: Option<&str>, shell_threads: &[Thread]) -> bool {
    selected.is_some_and(|id| !shell_threads.iter().any(|t| t.id == id))
}

struct InFlight {
    seq: u64,
    pending: Pending,
}

struct DispatchOutcome {
    seq: u64,
    result: Result<(), kcode_rpc::Error>,
}

async fn next_value(sub: &mut Option<kcode_rpc::Subscription>) -> kcode_rpc::Result<Value> {
    match sub {
        Some(s) => s.next().await,
        None => std::future::pending().await,
    }
}

async fn wait_until(due: Option<tokio::time::Instant>) {
    match due {
        Some(instant) => tokio::time::sleep_until(instant).await,
        None => std::future::pending().await,
    }
}

struct Actor {
    home: PathBuf,
    cmd_rx: mpsc::UnboundedReceiver<Command>,
    events: Arc<Mutex<VecDeque<Event>>>,
    dispatch_tx: mpsc::UnboundedSender<DispatchOutcome>,
    dispatch_rx: mpsc::UnboundedReceiver<DispatchOutcome>,
    client: Option<kcode_rpc::Client>,
    endpoint: Option<Endpoint>,
    shell_sub: Option<kcode_rpc::Subscription>,
    thread_sub: Option<kcode_rpc::Subscription>,
    thread_sub_id: String,
    state: decode::State,
    selected: Option<String>,
    shell_threads: Vec<Thread>,
    /// First-response deadline for the current thread subscription.
    thread_load_due: Option<tokio::time::Instant>,
    /// Thread the deadline belongs to; a stale deadline (superseded
    /// subscription or selection) never fires for another thread.
    thread_load_id: Option<String>,
    /// True from subscribe success until the first stream value, the
    /// load timeout, or a stream error settles the wait.
    awaiting_first: bool,
    want_connected: bool,
    down: bool,
    reconnect_due: Option<tokio::time::Instant>,
    backoff: Duration,
    queue: VecDeque<Pending>,
    inflight: Vec<InFlight>,
    next_seq: u64,
}

impl Actor {
    fn emit(&self, event: Event) {
        let mut queue = self
            .events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        push_event(&mut queue, event);
    }

    fn emit_many(&mut self, events: Vec<Event>) {
        for event in events {
            if let Event::Shell { threads, .. } = &event {
                self.shell_threads = threads.clone();
            }
            self.emit(event);
        }
    }

    fn connected(&self) -> bool {
        self.client.is_some() && !self.down
    }

    fn schedule_retry(&mut self) {
        self.reconnect_due = Some(tokio::time::Instant::now() + self.backoff);
        self.backoff = (self.backoff * 2).min(MAX_BACKOFF);
    }

    fn reset_backoff(&mut self) {
        self.backoff = INITIAL_BACKOFF;
        self.reconnect_due = None;
    }

    /// Arm the bounded first-response wait for a fresh thread
    /// subscription. Cleared by the first stream value, a stream error,
    /// or the timeout itself firing (exactly once).
    fn begin_thread_load(&mut self, thread_id: &str) {
        self.thread_load_id = Some(thread_id.to_string());
        self.awaiting_first = true;
        self.thread_load_due = Some(tokio::time::Instant::now() + THREAD_LOAD_TIMEOUT);
    }

    /// Disarm the first-response wait (subscription gone or settled).
    fn clear_thread_load(&mut self) {
        self.thread_load_due = None;
        self.thread_load_id = None;
        self.awaiting_first = false;
    }

    /// Record the settling first response and disarm the load
    /// timeout. Only called from the run loop when the decoded
    /// events settle the load (see `load_settled`).
    fn note_thread_response(&mut self) {
        if self.awaiting_first {
            let thread_id = self.thread_load_id.clone().unwrap_or_default();
            crate::diagnostics::record("response", Some(&thread_id));
            self.clear_thread_load();
        }
    }

    /// The load deadline is live only while it still names the
    /// subscribed, selected thread.
    fn thread_load_live(&self) -> bool {
        self.awaiting_first
            && self.thread_load_id.as_deref() == Some(self.thread_sub_id.as_str())
            && self.thread_load_id.as_deref() == self.selected.as_deref()
    }

    /// Initial load stalled: surface one scoped `ThreadError` and stop
    /// waiting. The subscription stays in place (a late snapshot still
    /// decodes normally); retrying means `Select` of the same id.
    fn on_thread_load_timeout(&mut self) {
        let due = self
            .thread_load_due
            .is_some_and(|due| due <= tokio::time::Instant::now());
        if !due || !self.thread_load_live() {
            if due {
                self.clear_thread_load();
            }
            return;
        }
        let thread_id = self.thread_load_id.clone().unwrap_or_default();
        crate::diagnostics::record("fetch-timeout", Some(&thread_id));
        self.clear_thread_load();
        self.emit(Event::ThreadError {
            thread_id,
            reason: THREAD_LOAD_TIMEOUT_REASON.to_string(),
        });
    }

    /// Earliest pending timer (reconnect backoff or thread-load wait).
    fn next_timer_due(&self) -> Option<tokio::time::Instant> {
        match (self.reconnect_due, self.thread_load_due) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (a, b) => a.or(b),
        }
    }

    /// Socket loss while connected: drop the dead subscriptions, tell
    /// the UI once, and let the timer drive reconnect attempts.
    fn mark_outage(&mut self) {
        self.shell_sub = None;
        self.thread_sub = None;
        self.clear_thread_load();
        if !self.down {
            self.down = true;
            if self.want_connected {
                self.emit(Event::Reconnecting);
                self.schedule_retry();
            }
        }
    }

    async fn on_stream_error(&mut self, error: kcode_rpc::Error) {
        if terminal(&error) {
            self.terminal_shutdown(&error).await;
        } else if self.want_connected {
            self.mark_outage();
        } else {
            self.shell_sub = None;
            self.thread_sub = None;
            self.clear_thread_load();
        }
    }

    /// Thread-stream failure, scoped to the subscribed thread.
    /// Terminal failures keep the exact terminal shutdown (never a
    /// scoped substitute); transport-class failures keep the reconnect
    /// path. An RPC refusal, by contrast, will never succeed by
    /// resubscribing on a reconnect timer, so it surfaces once as a
    /// `ThreadError` for that thread and waits for an explicit
    /// `Select` retry — the shell and session stay connected.
    async fn on_thread_stream_error(&mut self, error: kcode_rpc::Error) {
        let thread_id = self.thread_sub_id.clone();
        self.clear_thread_load();
        if terminal(&error) {
            self.terminal_shutdown(&error).await;
        } else if ambiguous(&error) {
            self.thread_sub = None;
            if self.want_connected {
                self.mark_outage();
            }
        } else {
            self.thread_sub = None;
            if !thread_id.is_empty() {
                crate::diagnostics::record("fetch-error", Some(&thread_id));
                self.emit(Event::ThreadError {
                    thread_id,
                    reason: safe_error(&error),
                });
            }
        }
    }

    /// Hard refusal (revoked credentials, environment mismatch,
    /// unsupported protocol): fail every pending item honestly
    /// (attempted sends stay uncertain, never retryable), close the
    /// client, and clear all selected/shell state so nothing stale
    /// or cross-environment survives. `Disconnected` precedes the
    /// re-pair `Error` so the UI lands on the connect screen with
    /// the message visible. No reconnect is scheduled.
    async fn terminal_shutdown(&mut self, error: &kcode_rpc::Error) {
        self.want_connected = false;
        self.down = false;
        self.reconnect_due = None;
        self.terminate_all_pending(&safe_error(error));
        self.shell_sub = None;
        self.thread_sub = None;
        self.clear_thread_load();
        if let Some(client) = self.client.take() {
            let _ = client.close().await;
        }
        self.endpoint = None;
        self.selected = None;
        self.shell_threads.clear();
        self.thread_sub_id.clear();
        self.state = decode::State::default();
        self.emit(Event::Disconnected);
        self.emit(Event::Error(repair_message(error)));
    }

    /// After an authoritative shell list arrives, a selected thread
    /// that is no longer in it was archived or deleted: interrupt
    /// its stale subscription and clear the selection so reconnect
    /// never resubscribes it.
    async fn clear_selection_if_stale(&mut self, saw_shell: bool) {
        if !saw_shell || !selection_is_stale(self.selected.as_deref(), &self.shell_threads) {
            return;
        }
        self.selected = None;
        self.thread_sub_id.clear();
        self.clear_thread_load();
        if let Some(mut sub) = self.thread_sub.take() {
            let _ = sub.interrupt().await;
        }
    }

    /// Spawn one dispatch of a frozen payload. The pending copy
    /// stays in `inflight` until the outcome lands, so ambiguous
    /// loss keeps the identical payload for replay. The dispatch
    /// itself is time-bounded inside `commands::dispatch`, so a
    /// stalled send resolves as a transport failure instead of
    /// hanging the lane forever.
    fn launch_one(&mut self, mut pending: Pending) {
        let Some(client) = self.client.clone() else {
            self.queue.push_front(pending);
            return;
        };
        pending.attempts = pending.attempts.saturating_add(1);
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        let payload = pending.payload.clone();
        self.inflight.push(InFlight { seq, pending });
        let tx = self.dispatch_tx.clone();
        tokio::spawn(async move {
            let result = commands::dispatch(&client, &payload).await;
            let _ = tx.send(DispatchOutcome { seq, result });
        });
    }

    /// Start queued work without blocking the actor. Sends/creates
    /// are single-flight FIFO: only the head non-cancel item runs,
    /// so per-thread order never depends on task scheduling. Cancels
    /// have their own single-flight lane and launch even while a
    /// send is stalled. An item whose attempts are spent is reported
    /// uncertain instead of being dispatched again.
    fn try_launch(&mut self) {
        if !self.connected() {
            return;
        }
        let cancel_busy = self
            .inflight
            .iter()
            .any(|item| is_cancel(&item.pending.kind));
        if !cancel_busy {
            if let Some(pending) = take_first(&mut self.queue, is_cancel) {
                if pending.attempts >= MAX_ATTEMPTS {
                    self.emit(Event::Error(uncertain_message(&pending.kind).to_string()));
                } else {
                    self.launch_one(pending);
                }
            }
        }
        loop {
            let send_busy = self
                .inflight
                .iter()
                .any(|item| !is_cancel(&item.pending.kind));
            if send_busy {
                return;
            }
            let Some(pending) = take_first(&mut self.queue, |kind| !is_cancel(kind)) else {
                return;
            };
            if pending.attempts >= MAX_ATTEMPTS {
                self.emit(Event::Error(uncertain_message(&pending.kind).to_string()));
                continue;
            }
            self.launch_one(pending);
            return;
        }
    }

    async fn handle_outcome(&mut self, outcome: DispatchOutcome) {
        let Some(pos) = self.inflight.iter().position(|i| i.seq == outcome.seq) else {
            return; // stale: already queued, terminated, or superseded
        };
        let item = self.inflight.remove(pos);
        match outcome.result {
            Ok(()) => {
                match &item.pending.kind {
                    PendingKind::Send { thread_id, .. } => {
                        self.emit(Event::Sent(thread_id.clone()))
                    }
                    PendingKind::Create { thread_id } => {
                        self.emit(Event::Created(thread_id.clone()))
                    }
                    PendingKind::Cancel { .. } => {}
                }
                self.try_launch();
            }
            Err(error) => match failure_action(&error, item.pending.attempts) {
                FailureAction::Terminal => {
                    // Put the item back so termination reports it as
                    // attempted (uncertain), never as a rejection.
                    let seq = item.seq;
                    self.inflight.push(InFlight {
                        seq,
                        pending: item.pending,
                    });
                    self.terminal_shutdown(&error).await;
                }
                FailureAction::Definite => {
                    let reason = safe_error(&error);
                    match &item.pending.kind {
                        PendingKind::Send { thread_id, text } => self.emit(Event::Rejected {
                            thread_id: thread_id.clone(),
                            text: text.clone(),
                            reason,
                        }),
                        PendingKind::Create { .. } => {
                            self.emit(Event::Error(format!("thread creation failed: {reason}")))
                        }
                        PendingKind::Cancel { .. } => self.emit(Event::Error(reason)),
                    }
                    self.try_launch();
                }
                FailureAction::Exhausted => {
                    self.emit(Event::Error(
                        uncertain_message(&item.pending.kind).to_string(),
                    ));
                    self.try_launch();
                }
                FailureAction::RetryPending => {
                    // Identical frozen payload, back at the head so
                    // nothing queued behind it can overtake it.
                    let pending = item.pending;
                    self.queue.push_front(pending);
                    if ambiguous(&error) && self.want_connected && !self.down {
                        self.mark_outage();
                    }
                    self.try_launch();
                }
            },
        }
    }

    /// End every queued and in-flight item without ever offering an
    /// attempted send as a fresh retry: items that were dispatched
    /// at least once may already be committed server-side, so they
    /// surface as uncertain delivery; only never-dispatched sends
    /// (provably unsent) return their text via `Rejected`. Used on
    /// disconnect, environment change, and terminal refusal, where
    /// nothing may bleed across.
    fn terminate_all_pending(&mut self, reason: &str) {
        let mut pending: Vec<Pending> = Vec::new();
        pending.extend(self.queue.drain(..));
        for item in self.inflight.drain(..) {
            pending.push(item.pending);
        }
        for item in pending {
            self.terminate_pending(item, reason);
        }
    }

    fn terminate_pending(&self, item: Pending, reason: &str) {
        if item.attempts > 0 {
            self.emit(Event::Error(uncertain_message(&item.kind).to_string()));
            return;
        }
        match item.kind {
            PendingKind::Send { thread_id, text } => self.emit(Event::Rejected {
                thread_id,
                text,
                reason: reason.to_string(),
            }),
            PendingKind::Create { .. } => {
                self.emit(Event::Error(format!("thread creation failed: {reason}")))
            }
            PendingKind::Cancel { .. } => self.emit(Event::Error(reason.to_string())),
        }
    }

    async fn subscribe_shell(&mut self) -> Result<(), kcode_rpc::Error> {
        let client = self.client.clone().ok_or(kcode_rpc::Error::Disconnected)?;
        let sub = client.subscribe(TAG_SUBSCRIBE_SHELL, json!({})).await?;
        self.shell_sub = Some(sub);
        Ok(())
    }

    async fn subscribe_thread(&mut self, thread_id: &str) -> Result<(), kcode_rpc::Error> {
        let client = self.client.clone().ok_or(kcode_rpc::Error::Disconnected)?;
        crate::diagnostics::record("subscribe", Some(thread_id));
        let sub = match client
            .subscribe(
                TAG_SUBSCRIBE_THREAD,
                json!({ "threadId": thread_id, "acceptBoundedSnapshot": true }),
            )
            .await
        {
            Ok(sub) => sub,
            Err(error) => {
                crate::diagnostics::record("subscribe-error", Some(thread_id));
                return Err(error);
            }
        };
        crate::diagnostics::record("subscribed", Some(thread_id));
        self.thread_sub_id = thread_id.to_string();
        self.thread_sub = Some(sub);
        self.begin_thread_load(thread_id);
        Ok(())
    }

    async fn drop_subscriptions(&mut self) {
        self.shell_sub = None;
        self.clear_thread_load();
        if let Some(mut sub) = self.thread_sub.take() {
            let _ = sub.interrupt().await;
        }
    }

    async fn close_client(&mut self) {
        self.drop_subscriptions().await;
        if let Some(client) = self.client.take() {
            let _ = client.close().await;
        }
    }

    fn connected_event(&self) -> Event {
        let endpoint = self.endpoint.as_ref();
        Event::Connected {
            origin: endpoint.map_or_else(String::new, |e| e.origin.clone()),
            environment_id: endpoint.map_or_else(String::new, |e| e.environment_id.clone()),
            server_version: endpoint.map_or_else(String::new, |e| e.server_version.clone()),
        }
    }

    /// Adopt a freshly paired/resumed client as a new environment
    /// session: pending work is terminated (attempted sends stay
    /// uncertain and never cross into the new environment), decode
    /// caches reset, and only the shell resubscribes (selection
    /// starts empty).
    async fn adopt_fresh(&mut self, client: kcode_rpc::Client, endpoint: Endpoint) {
        self.terminate_all_pending("connection changed");
        self.close_client().await;
        self.state = decode::State::default();
        self.selected = None;
        self.shell_threads.clear();
        self.thread_sub_id.clear();
        self.endpoint = Some(endpoint);
        self.client = Some(client);
        self.want_connected = true;
        self.down = false;
        self.reset_backoff();
        if let Err(error) = self.subscribe_shell().await {
            if terminal(&error) {
                self.terminal_shutdown(&error).await;
                return;
            }
            let reason = safe_error(&error);
            if ambiguous(&error) {
                self.down = true;
                self.schedule_retry();
            }
            self.emit(Event::Error(reason));
        }
        self.emit(self.connected_event());
    }

    /// After a socket reconnect on the same session: resubscribe the
    /// shell and the selected thread (fresh snapshots re-deliver),
    /// announce Connected again, then replay queued sends identically.
    async fn resubscribe_after_reconnect(&mut self) -> bool {
        self.shell_sub = None;
        self.thread_sub = None;
        self.clear_thread_load();
        // Refresh endpoint facts from the live descriptor (a local
        // restart on a new port keeps host class and environment).
        if let Some(client) = &self.client {
            let local = self.endpoint.as_ref().is_some_and(|e| e.local);
            self.endpoint = Some(Endpoint {
                origin: client.origin().to_string(),
                environment_id: client.descriptor().environment_id.clone(),
                server_version: client
                    .descriptor()
                    .server_version
                    .clone()
                    .unwrap_or_default(),
                local,
            });
        }
        if let Err(error) = self.subscribe_shell().await {
            if terminal(&error) {
                self.terminal_shutdown(&error).await;
            }
            return false;
        }
        // A refused thread resubscribe is held until after the
        // `Connected` announcement: the UI drops same-batch events
        // preceding its epoch boundary, so the scoped error must
        // land after `Connected` to stay visible.
        let mut thread_error: Option<Event> = None;
        if let Some(thread_id) = self.selected.clone() {
            match self.subscribe_thread(&thread_id).await {
                Ok(()) => {}
                Err(error) if terminal(&error) => {
                    self.terminal_shutdown(&error).await;
                    return false;
                }
                Err(error) if ambiguous(&error) => return false,
                Err(error) => {
                    thread_error = Some(Event::ThreadError {
                        thread_id: thread_id.clone(),
                        reason: safe_error(&error),
                    });
                }
            }
        }
        self.down = false;
        self.reset_backoff();
        self.emit(self.connected_event());
        self.try_launch();
        if let Some(event) = thread_error {
            self.emit(event);
        }
        true
    }

    /// One reconnect attempt on the existing session. Local servers
    /// are rediscovered first so a port change after restart is
    /// followed, but only within the same environment; any other
    /// environment is a hard refusal without touching its socket.
    /// Local discovery that is unavailable/stale fails closed: the
    /// saved port is never tried as a fallback, and the reconnect
    /// timer retries discovery for a transient outage. Remote
    /// endpoints reconnect directly on their explicit origin.
    async fn attempt_reconnect(&mut self) -> bool {
        if !self.want_connected {
            return false;
        }
        let Some(old_client) = self.client.clone() else {
            return false;
        };
        let Some(old_endpoint) = self.endpoint.clone() else {
            return false;
        };
        if old_endpoint.local {
            match poc::discover(&self.home).await {
                Ok(found) if found.environment_id == old_endpoint.environment_id => {
                    if found.origin != old_endpoint.origin {
                        let token = old_client.token().to_string();
                        return match poc::resume(&found, &token).await {
                            Ok(client) => {
                                self.client = Some(client);
                                self.endpoint = Some(found.clone());
                                let _ = poc::save(
                                    &self.home,
                                    &Saved {
                                        endpoint: found,
                                        token,
                                    },
                                );
                                self.resubscribe_after_reconnect().await
                            }
                            Err(_) => false,
                        };
                    }
                }
                Ok(found) => {
                    let error = kcode_rpc::Error::EnvironmentMismatch {
                        expected: old_endpoint.environment_id.clone(),
                        found: found.environment_id.clone(),
                    };
                    self.terminal_shutdown(&error).await;
                    return false;
                }
                // Fail closed: no fallback to the previous port.
                // The reconnect timer retries discovery.
                Err(_) => return false,
            }
        }
        match old_client.reconnect().await {
            Ok(()) => self.resubscribe_after_reconnect().await,
            Err(error) => {
                if terminal(&error) {
                    self.terminal_shutdown(&error).await;
                }
                false
            }
        }
    }

    async fn reconnect_now(&mut self) {
        if !self.want_connected {
            self.reconnect_due = None;
            return;
        }
        if !self.attempt_reconnect().await && self.want_connected {
            self.schedule_retry();
        }
    }

    async fn do_connect_local(&mut self, code: String) {
        self.emit(Event::Connecting);
        let endpoint = match poc::discover(&self.home).await {
            Ok(endpoint) => endpoint,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        self.connect_with(endpoint, &code).await;
    }

    async fn do_connect_remote(&mut self, url: String, code: String) {
        self.emit(Event::Connecting);
        let endpoint = match poc::remote(&url).await {
            Ok(endpoint) => endpoint,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        self.connect_with(endpoint, &code).await;
    }

    async fn connect_with(&mut self, endpoint: Endpoint, code: &str) {
        let client = match poc::pair(&endpoint, code).await {
            Ok(client) => client,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        let save_result = poc::save(
            &self.home,
            &Saved {
                endpoint: endpoint.clone(),
                token: client.token().to_string(),
            },
        );
        self.adopt_fresh(client, endpoint).await;
        if let Err(reason) = save_result {
            self.emit(Event::Error(reason));
        }
    }

    async fn do_resume(&mut self) {
        let saved = match poc::load(&self.home) {
            Ok(Some(saved)) => saved,
            Ok(None) => {
                self.emit(Event::Error("no saved session".to_string()));
                return;
            }
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        self.emit(Event::Connecting);
        // A local server may have restarted on a new port; rediscover
        // and follow it only within the saved environment. Local
        // discovery failing closed (runtime file missing/stale/dead)
        // never falls back to the saved port: the selection is
        // cleared, `Disconnected` precedes the `Error`, and a manual
        // Retry re-runs discovery (established-session outages
        // instead retry discovery on the reconnect timer).
        // A different environment under discovery is a hard refusal.
        // Remote endpoints resume on their explicit origin directly.
        let mut endpoint = saved.endpoint.clone();
        if endpoint.local {
            match poc::discover(&self.home).await {
                Ok(found) if found.environment_id == endpoint.environment_id => {
                    endpoint = found;
                }
                Ok(found) => {
                    let error = kcode_rpc::Error::EnvironmentMismatch {
                        expected: endpoint.environment_id.clone(),
                        found: found.environment_id.clone(),
                    };
                    self.terminal_shutdown(&error).await;
                    return;
                }
                Err(reason) => {
                    // Fresh Resume fails closed and waits for a
                    // manual Retry: no reconnect timer is left
                    // running (the UI may meanwhile pick Demo).
                    // Timed retry is reserved for outages of an
                    // already-established session, which keeps its
                    // client and backoff state in `attempt_reconnect`.
                    self.terminate_all_pending(&reason);
                    self.close_client().await;
                    self.state = decode::State::default();
                    self.selected = None;
                    self.shell_threads.clear();
                    self.thread_sub_id.clear();
                    self.endpoint = None;
                    self.want_connected = false;
                    self.down = false;
                    self.reconnect_due = None;
                    self.emit(Event::Disconnected);
                    self.emit(Event::Error(reason));
                    return;
                }
            }
        }
        let client = match poc::resume(&endpoint, &saved.token).await {
            Ok(client) => client,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        let save_result = if endpoint != saved.endpoint {
            poc::save(
                &self.home,
                &Saved {
                    endpoint: endpoint.clone(),
                    token: saved.token.clone(),
                },
            )
        } else {
            Ok(())
        };
        self.adopt_fresh(client, endpoint).await;
        if let Err(reason) = save_result {
            self.emit(Event::Error(reason));
        }
    }

    async fn handle(&mut self, command: Command) {
        match command {
            Command::Discover => {
                match poc::discover(&self.home).await {
                    Ok(endpoint) => self.emit(Event::Discovered(Some(endpoint.origin))),
                    Err(reason) => {
                        self.emit(Event::Discovered(None));
                        self.emit(Event::Error(reason));
                    }
                }
                match poc::load(&self.home) {
                    Ok(Some(saved)) => self.emit(Event::Saved(Some(saved.endpoint.origin))),
                    Ok(None) => self.emit(Event::Saved(None)),
                    Err(reason) => {
                        self.emit(Event::Saved(None));
                        self.emit(Event::Error(reason));
                    }
                }
            }
            Command::ConnectLocal(code) => self.do_connect_local(code).await,
            Command::ConnectRemote { url, code } => self.do_connect_remote(url, code).await,
            Command::Resume => self.do_resume().await,
            Command::Select(thread_id) => {
                // Retry after a ThreadError is exactly this command
                // with the same id: it re-interrupts any previous
                // subscription and subscribes again below (the
                // decode cache is kept for the same thread).
                crate::diagnostics::record("select", Some(&thread_id));
                if self.selected.as_deref() != Some(thread_id.as_str()) {
                    self.state.select(&thread_id);
                    self.selected = Some(thread_id.clone());
                }
                if self.client.is_none() {
                    if !self.want_connected {
                        self.emit(Event::ThreadError {
                            thread_id: thread_id.clone(),
                            reason: "not connected".to_string(),
                        });
                    }
                    return;
                }
                if self.down {
                    return; // subscribe on reconnect
                }
                self.clear_thread_load();
                if let Some(mut old) = self.thread_sub.take() {
                    let _ = old.interrupt().await;
                }
                self.thread_sub_id.clear();
                if let Err(error) = self.subscribe_thread(&thread_id).await {
                    if terminal(&error) {
                        self.terminal_shutdown(&error).await;
                    } else if ambiguous(&error) {
                        self.mark_outage();
                    } else {
                        // RPC refusal: scoped once, no reconnect loop.
                        // The selection stays so a later Select of
                        // this same id resubscribes.
                        self.emit(Event::ThreadError {
                            thread_id: thread_id.clone(),
                            reason: safe_error(&error),
                        });
                    }
                }
            }
            Command::NewThread(project_id) => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let mut model = self.state.model_for_project(&project_id);
                if model.is_none() {
                    for thread in self
                        .shell_threads
                        .iter()
                        .filter(|thread| thread.project_id == project_id)
                    {
                        if let Some(found) = self.state.model_for_thread(&thread.id) {
                            model = Some(found);
                            break;
                        }
                    }
                }
                let Some(model) = model else {
                    self.emit(Event::Error(
                        "no model available for this project".to_string(),
                    ));
                    return;
                };
                let replay = replay_opt_in() && is_dev_replay(&model);
                let (new_thread_id, payload) = commands::create(&project_id, model, replay);
                let pending = Pending {
                    kind: PendingKind::Create {
                        thread_id: new_thread_id,
                    },
                    payload,
                    attempts: 0,
                };
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Send { thread_id, text } => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Rejected {
                        thread_id,
                        text,
                        reason: "not connected".to_string(),
                    });
                    return;
                }
                let model = self
                    .state
                    .model_for_thread(&thread_id)
                    .unwrap_or(Value::Null);
                let payload = commands::send(&thread_id, &text, model);
                let pending = Pending {
                    kind: PendingKind::Send { thread_id, text },
                    payload,
                    attempts: 0,
                };
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Cancel(thread_id) => {
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let Some(run_id) = self.state.active_run(&thread_id) else {
                    self.emit(Event::Error("no active run to cancel".to_string()));
                    return;
                };
                // Freeze the run id into the payload and hand it to
                // the spawned dispatch lane: the actor never awaits
                // the interrupt inline, so commands and stream
                // events keep flowing even if the socket stalls.
                // Ambiguous failures replay this identical payload
                // under the same bounded retry policy as sends.
                let payload = commands::cancel(&thread_id, &run_id);
                let pending = Pending {
                    kind: PendingKind::Cancel { thread_id, run_id },
                    payload,
                    attempts: 0,
                };
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Older(thread_id) => {
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let client = self
                    .client
                    .clone()
                    .unwrap_or_else(|| unreachable!("connected() guarantees a client"));
                match self.state.older(&client, &thread_id).await {
                    Ok(event) => self.emit_many(vec![event]),
                    Err(reason) => self.emit(Event::Error(reason)),
                }
            }
            Command::Retry => {
                if self.connected() {
                    return;
                }
                if self.want_connected {
                    self.reconnect_due = None;
                    self.reconnect_now().await;
                } else {
                    self.do_resume().await;
                }
            }
            Command::Disconnect => {
                self.want_connected = false;
                self.down = false;
                self.reconnect_due = None;
                self.terminate_all_pending("disconnected");
                let forget_result = poc::forget(&self.home);
                self.close_client().await;
                self.endpoint = None;
                self.selected = None;
                self.state = decode::State::default();
                self.shell_threads.clear();
                self.thread_sub_id.clear();
                self.emit(Event::Disconnected);
                match forget_result {
                    Ok(()) => self.emit(Event::Saved(None)),
                    Err(reason) => self.emit(Event::Error(reason)),
                }
            }
            Command::ForceReconnect => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let was_down = self.down;
                // In-flight sends are ambiguous now: keep their exact
                // payloads for replay ahead of anything queued later.
                // Their spawned outcomes land stale and are ignored.
                if !self.inflight.is_empty() {
                    let mut moved: VecDeque<Pending> =
                        self.inflight.drain(..).map(|item| item.pending).collect();
                    moved.extend(self.queue.drain(..));
                    self.queue = moved;
                }
                if !was_down {
                    self.emit(Event::Reconnecting);
                }
                self.shell_sub = None;
                self.thread_sub = None;
                self.clear_thread_load();
                if let Some(client) = self.client.clone() {
                    let _ = client.force_disconnect().await;
                }
                self.down = true;
                self.reconnect_now().await;
            }
        }
    }

    async fn shutdown(&mut self) {
        // Drop path: close the socket only. Saved credentials stay.
        self.close_client().await;
    }

    async fn run(mut self) {
        loop {
            let due = self.next_timer_due();
            tokio::select! {
                biased;
                command = self.cmd_rx.recv() => {
                    let Some(command) = command else {
                        self.shutdown().await;
                        break;
                    };
                    self.handle(command).await;
                }
                outcome = self.dispatch_rx.recv() => {
                    if let Some(outcome) = outcome {
                        self.handle_outcome(outcome).await;
                    }
                }
                shell_value = next_value(&mut self.shell_sub) => {
                    match shell_value {
                        Ok(value) => {
                            let events = self.state.shell(&value);
                            let saw_shell = events
                                .iter()
                                .any(|e| matches!(e, Event::Shell { .. }));
                            self.emit_many(events);
                            self.clear_selection_if_stale(saw_shell).await;
                        }
                        Err(error) => self.on_stream_error(error).await,
                    }
                }
                thread_value = next_value(&mut self.thread_sub) => {
                    match thread_value {
                        Ok(value) => {
                            let thread_id = self.thread_sub_id.clone();
                            let events = self.state.thread(&thread_id, &value);
                            if load_settled(&events, &thread_id) {
                                self.note_thread_response();
                            }
                            self.emit_many(events);
                        }
                        Err(error) => self.on_thread_stream_error(error).await,
                    }
                }
                _ = wait_until(due) => {
                    let now = tokio::time::Instant::now();
                    if self.thread_load_due.is_some_and(|deadline| deadline <= now) {
                        self.on_thread_load_timeout();
                    }
                    if self.reconnect_due.is_some_and(|deadline| deadline <= now) {
                        self.reconnect_now().await;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn transport_errors_are_ambiguous_rpc_errors_are_definite() {
        assert!(ambiguous(&kcode_rpc::Error::Disconnected));
        assert!(ambiguous(&kcode_rpc::Error::Transport("x".into())));
        assert!(ambiguous(&kcode_rpc::Error::SubscriptionEnded));
        assert!(!ambiguous(&kcode_rpc::Error::Rpc {
            request_id: 1,
            causes: Vec::new(),
        }));
        assert!(!ambiguous(&kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "secret-body".into(),
        }));
    }

    #[test]
    fn safe_error_never_echoes_server_bodies() {
        let unauthorized = safe_error(&kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "marker-secret-body".into(),
        });
        assert!(!unauthorized.contains("marker-secret-body"));
        let rpc = safe_error(&kcode_rpc::Error::Rpc {
            request_id: 9,
            causes: vec![json!({"_tag": "Fail", "error": {"message": "raw detail"}})],
        });
        assert!(!rpc.contains("raw detail"));
    }

    #[test]
    fn replay_gate_requires_dev_replay_provider() {
        assert!(is_dev_replay(
            &json!({"instanceId": "devReplay", "model": "default"})
        ));
        assert!(is_dev_replay(
            &json!({"providerId": "devReplay", "model": "default"})
        ));
        assert!(!is_dev_replay(
            &json!({"instanceId": "codex", "model": "default"})
        ));
        assert!(!is_dev_replay(&Value::Null));
    }

    fn send_pending(thread_id: &str, text: &str, attempts: u32) -> Pending {
        Pending {
            kind: PendingKind::Send {
                thread_id: thread_id.to_string(),
                text: text.to_string(),
            },
            payload: commands::send(thread_id, text, Value::Null),
            attempts,
        }
    }

    fn cancel_pending(thread_id: &str, run_id: &str) -> Pending {
        Pending {
            kind: PendingKind::Cancel {
                thread_id: thread_id.to_string(),
                run_id: run_id.to_string(),
            },
            payload: commands::cancel(thread_id, run_id),
            attempts: 1,
        }
    }

    fn rpc_error(tag: &str) -> kcode_rpc::Error {
        kcode_rpc::Error::Rpc {
            request_id: 7,
            causes: vec![json!({"_tag": "Fail", "error": {"_tag": tag}})],
        }
    }

    #[test]
    fn ambiguous_dispatch_failures_replay_identically_until_bounded() {
        // A generic Rpc/Defect/Protocol failure can follow a server
        // commit, so none of them is a definite refusal: the frozen
        // payload replays instead.
        for error in [
            rpc_error("SomeUnlistedFailure"),
            kcode_rpc::Error::Defect {
                defect: json!({"_tag": "Die"}),
            },
            kcode_rpc::Error::Protocol("garbled".into()),
            kcode_rpc::Error::Transport("dispatch timed out".into()),
            kcode_rpc::Error::Disconnected,
        ] {
            assert_eq!(
                failure_action(&error, 1),
                FailureAction::RetryPending,
                "{error:?}"
            );
            assert_eq!(
                failure_action(&error, MAX_ATTEMPTS),
                FailureAction::Exhausted,
                "{error:?}"
            );
        }
        // Only a precommit refusal tag is definite.
        assert_eq!(
            failure_action(&rpc_error("OrchestratorThreadMovedError"), 1),
            FailureAction::Definite
        );
        // The replayed payload is byte-identical, ids included.
        let pending = send_pending("t-1", "hello", 1);
        let frozen = pending.payload.clone();
        let mut queue: VecDeque<Pending> = VecDeque::new();
        queue.push_front(pending);
        let replayed = take_first(&mut queue, |kind| !is_cancel(kind)).expect("queued send");
        assert_eq!(replayed.payload, frozen);
        assert_eq!(replayed.payload["commandId"], frozen["commandId"]);
        assert_eq!(replayed.payload["messageId"], frozen["messageId"]);
        // Exhaustion wording is the exact visible uncertain message.
        let send = send_pending("t-1", "hello", MAX_ATTEMPTS);
        assert_eq!(
            uncertain_message(&send.kind),
            "Delivery uncertain. Check this thread before sending again."
        );
    }

    #[test]
    fn terminal_errors_are_not_retryable_or_rejectable() {
        for error in [
            kcode_rpc::Error::Unauthorized {
                status: 401,
                body: "secret-body".into(),
            },
            kcode_rpc::Error::Forbidden {
                status: 403,
                body: "secret-body".into(),
            },
            kcode_rpc::Error::Http {
                status: 403,
                body: "secret-body".into(),
            },
            kcode_rpc::Error::EnvironmentMismatch {
                expected: "env-a".into(),
                found: "env-b".into(),
            },
            kcode_rpc::Error::UpgradeRequired {
                status: 426,
                body: "secret-body".into(),
            },
        ] {
            assert!(terminal(&error), "{error:?}");
            assert_eq!(failure_action(&error, 1), FailureAction::Terminal);
            let wording = repair_message(&error);
            assert!(!wording.contains("secret-body"), "{wording}");
            assert!(!wording.contains("env-b"), "{wording}");
        }
        assert!(repair_message(&kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "x".into(),
        })
        .contains("pair again"));
        assert!(!terminal(&kcode_rpc::Error::Transport("down".into())));
        assert!(!terminal(&kcode_rpc::Error::Disconnected));
        assert!(!terminal(&rpc_error("OrchestratorThreadMovedError")));
    }

    #[test]
    fn send_lane_is_fifo_and_cancel_lane_bypasses_a_stalled_send() {
        let mut queue: VecDeque<Pending> = VecDeque::new();
        queue.push_back(send_pending("t-1", "first", 1));
        queue.push_back(cancel_pending("t-1", "run-9"));
        queue.push_back(send_pending("t-1", "second", 0));
        queue.push_back(send_pending("t-1", "third", 0));
        let text_of = |pending: &Pending| match &pending.kind {
            PendingKind::Send { text, .. } => text.clone(),
            _ => panic!("expected send"),
        };
        // The head send is in flight (stalled); a retry requeue puts
        // it back at the head, ahead of everything behind it.
        let first = take_first(&mut queue, |kind| !is_cancel(kind)).expect("head send");
        assert_eq!(text_of(&first), "first");
        queue.push_front(first);
        // The cancel lane takes the interrupt out from behind the
        // stalled send without disturbing send order.
        let cancel = take_first(&mut queue, is_cancel).expect("queued cancel");
        assert!(matches!(&cancel.kind, PendingKind::Cancel { run_id, .. } if run_id == "run-9"));
        assert_eq!(cancel.payload["runId"], "run-9");
        // Sends then drain strictly in submission order.
        for expected in ["first", "second", "third"] {
            let next = take_first(&mut queue, |kind| !is_cancel(kind)).expect("queued send");
            assert_eq!(text_of(&next), expected);
        }
        assert!(queue.is_empty());
    }

    fn update_event(message_id: &str, text: &str) -> Event {
        Event::Update {
            thread_id: "t-1".to_string(),
            message: Message::new(message_id, crate::model::Role::Assistant, text),
        }
    }

    fn queued_update(queue: &VecDeque<Event>, message_id: &str) -> Option<String> {
        queue.iter().find_map(|event| match event {
            Event::Update { message, .. } if message.id == message_id => Some(message.text.clone()),
            _ => None,
        })
    }

    #[test]
    fn event_overload_coalesces_superseded_events_never_controls() {
        // Below the cap, events append verbatim (no coalescing).
        let mut queue: VecDeque<Event> = VecDeque::new();
        push_event(&mut queue, update_event("m-1", "partial"));
        push_event(&mut queue, update_event("m-1", "more"));
        assert_eq!(queue.len(), 2);

        // At the cap, a control event evicts the oldest coalescible
        // event, never another control event.
        let mut queue: VecDeque<Event> = (0..MAX_QUEUED_EVENTS)
            .map(|i| update_event(&format!("m-{i}"), "x"))
            .collect();
        push_event(
            &mut queue,
            Event::Connected {
                origin: "http://127.0.0.1:1".into(),
                environment_id: "env-1".into(),
                server_version: "1".into(),
            },
        );
        assert_eq!(queue.len(), MAX_QUEUED_EVENTS);
        assert!(queue.iter().any(|e| matches!(e, Event::Connected { .. })));
        assert_eq!(queued_update(&queue, "m-0"), None);
        assert_eq!(queued_update(&queue, "m-1").as_deref(), Some("x"));

        // At the cap, a superseding update replaces its queued older
        // twin in place instead of evicting anything else.
        let mut queue: VecDeque<Event> = (0..MAX_QUEUED_EVENTS)
            .map(|i| update_event(&format!("m-{i}"), "x"))
            .collect();
        push_event(&mut queue, update_event("m-500", "latest"));
        assert_eq!(queue.len(), MAX_QUEUED_EVENTS);
        assert_eq!(queued_update(&queue, "m-0").as_deref(), Some("x"));
        assert_eq!(queued_update(&queue, "m-500").as_deref(), Some("latest"));

        // An all-control queue grows past the cap for a control
        // event rather than dropping one, and drops a coalescible
        // newcomer instead of evicting a control event.
        let mut queue: VecDeque<Event> = (0..MAX_QUEUED_EVENTS)
            .map(|_| Event::Error("boom".to_string()))
            .collect();
        push_event(&mut queue, Event::Disconnected);
        assert_eq!(queue.len(), MAX_QUEUED_EVENTS + 1);
        assert_eq!(
            queue
                .iter()
                .filter(|e| matches!(e, Event::Error(_)))
                .count(),
            MAX_QUEUED_EVENTS
        );
        let mut queue: VecDeque<Event> = (0..MAX_QUEUED_EVENTS)
            .map(|_| Event::Error("boom".to_string()))
            .collect();
        push_event(&mut queue, update_event("m-late", "x"));
        assert_eq!(queue.len(), MAX_QUEUED_EVENTS);
        assert_eq!(queued_update(&queue, "m-late"), None);
    }

    fn test_actor(events: Arc<Mutex<VecDeque<Event>>>) -> Actor {
        let (_cmd_tx, cmd_rx) = mpsc::unbounded_channel();
        let (dispatch_tx, dispatch_rx) = mpsc::unbounded_channel();
        Actor {
            home: PathBuf::from("/test-home"),
            cmd_rx,
            events,
            dispatch_tx,
            dispatch_rx,
            client: None,
            endpoint: None,
            shell_sub: None,
            thread_sub: None,
            thread_sub_id: String::new(),
            state: decode::State::default(),
            selected: None,
            shell_threads: Vec::new(),
            thread_load_due: None,
            thread_load_id: None,
            awaiting_first: false,
            want_connected: false,
            down: false,
            reconnect_due: None,
            backoff: INITIAL_BACKOFF,
            queue: VecDeque::new(),
            inflight: Vec::new(),
            next_seq: 0,
        }
    }

    fn drain_events(events: &Arc<Mutex<VecDeque<Event>>>) -> Vec<Event> {
        events.lock().unwrap().drain(..).collect()
    }

    #[test]
    fn attempted_sends_terminate_uncertain_never_rejected() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let actor = test_actor(events.clone());
        // Attempted at least once: possibly committed, so no
        // retryable Rejected may be offered for it on disconnect,
        // environment change, or expiry.
        actor.terminate_pending(send_pending("t-1", "maybe sent", 1), "disconnected");
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(&drained[0], Event::Error(message) if message == UNCERTAIN_SEND));
        // Never dispatched: provably unsent, text returns for retry.
        actor.terminate_pending(send_pending("t-1", "never sent", 0), "disconnected");
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Rejected { thread_id, text, reason }
                if thread_id == "t-1" && text == "never sent" && reason == "disconnected"
        ));
        // Attempted cancel: uncertain stop wording, no rejection.
        actor.terminate_pending(cancel_pending("t-1", "run-9"), "disconnected");
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(&drained[0], Event::Error(message) if message == UNCERTAIN_CANCEL));
    }

    #[test]
    fn selected_thread_missing_from_shell_is_stale() {
        let row = |id: &str| Thread {
            id: id.to_string(),
            project_id: "p-1".to_string(),
            title: "t".to_string(),
            updated_at: String::new(),
            working: false,
            meta: ThreadMeta::default(),
        };
        let threads = vec![row("t-1"), row("t-2")];
        assert!(!selection_is_stale(Some("t-2"), &threads));
        assert!(selection_is_stale(Some("t-3"), &threads));
        assert!(selection_is_stale(Some("t-1"), &[]));
        assert!(!selection_is_stale(None, &threads));
        assert!(!selection_is_stale(None, &[]));
    }

    #[test]
    fn thread_meta_defaults_empty() {
        let meta = ThreadMeta::default();
        assert_eq!(meta, ThreadMeta::default());
        assert!(meta.provider.is_none());
        assert!(meta.model.is_none());
        assert!(meta.effort.is_none());
        assert!(meta.runtime_mode.is_none());
        assert!(meta.interaction_mode.is_none());
        assert!(meta.branch.is_none());
        assert!(meta.worktree.is_none());
        assert!(!meta.waiting);
        assert!(!meta.settled);
        assert!(
            format!("{meta:?}").contains("ThreadMeta"),
            "derived Debug names the type"
        );
    }

    #[test]
    fn metadata_events_coalesce_per_thread_at_cap() {
        let mut queue: VecDeque<Event> = (0..MAX_QUEUED_EVENTS)
            .map(|i| update_event(&format!("m-{i}"), "x"))
            .collect();
        push_event(
            &mut queue,
            Event::Metadata {
                thread_id: "thread:with:colons".to_string(),
                meta: ThreadMeta {
                    model: Some("first".to_string()),
                    ..ThreadMeta::default()
                },
            },
        );
        push_event(
            &mut queue,
            Event::Metadata {
                thread_id: "thread:with:colons".to_string(),
                meta: ThreadMeta {
                    model: Some("latest".to_string()),
                    ..ThreadMeta::default()
                },
            },
        );
        let metas: Vec<&ThreadMeta> = queue
            .iter()
            .filter_map(|event| match event {
                Event::Metadata { thread_id, meta } if thread_id == "thread:with:colons" => {
                    Some(meta)
                }
                _ => None,
            })
            .collect();
        assert_eq!(metas.len(), 1, "same-thread superseded metadata replaced");
        assert_eq!(metas[0].model.as_deref(), Some("latest"));
        assert_eq!(queued_update(&queue, "m-1").as_deref(), Some("x"));
    }

    #[test]
    fn load_timeout_fires_once_for_live_deadline_only() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let id = "thread:with:colons";
        actor.selected = Some(id.to_string());
        actor.thread_sub_id = id.to_string();
        actor.thread_load_id = Some(id.to_string());
        actor.awaiting_first = true;
        actor.thread_load_due = Some(tokio::time::Instant::now() - Duration::from_secs(1));

        // Live deadline (subscribed id == selected == load id): one
        // scoped ThreadError with the colon id intact, then disarmed.
        actor.on_thread_load_timeout();
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::ThreadError { thread_id, reason }
                if thread_id == id && reason == THREAD_LOAD_TIMEOUT_REASON
        ));
        actor.on_thread_load_timeout();
        assert!(drain_events(&events).is_empty(), "fires exactly once");
        assert!(!actor.awaiting_first);

        // Stale deadline for a superseded thread: dropped silently.
        actor.thread_load_id = Some("other-thread".to_string());
        actor.awaiting_first = true;
        actor.thread_load_due = Some(tokio::time::Instant::now() - Duration::from_secs(1));
        actor.on_thread_load_timeout();
        assert!(
            drain_events(&events).is_empty(),
            "stale deadline never fires"
        );
        assert!(!actor.awaiting_first, "stale deadline cleared");

        // Not yet due: nothing happens and the wait stays armed.
        actor.thread_load_id = Some(id.to_string());
        actor.awaiting_first = true;
        actor.thread_load_due = Some(tokio::time::Instant::now() + Duration::from_secs(60));
        actor.on_thread_load_timeout();
        assert!(actor.awaiting_first);
        assert!(drain_events(&events).is_empty());

        // First response disarms without an error.
        actor.note_thread_response();
        assert!(!actor.awaiting_first);
        assert!(actor.thread_load_due.is_none());
    }

    #[test]
    fn load_settles_only_on_matching_history_or_thread_error() {
        let id = "thread:with:colons";
        let history = |thread_id: &str| Event::History {
            thread_id: thread_id.to_string(),
            messages: Vec::new(),
            has_more: false,
        };
        let thread_error = |thread_id: &str| Event::ThreadError {
            thread_id: thread_id.to_string(),
            reason: "x".to_string(),
        };
        assert!(load_settled(&[history(id)], id));
        assert!(load_settled(&[thread_error(id)], id));
        // Junk, synchronized markers, and owner/thread mismatches
        // decode to none of these (or to other threads' events) and
        // must never disarm the deadline.
        assert!(!load_settled(&[], id));
        assert!(!load_settled(&[history("other-thread")], id));
        assert!(!load_settled(&[thread_error("other-thread")], id));
        assert!(!load_settled(
            &[Event::Metadata {
                thread_id: id.to_string(),
                meta: ThreadMeta::default(),
            }],
            id
        ));
        assert!(!load_settled(
            &[Event::Update {
                thread_id: id.to_string(),
                message: Message::new("m1", crate::model::Role::Assistant, "hi"),
            }],
            id
        ));
    }
}
