//! Live transport bridge over the sibling `kcode-rpc` crate.
//!
//! `kcode_rpc::Client` futures need a Tokio runtime, while GPUI entities
//! live on the main thread. A Tokio actor owns the client and its
//! subscriptions; GPUI polls a bounded event queue and sends commands
//! through a Tokio mpsc channel. Credentials come only from the
//! `SPIKE_ORIGIN` / `SPIKE_ENVIRONMENT_ID` / `SPIKE_GRANT` environment
//! variables (see [`LiveConfig::from_env`]); there is no local default.
//!
//! RPC tags are the KCode orchestration wire tags. Shell/thread payloads
//! are decoded tolerantly into the pure model: this spike extracts the
//! fields it renders (project/thread titles, ids, message texts, run ids)
//! instead of mirroring the full Effect schemas.
//!
//! Thread decoding follows the actual `orchestrationV2` wire shapes:
//!
//! - A thread stream snapshot is
//!   `{kind:"snapshot", snapshotSequence, projection:{thread, runs,
//!   messages:[ConversationMessage], turnItems, …}}`. `projection.messages`
//!   is the authoritative conversation list; the same texts also appear as
//!   `user_message`/`assistant_message` turn items, so turn items are only
//!   a fallback when `messages` is absent — never both.
//! - Incremental thread events are `{kind:"event", sequence, event}` where
//!   `message.updated` carries a full `ConversationMessage` payload and
//!   `turn-item.updated` carries a full turn item (`user_message` /
//!   `assistant_message` carry `messageId` + `text`). There is no delta
//!   event on this wire: streaming text arrives as repeated full-text
//!   updates for the same message id.
//!
//! The view replaces a thread's whole timeline with whatever
//! [`decode_thread_value`] returns for one stream value, so a bare
//! incremental event decoded on its own would discard every earlier
//! message. The actor therefore owns per-thread message state: it applies
//! snapshots and incremental events by message id (upsert in place, append
//! when new) and forwards a snapshot-shaped value whose decoded messages
//! are the full merged list. Prior messages are preserved and the same
//! message arriving as both a conversation message and a turn item (or as
//! repeated streaming updates) collapses to one entry.
//!
//! The actor also tracks each thread's active run (from snapshot `runs`,
//! `run.updated` events, and shell `activeRunId` — never from
//! `latestRunId`, which names a finished run). A cancel is dispatched only
//! when the caller's run id matches the tracked active run for that exact
//! thread; a stale or wrong-thread run id is refused without any RPC call.

use crate::model::{Message, Project, Role, ThreadData, ThreadSummary};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};

pub const TAG_SUBSCRIBE_SHELL: &str = "orchestration.subscribeShell";
pub const TAG_SUBSCRIBE_THREAD: &str = "orchestration.subscribeThread";
pub const TAG_DISPATCH_COMMAND: &str = "orchestration.dispatchCommand";

/// Bounded queue between the Tokio actor and the GPUI main thread.
pub const MAX_QUEUED_EVENTS: usize = 1024;

/// Run statuses that mean work is in flight and `run.interrupt` applies.
/// `queued` is tracked as active by the actor but is not handed out by
/// [`extract_run_id`]: interrupting a not-yet-started run is a queue
/// operation, not the composer Stop path.
const RUNNING_STATUSES: [&str; 4] = ["preparing", "starting", "running", "waiting"];
const NONTERMINAL_STATUSES: [&str; 5] = ["preparing", "queued", "starting", "running", "waiting"];
const TERMINAL_STATUSES: [&str; 5] = ["completed", "interrupted", "failed", "cancelled", "rolled_back"];

#[derive(Clone, Debug)]
pub struct LiveConfig {
    pub origin: String,
    pub environment_id: String,
    pub grant: String,
    pub initial_thread_id: Option<String>,
    pub initial_project_id: Option<String>,
    pub initial_cwd: Option<String>,
    /// Spike-only opt-in: when set (env `SPIKE_DISPATCH_MODEL`, or by the
    /// `live-contract` proof binary), `Send` payloads carry the thread's
    /// cached `modelSelection` with `model` replaced by this value. The
    /// actor refuses the send when no selection is cached for the thread,
    /// so an override can never fall back to a guessed selection. Unset in
    /// normal app use: sends carry no `modelSelection` and the server
    /// applies the thread's own selection.
    pub dispatch_model_override: Option<String>,
}

impl LiveConfig {
    /// Reads the spike environment. Returns `None` when any required
    /// variable is absent — callers then run the synthetic workspace and
    /// never fall back to a local live service.
    pub fn from_env() -> Option<Self> {
        let origin = std::env::var("SPIKE_ORIGIN").ok()?;
        let environment_id = std::env::var("SPIKE_ENVIRONMENT_ID").ok()?;
        let grant = std::env::var("SPIKE_GRANT").ok()?;
        if origin.is_empty() || environment_id.is_empty() || grant.is_empty() {
            return None;
        }
        Some(Self {
            origin,
            environment_id,
            grant,
            initial_thread_id: std::env::var("SPIKE_THREAD_ID").ok().filter(|s| !s.is_empty()),
            initial_project_id: std::env::var("SPIKE_PROJECT_ID")
                .ok()
                .filter(|s| !s.is_empty()),
            initial_cwd: std::env::var("SPIKE_CWD").ok().filter(|s| !s.is_empty()),
            dispatch_model_override: std::env::var("SPIKE_DISPATCH_MODEL")
                .ok()
                .filter(|s| !s.is_empty()),
        })
    }
}

#[derive(Clone, Debug)]
pub enum LiveCommand {
    SwitchThread(String),
    Send { thread_id: String, text: String },
    Cancel { thread_id: String, run_id: Option<String> },
}

#[derive(Clone, Debug)]
pub enum LiveEvent {
    Status(String),
    Failed(String),
    /// A shell stream value (snapshot or update) to decode with
    /// [`decode_shell_value`].
    Shell(Value),
    /// A thread stream value for `thread_id` to decode with
    /// [`decode_thread_value`]. Message-carrying values are the actor's
    /// merged full-list snapshots (see the module docs), so replacing the
    /// timeline with the decoded messages preserves prior messages.
    Thread(String, Value),
}

pub struct LiveHandle {
    tx: tokio::sync::mpsc::UnboundedSender<LiveCommand>,
    events: Arc<Mutex<VecDeque<LiveEvent>>>,
    // Kept alive so the runtime (and its actor task) outlives the handle.
    _runtime: tokio::runtime::Runtime,
}

impl LiveHandle {
    pub fn spawn(config: LiveConfig) -> Self {
        let events: Arc<Mutex<VecDeque<LiveEvent>>> = Arc::new(Mutex::new(VecDeque::new()));
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()
            .expect("tokio runtime for kcode-rpc actor");
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel::<LiveCommand>();
        let queue = events.clone();
        runtime.spawn(async move {
            run_actor(config, rx, queue).await;
        });
        Self {
            tx,
            events,
            _runtime: runtime,
        }
    }

    pub fn send(&self, command: LiveCommand) {
        let _ = self.tx.send(command);
    }

    /// Drain queued events (called from GPUI render/timer paths).
    pub fn drain_events(&self) -> Vec<LiveEvent> {
        let mut queue = self.events.lock().expect("live event queue poisoned");
        queue.drain(..).collect()
    }

    fn push(events: &Arc<Mutex<VecDeque<LiveEvent>>>, event: LiveEvent) {
        let mut queue = events.lock().expect("live event queue poisoned");
        if queue.len() >= MAX_QUEUED_EVENTS {
            queue.pop_front();
        }
        queue.push_back(event);
    }
}

fn new_uuid_like() -> String {
    // UUIDv4-shaped ids without an extra dependency: time + counter +
    // address entropy, formatted as 8-4-4-4-12 hex. Command/message ids on
    // the KCode wire are plain uuid strings.
    use std::sync::atomic::{AtomicU64, Ordering};
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let n = COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mixed = nanos ^ n.wrapping_mul(0x9E37_79B9_7F4A_7C15) ^ (n << 32);
    format!(
        "{:08x}-{:04x}-4{:03x}-a{:03x}-{:012x}",
        (mixed & 0xFFFF_FFFF) as u32,
        ((mixed >> 32) & 0xFFFF) as u16,
        ((mixed >> 48) & 0x0FFF) as u16,
        ((mixed >> 8) & 0x0FFF) as u16,
        mixed ^ n.wrapping_mul(0x2545_F491_4F6C_DD1D),
    )
}

/// `message.dispatch` payload per `orchestrationV2.ts`: the command must
/// name its dispatch mode. `start_immediately` starts the run now instead
/// of leaving delivery to a queue/steer decision the server would make
/// without it. `model_selection` is present only for the opt-in override
/// path (see [`LiveConfig::dispatch_model_override`]).
pub fn message_dispatch_payload(
    thread_id: &str,
    text: &str,
    command_id: &str,
    message_id: &str,
    model_selection: Option<&Value>,
) -> Value {
    let mut payload = json!({
        "type": "message.dispatch",
        "commandId": command_id,
        "messageId": message_id,
        "threadId": thread_id,
        "text": text,
        "attachments": [],
        "createdBy": "user",
        "creationSource": "web",
        "dispatchMode": { "type": "start_immediately" },
    });
    if let Some(selection) = model_selection {
        payload["modelSelection"] = selection.clone();
    }
    payload
}

/// `run.interrupt` payload per `orchestrationV2.ts`.
pub fn run_interrupt_payload(thread_id: &str, run_id: &str, command_id: &str) -> Value {
    json!({
        "type": "run.interrupt",
        "commandId": command_id,
        "threadId": thread_id,
        "runId": run_id,
        "reason": "cancelled from GPUI spike composer",
    })
}

fn accepted_sequence(result: &Value) -> String {
    result
        .get("sequence")
        .and_then(Value::as_u64)
        .map(|s| s.to_string())
        .unwrap_or_else(|| "?".to_string())
}

/// One tracked active run for a thread, as last observed on a stream.
#[derive(Clone, Debug, PartialEq, Eq)]
struct ActiveRun {
    id: String,
    status: String,
}

/// Decide whether a cancel may be dispatched. The only legitimate target
/// is the run the actor currently tracks as active for this exact thread:
/// a caller-supplied run id must equal it (a stale id from an ended run,
/// or a run belonging to another thread, is refused), and when the caller
/// supplies none the tracked active run is the target. No tracked active
/// run means no dispatch, ever.
#[derive(Clone, Debug, PartialEq, Eq)]
enum CancelDecision {
    Dispatch { run_id: String },
    Refuse(String),
}

fn cancel_decision(
    tracked: Option<&ActiveRun>,
    caller_run_id: Option<&str>,
    thread_id: &str,
) -> CancelDecision {
    let Some(active) = tracked else {
        return CancelDecision::Refuse(format!(
            "cancel refused for thread {thread_id}: no active run tracked"
        ));
    };
    match caller_run_id {
        Some(caller) if caller != active.id => CancelDecision::Refuse(format!(
            "cancel refused for thread {thread_id}: run {caller} is not the active run (stale or wrong thread)"
        )),
        _ => CancelDecision::Dispatch {
            run_id: active.id.clone(),
        },
    }
}

/// Per-thread state the actor keeps so incremental events can be forwarded
/// as full message lists and cancels can be validated.
#[derive(Default)]
struct TrackedThread {
    messages: Vec<Message>,
    active_run: Option<ActiveRun>,
    model_selection: Option<Value>,
}

async fn run_actor(
    config: LiveConfig,
    mut commands: tokio::sync::mpsc::UnboundedReceiver<LiveCommand>,
    events: Arc<Mutex<VecDeque<LiveEvent>>>,
) {
    LiveHandle::push(&events, LiveEvent::Status("pairing…".into()));
    let client = match kcode_rpc::Client::pair(
        &config.origin,
        &config.environment_id,
        &config.grant,
    )
    .await
    {
        Ok(client) => client,
        Err(e) => {
            LiveHandle::push(&events, LiveEvent::Failed(format!("pair failed: {e}")));
            return;
        }
    };
    let client = Arc::new(client);

    let mut shell = match client.subscribe(TAG_SUBSCRIBE_SHELL, json!({})).await {
        Ok(sub) => sub,
        Err(e) => {
            LiveHandle::push(
                &events,
                LiveEvent::Failed(format!("subscribeShell failed: {e}")),
            );
            return;
        }
    };

    let mut thread_sub: Option<kcode_rpc::Subscription> = None;
    let mut thread_sub_id = String::new();
    let mut tracked: HashMap<String, TrackedThread> = HashMap::new();

    if let Some(thread_id) = &config.initial_thread_id {
        match subscribe_thread(&client, thread_id).await {
            Ok(sub) => {
                thread_sub_id = thread_id.clone();
                thread_sub = Some(sub);
            }
            Err(e) => LiveHandle::push(
                &events,
                LiveEvent::Failed(format!("subscribeThread failed: {e}")),
            ),
        }
    }

    loop {
        tokio::select! {
            biased;
            cmd = commands.recv() => {
                let Some(cmd) = cmd else { break };
                match cmd {
                    LiveCommand::SwitchThread(thread_id) => {
                        if let Some(mut old) = thread_sub.take() {
                            let _ = old.interrupt().await;
                        }
                        thread_sub_id = thread_id.clone();
                        match subscribe_thread(&client, &thread_id).await {
                            Ok(sub) => thread_sub = Some(sub),
                            Err(e) => LiveHandle::push(&events, LiveEvent::Failed(format!("subscribeThread failed: {e}"))),
                        }
                    }
                    LiveCommand::Send { thread_id, text } => {
                        // The model override is the only path that names a
                        // selection, and it may only reuse the selection
                        // this actor cached from the thread's own stream.
                        let mut refused = false;
                        let model_selection = match &config.dispatch_model_override {
                            Some(model) => {
                                match tracked.get(&thread_id).and_then(|t| t.model_selection.clone()).filter(|s| s.is_object()) {
                                    Some(mut selection) => {
                                        selection["model"] = json!(model);
                                        Some(selection)
                                    }
                                    None => {
                                        refused = true;
                                        None
                                    }
                                }
                            }
                            None => None,
                        };
                        if refused {
                            LiveHandle::push(&events, LiveEvent::Failed(format!(
                                "send refused for thread {thread_id}: model override requested but no cached modelSelection for this thread"
                            )));
                            continue;
                        }
                        let payload = message_dispatch_payload(
                            &thread_id,
                            &text,
                            &new_uuid_like(),
                            &new_uuid_like(),
                            model_selection.as_ref(),
                        );
                        match client.call(TAG_DISPATCH_COMMAND, payload).await {
                            Ok(result) => LiveHandle::push(&events, LiveEvent::Status(format!(
                                "send accepted: sequence={}",
                                accepted_sequence(&result)
                            ))),
                            Err(e) => LiveHandle::push(&events, LiveEvent::Failed(format!("send failed: {e}"))),
                        }
                    }
                    LiveCommand::Cancel { thread_id, run_id } => {
                        let tracked_run = tracked.get(&thread_id).and_then(|t| t.active_run.clone());
                        match cancel_decision(tracked_run.as_ref(), run_id.as_deref(), &thread_id) {
                            CancelDecision::Refuse(reason) => {
                                LiveHandle::push(&events, LiveEvent::Failed(reason));
                            }
                            CancelDecision::Dispatch { run_id } => {
                                let payload = run_interrupt_payload(&thread_id, &run_id, &new_uuid_like());
                                match client.call(TAG_DISPATCH_COMMAND, payload).await {
                                    Ok(result) => {
                                        if let Some(state) = tracked.get_mut(&thread_id) {
                                            state.active_run = None;
                                        }
                                        LiveHandle::push(&events, LiveEvent::Status(format!(
                                            "cancel accepted: sequence={}",
                                            accepted_sequence(&result)
                                        )));
                                    }
                                    Err(e) => LiveHandle::push(&events, LiveEvent::Failed(format!("cancel failed: {e}"))),
                                }
                            }
                        }
                    }
                }
            }
            shell_value = shell.next() => {
                match shell_value {
                    Ok(value) => {
                        apply_shell_value(&mut tracked, &value);
                        LiveHandle::push(&events, LiveEvent::Shell(value));
                    }
                    Err(e) => {
                        LiveHandle::push(&events, LiveEvent::Failed(format!("shell stream ended: {e}")));
                        break;
                    }
                }
            }
            thread_value = next_thread(&mut thread_sub) => {
                match thread_value {
                    Ok(value) => {
                        let state = tracked.entry(thread_sub_id.clone()).or_default();
                        let forward = apply_thread_value(state, &thread_sub_id, &value);
                        LiveHandle::push(&events, LiveEvent::Thread(thread_sub_id.clone(), forward));
                    }
                    Err(e) => {
                        LiveHandle::push(&events, LiveEvent::Failed(format!("thread stream ended: {e}")));
                        thread_sub = None;
                    }
                }
            }
        }
    }
}

/// Next value of the thread subscription. With no subscription this future
/// pends forever, so the actor's `select!` idles instead of spinning on an
/// immediately-ready `None`.
async fn next_thread(sub: &mut Option<kcode_rpc::Subscription>) -> kcode_rpc::Result<Value> {
    match sub {
        Some(s) => s.next().await,
        None => std::future::pending().await,
    }
}

async fn subscribe_thread(
    client: &kcode_rpc::Client,
    thread_id: &str,
) -> kcode_rpc::Result<kcode_rpc::Subscription> {
    client
        .subscribe(
            TAG_SUBSCRIBE_THREAD,
            json!({ "threadId": thread_id, "acceptBoundedSnapshot": true }),
        )
        .await
}

// ---------------------------------------------------------------------------
// Per-thread state application (actor side). Pure over `Value`, so the
// merge rules are unit-testable without a socket.
// ---------------------------------------------------------------------------

fn wire_role(role: Role) -> &'static str {
    match role {
        Role::User => "user",
        Role::Assistant => "assistant",
        Role::System => "system",
    }
}

fn upsert_message(messages: &mut Vec<Message>, incoming: Message) {
    if let Some(slot) = messages.iter_mut().find(|m| m.id == incoming.id) {
        *slot = incoming;
    } else {
        messages.push(incoming);
    }
}

/// Merge `incoming` into `existing` by message id: same-id entries are
/// replaced in place (position preserved), new ids append in incoming
/// order. A full snapshot (`bounded_window == false`) is authoritative and
/// replaces the list outright; a bounded window upserts onto what is held,
/// so older messages outside the window survive.
pub fn merge_thread_messages(
    existing: &[Message],
    incoming: Vec<Message>,
    bounded_window: bool,
) -> Vec<Message> {
    if !bounded_window {
        let mut out: Vec<Message> = Vec::with_capacity(incoming.len());
        for msg in incoming {
            upsert_message(&mut out, msg);
        }
        return out;
    }
    let mut out = existing.to_vec();
    for msg in incoming {
        upsert_message(&mut out, msg);
    }
    out
}

/// Snapshot-shaped value carrying the actor's full merged message list for
/// one thread, decodable by [`decode_thread_value`] to exactly that list.
fn synthesized_snapshot(state: &TrackedThread, thread_id: &str) -> Value {
    let messages: Vec<Value> = state
        .messages
        .iter()
        .map(|m| json!({ "id": m.id, "role": wire_role(m.role), "text": m.text }))
        .collect();
    let runs: Vec<Value> = state
        .active_run
        .iter()
        .map(|run| json!({ "id": run.id, "threadId": thread_id, "status": run.status }))
        .collect();
    let mut thread = json!({ "id": thread_id });
    if let Some(selection) = &state.model_selection {
        thread["modelSelection"] = selection.clone();
    }
    json!({
        "kind": "snapshot",
        "projection": {
            "thread": thread,
            "messages": messages,
            "runs": runs,
        },
    })
}

fn active_run_from_runs(runs: &[Value], nonterminal_only: bool) -> Option<ActiveRun> {
    runs.iter().rev().find_map(|run| {
        let id = run.get("id").and_then(Value::as_str)?;
        let status = run.get("status").and_then(Value::as_str).unwrap_or("");
        let wanted = if nonterminal_only {
            NONTERMINAL_STATUSES.contains(&status)
        } else {
            RUNNING_STATUSES.contains(&status)
        };
        wanted.then(|| ActiveRun {
            id: id.to_string(),
            status: status.to_string(),
        })
    })
}

fn projection_of(value: &Value) -> Option<&Value> {
    value
        .get("projection")
        .filter(|v| v.is_object())
        .or_else(|| {
            value
                .get("snapshot")
                .and_then(|s| s.get("projection"))
                .filter(|v| v.is_object())
        })
}

/// Apply one thread stream value to `state`; returns the value to forward
/// to the view. Message-carrying values become full-list snapshots;
/// everything else forwards unchanged.
fn apply_thread_value(state: &mut TrackedThread, thread_id: &str, value: &Value) -> Value {
    match value.get("kind").and_then(Value::as_str) {
        Some("snapshot") => {
            let Some(projection) = projection_of(value) else {
                return value.clone();
            };
            if let Some(selection) = projection
                .pointer("/thread/modelSelection")
                .filter(|s| s.is_object())
            {
                state.model_selection = Some(selection.clone());
            }
            if let Some(runs) = projection.get("runs").and_then(Value::as_array) {
                state.active_run = active_run_from_runs(runs, true);
            }
            let incoming = messages_from_projection(projection);
            let bounded = value.get("hasMoreHistory").and_then(Value::as_bool) == Some(true);
            let merged = merge_thread_messages(&state.messages, incoming, bounded);
            let retained_older = bounded && merged.len() > messages_from_projection(projection).len();
            state.messages = merged;
            if retained_older {
                synthesized_snapshot(state, thread_id)
            } else {
                value.clone()
            }
        }
        Some("event") => {
            let Some(event) = value.get("event") else {
                return value.clone();
            };
            match event.get("type").and_then(Value::as_str) {
                Some("message.updated") => {
                    let Some(payload) = event.get("payload") else {
                        return value.clone();
                    };
                    let Some(msg) = message_from_conversation(payload) else {
                        return value.clone();
                    };
                    upsert_message(&mut state.messages, msg);
                    synthesized_snapshot(state, thread_id)
                }
                Some("turn-item.updated") => {
                    let Some(payload) = event.get("payload") else {
                        return value.clone();
                    };
                    let Some(msg) = turn_item_message(payload, &state.messages) else {
                        return value.clone();
                    };
                    upsert_message(&mut state.messages, msg);
                    synthesized_snapshot(state, thread_id)
                }
                Some("run.updated") => {
                    let Some(payload) = event.get("payload") else {
                        return value.clone();
                    };
                    apply_run_payload(state, payload);
                    value.clone()
                }
                _ => value.clone(),
            }
        }
        _ => {
            // Bare projection (no stream kind): treat as a full snapshot.
            if projection_of(value).is_some() || value.get("messages").is_some() {
                let projection = projection_of(value).unwrap_or(value);
                if let Some(selection) = projection
                    .pointer("/thread/modelSelection")
                    .filter(|s| s.is_object())
                {
                    state.model_selection = Some(selection.clone());
                }
                if let Some(runs) = projection.get("runs").and_then(Value::as_array) {
                    state.active_run = active_run_from_runs(runs, true);
                }
                let incoming = messages_from_projection(projection);
                state.messages = merge_thread_messages(&state.messages, incoming, false);
                synthesized_snapshot(state, thread_id)
            } else {
                value.clone()
            }
        }
    }
}

fn apply_run_payload(state: &mut TrackedThread, payload: &Value) {
    let (Some(run_id), Some(status)) = (
        payload.get("id").and_then(Value::as_str),
        payload.get("status").and_then(Value::as_str),
    ) else {
        return;
    };
    if let Some(selection) = payload.get("modelSelection").filter(|s| s.is_object()) {
        state.model_selection = Some(selection.clone());
    }
    if NONTERMINAL_STATUSES.contains(&status) {
        state.active_run = Some(ActiveRun {
            id: run_id.to_string(),
            status: status.to_string(),
        });
    } else if TERMINAL_STATUSES.contains(&status)
        && state.active_run.as_ref().is_some_and(|a| a.id == run_id)
    {
        state.active_run = None;
    }
}

/// Track active runs and model selections from shell values. Only the
/// shell's own `activeRunId` (nullable) is trusted; `latestRunId` names
/// the most recent run whether or not it already ended and must never
/// become a cancel target.
fn apply_shell_value(tracked: &mut HashMap<String, TrackedThread>, value: &Value) {
    fn apply_thread_shell(state: &mut TrackedThread, thread: &Value) {
        if let Some(selection) = thread.get("modelSelection").filter(|s| s.is_object()) {
            state.model_selection = Some(selection.clone());
        }
        match thread.get("activeRunId").and_then(Value::as_str) {
            Some(run_id) if !run_id.is_empty() => {
                let status = thread
                    .get("activityRunStatus")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .or_else(|| thread.get("status").and_then(Value::as_str))
                    .unwrap_or("running");
                state.active_run = Some(ActiveRun {
                    id: run_id.to_string(),
                    status: status.to_string(),
                });
            }
            _ => state.active_run = None,
        }
    }
    match value.get("kind").and_then(Value::as_str) {
        Some("snapshot") => {
            if let Some(threads) = value
                .get("snapshot")
                .and_then(|s| s.get("threads"))
                .and_then(Value::as_array)
                .or_else(|| value.get("threads").and_then(Value::as_array))
            {
                for thread in threads {
                    if let Some(id) = str_field(thread, "id") {
                        apply_thread_shell(tracked.entry(id).or_default(), thread);
                    }
                }
            }
        }
        Some("thread.updated") => {
            if let Some(thread) = value.get("thread") {
                if let Some(id) = str_field(thread, "id") {
                    apply_thread_shell(tracked.entry(id).or_default(), thread);
                }
            }
        }
        _ => {}
    }
}

// ---------------------------------------------------------------------------
// Tolerant decoding of shell/thread stream values into the pure model.
// ---------------------------------------------------------------------------

fn str_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Projects and thread summaries named by a shell snapshot (or a single
/// `thread.updated` / `project.updated` item nested inside one).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ShellDecode {
    pub projects: Vec<Project>,
    pub threads: Vec<ThreadSummary>,
}

pub fn decode_shell_value(value: &Value) -> ShellDecode {
    let mut out = ShellDecode::default();
    // Snapshot shape: {kind:"snapshot", snapshot:{projects,threads}}
    // or a bare snapshot object.
    let snapshot = value
        .get("snapshot")
        .filter(|v| v.is_object())
        .unwrap_or(value);
    if let Some(projects) = snapshot.get("projects").and_then(Value::as_array) {
        for p in projects {
            if let Some(id) = str_field(p, "id") {
                out.projects.push(Project {
                    name: str_field(p, "title")
                        .or_else(|| str_field(p, "name"))
                        .unwrap_or_else(|| id.clone()),
                    id,
                });
            }
        }
    }
    if let Some(threads) = snapshot.get("threads").and_then(Value::as_array) {
        for t in threads {
            if let Some(summary) = thread_summary(t) {
                out.threads.push(summary);
            }
        }
    }
    // Single-update shapes.
    if let Some(t) = value.get("thread") {
        if let Some(summary) = thread_summary(t) {
            out.threads.push(summary);
        }
    }
    if let Some(p) = value.get("project") {
        if let Some(id) = str_field(p, "id") {
            out.projects.push(Project {
                name: str_field(p, "title")
                    .or_else(|| str_field(p, "name"))
                    .unwrap_or_else(|| id.clone()),
                id,
            });
        }
    }
    out
}

fn thread_summary(value: &Value) -> Option<ThreadSummary> {
    let id = str_field(value, "id").or_else(|| str_field(value, "threadId"))?;
    let project_id = str_field(value, "projectId").unwrap_or_default();
    let title = str_field(value, "title")
        .or_else(|| str_field(value, "name"))
        .unwrap_or_else(|| id.clone());
    Some(ThreadSummary {
        id,
        project_id,
        title,
    })
}

fn role_from_wire(s: &str) -> Option<Role> {
    match s {
        "user" => Some(Role::User),
        "assistant" => Some(Role::Assistant),
        "system" => Some(Role::System),
        _ => None,
    }
}

/// One `OrchestrationV2ConversationMessage` (`{id, role, text, …}`) as a
/// model message. Exact wire role literals only; anything else is not a
/// conversation message.
fn message_from_conversation(value: &Value) -> Option<Message> {
    let id = str_field(value, "id")?;
    if id.is_empty() {
        return None;
    }
    let role = role_from_wire(value.get("role").and_then(Value::as_str)?)?;
    let text = value.get("text").and_then(Value::as_str)?.to_string();
    Some(Message::new(id, role, text))
}

/// The message carried by a `user_message` / `assistant_message` turn item,
/// keyed by its `messageId` (the conversation message id, not the turn
/// item id). A deduped body (`textOmitted`) keeps the text already held
/// for that id; with nothing held there is nothing to show yet.
fn turn_item_message(value: &Value, existing: &[Message]) -> Option<Message> {
    let role = match value.get("type").and_then(Value::as_str) {
        Some("user_message") => Role::User,
        Some("assistant_message") => Role::Assistant,
        _ => return None,
    };
    let id = str_field(value, "messageId")?;
    if id.is_empty() {
        return None;
    }
    if value.get("textOmitted").and_then(Value::as_bool) == Some(true) {
        let held = existing.iter().find(|m| m.id == id)?;
        return Some(held.clone());
    }
    let text = value.get("text").and_then(Value::as_str)?.to_string();
    Some(Message::new(id, role, text))
}

/// Messages of one projection. `projection.messages` (conversation
/// messages) is authoritative when present; turn items are consulted only
/// as a fallback, so the same text never appears twice under two ids.
fn messages_from_projection(projection: &Value) -> Vec<Message> {
    let mut out: Vec<Message> = Vec::new();
    let push = |msg: Message, out: &mut Vec<Message>| upsert_message(out, msg);
    if let Some(messages) = projection.get("messages").and_then(Value::as_array) {
        for m in messages {
            if let Some(msg) = message_from_conversation(m) {
                push(msg, &mut out);
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    if let Some(items) = projection.get("turnItems").and_then(Value::as_array) {
        for item in items {
            if let Some(msg) = turn_item_message(item, &[]) {
                push(msg, &mut out);
            }
        }
        if !out.is_empty() {
            return out;
        }
    }
    if let Some(rows) = projection.get("visibleTurnItems").and_then(Value::as_array) {
        for row in rows {
            if let Some(item) = row.get("item") {
                if let Some(msg) = turn_item_message(item, &[]) {
                    push(msg, &mut out);
                }
            }
        }
    }
    out
}

/// Messages named by one thread stream value, on the actual wire shapes:
///
/// - snapshot stream item (or bare projection): the projection's
///   conversation messages, in order, one entry per message id;
/// - `message.updated` event: exactly its payload message;
/// - `turn-item.updated` event: exactly its payload message for
///   `user_message` / `assistant_message` items, nothing otherwise;
/// - any other value (run events, `synchronized`, …): no messages.
///
/// This is a pure per-value decode. The actor folds incremental values
/// into per-thread state and forwards full lists (see module docs), which
/// is what the view's replace-the-timeline handling needs.
pub fn decode_thread_value(value: &Value) -> Vec<Message> {
    match value.get("kind").and_then(Value::as_str) {
        Some("snapshot") => match projection_of(value) {
            Some(projection) => messages_from_projection(projection),
            None => Vec::new(),
        },
        Some("event") => {
            let Some(event) = value.get("event") else {
                return Vec::new();
            };
            match event.get("type").and_then(Value::as_str) {
                Some("message.updated") => event
                    .get("payload")
                    .and_then(message_from_conversation)
                    .into_iter()
                    .collect(),
                Some("turn-item.updated") => event
                    .get("payload")
                    .and_then(|p| turn_item_message(p, &[]))
                    .into_iter()
                    .collect(),
                _ => Vec::new(),
            }
        }
        _ => {
            let projection = projection_of(value).unwrap_or(value);
            if projection.get("messages").is_some()
                || projection.get("turnItems").is_some()
                || projection.get("visibleTurnItems").is_some()
            {
                messages_from_projection(projection)
            } else {
                Vec::new()
            }
        }
    }
}

/// The active run named by a stream value, scoped to `thread_id` when the
/// value names a thread. Only genuinely active runs count: snapshot
/// `runs` with a running status, a `run.updated` payload in a running
/// status, or a shell thread's `activeRunId`. `latestRunId` and bare
/// `runId` fields (which may name a finished run) are never returned.
pub fn extract_run_id(value: &Value) -> Option<String> {
    active_run_id_in_value(value, None)
}

/// [`extract_run_id`] restricted to one thread id.
pub fn thread_active_run_id(value: &Value, thread_id: &str) -> Option<String> {
    active_run_id_in_value(value, Some(thread_id))
}

fn run_is_running(run: &Value) -> Option<String> {
    let status = run.get("status").and_then(Value::as_str)?;
    RUNNING_STATUSES
        .contains(&status)
        .then(|| str_field(run, "id"))
        .flatten()
}

fn active_run_id_in_value(value: &Value, thread_id: Option<&str>) -> Option<String> {
    fn thread_matches(value: &Value, thread_id: Option<&str>) -> bool {
        thread_id.is_none_or(|want| value.get("threadId").and_then(Value::as_str) == Some(want))
    }
    match value.get("kind").and_then(Value::as_str) {
        Some("event") => {
            let event = value.get("event")?;
            if event.get("type").and_then(Value::as_str) != Some("run.updated") {
                return None;
            }
            let payload = event.get("payload")?;
            thread_matches(payload, thread_id).then(|| run_is_running(payload)).flatten()
        }
        Some("thread.updated") => {
            let thread = value.get("thread")?;
            if let Some(want) = thread_id {
                if thread.get("id").and_then(Value::as_str) != Some(want) {
                    return None;
                }
            }
            thread
                .get("activeRunId")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        }
        _ => {
            if let Some(projection) = projection_of(value) {
                let owner = projection.pointer("/thread/id").and_then(Value::as_str);
                if let Some(want) = thread_id {
                    if owner != Some(want) {
                        return None;
                    }
                }
                if let Some(runs) = projection.get("runs").and_then(Value::as_array) {
                    return runs.iter().rev().find_map(run_is_running);
                }
                return None;
            }
            // Shell snapshot, or a bare run object.
            if let Some(threads) = value
                .get("snapshot")
                .and_then(|s| s.get("threads"))
                .and_then(Value::as_array)
                .or_else(|| value.get("threads").and_then(Value::as_array))
            {
                return threads.iter().find_map(|thread| {
                    if let Some(want) = thread_id {
                        if thread.get("id").and_then(Value::as_str) != Some(want) {
                            return None;
                        }
                    }
                    thread
                        .get("activeRunId")
                        .and_then(Value::as_str)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                });
            }
            if value.get("status").is_some() && value.get("id").is_some() {
                return thread_matches(value, thread_id).then(|| run_is_running(value)).flatten();
            }
            None
        }
    }
}

/// Status of run `run_id` as named by a thread/shell stream value (a
/// snapshot `runs` entry or a `run.updated` payload), if named at all.
pub fn run_status_in_value(value: &Value, run_id: &str) -> Option<String> {
    fn run_status(run: &Value, run_id: &str) -> Option<String> {
        (run.get("id").and_then(Value::as_str) == Some(run_id))
            .then(|| run.get("status").and_then(Value::as_str))
            .flatten()
            .map(str::to_string)
    }
    if let Some(event) = value.get("event") {
        if event.get("type").and_then(Value::as_str) == Some("run.updated") {
            if let Some(payload) = event.get("payload") {
                return run_status(payload, run_id);
            }
        }
    }
    if let Some(projection) = projection_of(value) {
        if let Some(runs) = projection.get("runs").and_then(Value::as_array) {
            return runs.iter().find_map(|run| run_status(run, run_id));
        }
    }
    if value.get("id").and_then(Value::as_str) == Some(run_id) {
        return run_status(value, run_id);
    }
    None
}

/// `modelSelection` (`{instanceId, model, …}`) named by a thread stream
/// value: the projection thread's selection on a snapshot, or a
/// `run.updated` payload's selection. `None` when the value names none.
pub fn model_selection_in_value(value: &Value) -> Option<Value> {
    if let Some(projection) = projection_of(value) {
        if let Some(selection) = projection
            .pointer("/thread/modelSelection")
            .filter(|s| s.is_object())
        {
            return Some(selection.clone());
        }
    }
    if let Some(event) = value.get("event") {
        if event.get("type").and_then(Value::as_str) == Some("run.updated") {
            if let Some(selection) = event
                .pointer("/payload/modelSelection")
                .filter(|s| s.is_object())
            {
                return Some(selection.clone());
            }
        }
    }
    if value.get("status").is_some() {
        if let Some(selection) = value.get("modelSelection").filter(|s| s.is_object()) {
            return Some(selection.clone());
        }
    }
    None
}

/// Streaming text deltas do not exist on the orchestration wire: assistant
/// text streams as repeated full-text `message.updated` /
/// `turn-item.updated` payloads for one message id, which the actor folds
/// into its message state. There is therefore never a delta to extract;
/// this stays `None` so callers never append speculative fragments.
pub fn extract_stream_delta(_value: &Value) -> Option<String> {
    None
}

/// Merge a decoded shell row into the existing workspace.
///
/// Shell streams deliver partial rows (`project.updated` with no
/// threads, `thread.updated` with no projects) interleaved with
/// snapshots, and thread data can arrive before the shell row that
/// names it. Replacing the whole workspace per row would lose
/// projects, threads, and already-observed messages. So: upsert
/// projects by id, upsert threads by id (preserving messages already
/// held for that id), and never drop a project/thread just because one
/// row did not mention it.
pub fn merge_shell(
    existing: &crate::model::Workspace,
    decode: ShellDecode,
) -> crate::model::Workspace {
    let mut projects = existing.projects.clone();
    for project in decode.projects {
        if let Some(slot) = projects.iter_mut().find(|p| p.id == project.id) {
            *slot = project;
        } else {
            projects.push(project);
        }
    }
    let mut threads = existing.threads.clone();
    for summary in decode.threads {
        if let Some(slot) = threads.iter_mut().find(|t| t.summary.id == summary.id) {
            slot.summary = summary;
        } else {
            threads.push(ThreadData {
                summary,
                messages: Vec::new(),
            });
        }
    }
    crate::model::Workspace { projects, threads }
}

/// Build model threads from a decoded shell, preserving any messages the
/// view already holds for matching ids. Prefer [`merge_shell`] for
/// stream rows; this replace form remains for a full snapshot.
pub fn workspace_from_shell(
    decode: ShellDecode,
    existing: &crate::model::Workspace,
) -> crate::model::Workspace {
    let mut threads: Vec<ThreadData> = Vec::new();
    for summary in decode.threads {
        let messages = existing
            .threads
            .iter()
            .find(|t| t.summary.id == summary.id)
            .map(|t| t.messages.clone())
            .unwrap_or_default();
        threads.push(ThreadData { summary, messages });
    }
    crate::model::Workspace {
        projects: decode.projects,
        threads,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot_value(messages: Value, runs: Value) -> Value {
        json!({
            "kind": "snapshot",
            "snapshotSequence": 7,
            "projection": {
                "thread": {"id": "t1", "title": "Hello"},
                "runs": runs,
                "messages": messages,
                "turnItems": [
                    {"id": "ti1", "type": "user_message", "messageId": "m1", "text": "hi there"},
                    {"id": "ti2", "type": "assistant_message", "messageId": "m2", "text": "answer"}
                ]
            }
        })
    }

    #[test]
    fn decodes_shell_snapshot() {
        let v = json!({
            "kind": "snapshot",
            "snapshot": {
                "projects": [{"id": "p1", "title": "KCode"}],
                "threads": [{"id": "t1", "projectId": "p1", "title": "Hello", "activeRunId": "r1"}]
            }
        });
        let d = decode_shell_value(&v);
        assert_eq!(d.projects.len(), 1);
        assert_eq!(d.projects[0].name, "KCode");
        assert_eq!(d.threads.len(), 1);
        assert_eq!(d.threads[0].title, "Hello");
    }

    #[test]
    fn decodes_thread_projection_messages_without_turn_item_duplicates() {
        // Real snapshot shape: the same texts exist as conversation
        // messages and as turn items. Only the messages may surface.
        let v = snapshot_value(
            json!([
                {"id": "m1", "role": "user", "text": "hi there"},
                {"id": "m2", "role": "assistant", "text": "answer"}
            ]),
            json!([]),
        );
        let msgs = decode_thread_value(&v);
        assert_eq!(msgs.len(), 2);
        assert_eq!(msgs[0], Message::new("m1", Role::User, "hi there"));
        assert_eq!(msgs[1], Message::new("m2", Role::Assistant, "answer"));
    }

    #[test]
    fn decodes_incremental_message_and_turn_item_events() {
        let message_event = json!({
            "kind": "event", "sequence": 8,
            "event": {"type": "message.updated", "threadId": "t1",
                "payload": {"id": "m3", "threadId": "t1", "runId": "r2", "role": "user", "text": "next"}}
        });
        assert_eq!(
            decode_thread_value(&message_event),
            vec![Message::new("m3", Role::User, "next")]
        );
        let turn_event = json!({
            "kind": "event", "sequence": 9,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti3", "type": "assistant_message", "messageId": "m3", "text": "next!"}}
        });
        assert_eq!(
            decode_thread_value(&turn_event),
            vec![Message::new("m3", Role::Assistant, "next!")]
        );
        // Non-message events and markers carry no messages.
        for v in [
            json!({"kind": "event", "sequence": 10, "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r2", "threadId": "t1", "status": "running"}}}),
            json!({"kind": "synchronized"}),
            json!({"kind": "unknown-event", "sequence": 11, "eventType": "future.thing"}),
        ] {
            assert!(decode_thread_value(&v).is_empty(), "{v}");
            assert_eq!(extract_stream_delta(&v), None);
        }
    }

    #[test]
    fn actor_merge_preserves_prior_messages_across_incremental_events() {
        // The view replaces the whole timeline per decoded result, so the
        // actor must forward full lists: snapshot, then a message.updated,
        // then a turn-item.updated for the same streamed message.
        let mut state = TrackedThread::default();
        let snap = snapshot_value(
            json!([
                {"id": "m1", "role": "user", "text": "hi there"},
                {"id": "m2", "role": "assistant", "text": "answer"}
            ]),
            json!([{"id": "r1", "threadId": "t1", "status": "completed"}]),
        );
        let forward = apply_thread_value(&mut state, "t1", &snap);
        assert_eq!(decode_thread_value(&forward).len(), 2);
        assert_eq!(state.active_run, None, "completed run is not active");

        let msg_event = json!({
            "kind": "event", "sequence": 8,
            "event": {"type": "message.updated", "threadId": "t1",
                "payload": {"id": "m4", "threadId": "t1", "runId": "r2", "role": "user", "text": "follow up"}}
        });
        let forward = apply_thread_value(&mut state, "t1", &msg_event);
        let decoded = decode_thread_value(&forward);
        assert_eq!(
            decoded.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m1", "m2", "m4"],
            "prior messages survive an incremental event"
        );

        // Streaming growth of the assistant reply arrives as turn-item
        // updates for one messageId: one entry, latest text, no duplicates.
        for text in ["working", "working on it"] {
            let turn_event = json!({
                "kind": "event", "sequence": 9,
                "event": {"type": "turn-item.updated", "threadId": "t1",
                    "payload": {"id": "ti4", "type": "assistant_message", "messageId": "m5", "text": text}}
            });
            let forward = apply_thread_value(&mut state, "t1", &turn_event);
            let decoded = decode_thread_value(&forward);
            assert_eq!(decoded.len(), 4);
            assert_eq!(decoded[3].text, text);
        }
        // The message.updated twin of the same streamed message upserts
        // the same entry instead of adding a second one.
        let twin = json!({
            "kind": "event", "sequence": 10,
            "event": {"type": "message.updated", "threadId": "t1",
                "payload": {"id": "m5", "threadId": "t1", "runId": "r2", "role": "assistant", "text": "working on it!"}}
        });
        let forward = apply_thread_value(&mut state, "t1", &twin);
        let decoded = decode_thread_value(&forward);
        assert_eq!(decoded.len(), 4);
        assert_eq!(decoded[3].text, "working on it!");
        assert_eq!(decoded[0].text, "hi there");
    }

    #[test]
    fn bounded_snapshot_window_merges_onto_held_messages() {
        let existing = vec![
            Message::new("m1", Role::User, "one"),
            Message::new("m2", Role::Assistant, "two"),
            Message::new("m3", Role::User, "three"),
        ];
        let window = vec![
            Message::new("m3", Role::User, "three updated"),
            Message::new("m4", Role::Assistant, "four"),
        ];
        let merged = merge_thread_messages(&existing, window.clone(), true);
        assert_eq!(
            merged.iter().map(|m| m.id.as_str()).collect::<Vec<_>>(),
            ["m1", "m2", "m3", "m4"]
        );
        assert_eq!(merged[2].text, "three updated");
        // A full snapshot replaces instead of merging.
        let replaced = merge_thread_messages(&existing, window, false);
        assert_eq!(replaced.len(), 2);
        assert_eq!(replaced[0].id, "m3");
    }

    #[test]
    fn extracts_only_genuinely_active_runs() {
        let snap = snapshot_value(
            json!([]),
            json!([
                {"id": "r1", "threadId": "t1", "status": "completed"},
                {"id": "r2", "threadId": "t1", "status": "running"}
            ]),
        );
        assert_eq!(extract_run_id(&snap).as_deref(), Some("r2"));
        assert_eq!(thread_active_run_id(&snap, "t1").as_deref(), Some("r2"));
        assert_eq!(thread_active_run_id(&snap, "other"), None);

        let settled = snapshot_value(
            json!([]),
            json!([{"id": "r1", "threadId": "t1", "status": "interrupted"}]),
        );
        assert_eq!(extract_run_id(&settled), None, "terminal runs never surface");

        // Shell shape: latestRunId names a finished run and must not win
        // over a null activeRunId.
        let shell = json!({
            "kind": "snapshot",
            "snapshot": {"threads": [
                {"id": "t1", "latestRunId": "r9", "activeRunId": null, "status": "idle"}
            ]}
        });
        assert_eq!(extract_run_id(&shell), None);
        let shell_active = json!({
            "kind": "thread.updated", "sequence": 3,
            "thread": {"id": "t2", "latestRunId": "r9", "activeRunId": "r10", "status": "running"}
        });
        assert_eq!(thread_active_run_id(&shell_active, "t2").as_deref(), Some("r10"));
        assert_eq!(thread_active_run_id(&shell_active, "t1"), None);

        let run_event = json!({
            "kind": "event", "sequence": 4,
            "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r3", "threadId": "t1", "status": "preparing"}}
        });
        assert_eq!(extract_run_id(&run_event).as_deref(), Some("r3"));
        assert_eq!(run_status_in_value(&run_event, "r3").as_deref(), Some("preparing"));
        assert_eq!(run_status_in_value(&run_event, "other"), None);
    }

    #[test]
    fn send_and_interrupt_payloads_match_the_contract() {
        let send = message_dispatch_payload("t1", "hello", "cmd-1", "msg-1", None);
        assert_eq!(send["type"], "message.dispatch");
        assert_eq!(send["dispatchMode"], json!({ "type": "start_immediately" }));
        assert_eq!(send["threadId"], "t1");
        assert_eq!(send["messageId"], "msg-1");
        assert_eq!(send["commandId"], "cmd-1");
        assert_eq!(send["text"], "hello");
        assert_eq!(send["attachments"], json!([]));
        assert!(send.get("modelSelection").is_none());

        let selection = json!({ "instanceId": "devReplay", "model": "multi-turn" });
        let overridden =
            message_dispatch_payload("t1", "hello", "cmd-1", "msg-1", Some(&selection));
        assert_eq!(overridden["modelSelection"]["model"], "multi-turn");

        let interrupt = run_interrupt_payload("t1", "r2", "cmd-2");
        assert_eq!(interrupt["type"], "run.interrupt");
        assert_eq!(interrupt["threadId"], "t1");
        assert_eq!(interrupt["runId"], "r2");
        assert_eq!(interrupt["commandId"], "cmd-2");
    }

    #[test]
    fn cancel_targets_only_the_tracked_active_run() {
        let active = ActiveRun {
            id: "r-live".to_string(),
            status: "running".to_string(),
        };
        assert_eq!(
            cancel_decision(Some(&active), Some("r-live"), "t1"),
            CancelDecision::Dispatch {
                run_id: "r-live".to_string()
            }
        );
        assert_eq!(
            cancel_decision(Some(&active), None, "t1"),
            CancelDecision::Dispatch {
                run_id: "r-live".to_string()
            },
            "no caller id targets the tracked active run"
        );
        for (tracked, caller, why) in [
            (Some(&active), Some("r-stale"), "ended run id"),
            (Some(&active), Some("r-other-thread"), "wrong-thread run id"),
            (None, Some("r-live"), "no active run tracked for this thread"),
            (None, None, "nothing to cancel"),
        ] {
            match cancel_decision(tracked, caller, "t1") {
                CancelDecision::Dispatch { .. } => panic!("must refuse: {why}"),
                CancelDecision::Refuse(_) => {}
            }
        }
    }

    #[test]
    fn no_thread_subscription_pends_instead_of_spinning() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime");
        let mut sub: Option<kcode_rpc::Subscription> = None;
        let pending = runtime.block_on(async {
            tokio::time::timeout(std::time::Duration::from_millis(25), next_thread(&mut sub)).await
        });
        assert!(pending.is_err(), "next_thread(None) must pend, not spin");
    }

    #[test]
    fn merge_preserves_threads_across_project_only_rows() {
        // Regression: a project.updated row after a snapshot used to
        // wipe the thread list (status showed 1 project, 0 threads).
        let snapshot = json!({
            "kind": "snapshot",
            "snapshot": {
                "projects": [{"id": "p1", "title": "KCode"}],
                "threads": [{"id": "t1", "projectId": "p1", "title": "Hello"}]
            }
        });
        let mut ws = merge_shell(
            &crate::model::Workspace::default(),
            decode_shell_value(&snapshot),
        );
        // Thread messages arrive (possibly before a later shell row).
        ws.threads[0]
            .messages
            .push(Message::new("m1", Role::User, "live text"));
        let project_row = json!({
            "kind": "project.updated",
            "project": {"id": "p1", "title": "KCode Renamed"}
        });
        ws = merge_shell(&ws, decode_shell_value(&project_row));
        assert_eq!(ws.projects.len(), 1);
        assert_eq!(ws.projects[0].name, "KCode Renamed");
        assert_eq!(ws.threads.len(), 1, "threads survive project-only rows");
        assert_eq!(ws.threads[0].messages.len(), 1, "messages preserved");
        // A thread-only row in turn preserves projects.
        let thread_row = json!({
            "kind": "thread.updated",
            "thread": {"id": "t2", "projectId": "p1", "title": "Second"}
        });
        ws = merge_shell(&ws, decode_shell_value(&thread_row));
        assert_eq!(ws.projects.len(), 1);
        assert_eq!(ws.threads.len(), 2);
        assert_eq!(ws.threads[0].messages.len(), 1);
    }

    #[test]
    fn env_config_has_no_local_default() {
        // The test environment may or may not define SPIKE_*; when absent
        // from_env must be None (never a loopback default).
        let any =
            std::env::var("SPIKE_ORIGIN").is_ok() && std::env::var("SPIKE_GRANT").is_ok();
        if !any {
            assert!(LiveConfig::from_env().is_none());
        }
    }
}
