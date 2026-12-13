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
//!
//! Alongside the shell, the actor subscribes `suites.subscribe` and
//! fetches `peerLinks.names`/`peerLinks.list` (see `directory`),
//! publishing [`Event::Directory`] after each change and clearing it
//! whenever the server switches. Thread keys are scoped
//! (`crate::tree`): local ids pass through unchanged, linked threads
//! ride the relay subscription and the independent linked decoder
//! for reads. Writes on linked keys (sends, interrupts, runtime
//! request responses, and runtime/interaction mode sets) never
//! touch the primary: they ride a verified direct peer client from
//! `peer` (full-access link pairing through the primary, then a
//! direct session to that environment), never the relay and never
//! the primary's own thread of the same raw id. A peer that cannot
//! be reached before any dispatch refuses the send as restorable
//! (`Rejected` with its text) instead of leaving delivery
//! uncertain.
//!
//! Selecting a thread live fetches its provider/model catalog
//! (`catalog`) automatically, and `Command::Catalog` fetches one on
//! demand (an empty key asks for the primary project/new-thread
//! catalog); results arrive as [`Event::Catalog`] with the current
//! model selection. Pending runtime requests for the selected
//! thread arrive as [`Event::Requests`] from the `requests`
//! tracker, fed the same stream values as the decoder, and
//! `Command::Respond` answers one through the routed client.

mod commands;
mod decode;
mod directory;
mod handoff;
mod metadata;
mod peer;
pub mod catalog;
pub mod requests;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use kcode_rpc::poc::{self, Endpoint, Saved};
use serde_json::{json, Value};
use tokio::sync::{mpsc, Notify};

use crate::live::{TAG_SUBSCRIBE_SHELL, TAG_SUBSCRIBE_THREAD};
use crate::model::{Message, Project};

/// Provider/session metadata for one thread, decoded from shell rows,
/// thread projections, and thread/run events. Every string field is
/// `None` until a wire payload actually names it; patches preserve
/// fields they do not name. `waiting` marks a pending user-facing
/// runtime request (approval or user input); `settled` mirrors the
/// server settlement state. `parent_id` is the sidebar nesting
/// parent (see `metadata`): a subagent's parent thread — scoped to
/// its environment for a delegated task — or `None` for top-level,
/// fork, side-chat, and workflow-step threads. `driver` is the
/// provider driver kind for `provider` (the instance id), learned
/// from the verified provider catalog or a projection's provider
/// sessions; `provider` itself stays the instance id. `created_at`
/// is the wire `createdAt` stamp, used for oldest-first ordering of
/// nested children. `failed` mirrors the shell/run failure state:
/// the latest run status is `failed` (see `metadata`).
/// `regenerating` mirrors a title regeneration in flight (the wire
/// `titleRegeneration` object): it is sidebar-only state and never
/// makes the thread itself working — see [`Thread::sidebar_working`].
/// The `activity` stamps are the v2 shell activity fields
/// (`latestUserMessageAt`, `latestRunRequestedAt`,
/// `latestRunStartedAt`, `latestRunCompletedAt`), stored as parsed
/// epoch milliseconds behind one box so `ThreadMeta` stays small:
/// only shell-shaped payloads carry them, so partial run/projection
/// patches preserve them (see `metadata`). They feed
/// [`Thread::sidebar_activity_ms`] only; the raw `updated_at` on
/// the row stays untouched for every other reader.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ThreadMeta {
    pub provider: Option<String>,
    pub model: Option<String>,
    pub effort: Option<String>,
    pub runtime_mode: Option<String>,
    pub interaction_mode: Option<String>,
    pub branch: Option<String>,
    pub worktree: Option<String>,
    pub parent_id: Option<String>,
    pub driver: Option<String>,
    pub created_at: Option<String>,
    /// Shell activity stamps (see [`ActivityStamps`]): `None` until
    /// a shell row names a parseable one.
    pub activity: Option<Box<ActivityStamps>>,
    pub waiting: bool,
    pub settled: bool,
    pub failed: bool,
    pub regenerating: bool,
}

/// The four v2 shell activity stamps as parsed epoch milliseconds,
/// grouped behind one box in [`ThreadMeta::activity`] (see there).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ActivityStamps {
    pub latest_user_message_at: Option<i64>,
    pub latest_run_requested_at: Option<i64>,
    pub latest_run_started_at: Option<i64>,
    pub latest_run_completed_at: Option<i64>,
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

/// Parse an ISO-8601 stamp to epoch milliseconds, or `None` when it
/// does not parse (the web's `toSortableTimestamp`).
fn activity_stamp_ms(stamp: &str) -> Option<i64> {
    stamp
        .parse::<jiff::Timestamp>()
        .ok()
        .map(|ts| ts.as_millisecond())
}

impl Thread {
    /// Sidebar activity instant in epoch milliseconds, mirroring
    /// `resolveThreadActivityTimestamp` in
    /// `packages/client-runtime/src/state/threadSort.ts` as used by
    /// `compareSidebarThreadsByActivity` in the web sidebar: the
    /// newest parseable of `latestUserMessageAt` and the latest
    /// run's requested/started/completed stamps (the flat v2 shell
    /// fields in `meta`), falling back to the raw `updated_at` when
    /// none of those parse. `None` when nothing parses (the web
    /// sorts that as oldest). The raw `updated_at` field itself is
    /// never rewritten, so non-sidebar readers keep seeing it.
    pub(crate) fn sidebar_activity_ms(&self) -> Option<i64> {
        let activity = self.meta.activity.as_deref();
        [
            activity.and_then(|a| a.latest_user_message_at),
            activity.and_then(|a| a.latest_run_requested_at),
            activity.and_then(|a| a.latest_run_started_at),
            activity.and_then(|a| a.latest_run_completed_at),
        ]
        .into_iter()
        .flatten()
        .max()
        .or_else(|| activity_stamp_ms(&self.updated_at))
    }

    /// Whether the sidebar row reads as working: a title
    /// regeneration in flight shimmers even while idle, and an
    /// active run shimmers unless the thread is waiting on the user
    /// (a pending approval or user input; `auth_refresh` never sets
    /// `waiting`, so it never suppresses this). `working` itself
    /// stays the active-run flag the chat Interrupt controls read,
    /// untouched by waiting or regenerating.
    pub fn sidebar_working(&self) -> bool {
        self.meta.regenerating || (self.working && !self.meta.waiting)
    }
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
    /// Fetch the provider/model catalog for one scoped thread key
    /// (the active selection). An empty key asks for the primary
    /// project/new-thread catalog instead. The result arrives as
    /// [`Event::Catalog`]; live selects fetch automatically too.
    Catalog(String),
    /// Send with composer edits only: the model/runtime/interaction
    /// edits in `choice` (`None` fields keep the thread's current
    /// values). Mode edits are dispatched, frozen, before the send;
    /// a mode failure stops the send before its text goes out.
    SendWith {
        thread_id: String,
        text: String,
        choice: catalog::Choice,
    },
    /// Create a thread in `project_id` with the same edit-only
    /// choice semantics as [`Command::SendWith`]: an explicit model
    /// selection creates the thread (`replay=false`), and the
    /// runtime/interaction edits ride the creation payload itself
    /// (defaults `approval-required`/`default` when unedited).
    CreateWith {
        project_id: String,
        choice: catalog::Choice,
    },
    /// Answer one pending runtime request (`request_id` from the
    /// latest [`Event::Requests`] for `thread_id`).
    Respond {
        thread_id: String,
        request_id: String,
        answer: requests::Answer,
    },
    Cancel(String),
    Older(String),
    Retry,
    Disconnect,
    /// Drop the connection but keep the saved session: a later
    /// `Resume`/`AutoResume` reconnects it. The directory is cleared
    /// so nothing from the old server survives the switch.
    SwitchServer,
    /// One startup resume from the saved file: resumes when a saved
    /// session exists, otherwise reports discovery plus `Saved(None)`
    /// exactly like `Discover`. Later calls are ignored.
    AutoResume,
    /// Re-fetch the peer directory (and resubscribe suites when that
    /// stream died); suites themselves arrive on their stream.
    RefreshDirectory,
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
    /// The suite/peer directory for the connected server, emitted
    /// after every suites snapshot and peer fetch. Cleared (the
    /// default, empty directory) when the connection switches,
    /// disconnects, or terminally fails, so no stale entries from
    /// another server survive.
    Directory(crate::tree::Directory),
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
    /// Provider/model catalog for the scoped `thread_id` (the unit
    /// key it was asked for; empty for the primary project/new
    /// catalog). `catalog` is `None` when unavailable (offline,
    /// peer unreachable, stale or invalid key); `current` is the
    /// thread's current model selection when one is known.
    Catalog {
        thread_id: String,
        catalog: Option<catalog::Catalog>,
        current: Option<Value>,
    },
    /// The selected thread's pending runtime requests, in order.
    /// Emitted when the visible list changes (an empty list clears
    /// it). An empty `questions` list on a request is an approval.
    Requests {
        thread_id: String,
        requests: Vec<requests::Request>,
    },
    /// Outcome of one [`Command::Respond`]: `error` is `None` for
    /// success and for an already-resolved request, otherwise a
    /// fixed safe description (the request stays answerable).
    Response {
        thread_id: String,
        request_id: String,
        error: Option<String>,
    },
    /// A send whose delivery is uncertain: the text may already be
    /// on the thread, so it is shown for inspection but must never
    /// be resent as a fresh message.
    Uncertain {
        thread_id: String,
        text: String,
        reason: String,
    },
    /// Handoff policy for the selected thread, from its real
    /// projection: `started` (the thread has started), `handoff`
    /// (it supports handoff), and `runtime_instance` (the exact
    /// provider instance a runtime is locked to, when one
    /// exists). Emitted on the first snapshot of a selection and
    /// whenever any field changes. Without handoff support, a
    /// runtime-locked thread may not change instance at all and
    /// a merely started thread may not switch provider driver
    /// (see `Command::SendWith`).
    Policy {
        thread_id: String,
        started: bool,
        handoff: bool,
        runtime_instance: Option<String>,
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
            Command::Catalog(_) => "Catalog",
            Command::SendWith { .. } => "SendWith",
            Command::CreateWith { .. } => "CreateWith",
            Command::Respond { .. } => "Respond",
            Command::Cancel(_) => "Cancel",
            Command::Older(_) => "Older",
            Command::Retry => "Retry",
            Command::Disconnect => "Disconnect",
            Command::SwitchServer => "SwitchServer",
            Command::AutoResume => "AutoResume",
            Command::RefreshDirectory => "RefreshDirectory",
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
            Event::Directory(_) => "Directory",
            Event::Created(_) => "Created",
            Event::History { .. } => "History",
            Event::Update { .. } => "Update",
            Event::Working { .. } => "Working",
            Event::Metadata { .. } => "Metadata",
            Event::ThreadError { .. } => "ThreadError",
            Event::Sent(_) => "Sent",
            Event::Rejected { .. } => "Rejected",
            Event::Catalog { .. } => "Catalog",
            Event::Requests { .. } => "Requests",
            Event::Response { .. } => "Response",
            Event::Uncertain { .. } => "Uncertain",
            Event::Policy { .. } => "Policy",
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
/// A NUL-prefixed key that is not a valid linked tuple (see
/// `crate::tree::linked`): a spoofed linked key, never a local id.
const INVALID_THREAD_KEY_REASON: &str = "thread selection is not valid";
/// A linked environment could not be paired or reached before any
/// dispatch, so the send provably never went out: its text stays
/// restorable. The wording is fixed and names no server.
const PEER_UNAVAILABLE_REASON: &str = "linked environment is unavailable";
/// A runtime/interaction mode edit could not be applied before the
/// send (the send itself never dispatched), so the text is restored.
const MODES_FAILED_REASON: &str = "thread settings could not be applied";
/// A thread was created, but its mode edits after creation could
/// not be confirmed within the attempt bound.
const UNCERTAIN_MODES_REASON: &str = "thread created, but its settings were not confirmed";
/// The respond target is not a pending request of the selection.
const REQUEST_UNAVAILABLE_REASON: &str = "request is not available";
/// The answer does not fit the request it targets.
const RESPONSE_INVALID_REASON: &str = "response is not valid";
/// A respond dispatch stayed ambiguous past the attempt bound; the
/// answer may have landed, so it is reported, never resent blindly.
const UNCERTAIN_RESPOND_REASON: &str =
    "response delivery uncertain; check this thread before answering again";
/// The provider of a thread that already has messages cannot change.
const PROVIDER_LOCKED_REASON: &str = "provider cannot change for this thread";
/// A create named no usable project.
const INVALID_PROJECT_REASON: &str = "project is not valid";
/// A model edit that is not a selection object.
const INVALID_MODEL_REASON: &str = "model selection is not valid";
/// A started thread without handoff support may not switch to a
/// model on another provider driver, and a runtime-locked thread
/// may not change instance at all (proven same-driver, runtime-
/// instance, and same-instance switches stay allowed). Compared
/// against the thread's real current selection.
const MODEL_SWITCH_FORBIDDEN_REASON: &str = "model provider cannot change for this thread";
/// Visible resolution when both peer sources fail: the cached
/// directory is republished (so loading resolves) beside this error.
const PEERS_LOAD_FAILED_REASON: &str = "peer directory could not be loaded";
/// Visible signal when the suites stream ends: the cached suites
/// stay up, and a refresh (which resubscribes) is the retry path.
const SUITES_STREAM_LOST_REASON: &str = "suites directory stream ended; retry";
/// Visible stop when resubscribing after a re-exchanged token
/// fails: the one permitted exchange for this outage is spent, so
/// the reconnect timer must not trade the fresh token for another
/// one. A manual retry resumes with the saved fresh token.
const RESUBSCRIBE_AFTER_EXCHANGE_REASON: &str = "connection could not be restored; try again";

/// Handle to the actor. Send commands in, drain events out. Dropping
/// the handle stops the actor and closes the socket only; saved
/// credentials are forgotten solely on [`Command::Disconnect`].
pub struct Session {
    tx: mpsc::UnboundedSender<Command>,
    events: Arc<Mutex<VecDeque<Event>>>,
    /// Signalled (`notify_one`) after every queued event, so the
    /// UI parks on `notified()` instead of polling `drain`. The
    /// permit is stored when no waiter is registered, so an emit
    /// landing between a drain and the next park is not lost.
    changed: Arc<Notify>,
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
        let (peers_tx, peers_rx) = mpsc::unbounded_channel::<PeersOutcome>();
        let (catalog_tx, catalog_rx) = mpsc::unbounded_channel::<CatalogOutcome>();
        let changed = Arc::new(Notify::new());
        let queue = events.clone();
        let actor_changed = changed.clone();
        runtime.spawn(async move {
            let actor = Actor {
                home,
                cmd_rx,
                events: queue,
                changed: actor_changed,
                dispatch_tx,
                dispatch_rx,
                peers_tx,
                peers_rx,
                catalog_tx,
                catalog_rx,
                client: None,
                endpoint: None,
                shell_sub: None,
                suites_sub: None,
                thread_sub: None,
                thread_sub_id: String::new(),
                state: decode::State::default(),
                linked_state: decode::State::default(),
                directory: crate::tree::Directory::default(),
                directory_generation: 0,
                peers_fetch_seq: 0,
                suites_seen: false,
                peers_seen: false,
                auto_resume_done: false,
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
                peers: peer::Peers::default(),
                peer_envs: HashSet::new(),
                catalog_fetch_seq: 0,
                requests_tracker: requests::Tracker::default(),
                current_requests: Vec::new(),
                respond_seen: HashMap::new(),
                selected_has_messages: false,
                retained: HashMap::new(),
                handoff_policy: (false, false, None),
                handoff_snapshot_seen: false,
                catalog_drivers: HashMap::new(),
                catalog_drivers_generation: 0,
                catalog_drivers_current: None,
            };
            actor.run().await;
        });
        Self {
            tx,
            events,
            changed,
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

    /// Signal that resolves as soon as at least one event is queued
    /// (immediately, from the stored permit, when an emit landed
    /// before the caller parked). Clone the `Arc` once and await
    /// `notified()` in a loop between drains; idle parks forever,
    /// so an idle UI costs no timer wakeups.
    pub fn changed(&self) -> Arc<Notify> {
        self.changed.clone()
    }

    /// Whether any event is currently queued. Lets a woken consumer
    /// tell a stale stored permit (events already drained during
    /// its coalesce window) from a fresh emission before spending
    /// its coalesce wait.
    pub fn has_pending_events(&self) -> bool {
        !self
            .events
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .is_empty()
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

/// How a failed `resume_saved` in a reconnect attempt stops the
/// session: through the typed terminal shutdown (identity and
/// credential refusals keep their exact re-pair wording) or with
/// the transport's own safe message.
enum ResumeStop {
    Terminal(kcode_rpc::Error),
    Visible(String),
}

/// Classify one `resume_saved` failure string (`poc::classify_error`)
/// into its stop shape. The synthetic typed errors carry no bodies;
/// only their [`safe_error`]/[`repair_message`] wording is ever
/// shown. Every non-terminal kind — a transient exchange failure
/// (remembered code retained), a rejected permanent code, storage
/// trouble — stops with the message itself.
fn resume_stop(reason: &str, expected_env: &str) -> ResumeStop {
    use kcode_rpc::Error;
    match poc::classify_error(reason) {
        poc::ErrorKind::EnvironmentMismatch => ResumeStop::Terminal(Error::EnvironmentMismatch {
            expected: expected_env.to_string(),
            found: String::new(),
        }),
        poc::ErrorKind::CredentialsRejected => {
            ResumeStop::Terminal(Error::Unauthorized {
                status: 401,
                body: String::new(),
            })
        }
        poc::ErrorKind::Forbidden => {
            ResumeStop::Terminal(Error::Forbidden {
                status: 403,
                body: String::new(),
            })
        }
        poc::ErrorKind::UpgradeRequired => {
            ResumeStop::Terminal(Error::UpgradeRequired {
                status: 426,
                body: String::new(),
            })
        }
        poc::ErrorKind::IncompatibleProtocol => {
            ResumeStop::Terminal(Error::IncompatibleProtocol { found: 0 })
        }
        _ => ResumeStop::Visible(reason.to_string()),
    }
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

/// Classify one direct-peer dispatch failure. A peer's terminal
/// refusal (its own revoked credential, identity, or protocol) is
/// a definite pre-commit refusal for this send — it must never
/// tear down the primary session, which is independent. Definite
/// refusals and exhausted attempts mirror the primary policy;
/// everything else replays the identical frozen payload on a
/// freshly acquired peer client.
fn peer_failure_action(error: &kcode_rpc::Error, attempts: u32) -> FailureAction {
    if terminal(error) || commands::definitely_refused(error) {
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
    /// An answer to one runtime request, its payload frozen by
    /// `requests::response` at command time. Rides the send lane
    /// (serial with sends to the same thread); the request stays
    /// answerable until the dispatch proves out.
    Respond {
        thread_id: String,
        request_id: String,
    },
}

/// Which client a pending chain dispatches on: the connected
/// primary, or the verified direct peer for one linked
/// environment. A peer route never falls back to the primary.
#[derive(Clone, PartialEq, Eq)]
enum Route {
    Primary,
    Peer(String),
}

#[derive(Clone)]
struct Pending {
    kind: PendingKind,
    /// Frozen at build time; replays resend it verbatim (ids are
    /// never regenerated on reconnect).
    payload: Value,
    /// Dispatches already launched for this payload chain.
    attempts: u32,
    /// Frozen payloads dispatched before `payload` (mode edits for
    /// a send). A failure here stops the chain before the main
    /// payload is ever dispatched.
    pre: Vec<Value>,
    /// Frozen payloads dispatched after `payload` (mode edits for
    /// a create). The main payload has already landed by then.
    post: Vec<Value>,
    /// The client route the whole chain dispatches on.
    route: Route,
    /// True once a dispatch outcome shows the main payload itself
    /// was attempted (possibly committed server-side). Distinguishes
    /// restorable refusals from uncertain delivery on termination.
    main_attempted: bool,
    /// The composer choice a `SendWith` was built from, kept so a
    /// provably-unsent peer failure can retry the identical frozen
    /// payloads (ids included) instead of building fresh ones.
    choice: Option<catalog::Choice>,
}

impl Pending {
    fn new(kind: PendingKind, payload: Value, route: Route) -> Self {
        Self {
            kind,
            payload,
            attempts: 0,
            pre: Vec::new(),
            post: Vec::new(),
            route,
            main_attempted: false,
            choice: None,
        }
    }

    /// The frozen dispatch chain in order: pre payloads, the main
    /// payload, then post payloads.
    fn steps(&self) -> Vec<Value> {
        let mut steps = Vec::with_capacity(self.pre.len() + 1 + self.post.len());
        steps.extend(self.pre.iter().cloned());
        steps.push(self.payload.clone());
        steps.extend(self.post.iter().cloned());
        steps
    }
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
        PendingKind::Respond { .. } => UNCERTAIN_RESPOND_REASON,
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
    Catalog(String),
    Requests(String),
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
        Event::Catalog { thread_id, .. } => Some(CoalesceKey::Catalog(thread_id.clone())),
        Event::Requests { thread_id, .. } => Some(CoalesceKey::Requests(thread_id.clone())),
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
/// Linked selections (and the escaped primary-local form) are never
/// in the local shell, so a scoped key is never stale this way: its
/// peer subscription, not the local shell, owns its lifetime.
fn selection_is_stale(selected: Option<&str>, shell_threads: &[Thread]) -> bool {
    selected.is_some_and(|id| {
        crate::tree::linked(id).is_none() && !shell_threads.iter().any(|t| t.id == id)
    })
}

/// True for a NUL-prefixed key that is not a valid linked tuple: a
/// spoofed linked key, refused instead of falling back to a local
/// thread of the same raw id.
fn is_spoofed_key(key: &str) -> bool {
    key.starts_with('\0') && crate::tree::linked(key).is_none()
}

/// True when `key` scopes a thread on a linked (non-primary)
/// environment relative to the connected server's environment id.
/// A linked key naming the primary itself is the escaped form of a
/// hostile primary-local id and stays on the local route, decoding
/// against its raw id.
fn is_peer_scoped(key: &str, primary: Option<&str>) -> bool {
    match crate::tree::linked(key) {
        Some((env, _)) => primary.is_none_or(|primary| primary != env),
        None => false,
    }
}

/// The raw wire thread id behind a scoped key: the tuple member
/// for a linked key, the key itself for a local one. Wire payloads
/// (dispatch commands, mode sets, responds) carry this raw id;
/// every event and command outside the wire carries the scoped key.
fn raw_thread_id(key: &str) -> String {
    crate::tree::linked(key).map_or_else(|| key.to_string(), |(_, raw)| raw)
}

/// Classify a scoped thread key for writing. A valid linked tuple
/// for another environment routes to that environment's direct peer
/// client; a plain key routes to the primary. Empty, spoofed, and
/// escaped-primary keys are refused with the invalid-key reason:
/// they must never reach either wire, and there is no fallback.
fn classify_route(key: &str, primary: Option<&str>) -> Result<Route, &'static str> {
    if key.trim().is_empty() || is_spoofed_key(key) {
        return Err(INVALID_THREAD_KEY_REASON);
    }
    match crate::tree::linked(key) {
        Some((env, _)) => {
            if primary == Some(env.as_str()) {
                Err(INVALID_THREAD_KEY_REASON)
            } else {
                Ok(Route::Peer(env))
            }
        }
        None => Ok(Route::Primary),
    }
}

/// Whether one thread stream value is a snapshot (an authoritative
/// projection, in `kind` or bare form — the same shapes the decoder
/// and the request tracker treat as snapshots).
fn is_snapshot_value(value: &Value) -> bool {
    match value.get("kind").and_then(Value::as_str) {
        Some("snapshot") => true,
        Some(_) => false,
        None => ["messages", "turnItems", "visibleTurnItems", "runtimeRequests"]
            .iter()
            .any(|key| value.get(*key).is_some()),
    }
}

/// Copy a validated choice's mode edits into a `thread.create`
/// payload's own `runtimeMode`/`interactionMode` fields, so the
/// picker selection rides the creation atomically instead of as
/// follow-up mode commands. Absent edits keep the create defaults
/// (`approval-required` / `default`, as `commands::create` built
/// them). Callers validate first with `catalog::modes`; the values
/// copied here are the trimmed, known modes.
fn apply_choice_modes(payload: &mut Value, choice: &catalog::Choice) {
    if let Some(runtime) = choice.runtime.as_deref().map(str::trim) {
        if !runtime.is_empty() {
            payload["runtimeMode"] = json!(runtime);
        }
    }
    if let Some(interaction) = choice.interaction.as_deref().map(str::trim) {
        if !interaction.is_empty() {
            payload["interactionMode"] = json!(interaction);
        }
    }
}

/// The provider instance a model selection names (`instanceId`, or
/// the older `providerId`), when it names one.
fn provider_instance(model: &Value) -> Option<&str> {
    ["instanceId", "providerId"]
        .iter()
        .find_map(|key| model.get(*key).and_then(Value::as_str))
        .filter(|id| !id.trim().is_empty())
}

/// Why a model edit is forbidden on the selected thread, if it
/// is, mirroring the Electron picker locks
/// (`deriveLockedProvider` / `getStartedThreadModelChangeBlockReason`
/// in `ChatView.logic.ts`, via `useComposerSelection.ts`): with a
/// runtime (`activeRuntime != null`) and no handoff support, ANY
/// instance change is blocked — the edit must name the exact
/// runtime instance, same-driver instances included. Without a
/// runtime, eligibility is driver-level only: a started or
/// provider-locked (has messages) thread may switch instance
/// within its current driver. A handoff-capable thread may
/// switch anywhere. Compared against the thread's real current
/// selection (the runtime anchor overrides it when present, as
/// Electron's `currentProviderInstanceId` does). Same-instance
/// switches (and edits naming no instance on either side) stay
/// allowed. When the driver gate applies, missing or unproven
/// driver evidence (`drivers` is `None`, or either instance is
/// absent from it, or carries an empty driver) fails closed:
/// the switch is forbidden until a valid catalog outcome proves
/// both drivers. The runtime-instance gate never consults
/// driver evidence.
fn model_switch_forbidden(
    current: Option<&Value>,
    choice_model: &Value,
    policy: handoff::Policy,
    has_messages: bool,
    drivers: Option<&HashMap<String, String>>,
) -> Option<&'static str> {
    let current = current?;
    let before = provider_instance(current)?;
    let after = provider_instance(choice_model)?;
    let (started, supports_handoff, runtime_instance) = policy;
    if supports_handoff {
        return None;
    }
    if let Some(anchor) = &runtime_instance {
        return (after != anchor.as_str()).then_some(MODEL_SWITCH_FORBIDDEN_REASON);
    }
    if before == after {
        return None;
    }
    let locked = started || catalog::provider_locked(Some(current), has_messages);
    if !locked {
        return None;
    }
    let same_driver = drivers.is_some_and(|map| {
        matches!(
            (map.get(before), map.get(after)),
            (Some(a), Some(b)) if a == b && !a.trim().is_empty()
        )
    });
    if same_driver {
        return None;
    }
    if started {
        return Some(MODEL_SWITCH_FORBIDDEN_REASON);
    }
    Some(PROVIDER_LOCKED_REASON)
}

/// True for the escaped primary-local form: a valid linked tuple
/// naming the connected environment itself, which `tree::scoped`
/// produces for a wire thread id that starts with NUL. Such ids are
/// refused by select/older exactly like spoofed keys — subscribing
/// the raw NUL id locally, or routing it to the peer relay for the
/// primary environment, would both be wrong.
fn is_escaped_primary_key(key: &str, primary: Option<&str>) -> bool {
    match (crate::tree::linked(key), primary) {
        (Some((env, _)), Some(primary)) => env == primary,
        _ => false,
    }
}

/// The subscription tag and payload for one scoped thread key: local
/// keys keep the orchestration thread subscription on their raw id;
/// peer-linked keys route through `peerLinks.subscribeThread` with
/// the decoded `(environmentId, threadId)` pair (never split on
/// colons). The peer payload is exactly that pair, per the contract.
fn thread_subscription(key: &str, primary: Option<&str>) -> (&'static str, Value) {
    if let Some((env, raw)) = crate::tree::linked(key) {
        if primary.is_none_or(|primary| primary != env.as_str()) {
            return (
                directory::TAG_PEER_SUBSCRIBE_THREAD,
                json!({ "environmentId": env, "threadId": raw }),
            );
        }
        return (
            TAG_SUBSCRIBE_THREAD,
            json!({ "threadId": raw, "acceptBoundedSnapshot": true }),
        );
    }
    (
        TAG_SUBSCRIBE_THREAD,
        json!({ "threadId": key, "acceptBoundedSnapshot": true }),
    )
}

struct InFlight {
    seq: u64,
    pending: Pending,
}

/// One spawned chain dispatch's result. `Failed.index` is the step
/// that failed (see `Pending::steps`): before the main step the
/// payload provably never went out; at or after it, the outcome is
/// ambiguous in the usual way. `PeerUnavailable` means the direct
/// peer client could not be obtained (including the peer module's
/// cached-client liveness probe) before any dispatch: provably
/// unsent, never uncertain.
enum DispatchResult {
    Ok,
    Failed { index: usize, error: kcode_rpc::Error },
    /// The peer module's fixed safe reason (link access, identity
    /// mismatch, unreachable, ...), truncated to a bounded length.
    PeerUnavailable(String),
}

struct DispatchOutcome {
    seq: u64,
    result: DispatchResult,
}

/// Dispatch one frozen chain step by step on one client. The first
/// failure stops the chain; identical payloads (ids included) are
/// what a retry resends.
async fn run_chain(client: &kcode_rpc::Client, steps: &[Value]) -> DispatchResult {
    for (index, step) in steps.iter().enumerate() {
        if let Err(error) = commands::dispatch(client, step).await {
            return DispatchResult::Failed { index, error };
        }
    }
    DispatchResult::Ok
}

/// Outcome of one spawned catalog fetch. `generation` is the
/// connection epoch and `fetch_id` stamps the fetch: an outcome
/// from a stale epoch, or superseded by a newer fetch, is dropped
/// instead of publishing another selection's catalog. Automatic
/// (select) fetches additionally require their thread to still be
/// selected when they land.
struct CatalogOutcome {
    generation: u64,
    fetch_id: u64,
    thread_id: String,
    require_selected: bool,
    catalog: Option<catalog::Catalog>,
}

/// Outcome of one spawned peer-directory fetch. `generation` tags the
/// connection epoch that launched it and `fetch_id` stamps the fetch
/// itself: a fetch finishing after a switch, disconnect, outage, or
/// fresh adoption (stale generation), or after a newer fetch was
/// spawned in the same epoch (stale fetch id), is dropped instead of
/// publishing another server's — or an older fetch's — peers.
/// `publish` marks an explicit `RefreshDirectory` fetch, whose
/// result is published even before the first suites snapshot. An
/// initial fetch reports twice under one fetch id — the names as
/// soon as they land, then the probed merge — so the first
/// directory waits only on the names, never on the list probe.
struct PeersOutcome {
    generation: u64,
    fetch_id: u64,
    publish: bool,
    peers: Option<Vec<crate::tree::Peer>>,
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
    changed: Arc<Notify>,
    dispatch_tx: mpsc::UnboundedSender<DispatchOutcome>,
    dispatch_rx: mpsc::UnboundedReceiver<DispatchOutcome>,
    peers_tx: mpsc::UnboundedSender<PeersOutcome>,
    peers_rx: mpsc::UnboundedReceiver<PeersOutcome>,
    catalog_tx: mpsc::UnboundedSender<CatalogOutcome>,
    catalog_rx: mpsc::UnboundedReceiver<CatalogOutcome>,
    client: Option<kcode_rpc::Client>,
    endpoint: Option<Endpoint>,
    shell_sub: Option<kcode_rpc::Subscription>,
    suites_sub: Option<kcode_rpc::Subscription>,
    thread_sub: Option<kcode_rpc::Subscription>,
    thread_sub_id: String,
    state: decode::State,
    /// Independent decoder for linked-environment selections, keyed
    /// by scoped key; the local `state` never sees peer threads.
    linked_state: decode::State,
    /// Last published directory for the connected server.
    directory: crate::tree::Directory,
    /// Epoch of `directory`: bumped on every adoption, switch,
    /// disconnect, terminal failure, and outage so a peer fetch
    /// finishing late cannot publish into the wrong epoch.
    directory_generation: u64,
    /// Stamp of the most recently spawned peer fetch: outcomes with
    /// an older stamp are dropped even within the same epoch.
    peers_fetch_seq: u64,
    /// True once a suites snapshot has been decoded in this epoch;
    /// peer fetches cache silently until then so an empty-suites
    /// directory is never published on their say-so.
    suites_seen: bool,
    /// True once the initial peer fetch has resolved in this epoch
    /// (names or merged peers, or total failure): suites snapshots
    /// decoded before then are held silently so no directory ever
    /// publishes suites beside not-yet-loaded peers, which would
    /// read as every remote member `Not linked`. The initial fetch
    /// reports names first, so the hold lasts one round trip, not
    /// the list probe. Reconnects in the same epoch keep the last
    /// resolved value (and cached peers) until the refresh lands.
    peers_seen: bool,
    /// `AutoResume` is a one-shot startup command.
    auto_resume_done: bool,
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
    /// Direct peer clients for linked environments (full-access
    /// pairing through the primary). Replaced wholesale whenever
    /// the primary session changes; single environments are
    /// invalidated on peer failure or unlink.
    peers: peer::Peers,
    /// Linked environments a peer client was requested for in this
    /// epoch, so a wholesale purge can invalidate each one.
    peer_envs: HashSet<String>,
    /// Stamp of the most recently spawned catalog fetch.
    catalog_fetch_seq: u64,
    /// Pending-request tracker for the current selection, fed the
    /// same raw stream values as `decode::State::thread`.
    requests_tracker: requests::Tracker,
    /// The tracker's latest visible list for the selection: the
    /// only requests [`Command::Respond`] may answer.
    current_requests: Vec<requests::Request>,
    /// Scoped thread key -> request ids already answered (queued,
    /// in flight, or done) in this epoch, so a duplicate respond
    /// dedups to the already-resolved outcome instead of
    /// dispatching twice. Cleared when a respond fails provably
    /// unsent, so a manual retry goes out again.
    respond_seen: HashMap<String, HashSet<String>>,
    /// True once the selected thread's history held a message in
    /// this selection: its provider is then locked.
    selected_has_messages: bool,
    /// Provably-unsent sends retained for an identical retry:
    /// `(scoped thread key, text)` -> the frozen pending chain
    /// (payloads, modes, choice) a peer preflight failure stopped
    /// before any dispatch. A resubmitted send with the same key,
    /// text, and choice reuses it verbatim — never fresh ids for a
    /// payload whose ids the peer never saw, and never spent ids
    /// after an uncertain attempt (those are dropped, not kept).
    retained: HashMap<(String, String), Pending>,
    /// `(started, supports_handoff, runtime_instance)` for the
    /// current selection, folded from every subscribed thread
    /// value by `handoff`.
    handoff_policy: handoff::Policy,
    /// True once the first snapshot of this selection was seen
    /// (the point a `Policy` event is first emitted).
    handoff_snapshot_seen: bool,
    /// Instance -> driver evidence from the last valid catalog
    /// outcome for the current selection (see `on_catalog_outcome`).
    /// Empty until such an outcome lands for the selected thread;
    /// cleared with the other per-selection state, so a gated
    /// cross-instance switch without proven same-driver evidence
    /// fails closed.
    catalog_drivers: HashMap<String, String>,
    /// Epoch (`directory_generation`) the retained driver map was
    /// fetched in; a later epoch never trusts it.
    catalog_drivers_generation: u64,
    /// Instance the retained outcome's `current` named when it
    /// landed (`None` when it named none, e.g. the fetch beat the
    /// first snapshot). Gate use requires this to still equal the
    /// live current instance: any mismatch fails closed instead
    /// of unlocking a driver switch on stale evidence.
    catalog_drivers_current: Option<String>,
}

impl Actor {
    fn emit(&self, event: Event) {
        {
            let mut queue = self
                .events
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            push_event(&mut queue, event);
        }
        // Notify only after the push, so a woken consumer always
        // finds the event queued. `notify_one` stores a permit
        // when nobody is parked, so an emit racing a drain can
        // never be missed by the next park.
        self.changed.notify_one();
    }

    fn emit_many(&mut self, events: Vec<Event>) {
        for event in events {
            if let Event::Shell { threads, .. } = &event {
                self.shell_threads = threads.clone();
            }
            if let Event::History {
                thread_id, messages, ..
            } = &event
            {
                if self.selected.as_deref() == Some(thread_id.as_str()) && !messages.is_empty() {
                    self.selected_has_messages = true;
                }
            }
            self.emit(event);
        }
    }

    /// The cached current model selection for one scoped key, from
    /// the decoder that owns it (the linked state for peer threads,
    /// the local state otherwise).
    fn current_model_for(&self, scoped: &str) -> Option<Value> {
        if is_peer_scoped(scoped, self.primary_env()) {
            self.linked_state.model_for_thread(scoped)
        } else {
            self.state.model_for_thread(scoped)
        }
    }

    /// Retained driver evidence usable against `current`, the
    /// selected thread's live selection: the map fetched in this
    /// epoch whose outcome named this same current instance. Any
    /// mismatch — a newer epoch, or a first snapshot that reached
    /// the decoder after the fetch landed (the outcome saw no
    /// current, or a different one) — yields no evidence, so a
    /// gated cross-instance switch fails closed instead of
    /// unlocking on stale drivers. Same-instance edits never
    /// consult this (see `model_switch_forbidden`).
    fn validated_drivers(
        &self,
        current: Option<&Value>,
    ) -> Option<&HashMap<String, String>> {
        if self.catalog_drivers_generation != self.directory_generation {
            return None;
        }
        let live = current.and_then(provider_instance);
        if self.catalog_drivers_current.as_deref() != live {
            return None;
        }
        Some(&self.catalog_drivers)
    }

    /// A usable model selection for launching in a project: the
    /// project's default, else its newest thread's cached model.
    fn project_model(&self, project_id: &str) -> Option<Value> {
        if let Some(model) = self.state.model_for_project(project_id) {
            return Some(model);
        }
        self.shell_threads
            .iter()
            .filter(|thread| thread.project_id == project_id)
            .filter_map(|thread| self.state.model_for_thread(&thread.id))
            .next()
    }

    /// Drop per-selection ephemeral state (request tracker, its
    /// visible list, answered-request dedup, provider-lock memory)
    /// when the selection or the session epoch changes.
    fn clear_ephemeral(&mut self) {
        self.requests_tracker = requests::Tracker::default();
        self.current_requests.clear();
        self.respond_seen.clear();
        self.selected_has_messages = false;
        self.retained.clear();
        self.handoff_policy = (false, false, None);
        self.handoff_snapshot_seen = false;
        self.catalog_drivers.clear();
        self.catalog_drivers_current = None;
    }

    /// Take back a retained provably-unsent send for an identical
    /// retry. The resubmission must carry the same scoped key and
    /// text (the map key) and the same choice it was built from;
    /// a different choice drops the retained payloads (their ids
    /// never reached a peer, so a fresh build is safe) and falls
    /// through to a fresh send.
    fn take_retained(
        &mut self,
        scoped: &str,
        text: &str,
        choice: Option<&catalog::Choice>,
    ) -> Option<Pending> {
        let key = (scoped.to_string(), text.to_string());
        let pending = self.retained.remove(&key)?;
        if pending.choice.as_ref() == choice {
            Some(pending)
        } else {
            None
        }
    }

    /// Invalidate one linked environment's cached direct client.
    fn invalidate_peer(&self, environment: &str) {
        self.peers.invalidate(environment);
    }

    /// Purge every cached direct peer client: the link set or the
    /// primary session changed, so no pairing minted for the old
    /// primary may be reused. In-flight flights holding the old
    /// cache discard their results through the peer generation.
    fn replace_peers(&mut self) {
        let mut envs: HashSet<String> = std::mem::take(&mut self.peer_envs);
        envs.extend(self.directory.peers.iter().map(|p| p.environment_id.clone()));
        if let Some(selected) = &self.selected {
            if let Some((env, _)) = crate::tree::linked(selected) {
                envs.insert(env);
            }
        }
        for env in &envs {
            self.peers.invalidate(env);
        }
        self.peers = peer::Peers::default();
    }

    /// Forget one answered-request dedup entry (a respond that
    /// provably did not land may be answered again).
    fn forget_respond_seen(&mut self, thread_id: &str, request_id: &str) {
        if let Some(seen) = self.respond_seen.get_mut(thread_id) {
            seen.remove(request_id);
        }
    }

    fn emit_response(&self, thread_id: &str, request_id: &str, error: Option<String>) {
        self.emit(Event::Response {
            thread_id: thread_id.to_string(),
            request_id: request_id.to_string(),
            error,
        });
    }

    fn connected(&self) -> bool {
        self.client.is_some() && !self.down
    }

    /// The connected server's environment id, when one is adopted.
    fn primary_env(&self) -> Option<&str> {
        self.endpoint.as_ref().map(|e| e.environment_id.as_str())
    }

    fn emit_directory(&self) {
        self.emit(Event::Directory(self.directory.clone()));
    }

    /// Clear the cached directory and invalidate in-flight peer
    /// fetches, without emitting: callers that switch servers emit
    /// the empty directory themselves at the right point.
    fn reset_directory(&mut self) {
        self.directory = crate::tree::Directory::default();
        self.directory_generation = self.directory_generation.wrapping_add(1);
        self.suites_seen = false;
        self.peers_seen = false;
    }

    /// Spawn the nonblocking peer fetch for the current connection
    /// epoch, stamped with the next fetch id so an older fetch
    /// finishing late is dropped. `publish` marks an explicit
    /// refresh whose result goes out even before the first suites
    /// snapshot. A slow or refused call never delays `Connected`
    /// or shell traffic.
    ///
    /// The first fetch of an epoch (`peers_seen` false) is staged:
    /// both sources start together, the names outcome is reported
    /// as soon as it lands (stored rows only, no probe), and the
    /// probed merge follows under the same fetch id when `list`
    /// lands — skipped when `list` failed, since the names already
    /// stand as the fallback. A later fetch reports the merge once,
    /// so a refresh never downgrades probed statuses to `unknown`
    /// while it runs.
    fn spawn_peers_fetch(&mut self, publish: bool) {
        if !self.connected() {
            return;
        }
        let Some(client) = self.client.clone() else {
            return;
        };
        self.peers_fetch_seq = self.peers_fetch_seq.wrapping_add(1);
        let generation = self.directory_generation;
        let fetch_id = self.peers_fetch_seq;
        let initial = !self.peers_seen;
        let tx = self.peers_tx.clone();
        if initial {
            let names_client = client.clone();
            tokio::spawn(async move {
                let list_client = client.clone();
                let list_task =
                    tokio::spawn(async move { directory::fetch_peer_list(&list_client).await });
                let names = directory::fetch_peer_names(&names_client).await;
                if let Some(peers) = &names {
                    let _ = tx.send(PeersOutcome {
                        generation,
                        fetch_id,
                        publish,
                        peers: Some(peers.clone()),
                    });
                }
                let listed: Option<Vec<crate::tree::Peer>> =
                    list_task.await.unwrap_or_default();
                // Names already stand when `list` failed; only a
                // landed list, or both sources failing, changes the
                // outcome (the latter resolves loading visibly).
                if listed.is_some() || names.is_none() {
                    let _ = tx.send(PeersOutcome {
                        generation,
                        fetch_id,
                        publish,
                        peers: directory::merge_peer_sources(names, listed),
                    });
                }
            });
        } else {
            tokio::spawn(async move {
                let peers = directory::fetch_peers(&client).await;
                let _ = tx.send(PeersOutcome {
                    generation,
                    fetch_id,
                    publish,
                    peers,
                });
            });
        }
    }

    fn on_peers_outcome(&mut self, outcome: PeersOutcome) {
        if outcome.generation != self.directory_generation
            || outcome.fetch_id != self.peers_fetch_seq
        {
            return; // stale epoch or superseded fetch: drop older result
        }
        match outcome.peers {
            Some(peers) => {
                // An environment that vanished from the directory
                // was unlinked on the primary: purge its cached
                // direct client so no later write can ride a dead
                // link (reads may still relay only while named).
                for old in &self.directory.peers {
                    if !peers.iter().any(|p| p.environment_id == old.environment_id) {
                        self.invalidate_peer(&old.environment_id);
                        self.peer_envs.remove(&old.environment_id);
                    }
                }
                self.directory.peers = peers;
                self.peers_seen = true;
                // Never publish an empty-suites directory on a peer
                // fetch's say-so: until the first suites snapshot,
                // the peers simply ride along with it (an explicit
                // refresh publishes regardless). A suites snapshot
                // held for this first outcome publishes here with
                // its peers beside it.
                if self.suites_seen || outcome.publish {
                    self.emit_directory();
                }
            }
            None => {
                // Both sources failed: resolve loading with the
                // cached directory and a visible failure, and mark
                // the initial directory resolved so a held suites
                // snapshot is not trapped behind a dead fetch. The
                // next refresh retries; the connection itself is fine.
                self.peers_seen = true;
                self.emit_directory();
                self.emit(Event::Error(PEERS_LOAD_FAILED_REASON.to_string()));
            }
        }
    }

    /// One suites stream value: a decoded snapshot replaces the
    /// cached suites and publishes the directory (carrying any
    /// peers already fetched); a malformed value is an accessory
    /// failure and keeps everything as it was. The first snapshot
    /// of an epoch is held until the initial peer fetch resolves
    /// (the names outcome, one round trip): publishing it beside
    /// still-empty peers would disable every remote member as
    /// `Not linked` until the fetch lands. The peer outcome then
    /// publishes suites and peers together, in either arrival
    /// order.
    fn on_suites_value(&mut self, value: &Value) {
        if let Some(suites) = directory::decode_suites_value(value) {
            self.directory.suites = suites;
            self.suites_seen = true;
            if self.peers_seen {
                self.emit_directory();
            }
        }
    }

    /// Suites stream loss: the subscription is gone (a refresh or
    /// reconnect resubscribes), cached suites stay published, and
    /// the loss is visible with a retry path instead of silent.
    fn on_suites_stream_error(&mut self) {
        self.suites_sub = None;
        self.emit(Event::Error(SUITES_STREAM_LOST_REASON.to_string()));
    }

    /// Spawn one bounded catalog fetch off the actor. An empty
    /// `scoped` asks the primary (project/new); a peer-scoped key
    /// fetches on that environment's verified direct client (never
    /// the primary, never the relay); a local key on the primary.
    /// The outcome lands on the catalog channel tagged with the
    /// epoch and fetch stamp, so a stale fetch cannot publish.
    /// Callers check `connected()` first; a missing client here
    /// simply spawns nothing.
    fn spawn_catalog_fetch(&mut self, scoped: &str, require_selected: bool) {
        let Some(primary) = self.client.clone() else {
            return;
        };
        let route = if scoped.is_empty() {
            Route::Primary
        } else {
            match classify_route(scoped, self.primary_env()) {
                Ok(route) => route,
                Err(_) => return,
            }
        };
        if let Route::Peer(env) = &route {
            self.peer_envs.insert(env.clone());
        }
        self.catalog_fetch_seq = self.catalog_fetch_seq.wrapping_add(1);
        let generation = self.directory_generation;
        let fetch_id = self.catalog_fetch_seq;
        let thread_id = scoped.to_string();
        let tx = self.catalog_tx.clone();
        match route {
            Route::Primary => {
                tokio::spawn(async move {
                    let catalog = catalog::fetch(&primary).await.ok();
                    let _ = tx.send(CatalogOutcome {
                        generation,
                        fetch_id,
                        thread_id,
                        require_selected,
                        catalog,
                    });
                });
            }
            Route::Peer(env) => {
                let peers = self.peers.clone();
                tokio::spawn(async move {
                    let catalog = match peers.client(&primary, &env).await {
                        Ok(client) => catalog::fetch(&client).await.ok(),
                        Err(_) => None,
                    };
                    let _ = tx.send(CatalogOutcome {
                        generation,
                        fetch_id,
                        thread_id,
                        require_selected,
                        catalog,
                    });
                });
            }
        }
    }

    fn on_catalog_outcome(&mut self, outcome: CatalogOutcome) {
        if outcome.generation != self.directory_generation
            || outcome.fetch_id != self.catalog_fetch_seq
        {
            return; // stale epoch or superseded fetch
        }
        if outcome.require_selected
            && self.selected.as_deref() != Some(outcome.thread_id.as_str())
        {
            return; // the selection moved on while fetching
        }
        let current = if outcome.thread_id.is_empty() {
            None
        } else {
            self.current_model_for(&outcome.thread_id)
        };
        // Retain driver evidence only from a valid outcome for the
        // selected thread: empty-key (project/new) catalogs and
        // other threads' fetches never populate it. A failed fetch
        // for the selected thread clears prior evidence so it can
        // never unlock a switch it did not just prove. The outcome's
        // `current` is read at land time and may prove stale when
        // the first snapshot arrives after it (then it names no
        // instance): `validated_drivers` re-checks it against the
        // live selection, so that mismatch fails closed.
        if !outcome.thread_id.is_empty()
            && self.selected.as_deref() == Some(outcome.thread_id.as_str())
        {
            match &outcome.catalog {
                Some(catalog) => {
                    self.catalog_drivers = catalog
                        .providers
                        .iter()
                        .filter_map(|provider| {
                            let driver = provider.driver.trim();
                            if provider.id.trim().is_empty() || driver.is_empty() {
                                None
                            } else {
                                Some((provider.id.clone(), driver.to_string()))
                            }
                        })
                        .collect();
                    self.catalog_drivers_generation = outcome.generation;
                    self.catalog_drivers_current = current
                        .as_ref()
                        .and_then(provider_instance)
                        .map(str::to_string);
                }
                None => {
                    self.catalog_drivers.clear();
                    self.catalog_drivers_current = None;
                }
            }
        }
        // Fold the same verified catalog into the decoders'
        // instance->driver evidence so shell rows resolve `driver`
        // (the fetch itself already verified the environment). A
        // peer-scoped outcome lands only on the exact selection it
        // was fetched for — never seeded into the shared linked
        // decoder of another environment — and its events carry no
        // synthetic `Shell`, with `Metadata` remapped to the exact
        // scoped key. Local/empty-key outcomes are primary-catalog
        // evidence and refresh the local rows.
        if let Some(catalog) = &outcome.catalog {
            let drivers: HashMap<String, String> = catalog
                .providers
                .iter()
                .filter_map(|provider| {
                    let driver = provider.driver.trim();
                    let id = provider.id.trim();
                    if id.is_empty() || driver.is_empty() {
                        None
                    } else {
                        Some((id.to_string(), driver.to_string()))
                    }
                })
                .collect();
            if is_peer_scoped(&outcome.thread_id, self.primary_env()) {
                if self.selected.as_deref() == Some(outcome.thread_id.as_str()) {
                    let mut events = self.linked_state.apply_drivers(drivers);
                    events.retain(|event| !matches!(event, Event::Shell { .. }));
                    for event in &mut events {
                        if let Event::Metadata { thread_id, .. } = event {
                            *thread_id = outcome.thread_id.clone();
                        }
                    }
                    self.emit_many(events);
                }
            } else {
                let events = self.state.apply_drivers(drivers);
                self.emit_many(events);
            }
        }
        self.emit(Event::Catalog {
            thread_id: outcome.thread_id,
            catalog: outcome.catalog,
            current,
        });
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
        self.suites_sub = None;
        self.thread_sub = None;
        self.directory_generation = self.directory_generation.wrapping_add(1);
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
        let pending_reason = safe_error(error);
        let visible = repair_message(error);
        self.stop_session(&pending_reason, visible).await;
    }

    /// Stop the session with a visible error and the full terminal
    /// teardown (pending items failed honestly, client closed, all
    /// selected/shell/directory state cleared, no reconnect timer).
    /// `pending_reason` words never-dispatched rejections;
    /// `visible` is the `Error` the user sees. Saved credentials on
    /// disk are untouched: a later explicit resume may retry, but
    /// the reconnect timer never repeats a spent exchange.
    async fn stop_session(&mut self, pending_reason: &str, visible: String) {
        self.want_connected = false;
        self.down = false;
        self.reconnect_due = None;
        self.terminate_all_pending(pending_reason);
        self.shell_sub = None;
        self.suites_sub = None;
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
        self.linked_state = decode::State::default();
        self.clear_ephemeral();
        self.replace_peers();
        self.reset_directory();
        self.emit(Event::Disconnected);
        self.emit_directory();
        self.emit(Event::Error(visible));
    }

    /// Stop after a failed remembered-code resume in a reconnect
    /// attempt. The one permitted exchange is spent (or no code
    /// matched): stop visibly instead of letting the reconnect timer
    /// exchange again. Identity and typed terminal kinds keep the
    /// exact terminal-shutdown wording; every other classified
    /// failure (transient exchange failure included, code retained
    /// by the transport) stops with its own safe message. A manual
    /// `Retry` is the only way back, through a fresh resume.
    async fn stop_for_resume_failure(&mut self, reason: &str, expected_env: &str) {
        match resume_stop(reason, expected_env) {
            ResumeStop::Terminal(error) => self.terminal_shutdown(&error).await,
            ResumeStop::Visible(visible) => self.stop_session(reason, visible).await,
        }
    }

    /// Resubscribe after a reconnect that may have minted a fresh
    /// token, stopping visibly instead of letting the timer
    /// exchange again when that resubscribe fails. A terminal
    /// failure has already stopped the session inside
    /// `resubscribe_after_reconnect` (`want_connected` false), so
    /// it is never stopped twice; an unchanged token keeps the
    /// ordinary reconnect backoff.
    async fn resubscribe_exchanged(&mut self, token_changed: bool) -> bool {
        let resubscribed = self.resubscribe_after_reconnect().await;
        if !resubscribed && token_changed && self.want_connected {
            self.stop_session(
                RESUBSCRIBE_AFTER_EXCHANGE_REASON,
                RESUBSCRIBE_AFTER_EXCHANGE_REASON.to_string(),
            )
            .await;
        }
        resubscribed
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

    /// Spawn one dispatch of a frozen payload chain. The pending
    /// copy stays in `inflight` until the outcome lands, so
    /// ambiguous loss keeps the identical payloads for replay. The
    /// dispatch itself is time-bounded inside `commands::dispatch`,
    /// so a stalled send resolves as a transport failure instead
    /// of hanging the lane forever. A peer-routed chain first
    /// acquires the verified direct client inside the task (the
    /// peer module probes a cached-but-closed client there); a
    /// failure to obtain one is `PeerUnavailable` — provably
    /// unsent, reported restorable, never uncertain.
    fn launch_one(&mut self, mut pending: Pending) {
        let Some(primary) = self.client.clone() else {
            self.queue.push_front(pending);
            return;
        };
        pending.attempts = pending.attempts.saturating_add(1);
        self.next_seq = self.next_seq.wrapping_add(1);
        let seq = self.next_seq;
        let steps = pending.steps();
        let route = pending.route.clone();
        self.inflight.push(InFlight { seq, pending });
        let tx = self.dispatch_tx.clone();
        match route {
            Route::Primary => {
                tokio::spawn(async move {
                    let result = run_chain(&primary, &steps).await;
                    let _ = tx.send(DispatchOutcome { seq, result });
                });
            }
            Route::Peer(env) => {
                let peers = self.peers.clone();
                tokio::spawn(async move {
                    let result = match peers.client(&primary, &env).await {
                        Ok(client) => run_chain(&client, &steps).await,
                        Err(reason) => {
                            let bounded: String = reason.chars().take(200).collect();
                            DispatchResult::PeerUnavailable(
                                if bounded.trim().is_empty() {
                                    PEER_UNAVAILABLE_REASON.to_string()
                                } else {
                                    bounded
                                },
                            )
                        }
                    };
                    let _ = tx.send(DispatchOutcome { seq, result });
                });
            }
        }
    }

    /// Report a queued item whose attempts are spent without
    /// dispatching it again, by kind and by whether its main
    /// payload was ever attempted.
    fn emit_pending_exhausted(&self, pending: &Pending) {
        match &pending.kind {
            PendingKind::Send { thread_id, text } => {
                if pending.main_attempted {
                    self.emit(Event::Uncertain {
                        thread_id: thread_id.clone(),
                        text: text.clone(),
                        reason: UNCERTAIN_SEND.to_string(),
                    });
                } else {
                    self.emit(Event::Rejected {
                        thread_id: thread_id.clone(),
                        text: text.clone(),
                        reason: MODES_FAILED_REASON.to_string(),
                    });
                }
            }
            PendingKind::Create { .. } => {
                self.emit(Event::Error(uncertain_message(&pending.kind).to_string()));
            }
            PendingKind::Cancel { .. } => {
                self.emit(Event::Error(UNCERTAIN_CANCEL.to_string()));
            }
            PendingKind::Respond {
                thread_id,
                request_id,
            } => {
                self.emit_response(thread_id, request_id, Some(UNCERTAIN_RESPOND_REASON.to_string()));
            }
        }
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
                    self.emit_pending_exhausted(&pending);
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
                self.emit_pending_exhausted(&pending);
                continue;
            }
            self.launch_one(pending);
            return;
        }
    }

    /// Mark one respond done: drop it from the visible list the
    /// session holds (the tracker stream confirms server-side).
    fn note_respond_done(&mut self, thread_id: &str, request_id: &str) {
        if self.selected.as_deref() == Some(thread_id) {
            self.current_requests.retain(|r| r.id != request_id);
        }
    }

    async fn handle_outcome(&mut self, outcome: DispatchOutcome) {
        let Some(pos) = self.inflight.iter().position(|i| i.seq == outcome.seq) else {
            return; // stale: already queued, terminated, or superseded
        };
        let mut item = self.inflight.remove(pos);
        let main_index = item.pending.pre.len();
        match outcome.result {
            DispatchResult::Ok => {
                match &item.pending.kind {
                    PendingKind::Send { thread_id, .. } => {
                        self.emit(Event::Sent(thread_id.clone()))
                    }
                    PendingKind::Create { thread_id } => {
                        self.emit(Event::Created(thread_id.clone()))
                    }
                    PendingKind::Cancel { .. } => {}
                    PendingKind::Respond {
                        thread_id,
                        request_id,
                    } => {
                        let (thread_id, request_id) = (thread_id.clone(), request_id.clone());
                        self.note_respond_done(&thread_id, &request_id);
                        self.emit_response(&thread_id, &request_id, None);
                    }
                }
                self.try_launch();
            }
            DispatchResult::PeerUnavailable(reason) => {
                // The peer could not be obtained before any dispatch
                // of THIS launch. If an earlier launch already
                // attempted the main payload, that payload may have
                // committed: the send is uncertain (shown, never
                // re-offered for a fresh retry) whatever this
                // preflight found. Only a chain whose main payload
                // was never attempted is provably unsent: it refuses
                // restorably with the peer module's fixed reason,
                // and a send's frozen pending is retained so the
                // UI's retry resends the identical ids.
                let attempted_before = item.pending.main_attempted;
                item.pending.attempts = item.pending.attempts.saturating_sub(1);
                let retain_key = match &item.pending.kind {
                    PendingKind::Send { thread_id, text } if !attempted_before => {
                        Some((thread_id.clone(), text.clone()))
                    }
                    _ => None,
                };
                match &item.pending.kind {
                    PendingKind::Send { thread_id, text } => {
                        if attempted_before {
                            self.emit(Event::Uncertain {
                                thread_id: thread_id.clone(),
                                text: text.clone(),
                                reason: UNCERTAIN_SEND.to_string(),
                            });
                        } else {
                            self.emit(Event::Rejected {
                                thread_id: thread_id.clone(),
                                text: text.clone(),
                                reason,
                            });
                        }
                    }
                    PendingKind::Create { .. } => {
                        if attempted_before {
                            self.emit(Event::Error(UNCERTAIN_SEND.to_string()));
                        } else {
                            self.emit(Event::Error(format!(
                                "thread creation failed: {reason}"
                            )));
                        }
                    }
                    PendingKind::Cancel { .. } => {
                        if attempted_before {
                            self.emit(Event::Error(UNCERTAIN_CANCEL.to_string()));
                        } else {
                            self.emit(Event::Error(reason));
                        }
                    }
                    PendingKind::Respond {
                        thread_id,
                        request_id,
                    } => {
                        let (thread_id, request_id) = (thread_id.clone(), request_id.clone());
                        if attempted_before {
                            self.emit_response(
                                &thread_id,
                                &request_id,
                                Some(UNCERTAIN_RESPOND_REASON.to_string()),
                            );
                        } else {
                            self.forget_respond_seen(&thread_id, &request_id);
                            self.emit_response(&thread_id, &request_id, Some(reason));
                        }
                    }
                }
                if let Some(key) = retain_key {
                    // Bound the retention: dropping provably-unsent
                    // payloads is safe (a fresh retry then builds
                    // fresh ids the peer never saw).
                    if self.retained.len() >= 32 {
                        self.retained.clear();
                    }
                    let pending = item.pending.clone();
                    self.retained.insert(key, pending);
                }
                self.try_launch();
            }
            DispatchResult::Failed { index, error } => {
                // A main payload attempted by an EARLIER launch may
                // already be committed: no outcome of this launch —
                // preflight, pre-mode failure, or refusal — may
                // restore it as a fresh retry. Only this launch's
                // own definite refusal (nothing attempted before)
                // proves the text unsent.
                let attempted_before = item.pending.main_attempted;
                if index >= main_index {
                    item.pending.main_attempted = true;
                }
                // An answer to a request another client already
                // resolved is success-equivalent: no retry, no
                // visible error, deduped against later answers.
                if matches!(item.pending.kind, PendingKind::Respond { .. })
                    && requests::already_resolved(&error)
                {
                    if let PendingKind::Respond {
                        thread_id,
                        request_id,
                    } = &item.pending.kind
                    {
                        let (thread_id, request_id) = (thread_id.clone(), request_id.clone());
                        self.note_respond_done(&thread_id, &request_id);
                        self.emit_response(&thread_id, &request_id, None);
                    }
                    self.try_launch();
                    return;
                }
                let is_peer = matches!(item.pending.route, Route::Peer(_));
                if is_peer && (ambiguous(&error) || terminal(&error)) {
                    if let Route::Peer(env) = &item.pending.route {
                        self.invalidate_peer(env);
                    }
                }
                let action = if is_peer {
                    peer_failure_action(&error, item.pending.attempts)
                } else {
                    failure_action(&error, item.pending.attempts)
                };
                // Where in the chain the failure landed: before the
                // main payload the text provably never went out;
                // after it (create modes) the main step landed.
                #[derive(PartialEq)]
                enum Stage {
                    Pre,
                    Main,
                    Post,
                }
                let stage = if index < main_index {
                    Stage::Pre
                } else if index == main_index {
                    Stage::Main
                } else {
                    Stage::Post
                };
                match action {
                    FailureAction::Terminal => {
                        // Primary route only (peer terminals map to
                        // Definite above). Put the item back so
                        // termination reports it by its stage, never
                        // as a fresh rejection when attempted.
                        let seq = item.seq;
                        self.inflight.push(InFlight {
                            seq,
                            pending: item.pending,
                        });
                        self.terminal_shutdown(&error).await;
                    }
                    FailureAction::Definite => {
                        let reason = safe_error(&error);
                        match (&item.pending.kind, &stage) {
                            (PendingKind::Send { thread_id, text }, _)
                                if attempted_before =>
                            {
                                self.emit(Event::Uncertain {
                                    thread_id: thread_id.clone(),
                                    text: text.clone(),
                                    reason: UNCERTAIN_SEND.to_string(),
                                });
                            }
                            (PendingKind::Create { thread_id }, Stage::Post)
                                if attempted_before =>
                            {
                                self.emit(Event::Created(thread_id.clone()));
                                self.emit(Event::Error(UNCERTAIN_MODES_REASON.to_string()));
                            }
                            (PendingKind::Create { .. }, _) if attempted_before => {
                                self.emit(Event::Error(UNCERTAIN_SEND.to_string()));
                            }
                            (PendingKind::Cancel { .. }, _) if attempted_before => {
                                self.emit(Event::Error(UNCERTAIN_CANCEL.to_string()));
                            }
                            (
                                PendingKind::Respond {
                                    thread_id,
                                    request_id,
                                },
                                _,
                            ) if attempted_before => {
                                self.emit_response(
                                    thread_id,
                                    request_id,
                                    Some(UNCERTAIN_RESPOND_REASON.to_string()),
                                );
                            }
                            (PendingKind::Send { thread_id, text }, _) => {
                                self.emit(Event::Rejected {
                                    thread_id: thread_id.clone(),
                                    text: text.clone(),
                                    reason,
                                });
                            }
                            (PendingKind::Create { thread_id }, Stage::Post) => {
                                self.emit(Event::Created(thread_id.clone()));
                                self.emit(Event::Error(reason));
                            }
                            (PendingKind::Create { .. }, _) => {
                                self.emit(Event::Error(format!(
                                    "thread creation failed: {reason}"
                                )));
                            }
                            (PendingKind::Cancel { .. }, _) => self.emit(Event::Error(reason)),
                            (
                                PendingKind::Respond {
                                    thread_id,
                                    request_id,
                                },
                                _,
                            ) => {
                                let (thread_id, request_id) =
                                    (thread_id.clone(), request_id.clone());
                                self.forget_respond_seen(&thread_id, &request_id);
                                self.emit_response(&thread_id, &request_id, Some(reason));
                            }
                        }
                        self.try_launch();
                    }
                    FailureAction::Exhausted => {
                        match (&item.pending.kind, &stage) {
                            (PendingKind::Send { thread_id, text }, _)
                                if attempted_before =>
                            {
                                self.emit(Event::Uncertain {
                                    thread_id: thread_id.clone(),
                                    text: text.clone(),
                                    reason: UNCERTAIN_SEND.to_string(),
                                });
                            }
                            (
                                PendingKind::Respond {
                                    thread_id,
                                    request_id,
                                },
                                _,
                            ) if attempted_before => {
                                self.emit_response(
                                    thread_id,
                                    request_id,
                                    Some(UNCERTAIN_RESPOND_REASON.to_string()),
                                );
                            }
                            (PendingKind::Send { thread_id, text }, Stage::Pre) => {
                                self.emit(Event::Rejected {
                                    thread_id: thread_id.clone(),
                                    text: text.clone(),
                                    reason: MODES_FAILED_REASON.to_string(),
                                });
                            }
                            (PendingKind::Send { thread_id, text }, _) => {
                                self.emit(Event::Uncertain {
                                    thread_id: thread_id.clone(),
                                    text: text.clone(),
                                    reason: UNCERTAIN_SEND.to_string(),
                                });
                            }
                            (PendingKind::Create { thread_id }, Stage::Post) => {
                                self.emit(Event::Created(thread_id.clone()));
                                self.emit(Event::Error(UNCERTAIN_MODES_REASON.to_string()));
                            }
                            (
                                PendingKind::Respond {
                                    thread_id,
                                    request_id,
                                },
                                _,
                            ) => {
                                let (thread_id, request_id) =
                                    (thread_id.clone(), request_id.clone());
                                self.forget_respond_seen(&thread_id, &request_id);
                                self.emit_response(
                                    &thread_id,
                                    &request_id,
                                    Some(UNCERTAIN_RESPOND_REASON.to_string()),
                                );
                            }
                            _ => {
                                self.emit(Event::Error(
                                    uncertain_message(&item.pending.kind).to_string(),
                                ));
                            }
                        }
                        self.try_launch();
                    }
                    FailureAction::RetryPending => {
                        // Identical frozen chain, back at the head so
                        // nothing queued behind it can overtake it.
                        // A primary transport loss marks the outage
                        // (reconnect replays it); a peer loss only
                        // invalidated that peer above — the primary
                        // session is untouched either way.
                        let pending = item.pending;
                        self.queue.push_front(pending);
                        if !is_peer && ambiguous(&error) && self.want_connected && !self.down {
                            self.mark_outage();
                        }
                        self.try_launch();
                    }
                }
            }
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

    fn terminate_pending(&mut self, item: Pending, reason: &str) {
        // `main_attempted` is the line: a main payload that was
        // dispatched may be committed server-side (uncertain,
        // never re-offered), while a chain stopped in its pre
        // payloads (mode edits) provably never sent its text.
        match item.kind {
            PendingKind::Send { thread_id, text } => {
                if item.main_attempted {
                    self.emit(Event::Uncertain {
                        thread_id,
                        text,
                        reason: UNCERTAIN_SEND.to_string(),
                    });
                } else {
                    self.emit(Event::Rejected {
                        thread_id,
                        text,
                        reason: reason.to_string(),
                    });
                }
            }
            PendingKind::Create { thread_id } => {
                if item.main_attempted {
                    self.emit(Event::Error(UNCERTAIN_SEND.to_string()));
                } else {
                    self.emit(Event::Error(format!("thread creation failed: {reason}")));
                }
                let _ = thread_id;
            }
            PendingKind::Cancel { .. } => {
                if item.main_attempted || item.attempts > 0 {
                    self.emit(Event::Error(UNCERTAIN_CANCEL.to_string()));
                } else {
                    self.emit(Event::Error(reason.to_string()));
                }
            }
            PendingKind::Respond {
                thread_id,
                request_id,
            } => {
                // Termination means this answer did not prove out:
                // forget the dedup entry unless the main payload
                // may have landed (then a duplicate answer dedups
                // to already-resolved instead of dispatching).
                if !item.main_attempted {
                    self.forget_respond_seen(&thread_id, &request_id);
                }
                if item.main_attempted {
                    self.emit_response(
                        &thread_id,
                        &request_id,
                        Some(UNCERTAIN_RESPOND_REASON.to_string()),
                    );
                } else {
                    self.emit_response(&thread_id, &request_id, Some(reason.to_string()));
                }
            }
        }
    }

    async fn subscribe_shell(&mut self) -> Result<(), kcode_rpc::Error> {
        let client = self.client.clone().ok_or(kcode_rpc::Error::Disconnected)?;
        let sub = client.subscribe(TAG_SUBSCRIBE_SHELL, json!({})).await?;
        self.shell_sub = Some(sub);
        Ok(())
    }

    /// Subscribe the suites stream beside the shell. Accessory: a
    /// failure here never drops the connection (the shell path owns
    /// outage decisions), and `RefreshDirectory` resubscribes later.
    async fn subscribe_suites(&mut self) -> Result<(), kcode_rpc::Error> {
        let client = self.client.clone().ok_or(kcode_rpc::Error::Disconnected)?;
        let sub = client
            .subscribe(directory::TAG_SUITES_SUBSCRIBE, json!({}))
            .await?;
        self.suites_sub = Some(sub);
        Ok(())
    }

    async fn subscribe_thread(&mut self, thread_id: &str) -> Result<(), kcode_rpc::Error> {
        let client = self.client.clone().ok_or(kcode_rpc::Error::Disconnected)?;
        // Defense in depth (Select refuses these first): an escaped
        // primary NUL key never reaches either subscription tag.
        if is_escaped_primary_key(thread_id, self.primary_env()) {
            crate::diagnostics::record("subscribe-error", Some(thread_id));
            return Err(kcode_rpc::Error::Protocol(
                INVALID_THREAD_KEY_REASON.to_string(),
            ));
        }
        crate::diagnostics::record("subscribe", Some(thread_id));
        // `thread_id` is the scoped key: peer-linked keys subscribe
        // through the relay tag with the decoded pair, local keys
        // (and the escaped primary form) on the orchestration tag
        // with the raw id. The scoped key itself is what the actor
        // keeps in `thread_sub_id`/`selected` throughout.
        let (tag, payload) = thread_subscription(thread_id, self.primary_env());
        let sub = match client.subscribe(tag, payload).await {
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
        self.suites_sub = None;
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
        self.linked_state = decode::State::default();
        self.clear_ephemeral();
        self.replace_peers();
        self.reset_directory();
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
        // Accessory directory: subscribe suites and start the peer
        // fetch beside the shell. Failures here never outrages the
        // fresh connection; the snapshot/fetch outcomes publish the
        // directory when they land, after `Connected`.
        let _ = self.subscribe_suites().await;
        self.spawn_peers_fetch(false);
        self.emit(self.connected_event());
    }

    /// After a socket reconnect on the same session: resubscribe the
    /// shell and the selected thread (fresh snapshots re-deliver),
    /// announce Connected again, then replay queued sends identically.
    async fn resubscribe_after_reconnect(&mut self) -> bool {
        self.shell_sub = None;
        self.suites_sub = None;
        self.thread_sub = None;
        self.directory_generation = self.directory_generation.wrapping_add(1);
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
        // Accessory, like the shell resubscribe above but never
        // outage-causing: a suites failure leaves the directory
        // stream absent until the next reconnect or refresh.
        let _ = self.subscribe_suites().await;
        // A refused thread resubscribe is held until after the
        // `Connected` announcement: the UI drops same-batch events
        // preceding its epoch boundary, so the scoped error must
        // land after `Connected` to stay visible.
        let mut thread_error: Option<Event> = None;
        if let Some(thread_id) = self.selected.clone() {
            if is_escaped_primary_key(&thread_id, self.primary_env()) {
                // Selected while no primary was known, now proven
                // to be the primary's own NUL form: refuse it like
                // Select would, clear the selection, subscribe
                // nowhere (neither tag is correct for this key).
                self.selected = None;
                self.thread_sub_id.clear();
                thread_error = Some(Event::ThreadError {
                    thread_id,
                    reason: INVALID_THREAD_KEY_REASON.to_string(),
                });
            } else {
                match self.subscribe_thread(&thread_id).await {
                    Ok(()) => {
                        // Restored selection is live again: refresh
                        // its catalog like a fresh select.
                        self.spawn_catalog_fetch(&thread_id, true);
                    }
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
        }
        self.down = false;
        self.reset_backoff();
        self.spawn_peers_fetch(false);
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
                        // Remembered-code resume: one bearer-401
                        // re-exchange at most (inside `resume_saved`),
                        // and the returned token is always persisted.
                        return match poc::resume_saved(&self.home, &found, &token).await {
                            Ok(client) => {
                                let new_token = client.token().to_string();
                                let token_changed = new_token != token;
                                // Persist before adopting: a session
                                // whose fresh token cannot be stored
                                // is closed and failed visibly, never
                                // adopted on a silent save loss.
                                let saved = poc::save(
                                    &self.home,
                                    &Saved {
                                        endpoint: found.clone(),
                                        token: new_token,
                                    },
                                );
                                match saved {
                                    Ok(()) => {
                                        self.client = Some(client);
                                        self.endpoint = Some(found);
                                        self.resubscribe_exchanged(token_changed).await
                                    }
                                    Err(reason) => {
                                        let _ = client.close().await;
                                        self.stop_session(&reason, reason.clone()).await;
                                        false
                                    }
                                }
                            }
                            // Discovery just succeeded on this origin,
                            // so this failure is past the descriptor
                            // gate: the one permitted exchange may be
                            // spent. Stop visibly (classified) instead
                            // of exchanging again on every timer tick;
                            // the remembered code is retained on
                            // transient failures for a manual retry.
                            Err(reason) => {
                                let expected = old_endpoint.environment_id.clone();
                                self.stop_for_resume_failure(&reason, &expected).await;
                                false
                            }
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
        let token = old_client.token().to_string();
        match old_client.reconnect().await {
            Ok(()) => self.resubscribe_after_reconnect().await,
            // Same-port bearer revoked (401): the plain reconnect
            // can never succeed with this token, but a remembered
            // permanent code may mint a fresh one. Exactly one
            // `resume_saved` attempt (bearer first, at most one
            // exchange inside it); any failure stops visibly and
            // classified instead of looping on the timer.
            Err(error) if error.status() == Some(401) => {
                match poc::resume_saved(&self.home, &old_endpoint, &token).await {
                    Ok(client) => {
                        let new_token = client.token().to_string();
                        let token_changed = new_token != token;
                        // Persist before adopting (see the
                        // port-change path): close and stop visibly
                        // on a save failure instead of adopting a
                        // session whose token would be lost.
                        let saved = poc::save(
                            &self.home,
                            &Saved {
                                endpoint: old_endpoint.clone(),
                                token: new_token,
                            },
                        );
                        match saved {
                            Ok(()) => {
                                self.client = Some(client);
                                self.endpoint = Some(old_endpoint);
                                self.resubscribe_exchanged(token_changed).await
                            }
                            Err(reason) => {
                                let _ = client.close().await;
                                self.stop_session(&reason, reason.clone()).await;
                                false
                            }
                        }
                    }
                    Err(reason) => {
                        let expected = old_endpoint.environment_id.clone();
                        self.stop_for_resume_failure(&reason, &expected).await;
                        false
                    }
                }
            }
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
        // `pair_remember` pairs as `pair` does and additionally
        // persists a permanent code for later 401 re-exchanges; the
        // returned token is saved below exactly as before.
        let client = match poc::pair_remember(&self.home, &endpoint, code).await {
            Ok(client) => client,
            Err(reason) => {
                self.emit(Event::Error(reason));
                return;
            }
        };
        // Persist before adopting: on a save failure the fresh
        // client is closed and the failure shown, never adopted on
        // a token that would silently vanish on restart.
        if let Err(reason) = poc::save(
            &self.home,
            &Saved {
                endpoint: endpoint.clone(),
                token: client.token().to_string(),
            },
        ) {
            let _ = client.close().await;
            self.emit(Event::Error(reason));
            return;
        }
        self.adopt_fresh(client, endpoint).await;
    }

    /// Discovery plus saved-session report, as `Discover` emits and
    /// as a saved-less `AutoResume` falls back to.
    async fn do_discover(&mut self) {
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
        self.resume_with_saved(saved).await;
    }

    async fn resume_with_saved(&mut self, saved: Saved) {
        // Failure paths below re-emit `Saved(Some(origin))` after
        // their error so the panel can offer Resume/Forget for the
        // still-saved session (transient and discovery failures
        // included). Nothing saved-related is emitted before the
        // outcome is known: on success `Connected` alone lands, so
        // the connect screen never flashes a stale saved panel.
        let saved_origin = saved.endpoint.origin.clone();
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
                    self.emit(Event::Saved(Some(saved_origin.clone())));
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
                    self.linked_state = decode::State::default();
                    self.clear_ephemeral();
                    self.replace_peers();
                    self.reset_directory();
                    self.selected = None;
                    self.shell_threads.clear();
                    self.thread_sub_id.clear();
                    self.endpoint = None;
                    self.want_connected = false;
                    self.down = false;
                    self.reconnect_due = None;
                    self.emit(Event::Disconnected);
                    self.emit_directory();
                    self.emit(Event::Error(reason));
                    self.emit(Event::Saved(Some(saved_origin.clone())));
                    return;
                }
            }
        }
        // Cold resume through the remembered-code transport: the
        // bearer is tried first and exchanged at most once on a 401
        // (inside `resume_saved`, never a loop here). The returned
        // client's token is always persisted before adoption, so a
        // re-exchanged token replaces the rejected one on disk.
        let client = match poc::resume_saved(&self.home, &endpoint, &saved.token).await {
            Ok(client) => client,
            Err(reason) => {
                self.emit(Event::Error(reason));
                self.emit(Event::Saved(Some(saved_origin)));
                return;
            }
        };
        // Persist before adopting (as on pairing): a save failure
        // closes the fresh client and fails visibly, with the
        // saved origin re-reported for Resume/Forget.
        if let Err(reason) = poc::save(
            &self.home,
            &Saved {
                endpoint: endpoint.clone(),
                token: client.token().to_string(),
            },
        ) {
            let _ = client.close().await;
            self.emit(Event::Error(reason));
            self.emit(Event::Saved(Some(saved_origin)));
            return;
        }
        self.adopt_fresh(client, endpoint).await;
    }

    async fn handle(&mut self, command: Command) {
        match command {
            Command::Discover => self.do_discover().await,
            Command::AutoResume => {
                // One startup resume per session lifetime: a second
                // call (or one arriving while already connected or
                // reconnecting) is ignored rather than re-resuming.
                if self.auto_resume_done || self.client.is_some() || self.want_connected {
                    return;
                }
                self.auto_resume_done = true;
                match poc::load(&self.home) {
                    Ok(Some(saved)) => self.resume_with_saved(saved).await,
                    // No saved session (or an unreadable one): report
                    // discovery and the saved state, exactly as
                    // `Discover` does, and connect nothing.
                    _ => self.do_discover().await,
                }
            }
            Command::RefreshDirectory => {
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                // Suites normally arrive on their stream; resubscribe
                // only when that stream died, then re-fetch peers.
                // The fetch outcome publishes the refreshed directory.
                if self.suites_sub.is_none() {
                    let _ = self.subscribe_suites().await;
                }
                // Explicit refresh publishes even before a suites
                // snapshot has landed in this epoch.
                self.spawn_peers_fetch(true);
            }
            Command::SwitchServer => {
                // Disconnect that retains the saved session (unlike
                // `Disconnect`, which forgets it): pending work ends
                // here, the directory clears, and a later resume or
                // fresh pairing adopts the next server cleanly.
                self.want_connected = false;
                self.down = false;
                self.reconnect_due = None;
                self.terminate_all_pending("connection changed");
                self.close_client().await;
                self.endpoint = None;
                self.selected = None;
                self.state = decode::State::default();
                self.linked_state = decode::State::default();
                self.clear_ephemeral();
                self.replace_peers();
                self.shell_threads.clear();
                self.thread_sub_id.clear();
                self.reset_directory();
                self.emit(Event::Disconnected);
                self.emit_directory();
                // Refresh what the connect panel offers next: local
                // discovery for the server to switch to, and the
                // saved-session state re-read from disk (retained
                // here, so normally `Saved(Some(origin))` for the
                // Resume/Forget affordances).
                self.do_discover().await;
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
                // A spoofed linked key — or the escaped primary
                // NUL form — is refused outright: never treated as
                // a local id, never subscribed anywhere.
                if is_spoofed_key(&thread_id)
                    || is_escaped_primary_key(&thread_id, self.primary_env())
                {
                    self.emit(Event::ThreadError {
                        thread_id: thread_id.clone(),
                        reason: INVALID_THREAD_KEY_REASON.to_string(),
                    });
                    return;
                }
                if self.selected.as_deref() != Some(thread_id.as_str()) {
                    // Peer-linked keys decode in the independent
                    // linked state; local keys (including the escaped
                    // primary form) in the local one. The scoped key
                    // itself is kept as the selection either way, so
                    // timeouts, resubscribes, and older history all
                    // carry it unchanged.
                    if is_peer_scoped(&thread_id, self.primary_env()) {
                        self.linked_state.select(&thread_id);
                    } else {
                        self.state.select(&thread_id);
                    }
                    // Per-selection request/policy state starts
                    // fresh: another thread's pending requests and
                    // handoff flags must never answer or gate here.
                    self.requests_tracker = requests::Tracker::default();
                    self.current_requests.clear();
                    self.selected_has_messages = false;
                    self.handoff_policy = (false, false, None);
                    self.handoff_snapshot_seen = false;
                    self.catalog_drivers.clear();
                    self.catalog_drivers_current = None;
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
                match self.subscribe_thread(&thread_id).await {
                    Ok(()) => {
                        // Live selection: fetch its catalog now (the
                        // raw selection has arrived; the first
                        // snapshot's current model rides along on
                        // the outcome). A later snapshot does not
                        // re-ask — only a newer select or an explicit
                        // `Catalog` command supersedes this fetch.
                        self.spawn_catalog_fetch(&thread_id, true);
                    }
                    Err(error) => {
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
                let pending = Pending::new(
                    PendingKind::Create {
                        thread_id: new_thread_id,
                    },
                    payload,
                    Route::Primary,
                );
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Send { thread_id, text } => {
                // Spoofed/escaped/empty keys are refused before any
                // model lookup or queueing, with no local fallback.
                // A valid linked key routes to that environment's
                // direct peer (raw id on the wire, scoped key on
                // every event); a local key stays on the primary.
                let route = match classify_route(&thread_id, self.primary_env()) {
                    Ok(route) => route,
                    Err(reason) => {
                        self.emit(Event::Rejected {
                            thread_id,
                            text,
                            reason: reason.to_string(),
                        });
                        return;
                    }
                };
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Rejected {
                        thread_id,
                        text,
                        reason: "not connected".to_string(),
                    });
                    return;
                }
                // Identical retry of a provably-unsent peer failure:
                // reuse the retained frozen chain, never fresh ids.
                if let Some(pending) = self.take_retained(&thread_id, &text, None) {
                    self.queue.push_back(pending);
                    self.try_launch();
                    return;
                }
                if let Route::Peer(env) = &route {
                    self.peer_envs.insert(env.clone());
                }
                let model = self.current_model_for(&thread_id).unwrap_or(Value::Null);
                let payload = commands::send(&raw_thread_id(&thread_id), &text, model);
                let pending = Pending::new(
                    PendingKind::Send { thread_id, text },
                    payload,
                    route,
                );
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::SendWith {
                thread_id,
                text,
                choice,
            } => {
                let route = match classify_route(&thread_id, self.primary_env()) {
                    Ok(route) => route,
                    Err(reason) => {
                        self.emit(Event::Rejected {
                            thread_id,
                            text,
                            reason: reason.to_string(),
                        });
                        return;
                    }
                };
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Rejected {
                        thread_id,
                        text,
                        reason: "not connected".to_string(),
                    });
                    return;
                }
                // Identical retry (same key, text, and choice) of a
                // provably-unsent peer failure reuses the retained
                // frozen chain — modes and send ids included.
                if let Some(pending) =
                    self.take_retained(&thread_id, &text, Some(&choice))
                {
                    self.queue.push_back(pending);
                    self.try_launch();
                    return;
                }
                let raw = raw_thread_id(&thread_id);
                // The choice's model edit, when present, must be a
                // selection object (the shape `catalog::choose`
                // builds); anything else is refused restorably.
                if let Some(model) = &choice.model {
                    if !model.is_object() {
                        self.emit(Event::Rejected {
                            thread_id,
                            text,
                            reason: INVALID_MODEL_REASON.to_string(),
                        });
                        return;
                    }
                }
                // Provider gates, compared against the thread's
                // REAL current selection from its decoder (never a
                // stale project default): a runtime-locked thread
                // without handoff support rejects any instance
                // change restorably, and a started or
                // provider-locked thread rejects a cross-driver
                // edit. Proven same-driver instances, the exact
                // runtime instance, and same-instance switches stay
                // allowed; missing driver evidence fails closed on
                // the driver gate only.
                let current = self.current_model_for(&thread_id);
                // Both gates describe the SELECTED thread (its policy
                // flags and message history); a send to another
                // thread carries no local gate evidence.
                let is_selected = self.selected.as_deref() == Some(thread_id.as_str());
                if is_selected {
                    if let Some(choice_model) = &choice.model {
                        let drivers = self.validated_drivers(current.as_ref());
                        if let Some(reason) = model_switch_forbidden(
                            current.as_ref(),
                            choice_model,
                            self.handoff_policy.clone(),
                            self.selected_has_messages,
                            drivers,
                        ) {
                            self.emit(Event::Rejected {
                                thread_id,
                                text,
                                reason: reason.to_string(),
                            });
                            return;
                        }
                    }
                }
                // Mode edits freeze now and dispatch before the
                // send; a failure to even build them stops the
                // send restorably, before anything goes out.
                let pre = match catalog::modes(&raw, &choice) {
                    Ok(modes) => modes,
                    Err(_) => {
                        self.emit(Event::Rejected {
                            thread_id,
                            text,
                            reason: MODES_FAILED_REASON.to_string(),
                        });
                        return;
                    }
                };
                if let Route::Peer(env) = &route {
                    self.peer_envs.insert(env.clone());
                }
                let model = choice
                    .model
                    .clone()
                    .filter(|model| model.is_object())
                    .or_else(|| current.clone())
                    .unwrap_or(Value::Null);
                let payload = commands::send(&raw, &text, model);
                let mut pending = Pending::new(
                    PendingKind::Send { thread_id, text },
                    payload,
                    route,
                );
                pending.pre = pre;
                pending.choice = Some(choice);
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::CreateWith {
                project_id,
                choice,
            } => {
                if !self.want_connected || self.client.is_none() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                if project_id.trim().is_empty() {
                    self.emit(Event::Error(INVALID_PROJECT_REASON.to_string()));
                    return;
                }
                // An explicit model selection creates the thread
                // verbatim (replay off); without one, the project's
                // own selection (and the dev-replay gate) applies.
                let (model, explicit) = match &choice.model {
                    Some(model) if model.is_object() => (model.clone(), true),
                    Some(_) => {
                        self.emit(Event::Error(INVALID_MODEL_REASON.to_string()));
                        return;
                    }
                    None => match self.project_model(&project_id) {
                        Some(model) => (model, false),
                        None => {
                            self.emit(Event::Error(
                                "no model available for this project".to_string(),
                            ));
                            return;
                        }
                    },
                };
                let replay = !explicit && replay_opt_in() && is_dev_replay(&model);
                let (new_thread_id, mut payload) =
                    commands::create(&project_id, model, replay);
                // Validate the mode edits, then fold the picker
                // selection into the creation payload itself
                // (`runtimeMode`/`interactionMode` ride
                // `thread.create` atomically — no post-create mode
                // steps whose failure would hide behind a created
                // thread). Defaults stay when a mode is unedited.
                if catalog::modes(&new_thread_id, &choice).is_err() {
                    self.emit(Event::Error(MODES_FAILED_REASON.to_string()));
                    return;
                }
                apply_choice_modes(&mut payload, &choice);
                let pending = Pending::new(
                    PendingKind::Create {
                        thread_id: new_thread_id,
                    },
                    payload,
                    Route::Primary,
                );
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Respond {
                thread_id,
                request_id,
                answer,
            } => {
                let route = match classify_route(&thread_id, self.primary_env()) {
                    Ok(route) if !request_id.trim().is_empty() => route,
                    _ => {
                        self.emit_response(
                            &thread_id,
                            &request_id,
                            Some(INVALID_THREAD_KEY_REASON.to_string()),
                        );
                        return;
                    }
                };
                // Dedup: an answer already queued, in flight, or
                // landed for this request resolves to the
                // already-resolved outcome without dispatching.
                let seen = self
                    .respond_seen
                    .entry(thread_id.clone())
                    .or_default()
                    .contains(&request_id);
                if seen {
                    self.emit_response(&thread_id, &request_id, None);
                    return;
                }
                if !self.want_connected || self.client.is_none() {
                    self.emit_response(
                        &thread_id,
                        &request_id,
                        Some("not connected".to_string()),
                    );
                    return;
                }
                // Only a currently visible request of the selected
                // thread may be answered; unknown/absent ids are
                // refused without any wire call.
                let request = if self.selected.as_deref() == Some(thread_id.as_str()) {
                    self.current_requests
                        .iter()
                        .find(|r| r.id == request_id)
                        .cloned()
                } else {
                    None
                };
                let Some(request) = request else {
                    self.emit_response(
                        &thread_id,
                        &request_id,
                        Some(REQUEST_UNAVAILABLE_REASON.to_string()),
                    );
                    return;
                };
                let payload = match requests::response(&raw_thread_id(&thread_id), &request, &answer)
                {
                    Ok(payload) => payload,
                    Err(_) => {
                        self.emit_response(
                            &thread_id,
                            &request_id,
                            Some(RESPONSE_INVALID_REASON.to_string()),
                        );
                        return;
                    }
                };
                if let Route::Peer(env) = &route {
                    self.peer_envs.insert(env.clone());
                }
                self.respond_seen
                    .entry(thread_id.clone())
                    .or_default()
                    .insert(request_id.clone());
                let pending = Pending::new(
                    PendingKind::Respond {
                        thread_id,
                        request_id,
                    },
                    payload,
                    route,
                );
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Catalog(thread_id) => {
                if thread_id.is_empty() {
                    // Primary project/new catalog.
                    if self.connected() {
                        self.spawn_catalog_fetch("", false);
                    } else {
                        self.emit(Event::Catalog {
                            thread_id: String::new(),
                            catalog: None,
                            current: None,
                        });
                    }
                    return;
                }
                let known = match classify_route(&thread_id, self.primary_env()) {
                    Ok(Route::Primary) => {
                        self.selected.as_deref() == Some(thread_id.as_str())
                            || self.shell_threads.iter().any(|t| t.id == thread_id)
                            || self.state.model_for_thread(&thread_id).is_some()
                    }
                    Ok(Route::Peer(env)) => {
                        self.selected.as_deref() == Some(thread_id.as_str())
                            || self
                                .directory
                                .peers
                                .iter()
                                .any(|p| p.environment_id == env)
                    }
                    Err(_) => false,
                };
                if !known {
                    self.emit(Event::Catalog {
                        thread_id: thread_id.clone(),
                        catalog: None,
                        current: None,
                    });
                    return;
                }
                if self.connected() {
                    self.spawn_catalog_fetch(&thread_id, false);
                } else {
                    let current = self.current_model_for(&thread_id);
                    self.emit(Event::Catalog {
                        thread_id,
                        catalog: None,
                        current,
                    });
                }
            }
            Command::Cancel(thread_id) => {
                // Invalid keys are refused before any active-run
                // lookup. A valid linked key takes its run from the
                // linked decoder (never the local raw-id cache) and
                // interrupts on the direct peer; a local key keeps
                // the primary path. The run id freezes now.
                let route = match classify_route(&thread_id, self.primary_env()) {
                    Ok(route) => route,
                    Err(reason) => {
                        self.emit(Event::Error(reason.to_string()));
                        return;
                    }
                };
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                if let Route::Peer(env) = &route {
                    self.peer_envs.insert(env.clone());
                }
                let run_id = match &route {
                    Route::Peer(_) => self.linked_state.active_run(&thread_id),
                    Route::Primary => self.state.active_run(&thread_id),
                };
                let Some(run_id) = run_id else {
                    self.emit(Event::Error("no active run to cancel".to_string()));
                    return;
                };
                // Freeze the run id into the payload and hand it to
                // the spawned dispatch lane: the actor never awaits
                // the interrupt inline, so commands and stream
                // events keep flowing even if the socket stalls.
                // Ambiguous failures replay this identical payload
                // under the same bounded retry policy as sends.
                let payload = commands::cancel(&raw_thread_id(&thread_id), &run_id);
                let pending = Pending::new(
                    PendingKind::Cancel { thread_id, run_id },
                    payload,
                    route,
                );
                self.queue.push_back(pending);
                self.try_launch();
            }
            Command::Older(thread_id) => {
                // Invalid keys are refused before anything else, so
                // a primary NUL id can never reach the peer history
                // route (or the local one) by accident.
                if is_spoofed_key(&thread_id)
                    || is_escaped_primary_key(&thread_id, self.primary_env())
                {
                    self.emit(Event::Error(INVALID_THREAD_KEY_REASON.to_string()));
                    return;
                }
                if !self.connected() {
                    self.emit(Event::Error("not connected".to_string()));
                    return;
                }
                let client = self
                    .client
                    .clone()
                    .unwrap_or_else(|| unreachable!("connected() guarantees a client"));
                // Peer-linked keys page through the linked decoder
                // (the `peerLinks.threadHistoryPage` route, keyed by
                // the scoped key it carries); local keys keep the
                // HTTP history contract in the local decoder.
                let result = if is_peer_scoped(&thread_id, self.primary_env()) {
                    self.linked_state.older(&client, &thread_id).await
                } else {
                    self.state.older(&client, &thread_id).await
                };
                match result {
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
                self.linked_state = decode::State::default();
                self.clear_ephemeral();
                self.replace_peers();
                self.shell_threads.clear();
                self.thread_sub_id.clear();
                self.reset_directory();
                self.emit(Event::Disconnected);
                self.emit_directory();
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
                    // An in-flight chain may have committed its main
                    // payload before the socket dropped; its outcome
                    // will land stale and be ignored, so mark it
                    // attempted now: no later failure of the replay
                    // may restore it as a fresh retry.
                    let mut moved: VecDeque<Pending> = self
                        .inflight
                        .drain(..)
                        .map(|item| {
                            let mut pending = item.pending;
                            if pending.attempts > 0 {
                                pending.main_attempted = true;
                            }
                            pending
                        })
                        .collect();
                    moved.extend(self.queue.drain(..));
                    self.queue = moved;
                }
                if !was_down {
                    self.emit(Event::Reconnecting);
                }
                self.shell_sub = None;
                self.suites_sub = None;
                self.thread_sub = None;
                self.directory_generation = self.directory_generation.wrapping_add(1);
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
                peers_outcome = self.peers_rx.recv() => {
                    if let Some(outcome) = peers_outcome {
                        self.on_peers_outcome(outcome);
                    }
                }
                catalog_outcome = self.catalog_rx.recv() => {
                    if let Some(outcome) = catalog_outcome {
                        self.on_catalog_outcome(outcome);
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
                suites_value = next_value(&mut self.suites_sub) => {
                    match suites_value {
                        Ok(value) => self.on_suites_value(&value),
                        // Accessory stream: its loss ends only the
                        // suites subscription (visible, with the
                        // refresh retry path), never the connection.
                        Err(_) => self.on_suites_stream_error(),
                    }
                }
                thread_value = next_value(&mut self.thread_sub) => {
                    match thread_value {
                        Ok(value) => {
                            let thread_id = self.thread_sub_id.clone();
                            // The selected thread's raw value feeds
                            // the request tracker and the handoff
                            // policy before decoding, so visible
                            // requests and policy flags describe the
                            // same projection the decoder renders.
                            if self.selected.as_deref() == Some(thread_id.as_str()) {
                                if let Some(requests) = self.requests_tracker.apply(&value) {
                                    self.current_requests = requests.clone();
                                    self.emit(Event::Requests {
                                        thread_id: thread_id.clone(),
                                        requests,
                                    });
                                }
                                let previous = self.handoff_policy.clone();
                                let next = handoff::update(&value, previous.clone());
                                let first_snapshot = !self.handoff_snapshot_seen
                                    && is_snapshot_value(&value);
                                let changed = next != previous || first_snapshot;
                                self.handoff_policy = next.clone();
                                if first_snapshot {
                                    self.handoff_snapshot_seen = true;
                                }
                                if changed {
                                    self.emit(Event::Policy {
                                        thread_id: thread_id.clone(),
                                        started: next.0,
                                        handoff: next.1,
                                        runtime_instance: next.2.clone(),
                                    });
                                }
                            }
                            // Peer-linked subscriptions decode in the
                            // linked state (events remapped to the
                            // scoped key by the decoder); local ones
                            // in the local state. The load-timeout and
                            // settle checks below see the scoped key
                            // either way.
                            let events = if is_peer_scoped(&thread_id, self.primary_env()) {
                                self.linked_state.thread(&thread_id, &value)
                            } else {
                                self.state.thread(&thread_id, &value)
                            };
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
        let mut pending = Pending::new(
            PendingKind::Send {
                thread_id: thread_id.to_string(),
                text: text.to_string(),
            },
            commands::send(thread_id, text, Value::Null),
            Route::Primary,
        );
        pending.attempts = attempts;
        pending.main_attempted = attempts > 0;
        pending
    }

    fn cancel_pending(thread_id: &str, run_id: &str) -> Pending {
        let mut pending = Pending::new(
            PendingKind::Cancel {
                thread_id: thread_id.to_string(),
                run_id: run_id.to_string(),
            },
            commands::cancel(thread_id, run_id),
            Route::Primary,
        );
        pending.attempts = 1;
        pending.main_attempted = true;
        pending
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
        let (peers_tx, peers_rx) = mpsc::unbounded_channel();
        let (catalog_tx, catalog_rx) = mpsc::unbounded_channel();
        Actor {
            home: PathBuf::from("/test-home"),
            cmd_rx,
            events,
            changed: Arc::new(Notify::new()),
            dispatch_tx,
            dispatch_rx,
            peers_tx,
            peers_rx,
            catalog_tx,
            catalog_rx,
            client: None,
            endpoint: None,
            shell_sub: None,
            suites_sub: None,
            thread_sub: None,
            thread_sub_id: String::new(),
            state: decode::State::default(),
            linked_state: decode::State::default(),
            directory: crate::tree::Directory::default(),
            directory_generation: 0,
            peers_fetch_seq: 0,
            suites_seen: false,
            peers_seen: false,
            auto_resume_done: false,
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
            peers: peer::Peers::default(),
            peer_envs: HashSet::new(),
            catalog_fetch_seq: 0,
            requests_tracker: requests::Tracker::default(),
            current_requests: Vec::new(),
            respond_seen: HashMap::new(),
            selected_has_messages: false,
            retained: HashMap::new(),
            handoff_policy: (false, false, None),
            handoff_snapshot_seen: false,
            catalog_drivers: HashMap::new(),
            catalog_drivers_generation: 0,
            catalog_drivers_current: None,
        }
    }

    fn drain_events(events: &Arc<Mutex<VecDeque<Event>>>) -> Vec<Event> {
        events.lock().unwrap().drain(..).collect()
    }

    #[test]
    fn emit_wakes_parked_consumer_and_stores_permit_without_missed_wakeup() {
        use std::future::Future;
        use std::task::{Context, Poll, Waker};

        let events = Arc::new(Mutex::new(VecDeque::new()));
        let actor = test_actor(events.clone());
        let mut cx = Context::from_waker(Waker::noop());

        // Parked consumer: pends while idle, wakes on emit, and the
        // event is already queued when the wake is observed.
        let mut waiter = Box::pin(actor.changed.notified());
        assert!(matches!(waiter.as_mut().poll(&mut cx), Poll::Pending));
        actor.emit(Event::Disconnected);
        assert!(matches!(waiter.as_mut().poll(&mut cx), Poll::Ready(())));
        assert_eq!(drain_events(&events).len(), 1);

        // Emit with nobody parked (the drain-to-repark race): the
        // permit is stored, so the next consumer wakes immediately
        // instead of parking past a queued event.
        actor.emit(Event::Error("boom".to_string()));
        let mut next = Box::pin(actor.changed.notified());
        assert!(matches!(next.as_mut().poll(&mut cx), Poll::Ready(())));
        assert_eq!(drain_events(&events).len(), 1);

        // The stored permit is consumed by that wake: a fresh
        // waiter parks again until the next emit.
        let mut parked = Box::pin(actor.changed.notified());
        assert!(matches!(parked.as_mut().poll(&mut cx), Poll::Pending));
    }

    #[test]
    fn attempted_sends_terminate_uncertain_never_rejected() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // Attempted at least once: possibly committed, so no
        // retryable Rejected may be offered for it on disconnect,
        // environment change, or expiry. It surfaces scoped as
        // Uncertain (visible, not resendable) with its text.
        actor.terminate_pending(send_pending("t-1", "maybe sent", 1), "disconnected");
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Uncertain { thread_id, text, reason }
                if thread_id == "t-1" && text == "maybe sent" && reason == UNCERTAIN_SEND
        ));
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
        // A linked selection is never in the local shell, yet it is
        // not stale: the peer subscription owns its lifetime.
        let linked_key = crate::tree::scoped("env-primary", "env-peer", "t-3");
        assert!(!selection_is_stale(Some(&linked_key), &threads));
        assert!(!selection_is_stale(Some(&linked_key), &[]));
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
        assert!(!meta.regenerating);
        assert!(
            format!("{meta:?}").contains("ThreadMeta"),
            "derived Debug names the type"
        );
    }

    #[test]
    fn sidebar_working_layers_regenerating_and_waiting_over_working() {
        let row = |working: bool, waiting: bool, regenerating: bool| Thread {
            id: "t".to_string(),
            project_id: "p".to_string(),
            title: "t".to_string(),
            updated_at: String::new(),
            working,
            meta: ThreadMeta {
                waiting,
                regenerating,
                ..ThreadMeta::default()
            },
        };
        // Idle thread: only a title regeneration reads as working,
        // and it does so without making the thread itself working
        // (the chat Interrupt controls keep reading `working`).
        assert!(!row(false, false, false).sidebar_working());
        assert!(row(false, false, true).sidebar_working());
        assert!(!row(false, false, true).working);
        // Active run: working, unless waiting on the user.
        assert!(row(true, false, false).sidebar_working());
        assert!(!row(true, true, false).sidebar_working());
        assert!(row(true, true, false).working, "approval keeps the run");
        // Regenerating wins even while waiting.
        assert!(row(true, true, true).sidebar_working());
        assert!(row(false, true, true).sidebar_working());
    }

    #[test]
    fn sidebar_activity_ms_picks_newest_user_or_run_stamp() {
        let row = |updated_at: &str, meta: ThreadMeta| Thread {
            id: "t".to_string(),
            project_id: "p".to_string(),
            title: "t".to_string(),
            updated_at: updated_at.to_string(),
            working: false,
            meta,
        };
        let ms = activity_stamp_ms("2026-12-12T10:00:00Z").expect("iso parses");
        // No shell activity fields: the raw `updated_at` is the
        // fallback, parsed (offset forms read as their instant).
        assert_eq!(
            row("2026-12-12T10:00:00Z", ThreadMeta::default()).sidebar_activity_ms(),
            Some(ms)
        );
        assert_eq!(
            row(
                "2026-12-12T18:00:00+08:00",
                ThreadMeta::default()
            )
            .sidebar_activity_ms(),
            Some(ms)
        );
        // The newest of latest-user and latest-run stamps wins over
        // `updated_at`, whichever side it falls on.
        let meta = ThreadMeta {
            activity: Some(Box::new(ActivityStamps {
                latest_user_message_at: activity_stamp_ms("2026-12-11T10:00:00Z"),
                latest_run_requested_at: activity_stamp_ms("2026-12-12T09:00:00Z"),
                latest_run_started_at: activity_stamp_ms("2026-12-12T10:00:00Z"),
                latest_run_completed_at: activity_stamp_ms("2026-12-12T08:00:00Z"),
            })),
            ..ThreadMeta::default()
        };
        assert_eq!(
            row("2026-12-10T10:00:00Z", meta).sidebar_activity_ms(),
            Some(ms),
            "run started stamp is newest"
        );
        let meta = ThreadMeta {
            activity: Some(Box::new(ActivityStamps {
                latest_user_message_at: activity_stamp_ms("2026-12-13T10:00:00Z"),
                latest_run_completed_at: activity_stamp_ms("2026-12-12T10:00:00Z"),
                ..ActivityStamps::default()
            })),
            ..ThreadMeta::default()
        };
        assert_eq!(
            row("2026-12-10T10:00:00Z", meta.clone()).sidebar_activity_ms(),
            activity_stamp_ms("2026-12-13T10:00:00Z"),
            "a newer user stamp beats run stamps and updated_at"
        );
        // Nothing parseable anywhere reads as `None`; the raw
        // `updated_at` text on the row is left exactly as decoded.
        let row = row("also-not-a-date", ThreadMeta::default());
        assert_eq!(row.sidebar_activity_ms(), None);
        assert_eq!(row.updated_at, "also-not-a-date");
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

    fn peer(env: &str, label: &str, status: &str) -> crate::tree::Peer {
        crate::tree::Peer {
            environment_id: env.to_string(),
            label: label.to_string(),
            status: status.to_string(),
        }
    }

    #[test]
    fn thread_subscription_routes_local_peer_and_colon_keys() {
        // Local keys keep the orchestration subscription, raw id and
        // bounded-snapshot flag untouched.
        let (tag, payload) = thread_subscription("t-1", Some("env-primary"));
        assert_eq!(tag, TAG_SUBSCRIBE_THREAD);
        assert_eq!(
            payload,
            json!({ "threadId": "t-1", "acceptBoundedSnapshot": true })
        );
        // Colon ids are plain local ids here: never split.
        let (tag, payload) = thread_subscription("env-b:t-1", Some("env-primary"));
        assert_eq!(tag, TAG_SUBSCRIBE_THREAD);
        assert_eq!(payload["threadId"], "env-b:t-1");
        // Peer keys use the relay tag with exactly the decoded pair,
        // even when both halves carry colons.
        let key = crate::tree::scoped("env-primary", "a:b", "c:d");
        let (tag, payload) = thread_subscription(&key, Some("env-primary"));
        assert_eq!(tag, directory::TAG_PEER_SUBSCRIBE_THREAD);
        assert_eq!(payload, json!({ "environmentId": "a:b", "threadId": "c:d" }));
        // The escaped primary-local form (a hostile NUL id scoped
        // for the primary itself) stays local, on its raw id.
        let escaped = crate::tree::scoped("env-primary", "env-primary", "\0spoof");
        let (tag, payload) = thread_subscription(&escaped, Some("env-primary"));
        assert_eq!(tag, TAG_SUBSCRIBE_THREAD);
        assert_eq!(payload["threadId"], "\0spoof");
    }

    #[test]
    fn key_classification_separates_peer_local_and_spoofed() {
        let primary = Some("env-primary");
        let peer_key = crate::tree::scoped("env-primary", "env-peer", "t-1");
        assert!(is_peer_scoped(&peer_key, primary));
        assert!(!is_spoofed_key(&peer_key));
        assert!(!is_peer_scoped("t-1", primary));
        assert!(!is_peer_scoped("env-peer:t-1", primary));
        assert!(!is_spoofed_key("env-peer:t-1"));
        // The escaped primary form is linked-shaped but not a peer;
        // it is its own rejected class for select/older.
        let escaped = crate::tree::scoped("env-primary", "env-primary", "\0spoof");
        assert!(!is_peer_scoped(&escaped, primary));
        assert!(!is_spoofed_key(&escaped));
        assert!(is_escaped_primary_key(&escaped, primary));
        assert!(!is_escaped_primary_key(&escaped, Some("env-other")));
        assert!(!is_escaped_primary_key(&peer_key, primary));
        assert!(!is_escaped_primary_key("t-1", primary));
        // Malformed NUL keys are spoofs, never local fallbacks.
        for spoofed in ["\0", "\0not-json", "\0[\"env-peer\"]", "\0[ \"env-peer\" , \"t\" ]"] {
            assert!(is_spoofed_key(spoofed), "{spoofed:?}");
            assert!(!is_peer_scoped(spoofed, primary), "{spoofed:?}");
        }
        // Interior NULs in a plain id stay local.
        assert!(!is_spoofed_key("a\0b"));
    }

    #[test]
    fn suites_snapshot_publishes_directory_malformed_keeps_it() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // Peers already resolved this epoch: snapshots publish at once.
        actor.peers_seen = true;
        actor.on_suites_value(&json!({
            "suites": [{
                "id": "suite-1",
                "title": "Alpha",
                "coordinatorThreadId": "coord-1",
                "archivedAt": null,
                "members": [],
            }],
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.suites.len() == 1 && directory.suites[0].id == "suite-1"
        ));
        // Malformed snapshot: no emit, cached suites survive.
        actor.on_suites_value(&json!({ "suites": "nope" }));
        assert!(drain_events(&events).is_empty());
        assert_eq!(actor.directory.suites.len(), 1);
    }

    fn peers_outcome(
        generation: u64,
        fetch_id: u64,
        publish: bool,
        peers: Option<Vec<crate::tree::Peer>>,
    ) -> PeersOutcome {
        PeersOutcome {
            generation,
            fetch_id,
            publish,
            peers,
        }
    }

    #[test]
    fn peers_outcome_applies_only_for_its_generation_and_fetch() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.directory.peers = vec![peer("env-a", "Alpha", "unknown")];
        actor.suites_seen = true;
        // Stale epoch (a switch/outage bumped the generation): the
        // late fetch is dropped, cached peers and queue untouched.
        actor.on_peers_outcome(peers_outcome(
            99,
            0,
            false,
            Some(vec![peer("env-b", "Beta", "reachable")]),
        ));
        assert!(drain_events(&events).is_empty());
        assert_eq!(actor.directory.peers.len(), 1);
        assert_eq!(actor.directory.peers[0].environment_id, "env-a");
        // Current epoch and fetch: peers replace and publish.
        actor.on_peers_outcome(peers_outcome(
            actor.directory_generation,
            0,
            false,
            Some(vec![peer("env-b", "Beta", "reachable")]),
        ));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.peers == vec![peer("env-b", "Beta", "reachable")]
        ));
        // Resetting invalidates outcomes stamped with the old epoch.
        let stale_generation = actor.directory_generation;
        actor.reset_directory();
        assert!(actor.directory.peers.is_empty());
        actor.on_peers_outcome(peers_outcome(
            stale_generation,
            0,
            false,
            Some(vec![peer("env-c", "Gamma", "expired")]),
        ));
        assert!(drain_events(&events).is_empty());
        assert!(actor.directory.peers.is_empty());
    }

    #[test]
    fn older_peers_fetch_is_dropped_behind_a_newer_one() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.suites_seen = true;
        actor.peers_fetch_seq = 2;
        // The newer fetch lands first and publishes.
        actor.on_peers_outcome(peers_outcome(
            0,
            2,
            false,
            Some(vec![peer("env-b", "Beta", "reachable")]),
        ));
        assert_eq!(actor.directory.peers[0].environment_id, "env-b");
        assert_eq!(drain_events(&events).len(), 1);
        // The older fetch finishing later must not overwrite it.
        actor.on_peers_outcome(peers_outcome(
            0,
            1,
            false,
            Some(vec![peer("env-a", "Alpha", "expired")]),
        ));
        assert!(drain_events(&events).is_empty());
        assert_eq!(actor.directory.peers[0].environment_id, "env-b");
    }

    #[test]
    fn peers_before_first_suites_snapshot_cache_silently() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // A routine (non-refresh) fetch before any suites snapshot:
        // cached, but no empty-suites directory is published.
        actor.on_peers_outcome(peers_outcome(
            0,
            0,
            false,
            Some(vec![peer("env-b", "Beta", "reachable")]),
        ));
        assert!(drain_events(&events).is_empty());
        assert_eq!(actor.directory.peers.len(), 1);
        // The first suites snapshot publishes both together.
        actor.on_suites_value(&json!({
            "suites": [{
                "id": "suite-1",
                "title": "Alpha",
                "coordinatorThreadId": "coord-1",
                "archivedAt": null,
                "members": [],
            }],
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.suites.len() == 1
                    && directory.peers == vec![peer("env-b", "Beta", "reachable")]
        ));
        // An explicit refresh publishes even with no snapshot yet.
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.on_peers_outcome(peers_outcome(
            0,
            0,
            true,
            Some(vec![peer("env-b", "Beta", "reachable")]),
        ));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Directory(directory) if directory.suites.is_empty()
        ));
    }

    fn suites_snapshot() -> Value {
        json!({
            "suites": [{
                "id": "suite-1",
                "title": "Alpha",
                "coordinatorThreadId": "coord-1",
                "archivedAt": null,
                "members": [],
            }],
        })
    }

    #[test]
    fn suites_before_initial_peers_is_held_until_peers_land() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // The suites stream wins the race: the snapshot is cached
        // but nothing publishes, so no directory ever shows suites
        // beside empty peers (every remote member `Not linked`).
        actor.on_suites_value(&suites_snapshot());
        assert!(drain_events(&events).is_empty());
        assert!(actor.suites_seen);
        assert!(!actor.peers_seen);
        assert_eq!(actor.directory.suites.len(), 1);
        // The initial (names) outcome publishes suites and peers
        // together, coordinator included.
        actor.on_peers_outcome(peers_outcome(
            0,
            0,
            false,
            Some(vec![peer("env-b", "Beta", "unknown")]),
        ));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.suites.len() == 1
                    && directory.suites[0].coordinator_thread_id == "coord-1"
                    && directory.peers == vec![peer("env-b", "Beta", "unknown")]
        ));
        assert!(actor.peers_seen);
        // From here snapshots publish immediately again.
        actor.on_suites_value(&suites_snapshot());
        assert_eq!(drain_events(&events).len(), 1);
        // A reset re-arms the hold for the next epoch.
        actor.reset_directory();
        assert!(!actor.peers_seen && !actor.suites_seen);
    }

    #[test]
    fn initial_names_then_list_outcomes_both_apply_under_one_fetch() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.suites_seen = true;
        actor.peers_fetch_seq = 3;
        // Stage one: names (`unknown`) publish at once so linked
        // members open on the names-only fallback.
        actor.on_peers_outcome(peers_outcome(
            0,
            3,
            false,
            Some(vec![peer("env-b", "Beta", "unknown")]),
        ));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.peers == vec![peer("env-b", "Beta", "unknown")]
        ));
        // Stage two: the probed merge under the same fetch id
        // upgrades the status instead of being dropped as stale.
        actor.on_peers_outcome(peers_outcome(
            0,
            3,
            false,
            Some(vec![peer("env-b", "Beta", "unreachable")]),
        ));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.peers == vec![peer("env-b", "Beta", "unreachable")]
        ));
    }

    #[test]
    fn suites_held_until_initial_peers_fail_then_snapshot_publishes() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.on_suites_value(&suites_snapshot());
        assert!(drain_events(&events).is_empty(), "held for initial peers");
        // Both sources fail: the held suites resolve beside the
        // cached (empty) peers with the visible failure.
        actor.on_peers_outcome(peers_outcome(0, 0, false, None));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 2, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.suites.len() == 1 && directory.peers.is_empty()
        ));
        assert!(matches!(
            &drained[1],
            Event::Error(message) if message == PEERS_LOAD_FAILED_REASON
        ));
        assert!(actor.peers_seen, "failure resolves the initial hold");
        actor.on_suites_value(&suites_snapshot());
        assert_eq!(drain_events(&events).len(), 1);
    }

    #[test]
    fn peers_total_failure_resolves_loading_with_cached_directory() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.directory.peers = vec![peer("env-a", "Alpha", "unknown")];
        actor.on_peers_outcome(peers_outcome(
            actor.directory_generation,
            0,
            false,
            None,
        ));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 2, "{drained:?}");
        // Cached directory first (loading resolves), then the
        // visible failure; cached peers are not cleared.
        assert!(matches!(
            &drained[0],
            Event::Directory(directory)
                if directory.peers == vec![peer("env-a", "Alpha", "unknown")]
        ));
        assert!(matches!(
            &drained[1],
            Event::Error(message) if message == PEERS_LOAD_FAILED_REASON
        ));
        assert_eq!(actor.directory.peers.len(), 1);
    }

    #[test]
    fn suites_stream_loss_is_visible_with_retry_reason() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.on_suites_stream_error();
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Error(message) if message == SUITES_STREAM_LOST_REASON
        ));
        assert!(actor.suites_sub.is_none());
    }

    fn block_on<F: std::future::Future>(future: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime")
            .block_on(future)
    }

    #[test]
    fn switch_server_clears_directory_without_forgetting_saved() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.directory.peers = vec![peer("env-a", "Alpha", "reachable")];
        actor.directory.suites = vec![crate::tree::Suite {
            id: "suite-1".to_string(),
            ..crate::tree::Suite::default()
        }];
        block_on(actor.handle(Command::SwitchServer));
        let drained = drain_events(&events);
        assert!(matches!(drained[0], Event::Disconnected), "{drained:?}");
        assert!(matches!(
            &drained[1],
            Event::Directory(directory) if *directory == crate::tree::Directory::default()
        ));
        // SwitchServer then refreshes discovery + saved state like
        // `Discover`: under the missing test home that is
        // Discovered(None) (with its error) and Saved(None) re-read
        // from disk. The saved file itself is never forgotten here.
        assert!(drained.iter().any(|e| matches!(e, Event::Discovered(None))), "{drained:?}");
        assert!(matches!(drained.last(), Some(Event::Saved(None))), "{drained:?}");
        assert!(actor.directory == crate::tree::Directory::default());
        assert!(!actor.want_connected);
    }

    #[test]
    fn auto_resume_is_one_shot_and_reports_discovered_saved_none() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // No saved file under the missing test home: discovery is
        // reported (and fails closed locally), then Saved(None).
        block_on(actor.handle(Command::AutoResume));
        let drained = drain_events(&events);
        assert!(actor.auto_resume_done);
        assert!(drained.iter().any(|e| matches!(e, Event::Discovered(None))), "{drained:?}");
        assert!(drained.iter().any(|e| matches!(e, Event::Saved(None))), "{drained:?}");
        assert!(!drained.iter().any(|e| matches!(e, Event::Connecting)));
        // Second call: ignored entirely (one startup resume).
        block_on(actor.handle(Command::AutoResume));
        assert!(drain_events(&events).is_empty());
    }

    #[test]
    fn linked_and_spoofed_keys_are_refused_without_local_fallback() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.endpoint = Some(Endpoint {
            origin: "http://127.0.0.1:43117".to_string(),
            environment_id: "env-primary".to_string(),
            server_version: String::new(),
            local: true,
        });
        let linked_key = crate::tree::scoped("env-primary", "env-peer", "t-1");
        // Classification: a valid linked key routes to the peer,
        // never to the primary's local thread of the same raw id.
        assert!(matches!(
            classify_route(&linked_key, Some("env-primary")),
            Ok(Route::Peer(env)) if env == "env-peer"
        ));
        assert!(matches!(
            classify_route("t-1", Some("env-primary")),
            Ok(Route::Primary)
        ));
        // Offline (test actor has no client): the linked send is
        // refused restorably BEFORE any dispatch, scoped exactly,
        // and nothing queues — no local fallback, no fresh ids.
        block_on(actor.handle(Command::Send {
            thread_id: linked_key.clone(),
            text: "hello peer".to_string(),
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Rejected { thread_id, text, reason }
                if thread_id == &linked_key
                    && text == "hello peer"
                    && reason == "not connected"
        ));
        assert!(actor.queue.is_empty(), "nothing queued while offline");
        // Cancel while offline: refused before any run lookup.
        block_on(actor.handle(Command::Cancel(linked_key.clone())));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Error(reason) if reason == "not connected"
        ));
        assert!(actor.queue.is_empty());
        // Spoofed key: Select surfaces a scoped ThreadError and
        // subscribes nowhere; Send refuses with the invalid reason.
        let spoofed = "\0[\"env-peer\",\"t-1\"]junk".to_string();
        block_on(actor.handle(Command::Select(spoofed.clone())));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::ThreadError { thread_id, reason }
                if thread_id == &spoofed && reason == INVALID_THREAD_KEY_REASON
        ));
        assert!(actor.selected.is_none(), "spoofed select never selects");
        block_on(actor.handle(Command::Send {
            thread_id: spoofed,
            text: "hello".to_string(),
        }));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[0],
            Event::Rejected { reason, .. } if reason == INVALID_THREAD_KEY_REASON
        ));
        assert!(actor.queue.is_empty());
    }

    #[test]
    fn escaped_primary_nul_key_is_rejected_for_select_and_older() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.endpoint = Some(Endpoint {
            origin: "http://127.0.0.1:43117".to_string(),
            environment_id: "env-primary".to_string(),
            server_version: String::new(),
            local: true,
        });
        let escaped = crate::tree::scoped("env-primary", "env-primary", "\0spoof");
        // Select: scoped ThreadError, no selection, no subscription.
        block_on(actor.handle(Command::Select(escaped.clone())));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::ThreadError { thread_id, reason }
                if thread_id == &escaped && reason == INVALID_THREAD_KEY_REASON
        ));
        assert!(actor.selected.is_none());
        assert!(actor.thread_sub.is_none());
        // Older: refused before any history route (never the peer
        // relay for the primary, never the local HTTP route).
        block_on(actor.handle(Command::Older(escaped.clone())));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1);
        assert!(matches!(
            &drained[0],
            Event::Error(reason) if reason == INVALID_THREAD_KEY_REASON
        ));
        // Raw NUL wire id behaves identically.
        block_on(actor.handle(Command::Select("\0spoof".to_string())));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[0],
            Event::ThreadError { reason, .. } if reason == INVALID_THREAD_KEY_REASON
        ));
        assert!(actor.selected.is_none());
    }

    #[test]
    fn resume_stop_maps_typed_kinds_and_passes_other_messages_through() {
        // Identity keeps the typed terminal shape (wording via
        // safe_error/repair_message), as do credential refusals.
        assert!(matches!(
            resume_stop("server identity does not match the saved server", "env-1"),
            ResumeStop::Terminal(kcode_rpc::Error::EnvironmentMismatch {
                expected,
                ..
            }) if expected == "env-1"
        ));
        assert!(matches!(
            resume_stop("server rejected the credentials", "env-1"),
            ResumeStop::Terminal(kcode_rpc::Error::Unauthorized { status: 401, .. })
        ));
        assert!(matches!(
            resume_stop("server forbade the request", "env-1"),
            ResumeStop::Terminal(kcode_rpc::Error::Forbidden { status: 403, .. })
        ));
        assert!(matches!(
            resume_stop("server protocol is out of date", "env-1"),
            ResumeStop::Terminal(kcode_rpc::Error::UpgradeRequired { status: 426, .. })
        ));
        assert!(matches!(
            resume_stop("server protocol is not supported by this app", "env-1"),
            ResumeStop::Terminal(kcode_rpc::Error::IncompatibleProtocol { .. })
        ));
        // Transient exchange failure and a rejected permanent code
        // stop with their exact safe messages (the code is retained
        // on transient failures by the transport; the timer must
        // not exchange again either way).
        for reason in [
            "could not reach the server",
            "server returned HTTP 503",
            poc::PERMANENT_PAIRING_CODE_REJECTED_MESSAGE,
            poc::PERMANENT_PAIRING_CODE_REMOVAL_FAILED_MESSAGE,
            "saved session is not valid",
        ] {
            assert!(matches!(resume_stop(reason, "env-1"), ResumeStop::Visible(message) if message == reason), "{reason}");
        }
    }

    #[test]
    fn resume_failure_stop_tears_down_visibly_without_reconnect() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.want_connected = true;
        actor.selected = Some("t-1".to_string());
        actor.directory.peers = vec![peer("env-a", "Alpha", "reachable")];
        block_on(actor.stop_for_resume_failure("could not reach the server", "env-1"));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 3, "{drained:?}");
        assert!(matches!(drained[0], Event::Disconnected));
        assert!(matches!(
            &drained[1],
            Event::Directory(directory) if *directory == crate::tree::Directory::default()
        ));
        assert!(matches!(
            &drained[2],
            Event::Error(message) if message == "could not reach the server"
        ));
        assert!(!actor.want_connected, "no timer retry after a spent exchange");
        assert!(actor.selected.is_none());
        assert!(actor.directory.peers.is_empty());
        // Typed terminal kinds keep the re-pair wording.
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events);
        block_on(actor.stop_for_resume_failure("server rejected the credentials", "env-1"));
        assert!(drain_events(&actor.events).iter().any(|e| matches!(
            e,
            Event::Error(message) if message.contains("pair again")
        )));
    }

    #[test]
    fn exchanged_token_resubscribe_failure_stops_visibly_and_clears_pending() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.want_connected = true;
        actor.selected = Some("t-1".to_string());
        actor.directory.peers = vec![peer("env-a", "Alpha", "reachable")];
        actor.queue.push_back(send_pending("t-1", "never sent", 0));
        actor.inflight.push(InFlight {
            seq: 7,
            pending: send_pending("t-1", "maybe sent", 1),
        });
        // No client under the test actor: the shell resubscribe
        // fails non-terminally (Disconnected), modeling a fresh
        // token whose resubscribe did not land.
        assert!(!block_on(actor.resubscribe_exchanged(true)));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 5, "{drained:?}");
        // The never-dispatched send returns for retry with the
        // stop reason; the attempted send stays uncertain, never
        // a retryable Rejected. Disconnected precedes the
        // visible error exactly once.
        assert!(matches!(
            &drained[0],
            Event::Rejected { text, reason, .. }
                if text == "never sent" && reason == RESUBSCRIBE_AFTER_EXCHANGE_REASON
        ));
        assert!(matches!(
            &drained[1],
            Event::Uncertain { thread_id, text, reason }
                if thread_id == "t-1" && text == "maybe sent" && reason == UNCERTAIN_SEND
        ));
        assert!(matches!(drained[2], Event::Disconnected));
        assert!(matches!(
            &drained[3],
            Event::Directory(directory) if *directory == crate::tree::Directory::default()
        ));
        assert!(matches!(
            &drained[4],
            Event::Error(message) if message == RESUBSCRIBE_AFTER_EXCHANGE_REASON
        ));
        assert!(
            !actor.want_connected,
            "the timer must not exchange the fresh token again"
        );
        assert!(actor.reconnect_due.is_none());
        assert!(
            actor.queue.is_empty() && actor.inflight.is_empty(),
            "pending cleared safely"
        );
        assert!(actor.selected.is_none());
        assert!(actor.directory.peers.is_empty());
    }

    #[test]
    fn same_token_failure_keeps_reconnect_and_terminal_stop_is_not_repeated() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.want_connected = true;
        actor.queue.push_back(send_pending("t-1", "queued", 0));
        // Unchanged token: no stop and no pending loss, so the
        // ordinary reconnect backoff in `reconnect_now` applies.
        assert!(!block_on(actor.resubscribe_exchanged(false)));
        assert!(drain_events(&events).is_empty());
        assert!(actor.want_connected);
        assert_eq!(actor.queue.len(), 1);
        actor.schedule_retry();
        assert!(actor.reconnect_due.is_some(), "ordinary backoff preserved");
        // Already terminal (`want_connected` false): never stop twice.
        actor.want_connected = false;
        actor.reconnect_due = None;
        assert!(!block_on(actor.resubscribe_exchanged(true)));
        assert!(
            drain_events(&events).is_empty(),
            "no duplicate terminal events"
        );
        assert_eq!(actor.queue.len(), 1);
    }

    #[test]
    fn failed_resume_emits_saved_some_only_after_its_error() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // Remote endpoint on a closed loopback port: the descriptor
        // fetch fails transiently, no exchange is spent, and the
        // saved origin must be reported for Resume/Forget — after
        // the error, never before the outcome.
        let saved = Saved {
            endpoint: Endpoint {
                origin: "http://127.0.0.1:1".to_string(),
                environment_id: "env-1".to_string(),
                server_version: String::new(),
                local: false,
            },
            token: "saved-token".to_string(),
        };
        block_on(actor.resume_with_saved(saved));
        let drained = drain_events(&events);
        assert!(matches!(drained.first(), Some(Event::Connecting)), "{drained:?}");
        assert!(
            matches!(drained.last(), Some(Event::Saved(Some(origin))) if origin == "http://127.0.0.1:1"),
            "{drained:?}"
        );
        assert_eq!(
            drained.iter().filter(|e| matches!(e, Event::Saved(_))).count(),
            1,
            "exactly one Saved, on failure only: {drained:?}"
        );
        assert!(drained.iter().any(|e| matches!(e, Event::Error(_))));
    }

    #[test]
    fn new_command_and_event_debug_stays_variant_only() {
        let directory = crate::tree::Directory {
            suites: vec![crate::tree::Suite {
                id: "suite-1".to_string(),
                title: "sentinel-title".to_string(),
                coordinator_thread_id: "coord".to_string(),
                members: Vec::new(),
            }],
            peers: vec![peer("env-a", "sentinel-label", "reachable")],
        };
        let event_debug = format!("{:?}", Event::Directory(directory));
        assert_eq!(event_debug, "Directory");
        assert!(!event_debug.contains("sentinel"));
        for (command, name) in [
            (Command::SwitchServer, "SwitchServer"),
            (Command::AutoResume, "AutoResume"),
            (Command::RefreshDirectory, "RefreshDirectory"),
            (Command::Catalog("t-1".to_string()), "Catalog"),
            (
                Command::SendWith {
                    thread_id: "sentinel-thread".to_string(),
                    text: "sentinel-text".to_string(),
                    choice: catalog::Choice::default(),
                },
                "SendWith",
            ),
            (
                Command::CreateWith {
                    project_id: "sentinel-project".to_string(),
                    choice: catalog::Choice::default(),
                },
                "CreateWith",
            ),
            (
                Command::Respond {
                    thread_id: "sentinel-thread".to_string(),
                    request_id: "sentinel-request".to_string(),
                    answer: requests::Answer::Approve,
                },
                "Respond",
            ),
        ] {
            assert_eq!(format!("{command:?}"), name);
        }
        for (event, name) in [
            (
                Event::Catalog {
                    thread_id: "sentinel-thread".to_string(),
                    catalog: None,
                    current: None,
                },
                "Catalog",
            ),
            (
                Event::Requests {
                    thread_id: "sentinel-thread".to_string(),
                    requests: Vec::new(),
                },
                "Requests",
            ),
            (
                Event::Response {
                    thread_id: "sentinel-thread".to_string(),
                    request_id: "sentinel-request".to_string(),
                    error: Some("sentinel-error".to_string()),
                },
                "Response",
            ),
            (
                Event::Uncertain {
                    thread_id: "sentinel-thread".to_string(),
                    text: "sentinel-text".to_string(),
                    reason: "sentinel-reason".to_string(),
                },
                "Uncertain",
            ),
            (
                Event::Policy {
                    thread_id: "sentinel-thread".to_string(),
                    started: true,
                    handoff: false,
                    runtime_instance: Some("sentinel-instance".to_string()),
                },
                "Policy",
            ),
        ] {
            let rendered = format!("{event:?}");
            assert_eq!(rendered, name);
            assert!(!rendered.contains("sentinel"), "{name}");
        }
    }

    fn peer_send_pending(scoped: &str, text: &str, main_attempted: bool) -> Pending {
        let mut pending = send_pending(scoped, text, 1);
        pending.route = Route::Peer("env-peer".to_string());
        pending.main_attempted = main_attempted;
        pending
    }

    #[test]
    fn peer_preflight_failure_rejects_restorable_and_retains_frozen_ids() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let scoped = crate::tree::scoped("env-primary", "env-peer", "t-9");
        let pending = peer_send_pending(&scoped, "draft text", false);
        let frozen = pending.payload.clone();
        actor.inflight.push(InFlight {
            seq: 3,
            pending,
        });
        // First launch: the peer preflight fails before any
        // dispatch (its fixed safe reason propagates verbatim).
        block_on(actor.handle_outcome(DispatchOutcome {
            seq: 3,
            result: DispatchResult::PeerUnavailable(
                "this link cannot pair this client; pair on that machine with a code"
                    .to_string(),
            ),
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Rejected { thread_id, text, reason }
                if thread_id == &scoped
                    && text == "draft text"
                    && reason == "this link cannot pair this client; pair on that machine with a code"
        ));
        // The frozen pending is retained for an identical retry:
        // same key/text/choice reuses the same command ids.
        let reused = actor
            .take_retained(&scoped, "draft text", None)
            .expect("retained for identical retry");
        assert_eq!(reused.payload, frozen);
        assert_eq!(reused.payload["commandId"], frozen["commandId"]);
        assert_eq!(reused.payload["messageId"], frozen["messageId"]);
        // A different choice drops the retained payloads instead.
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let mut pending = peer_send_pending(&scoped, "draft text", false);
        pending.choice = Some(catalog::Choice {
            runtime: Some("auto".to_string()),
            ..catalog::Choice::default()
        });
        actor.retained.insert(
            (scoped.clone(), "draft text".to_string()),
            pending,
        );
        assert!(actor.take_retained(&scoped, "draft text", None).is_none());
        assert!(actor.retained.is_empty(), "mismatch drops retained");
    }

    #[test]
    fn peer_preflight_after_main_attempt_is_uncertain_never_rejected() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let scoped = crate::tree::scoped("env-primary", "env-peer", "t-9");
        // An earlier launch already attempted the main payload: it
        // may have committed, so this preflight failure must not
        // restore the text as a fresh retry.
        actor.inflight.push(InFlight {
            seq: 4,
            pending: peer_send_pending(&scoped, "maybe sent", true),
        });
        block_on(actor.handle_outcome(DispatchOutcome {
            seq: 4,
            result: DispatchResult::PeerUnavailable("linked environment is unavailable".into()),
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Uncertain { thread_id, text, reason }
                if thread_id == &scoped && text == "maybe sent" && reason == UNCERTAIN_SEND
        ));
        assert!(actor.retained.is_empty(), "spent ids are never retained");
        assert!(actor.queue.is_empty());
    }

    #[test]
    fn prior_main_attempt_makes_later_refusals_uncertain_not_rejected() {
        // Attempt 1 dispatched the main payload ambiguously; attempt
        // 2 stops in its pre-mode step with a definite refusal.
        // The text may already be committed: Uncertain, never a
        // restorable Rejected.
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let mut pending = send_pending("t-1", "hello", 2);
        pending.pre = vec![json!({"type": "thread.runtime-mode.set"})];
        actor.inflight.push(InFlight {
            seq: 5,
            pending,
        });
        block_on(actor.handle_outcome(DispatchOutcome {
            seq: 5,
            result: DispatchResult::Failed {
                index: 0,
                error: rpc_error("OrchestratorCommandRejectedError"),
            },
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Uncertain { thread_id, text, .. }
                if thread_id == "t-1" && text == "hello"
        ));
        assert!(actor.queue.is_empty());

        // The same pre-step refusal on a FIRST attempt (main never
        // attempted) still restores the text.
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let mut pending = send_pending("t-1", "hello", 1);
        pending.main_attempted = false;
        pending.pre = vec![json!({"type": "thread.runtime-mode.set"})];
        actor.inflight.push(InFlight {
            seq: 6,
            pending,
        });
        block_on(actor.handle_outcome(DispatchOutcome {
            seq: 6,
            result: DispatchResult::Failed {
                index: 0,
                error: rpc_error("OrchestratorCommandRejectedError"),
            },
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Rejected { thread_id, text, .. }
                if thread_id == "t-1" && text == "hello"
        ));
    }

    #[test]
    fn peer_terminal_failure_never_tears_down_primary() {
        // A peer's own 401 is a definite refusal for this send, not
        // a primary terminal shutdown.
        let error = kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "peer-secret".into(),
        };
        assert_eq!(peer_failure_action(&error, 1), FailureAction::Definite);
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        let scoped = crate::tree::scoped("env-primary", "env-peer", "t-9");
        actor.inflight.push(InFlight {
            seq: 7,
            pending: peer_send_pending(&scoped, "hello peer", false),
        });
        block_on(actor.handle_outcome(DispatchOutcome {
            seq: 7,
            result: DispatchResult::Failed {
                index: 0,
                error,
            },
        }));
        let drained = drain_events(&events);
        assert_eq!(drained.len(), 1, "{drained:?}");
        assert!(matches!(
            &drained[0],
            Event::Rejected { thread_id, text, reason }
                if thread_id == &scoped && text == "hello peer" && !reason.contains("peer-secret")
        ));
        assert!(actor.endpoint.is_none());
    }

    #[test]
    fn create_payload_carries_picker_modes_atomically() {
        // Regression: picker runtime/interaction selections ride
        // the thread.create payload itself, validated through
        // catalog::modes — not post-create mode commands.
        let choice = catalog::Choice {
            model: Some(json!({"instanceId": "devReplay", "model": "bench-stream"})),
            runtime: Some("auto".to_string()),
            interaction: Some("plan".to_string()),
        };
        assert!(catalog::modes("t-new", &choice).is_ok());
        let (_id, mut payload) = commands::create(
            "p-1",
            choice.model.clone().expect("model"),
            false,
        );
        // create defaults first, then the picker selection folds in.
        assert_eq!(payload["runtimeMode"], "approval-required");
        assert_eq!(payload["interactionMode"], "default");
        apply_choice_modes(&mut payload, &choice);
        assert_eq!(payload["runtimeMode"], "auto");
        assert_eq!(payload["interactionMode"], "plan");
        assert_eq!(payload["type"], "thread.create");
        // Unknown modes are rejected by validation before queueing.
        let bad = catalog::Choice {
            runtime: Some("warp-drive".to_string()),
            ..catalog::Choice::default()
        };
        assert!(catalog::modes("t-new", &bad).is_err());
        // Unedited modes keep the create defaults untouched.
        let (_id, mut payload) = commands::create("p-1", json!({"instanceId": "i", "model": "m"}), false);
        apply_choice_modes(&mut payload, &catalog::Choice::default());
        assert_eq!(payload["runtimeMode"], "approval-required");
        assert_eq!(payload["interactionMode"], "default");
    }

    #[test]
    fn cross_instance_switch_gates_on_started_and_locked() {
        let current = json!({"instanceId": "codex", "model": "gpt-x"});
        let other_instance = json!({"instanceId": "claude", "model": "c-1"});
        let same_instance = json!({"instanceId": "codex", "model": "gpt-y"});
        // Started without handoff and no driver evidence: a
        // cross-instance switch fails closed, same-instance still
        // allowed (same-provider edits never consult evidence).
        assert_eq!(
            model_switch_forbidden(Some(&current), &other_instance, (true, false, None), false, None),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        assert_eq!(
            model_switch_forbidden(Some(&current), &same_instance, (true, false, None), false, None),
            None
        );
        // Handoff-capable started thread: switch allowed.
        assert_eq!(
            model_switch_forbidden(Some(&current), &other_instance, (true, true, None), false, None),
            None
        );
        // Unstarted: allowed. Provider-locked (messages): locked reason.
        assert_eq!(
            model_switch_forbidden(Some(&current), &other_instance, (false, false, None), false, None),
            None
        );
        assert_eq!(
            model_switch_forbidden(Some(&current), &other_instance, (false, false, None), true, None),
            Some(PROVIDER_LOCKED_REASON)
        );
        // No current selection: nothing to compare, allowed.
        assert_eq!(
            model_switch_forbidden(None, &other_instance, (true, false, None), true, None),
            None
        );
    }

    #[test]
    fn driver_level_eligibility_same_driver_and_handoff() {
        let current = json!({"instanceId": "codex", "model": "gpt-x"});
        let same_driver = json!({"instanceId": "codex_alt", "model": "gpt-y"});
        let other_driver = json!({"instanceId": "claude", "model": "c-1"});
        let drivers: HashMap<String, String> = HashMap::from([
            ("codex".to_string(), "codex".to_string()),
            ("codex_alt".to_string(), "codex".to_string()),
            ("claude".to_string(), "claudeAgent".to_string()),
        ]);
        // Same driver, different instance: selectable on a started,
        // locked thread even without handoff (Electron picker lock).
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                (true, false, None),
                true,
                Some(&drivers)
            ),
            None
        );
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                (false, false, None),
                true,
                Some(&drivers)
            ),
            None
        );
        // Different driver without handoff: forbidden under both
        // gates (started reason wins when both apply).
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &other_driver,
                (true, false, None),
                true,
                Some(&drivers)
            ),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &other_driver,
                (false, false, None),
                true,
                Some(&drivers)
            ),
            Some(PROVIDER_LOCKED_REASON)
        );
        // Handoff exempts both gates, different driver included.
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &other_driver,
                (true, true, None),
                true,
                Some(&drivers)
            ),
            None
        );
        // Missing evidence for either side (or an empty driver)
        // fails closed when a gate applies.
        let partial: HashMap<String, String> =
            HashMap::from([("codex".to_string(), "codex".to_string())]);
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                (true, false, None),
                false,
                Some(&partial)
            ),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        let blank: HashMap<String, String> = HashMap::from([
            ("codex".to_string(), "codex".to_string()),
            ("codex_alt".to_string(), String::new()),
        ]);
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                (false, false, None),
                true,
                Some(&blank)
            ),
            Some(PROVIDER_LOCKED_REASON)
        );
        // Unstarted and unlocked: driver evidence is not consulted.
        assert_eq!(
            model_switch_forbidden(Some(&current), &other_driver, (false, false, None), false, None),
            None
        );
    }

    #[test]
    fn runtime_instance_lock_blocks_any_instance_change_without_handoff() {
        // Electron `getStartedThreadModelChangeBlockReason`:
        // with a runtime and no handoff, ANY instance change is
        // blocked — same-driver included — while same-instance
        // model/effort edits stay allowed without driver evidence.
        let current = json!({"instanceId": "codex", "model": "gpt-x"});
        let same_driver = json!({"instanceId": "codex_alt", "model": "gpt-y"});
        let other_driver = json!({"instanceId": "claude", "model": "c-1"});
        let same_instance = json!({"instanceId": "codex", "model": "gpt-y"});
        let locked: handoff::Policy = (true, false, Some("codex".to_string()));
        assert_eq!(
            model_switch_forbidden(Some(&current), &same_driver, locked.clone(), true, None),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        assert_eq!(
            model_switch_forbidden(Some(&current), &other_driver, locked.clone(), true, None),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        assert_eq!(
            model_switch_forbidden(Some(&current), &same_instance, locked.clone(), true, None),
            None
        );
        // The anchor overrides the pending selection: picking the
        // runtime instance is allowed even when the selection has
        // diverged to another instance; picking the diverged
        // selection itself is blocked.
        let diverged_anchor: handoff::Policy = (true, false, Some("codex_alt".to_string()));
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                diverged_anchor.clone(),
                true,
                None
            ),
            None
        );
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_instance,
                diverged_anchor,
                true,
                None
            ),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        // Handoff support lifts the instance lock entirely,
        // cross-driver included.
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &other_driver,
                (true, true, Some("codex".to_string())),
                true,
                None
            ),
            None
        );
    }

    #[test]
    fn catalog_command_offline_spoofed_and_unknown_emit_none() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // Empty key offline: primary catalog unavailable.
        block_on(actor.handle(Command::Catalog(String::new())));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Catalog { thread_id, catalog: None, current: None }]
                if thread_id.is_empty()
        ));
        // Spoofed key: scoped None, never fetched anywhere.
        let spoofed = "\0spoof".to_string();
        block_on(actor.handle(Command::Catalog(spoofed.clone())));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Catalog { thread_id, catalog: None, .. }] if thread_id == &spoofed
        ));
        // Unknown local id: not selected, not in shell, no model.
        block_on(actor.handle(Command::Catalog("no-such-thread".to_string())));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Catalog { thread_id, catalog: None, .. }] if thread_id == "no-such-thread"
        ));
    }

    #[test]
    fn catalog_outcome_drops_stale_epoch_fetch_and_selection() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.catalog_fetch_seq = 5;
        actor.selected = Some("t-2".to_string());
        let outcome = |generation, fetch_id, thread_id: &str, require_selected| CatalogOutcome {
            generation,
            fetch_id,
            thread_id: thread_id.to_string(),
            require_selected,
            catalog: None,
        };
        // Stale fetch stamp: dropped.
        actor.on_catalog_outcome(outcome(0, 4, "t-2", true));
        assert!(drain_events(&events).is_empty());
        // Current fetch, automatic, but selection moved on: dropped.
        actor.on_catalog_outcome(outcome(0, 5, "t-1", true));
        assert!(drain_events(&events).is_empty());
        // Stale epoch: dropped.
        actor.on_catalog_outcome(outcome(9, 5, "", false));
        assert!(drain_events(&events).is_empty());
        // Current selection, automatic: emitted scoped.
        actor.on_catalog_outcome(outcome(0, 5, "t-2", true));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Catalog { thread_id, catalog: None, .. }] if thread_id == "t-2"
        ));
        // Empty-key manual fetch emits even with a selection elsewhere.
        actor.on_catalog_outcome(outcome(0, 5, "", false));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Catalog { thread_id, catalog: None, current: None }]
                if thread_id.is_empty()
        ));
    }

    #[test]
    fn catalog_outcome_retains_validated_driver_evidence() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // Seed the decoder current for t-1 the way a run event
        // carrying a model selection does.
        actor.selected = Some("t-1".to_string());
        actor.state.select("t-1");
        let run_event = json!({
            "kind": "event",
            "event": {"type": "run.updated", "threadId": "t-1",
                "payload": {"id": "r1", "threadId": "t-1", "status": "running",
                    "modelSelection": {"instanceId": "codex", "model": "gpt-x"}}},
        });
        let _ = actor.state.thread("t-1", &run_event);
        let current = json!({"instanceId": "codex", "model": "gpt-x"});
        assert_eq!(actor.current_model_for("t-1"), Some(current.clone()));
        let provider = |id: &str, driver: &str| catalog::Provider {
            id: id.to_string(),
            label: id.to_string(),
            models: Vec::new(),
            driver: driver.to_string(),
            supported_runtime_modes: Vec::new(),
            max_runtime_mode: None,
            picker_ready: true,
        };
        let catalog = catalog::Catalog {
            providers: vec![
                provider("codex", "codex"),
                provider("codex_alt", "codex"),
                provider("claude", "claudeAgent"),
                provider("nodriver", ""),
            ],
        };
        actor.catalog_fetch_seq = 7;
        let outcome = |thread_id: &str, catalog| CatalogOutcome {
            generation: 0,
            fetch_id: 7,
            thread_id: thread_id.to_string(),
            require_selected: true,
            catalog,
        };
        // Valid outcome for the selection: drivers retained (the
        // driverless entry drops), bound to the current instance
        // the outcome saw.
        actor.on_catalog_outcome(outcome("t-1", Some(catalog.clone())));
        let _ = drain_events(&events);
        assert_eq!(actor.catalog_drivers_current.as_deref(), Some("codex"));
        assert_eq!(actor.catalog_drivers_generation, 0);
        assert_eq!(
            actor.catalog_drivers.get("codex_alt").map(String::as_str),
            Some("codex")
        );
        assert!(!actor.catalog_drivers.contains_key("nodriver"));
        let drivers = actor
            .validated_drivers(Some(&current))
            .expect("evidence valid");
        let same_driver = json!({"instanceId": "codex_alt", "model": "gpt-y"});
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                (true, false, None),
                true,
                Some(drivers)
            ),
            None
        );
        // Stale outcomes (superseded fetch stamp, stale epoch)
        // drop before retention and never overwrite it.
        actor.on_catalog_outcome(CatalogOutcome {
            generation: 0,
            fetch_id: 6,
            thread_id: "t-1".to_string(),
            require_selected: true,
            catalog: None,
        });
        actor.on_catalog_outcome(CatalogOutcome {
            generation: 9,
            fetch_id: 7,
            thread_id: "t-1".to_string(),
            require_selected: true,
            catalog: None,
        });
        assert_eq!(actor.catalog_drivers_current.as_deref(), Some("codex"));
        assert!(actor.validated_drivers(Some(&current)).is_some());
        // Other threads' and empty-key outcomes emit but never
        // touch the selected thread's evidence.
        actor.on_catalog_outcome(CatalogOutcome {
            generation: 0,
            fetch_id: 7,
            thread_id: "t-2".to_string(),
            require_selected: false,
            catalog: Some(catalog.clone()),
        });
        actor.on_catalog_outcome(CatalogOutcome {
            generation: 0,
            fetch_id: 7,
            thread_id: String::new(),
            require_selected: false,
            catalog: Some(catalog),
        });
        assert_eq!(actor.catalog_drivers_current.as_deref(), Some("codex"));
        // An epoch change invalidates retained evidence.
        actor.directory_generation = 1;
        assert!(actor.validated_drivers(Some(&current)).is_none());
        actor.directory_generation = 0;
        // The live current moved on since the outcome landed: the
        // mismatch fails closed instead of unlocking same-driver.
        let moved = json!({"instanceId": "claude", "model": "c-1"});
        assert!(actor.validated_drivers(Some(&moved)).is_none());
        assert_eq!(
            model_switch_forbidden(
                Some(&moved),
                &same_driver,
                (true, false, None),
                true,
                actor.validated_drivers(Some(&moved))
            ),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        // A failed fetch for the selection clears the evidence.
        actor.on_catalog_outcome(outcome("t-1", None));
        assert!(actor.catalog_drivers.is_empty());
        assert_eq!(actor.catalog_drivers_current, None);
    }

    #[test]
    fn catalog_landing_before_first_snapshot_fails_closed() {
        // The fetch can beat the first snapshot: the outcome then
        // names no current instance (its event current is stale
        // `None`). Retention binds to that `None`, so once the
        // snapshot supplies the real current the evidence
        // mismatches and a gated switch fails closed until a
        // fresh outcome proves it. Same-instance edits unaffected.
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.selected = Some("t-9".to_string());
        actor.catalog_fetch_seq = 3;
        let provider = |id: &str, driver: &str| catalog::Provider {
            id: id.to_string(),
            label: id.to_string(),
            models: Vec::new(),
            driver: driver.to_string(),
            supported_runtime_modes: Vec::new(),
            max_runtime_mode: None,
            picker_ready: true,
        };
        actor.on_catalog_outcome(CatalogOutcome {
            generation: 0,
            fetch_id: 3,
            thread_id: "t-9".to_string(),
            require_selected: true,
            catalog: Some(catalog::Catalog {
                providers: vec![provider("codex", "codex"), provider("codex_alt", "codex")],
            }),
        });
        assert_eq!(actor.catalog_drivers_current, None);
        assert!(
            !actor.catalog_drivers.is_empty(),
            "map retained but unusable until binding matches"
        );
        let current = json!({"instanceId": "codex", "model": "gpt-x"});
        let same_driver = json!({"instanceId": "codex_alt", "model": "gpt-y"});
        assert!(actor.validated_drivers(Some(&current)).is_none());
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_driver,
                (true, false, None),
                true,
                actor.validated_drivers(Some(&current))
            ),
            Some(MODEL_SWITCH_FORBIDDEN_REASON)
        );
        let same_instance = json!({"instanceId": "codex", "model": "gpt-y"});
        assert_eq!(
            model_switch_forbidden(
                Some(&current),
                &same_instance,
                (true, false, None),
                true,
                actor.validated_drivers(Some(&current))
            ),
            None
        );
    }

    #[test]
    fn selection_change_and_epoch_teardown_clear_retained_drivers() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.selected = Some("t-1".to_string());
        actor
            .catalog_drivers
            .insert("codex".to_string(), "codex".to_string());
        actor.catalog_drivers_current = Some("codex".to_string());
        block_on(actor.handle(Command::Select("t-2".to_string())));
        assert!(actor.catalog_drivers.is_empty());
        assert_eq!(actor.catalog_drivers_current, None);
        actor
            .catalog_drivers
            .insert("codex".to_string(), "codex".to_string());
        actor.catalog_drivers_current = Some("codex".to_string());
        actor.clear_ephemeral();
        assert!(actor.catalog_drivers.is_empty());
        assert_eq!(actor.catalog_drivers_current, None);
        let _ = drain_events(&events);
    }

    #[test]
    fn respond_unknown_spoofed_and_duplicate_never_dispatch() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        // Spoofed key: invalid-key Response, exact scoped echo.
        let spoofed = "\0[\"env-peer\",\"t-1\"]junk".to_string();
        block_on(actor.handle(Command::Respond {
            thread_id: spoofed.clone(),
            request_id: "r-1".to_string(),
            answer: requests::Answer::Approve,
        }));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Response { thread_id, request_id, error: Some(_reason) }]
                if thread_id == &spoofed && request_id == "r-1"
        ));
        // Valid local key while offline: refused before any
        // dispatch (the test actor has no client to look the
        // request up on either).
        block_on(actor.handle(Command::Respond {
            thread_id: "t-1".to_string(),
            request_id: "r-9".to_string(),
            answer: requests::Answer::Approve,
        }));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Response { error: Some(reason), .. }]
                if reason == "not connected" || reason == REQUEST_UNAVAILABLE_REASON
        ));
        assert!(actor.queue.is_empty());
        // Already answered: deduped to already-resolved (None).
        actor
            .respond_seen
            .entry("t-1".to_string())
            .or_default()
            .insert("r-1".to_string());
        block_on(actor.handle(Command::Respond {
            thread_id: "t-1".to_string(),
            request_id: "r-1".to_string(),
            answer: requests::Answer::Approve,
        }));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Response { error: None, .. }]
        ));
        assert!(actor.queue.is_empty(), "duplicate never dispatches");
    }

    #[test]
    fn sendwith_spoofed_and_bad_model_rejected_before_queue() {
        let events = Arc::new(Mutex::new(VecDeque::new()));
        let mut actor = test_actor(events.clone());
        actor.want_connected = true;
        // Spoofed key (classification wins over connectivity/model).
        let spoofed = "\0spoof".to_string();
        block_on(actor.handle(Command::SendWith {
            thread_id: spoofed.clone(),
            text: "hi".to_string(),
            choice: catalog::Choice::default(),
        }));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Rejected { thread_id, reason, .. }]
                if thread_id == &spoofed && reason == INVALID_THREAD_KEY_REASON
        ));
        // Non-object model edit on a valid key: invalid selection.
        // (The test actor has no client, so reaching the model
        // check proves ordering only past classification; use a
        // client-less rejection either way — assert the scoped
        // Rejected carries the thread and text untouched.)
        block_on(actor.handle(Command::SendWith {
            thread_id: "t-1".to_string(),
            text: "draft".to_string(),
            choice: catalog::Choice {
                model: Some(json!("bench-stream")),
                ..catalog::Choice::default()
            },
        }));
        let drained = drain_events(&events);
        assert!(matches!(
            &drained[..],
            [Event::Rejected { thread_id, text, .. }]
                if thread_id == "t-1" && text == "draft"
        ));
        assert!(actor.queue.is_empty());
    }
}
