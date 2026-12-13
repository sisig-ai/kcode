//! Stateful wire decoding for the session actor: shell stream values and
//! the selected thread's stream values become owned `Event`s.
//!
//! The actor owns one [`State`]. Authoritative shell snapshots replace
//! the cached projects/threads and emit a full `Shell`; enrichment
//! snapshots (a `snapshot` item carrying top-level
//! `resolvedRepositoryIdentityRoots`, with project-only subset rows
//! and empty thread lists) upsert only their projects and preserve
//! everything else; incremental shell commands
//! upsert (or remove) one row and still emit the full current `Shell`,
//! plus a `Working` event when a thread's working flag transitions.
//! Thread snapshots emit one `History` (the merged selected timeline);
//! per-message wire events emit single `Update` upserts, so streaming
//! text never copies the full timeline per token. Selected-thread
//! snapshots and metadata-changing updates also emit one `Metadata`
//! with the fully merged values (see `metadata`); a snapshot without a
//! projection surfaces a scoped `ThreadError` instead of silence.
//!
//! Wire shapes follow `packages/contracts/src/orchestrationV2.ts`:
//! shell items are `snapshot` / `project.updated` / `project.removed` /
//! `thread.updated` / `thread.removed`; thread items are `snapshot`
//! (a projection, optionally a bounded window with `hasMoreHistory` and
//! an opaque `historyCursor`) or `event` items whose payloads are
//! conversation messages, turn items, runs, or thread payloads.
//! Conversation messages (`projection.messages`) are authoritative for
//! user/assistant text; turn items supply ordering and activity rows.
//! Non-message turn items (commands, tools, file changes, notices, …)
//! become `Role::System` messages: first line a one-line summary, the
//! remaining lines details, with the structured form (kind, status,
//! run/attempt, label, bounded detail) on `Message.action` (see
//! `activity`). A terminal run status ends that run's abandoned
//! live items in the same decode.
//!
//! Older history pages come from the real HTTP contract
//! (`GET /api/orchestration/threads/:threadId/history?cursor=…`,
//! `OrchestrationV2ThreadHistoryPage`), fetched with the client's own
//! HTTP client and bearer token. Error strings returned to the actor
//! are fixed safe descriptions; server bodies are never surfaced.
//!
//! Thread keys passed to [`State::select`], [`State::thread`], and
//! [`State::older`] are scoped keys (see `crate::tree`): a raw local
//! id for the primary environment, or the reserved NUL-prefixed
//! JSON tuple for a linked one. The actor keeps an independent
//! `State` for linked threads. Linked keys decode against the raw
//! peer thread id, and every emitted `History` / `Update` /
//! `Working` / `Metadata` / `ThreadError` is remapped back to the
//! scoped key, so nothing bleeds across environments. Linked
//! older history routes through `peerLinks.threadHistoryPage`
//! (per `packages/client-runtime/src/state/peerLinks.ts` and the
//! server `PeerThreadRelay`) instead of the local HTTP contract.
//! The local shell refuses NUL-prefixed wire ids: they are spoofed
//! linked keys, never local threads.

mod activity;

use super::metadata::{
    failed_patch_from_run, patch_from_thread_object, waiting_kind, MetaPatch, LIVE_THREAD_STATUSES,
};
use super::{Event, Thread, ThreadMeta};
use crate::live::{merge_thread_messages, model_selection_in_value};
use crate::model::{ActivityStatus, Message, Project, Role};
use crate::tree;
use activity::{activity_message, AttemptIndex};
use serde_json::{json, Value};
use std::collections::HashMap;

/// Run statuses that are not terminal (includes `queued`, which the
/// cancel-target helper in `live` deliberately excludes).
const NONTERMINAL_RUN_STATUSES: [&str; 5] =
    ["preparing", "queued", "starting", "running", "waiting"];
const TERMINAL_RUN_STATUSES: [&str; 5] = [
    "completed",
    "interrupted",
    "failed",
    "cancelled",
    "rolled_back",
];
/// Reason carried by `ThreadError` when a selected thread snapshot
/// arrives without a projection (or the stream item kind is unknown).
const UNSUPPORTED_PROJECTION_REASON: &str = "thread data format is not supported by this app";

/// Cached decode state: the last shell plus the selected thread's
/// merged timeline, its history cursor, and per-thread model/run
/// caches learned from both streams.
#[derive(Debug, Default)]
pub(super) struct State {
    projects: Vec<Project>,
    /// Project id -> normalized `defaultModelSelection` object.
    project_defaults: HashMap<String, Value>,
    threads: Vec<Thread>,
    /// Thread id -> normalized `modelSelection` object, from shell
    /// thread rows and from thread projections / run payloads.
    thread_models: HashMap<String, Value>,
    /// Thread id -> active run id (present only while a run is active).
    active_runs: HashMap<String, String>,
    /// Thread id -> merged provider/session metadata (canonical copy;
    /// shell rows carry a synced snapshot of the same value).
    metas: HashMap<String, ThreadMeta>,
    /// Provider instance id -> driver kind, verified evidence merged
    /// from catalog outcomes (`session`) and projection provider
    /// sessions. An instance maps to one driver per environment, so
    /// entries only accumulate within an epoch; the whole state is
    /// reset when the server switches.
    drivers: HashMap<String, String>,
    /// Thread id -> pending runtime request id -> kind, from shell
    /// summaries, projection `runtimeRequests`, and
    /// `runtime-request.updated` events (pending status only).
    pending_runtime: HashMap<String, HashMap<String, String>>,
    /// Thread id -> unresolved approval/user-input turn-item request
    /// id -> item type. A fallback pending signal for payloads whose
    /// runtime requests are absent; resolution still arrives via
    /// runtime-request events or an answered user-input item.
    pending_turns: HashMap<String, HashMap<String, String>>,
    /// Run-attempt resolution index from the latest projection
    /// snapshots (see `activity::AttemptIndex`); cleared with the
    /// other caches when a linked selection changes environment.
    attempt_index: AttemptIndex,
    /// Selected thread's terminal runs keyed by full run id,
    /// learned from projection snapshots and run events. Older
    /// history pages carry no runs, so page items belonging to
    /// these runs end through this map instead of staying live.
    /// Cleared when the selection changes thread or environment.
    terminal_runs: HashMap<String, ActivityStatus>,
    /// Raw selected thread id (the peer id for a linked selection,
    /// whose scoped key lives in `selected_key`).
    selected_id: Option<String>,
    /// Scoped selection key exactly as passed to `select`/`thread`;
    /// the same raw id scoped to another environment still
    /// invalidates the cached timeline.
    selected_key: Option<String>,
    selected_messages: Vec<Message>,
    history_cursor: Option<String>,
    has_more: bool,
}

struct ParsedProject {
    project: Project,
    default_model: Option<Value>,
}

struct ParsedThread {
    thread: Thread,
    model: Option<Value>,
    active_run: Option<String>,
    meta_patch: MetaPatch,
    /// Shell pending summary: outer `None` = key absent (patch keeps
    /// prior pending state), `Some(None)` = explicit null (cleared),
    /// `Some(Some((id, kind)))` = one pending request.
    pending: Option<Option<(String, String)>>,
}

/// Raw thread id behind a scoped selection key: the tuple member
/// for a linked key, the key itself otherwise.
fn raw_thread_id(key: &str) -> String {
    tree::linked(key).map_or_else(|| key.to_string(), |(_, raw)| raw)
}

/// True for a NUL-prefixed key that is not a valid linked tuple:
/// a spoofed linked key, refused instead of treated as a local id.
fn is_spoofed_key(key: &str) -> bool {
    key.starts_with('\0') && tree::linked(key).is_none()
}

/// Rewrite the thread id of every thread-scoped event to the
/// scoped selection key the caller passed in.
fn remap_thread_events(events: &mut [Event], scoped_key: &str) {
    for event in events {
        let slot = match event {
            Event::History { thread_id, .. }
            | Event::Update { thread_id, .. }
            | Event::Working { thread_id, .. }
            | Event::Metadata { thread_id, .. }
            | Event::ThreadError { thread_id, .. } => thread_id,
            _ => continue,
        };
        *slot = scoped_key.to_string();
    }
}

/// `peerLinks.threadHistoryPage` request for one linked thread
/// page, per `PeerLinkThreadHistoryInput`.
fn peer_history_request(environment_id: &str, raw_thread_id: &str, cursor: &str) -> Value {
    json!({
        "environmentId": environment_id,
        "threadId": raw_thread_id,
        "cursor": cursor,
    })
}

/// Safe description of a failed linked history call. Raw server
/// bodies and causes never surface.
fn safe_peer_history_error(error: &kcode_rpc::Error) -> String {
    match error.status() {
        Some(401 | 403) => "session is no longer authorized".to_string(),
        Some(404) => "thread not found".to_string(),
        _ => "could not load older history".to_string(),
    }
}

impl State {
    fn shell_event(&self) -> Event {
        Event::Shell {
            projects: self.projects.clone(),
            threads: self.threads.clone(),
        }
    }

    /// Whether `thread_id` (a scoped key) names the current
    /// selection. Linked keys require an exact scoped-key match:
    /// the same raw id scoped to another environment is a
    /// different selection. Local keys match on the raw id.
    fn selected_for(&self, thread_id: &str) -> bool {
        if self.selected_id.as_deref() != Some(raw_thread_id(thread_id).as_str()) {
            return false;
        }
        tree::linked(thread_id).is_none() || self.selected_key.as_deref() == Some(thread_id)
    }

    /// Merged metadata currently held for one thread (default when a
    /// thread was never named by any payload).
    fn meta_for(&self, thread_id: &str) -> ThreadMeta {
        self.metas.get(thread_id).cloned().unwrap_or_default()
    }

    /// Copy the canonical metadata onto the thread's shell row, when
    /// one exists, so `Shell` events and `Metadata` events agree.
    fn sync_meta_row(&mut self, thread_id: &str) {
        let meta = self.meta_for(thread_id);
        if let Some(slot) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            slot.meta = meta;
        }
    }

    /// Merge one metadata patch into a thread's canonical metadata and
    /// return the merged value. Fields the patch does not name are
    /// preserved; the shell row is synced to the merged result.
    fn apply_meta_patch(&mut self, thread_id: &str, patch: &MetaPatch) -> ThreadMeta {
        let drivers = &self.drivers;
        let entry = self.metas.entry(thread_id.to_string()).or_default();
        patch.apply_with_driver_lookup(entry, &|instance| drivers.get(instance).cloned());
        let merged = entry.clone();
        self.sync_meta_row(thread_id);
        merged
    }

    /// Merge verified instance->driver evidence (from a catalog
    /// outcome) into the retained map and refresh every shell row's
    /// `driver` (plus the selected thread's canonical meta when it
    /// has no row, as on the linked decoder). One pass over the
    /// rows with hash lookups — never a per-row scan. Emits `Shell`
    /// when a row's driver changed and `Metadata` when the selected
    /// thread's meta changed; the caller drops/remaps these for a
    /// linked selection (no synthetic `Shell` there, and the
    /// `Metadata` key must be the exact scoped key).
    pub(super) fn apply_drivers(&mut self, drivers: HashMap<String, String>) -> Vec<Event> {
        let selected_before = self
            .selected_id
            .as_ref()
            .map(|id| (id.clone(), self.meta_for(id)));
        self.drivers.extend(drivers);
        let mut changed: Vec<(String, Option<String>)> = Vec::new();
        for slot in &mut self.threads {
            let mapped = slot
                .meta
                .provider
                .as_ref()
                .and_then(|provider| self.drivers.get(provider))
                .cloned();
            if slot.meta.driver != mapped {
                slot.meta.driver.clone_from(&mapped);
                changed.push((slot.id.clone(), mapped));
            }
        }
        let row_changed = !changed.is_empty();
        for (id, mapped) in &changed {
            if let Some(meta) = self.metas.get_mut(id) {
                meta.driver.clone_from(mapped);
            }
        }
        if let Some((selected_id, _)) = &selected_before {
            if let Some(meta) = self.metas.get_mut(selected_id) {
                let mapped = meta
                    .provider
                    .as_ref()
                    .and_then(|provider| self.drivers.get(provider))
                    .cloned();
                meta.driver = mapped;
            }
        }
        let mut events = Vec::new();
        if row_changed {
            events.push(self.shell_event());
        }
        if let Some((thread_id, before)) = &selected_before {
            if self.selected_id.as_deref() == Some(thread_id.as_str()) {
                let now = self.meta_for(thread_id);
                if &now != before {
                    events.push(Event::Metadata {
                        thread_id: thread_id.clone(),
                        meta: now,
                    });
                }
            }
        }
        events
    }

    /// Recompute `waiting` from the pending-request sets and sync the
    /// shell row. Waiting mirrors the client-runtime shell derivation:
    /// any pending runtime request that is not an `auth_refresh`, or
    /// any unresolved approval/user-input turn item.
    fn recompute_waiting(&mut self, thread_id: &str) {
        let runtime_waiting = self
            .pending_runtime
            .get(thread_id)
            .is_some_and(|requests| requests.values().any(|kind| waiting_kind(kind)));
        let turn_waiting = self
            .pending_turns
            .get(thread_id)
            .is_some_and(|requests| !requests.is_empty());
        let waiting = runtime_waiting || turn_waiting;
        self.metas.entry(thread_id.to_string()).or_default().waiting = waiting;
        self.sync_meta_row(thread_id);
    }

    /// Replace one thread's pending runtime set from a shell row's
    /// `pendingRuntimeRequest` summary: present-and-null clears,
    /// present object records its one request, absent key (older
    /// payloads) leaves the tracked set untouched.
    fn apply_shell_pending(&mut self, thread_id: &str, pending: &Option<Option<(String, String)>>) {
        let Some(pending) = pending else {
            return;
        };
        let set = self
            .pending_runtime
            .entry(thread_id.to_string())
            .or_default();
        set.clear();
        if let Some((id, kind)) = pending {
            set.insert(id.clone(), kind.clone());
        }
        self.recompute_waiting(thread_id);
    }

    /// Replace the pending sets from a thread projection snapshot:
    /// `runtimeRequests` (when the key is present) contributes its
    /// `pending`-status requests; turn items (when present)
    /// contribute currently-waiting approval/user-input items and
    /// pending secret/link cards. Resolved/expired/cancelled
    /// requests name no pending state, and when the runtime list is
    /// present it is definitive for approval/user-input items: only
    /// turn items whose request id is still pending there count
    /// (secret/link cards have no runtime request and keep their own
    /// waiting signal).
    fn apply_projection_pending(&mut self, thread_id: &str, projection: &Value) {
        let runtime_list = projection.get("runtimeRequests").and_then(Value::as_array);
        if let Some(list) = runtime_list {
            let mut set: HashMap<String, String> = HashMap::new();
            for request in list {
                if request.get("status").and_then(Value::as_str) != Some("pending") {
                    continue;
                }
                let Some(id) = str_field(request, "id") else {
                    continue;
                };
                let kind = str_field(request, "kind").unwrap_or_default();
                set.insert(id, kind);
            }
            self.pending_runtime.insert(thread_id.to_string(), set);
        }
        let turn_lists: Vec<&Vec<Value>> = [
            projection.get("turnItems").and_then(Value::as_array),
            projection.get("visibleTurnItems").and_then(Value::as_array),
        ]
        .into_iter()
        .flatten()
        .collect();
        if !turn_lists.is_empty() {
            let mut set: HashMap<String, String> = HashMap::new();
            for list in turn_lists {
                for row in list {
                    let item = row.get("item").unwrap_or(row);
                    record_turn_pending(&mut set, item);
                }
            }
            if runtime_list.is_some() {
                let pending_runtime = self
                    .pending_runtime
                    .get(thread_id)
                    .cloned()
                    .unwrap_or_default();
                set.retain(|id, kind| {
                    kind == "secret_request"
                        || kind == "link_request"
                        || pending_runtime.contains_key(id)
                });
            }
            self.pending_turns.insert(thread_id.to_string(), set);
        }
        self.recompute_waiting(thread_id);
    }

    /// Fold one approval/user-input/secret/link turn item into the
    /// pending-turn set: a currently-waiting item pends its key; the
    /// same item later observed resolved (answered, non-waiting
    /// status, saved/linked) clears it.
    fn apply_turn_item_pending(&mut self, thread_id: &str, item: &Value) {
        let Some(key) = turn_pending_key(item) else {
            return;
        };
        if turn_item_is_waiting(item) {
            let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
            self.pending_turns
                .entry(thread_id.to_string())
                .or_default()
                .insert(key, kind.to_string());
        } else if let Some(pending) = self.pending_turns.get_mut(thread_id) {
            pending.remove(&key);
        }
        self.recompute_waiting(thread_id);
    }

    /// Fold one `runtime-request.updated` payload into the pending
    /// runtime set: `pending` status records the request, every other
    /// status (`resolved`/`expired`/`cancelled`) resolves it in both
    /// pending sets.
    fn apply_runtime_request_update(&mut self, thread_id: &str, payload: &Value) {
        let Some(request_id) = str_field(payload, "id") else {
            return;
        };
        if payload.get("status").and_then(Value::as_str) == Some("pending") {
            let kind = str_field(payload, "kind").unwrap_or_default();
            self.pending_runtime
                .entry(thread_id.to_string())
                .or_default()
                .insert(request_id, kind);
        } else {
            if let Some(pending) = self.pending_runtime.get_mut(thread_id) {
                pending.remove(&request_id);
            }
            if let Some(pending) = self.pending_turns.get_mut(thread_id) {
                pending.remove(&request_id);
            }
        }
        self.recompute_waiting(thread_id);
    }

    /// Decode one shell stream value. Recognized snapshot and
    /// incremental commands emit the full current `Shell` after the
    /// change is applied, preceded or followed by `Working` events for
    /// threads whose working flag changed. Markers and unknown kinds
    /// emit nothing.
    pub(super) fn shell(&mut self, value: &Value) -> Vec<Event> {
        let selected_before = self
            .selected_id
            .as_ref()
            .map(|id| (id.clone(), self.meta_for(id)));
        let mut events = Vec::new();
        match value.get("kind").and_then(Value::as_str) {
            Some("snapshot") => {
                let snapshot = value
                    .get("snapshot")
                    .filter(|v| v.is_object())
                    .unwrap_or(value);
                self.apply_shell_snapshot(value, snapshot, &mut events);
            }
            Some("project.updated") => {
                if let Some(project) = value.get("project") {
                    if self.upsert_project(project) {
                        events.push(self.shell_event());
                    }
                }
            }
            Some("project.removed") => {
                if let Some(id) = str_field(value, "projectId").filter(|id| !id.starts_with('\0')) {
                    if self.remove_project(&id) {
                        events.push(self.shell_event());
                    }
                }
            }
            Some("thread.updated") => {
                let archived = value.get("location").and_then(Value::as_str) == Some("archive");
                if let Some(thread) = value.get("thread") {
                    if archived {
                        if let Some(id) = str_field(thread, "id").filter(|id| !id.starts_with('\0'))
                        {
                            self.remove_thread(&id, &mut events);
                        }
                    } else {
                        self.upsert_thread(thread, &mut events);
                    }
                }
            }
            Some("thread.removed") => {
                if let Some(id) = str_field(value, "threadId").filter(|id| !id.starts_with('\0')) {
                    self.remove_thread(&id, &mut events);
                }
            }
            Some("synchronized") | Some("snapshot-required") => {}
            Some(_) => {
                if let Some(snapshot) = value.get("snapshot").filter(|v| v.is_object()) {
                    self.apply_shell_snapshot(value, snapshot, &mut events);
                }
            }
            None => {
                let projects = value.get("projects").and_then(Value::as_array);
                let threads = value.get("threads").and_then(Value::as_array);
                match (projects, threads) {
                    (Some(_), Some(_)) => self.apply_shell_snapshot(value, value, &mut events),
                    (Some(list), None) => {
                        let mut changed = false;
                        for project in list {
                            changed |= self.upsert_project(project);
                        }
                        if changed {
                            events.push(self.shell_event());
                        }
                    }
                    (None, Some(list)) => {
                        let mut changed = false;
                        for thread in list {
                            changed |= self.upsert_thread(thread, &mut events);
                        }
                        if changed && !events.iter().any(|e| matches!(e, Event::Shell { .. })) {
                            events.push(self.shell_event());
                        }
                    }
                    (None, None) => {
                        if let Some(thread) = value.get("thread") {
                            self.upsert_thread(thread, &mut events);
                        } else if let Some(project) = value.get("project") {
                            if self.upsert_project(project) {
                                events.push(self.shell_event());
                            }
                        }
                    }
                }
            }
        }
        // A shell change that moved the selected thread's merged
        // metadata surfaces it as one `Metadata` event (the `Shell`
        // rows carry the same values for other consumers).
        if let Some((thread_id, before)) = &selected_before {
            if self.selected_id.as_deref() == Some(thread_id.as_str()) {
                let now = self.meta_for(thread_id);
                if &now != before {
                    events.push(Event::Metadata {
                        thread_id: thread_id.clone(),
                        meta: now,
                    });
                }
            }
        }
        events
    }

    /// Select a thread by scoped key. The raw thread id is stored
    /// (`selected_id`) alongside the scoped key, so a linked
    /// decoder operates on the peer's own id. Switching to a
    /// different thread clears the selected timeline and history
    /// cursor so no stale messages can surface under the new
    /// thread; re-selecting the same scoped thread (resubscribe
    /// after reconnect) keeps the cache. The same raw id scoped
    /// to another environment additionally clears every
    /// raw-keyed cache entry (metadata, model, active run,
    /// pending requests): those describe the previous
    /// environment and must never bleed into the new selection.
    pub(super) fn select(&mut self, thread_id: &str) {
        // Linked selections share one decoder across environments:
        // verified driver evidence for env-A must never seed a
        // same-raw-id thread on env-B (raw-id caches clear below,
        // but the instance->driver map is keyed by instance, not
        // thread, so it needs its own reset on a linked key change).
        let scoped_changed = self
            .selected_key
            .as_deref()
            .is_some_and(|key| key != thread_id);
        let linked_involved = tree::linked(thread_id).is_some()
            || self
                .selected_key
                .as_deref()
                .is_some_and(|key| tree::linked(key).is_some());
        if scoped_changed && linked_involved {
            self.drivers.clear();
            self.attempt_index.clear();
            self.terminal_runs.clear();
        }
        let raw = raw_thread_id(thread_id);
        if self.selected_id.as_deref() == Some(raw.as_str()) {
            let prior_key = self.selected_key.clone();
            match prior_key.as_deref() {
                None => {
                    self.selected_key = Some(thread_id.to_string());
                    return;
                }
                Some(key) if key == thread_id => return,
                Some(_) => {
                    self.metas.remove(&raw);
                    self.thread_models.remove(&raw);
                    self.active_runs.remove(&raw);
                    self.pending_runtime.remove(&raw);
                    self.pending_turns.remove(&raw);
                    self.attempt_index.clear();
                    self.terminal_runs.clear();
                }
            }
        }
        self.selected_id = Some(raw);
        self.selected_key = Some(thread_id.to_string());
        self.selected_messages.clear();
        self.terminal_runs.clear();
        self.history_cursor = None;
        self.has_more = false;
    }

    /// Decode one thread stream value for the scoped key
    /// `thread_id`. Linked keys decode against the raw peer id
    /// and every emitted thread-scoped event is remapped back to
    /// the scoped key. Snapshots emit `History` with the merged
    /// selected timeline; message and turn-item events emit one
    /// `Update` upsert each; run events emit `Working` on
    /// transitions. Values for a thread other than the selected
    /// one only refresh the model/run caches.
    pub(super) fn thread(&mut self, thread_id: &str, value: &Value) -> Vec<Event> {
        let raw = raw_thread_id(thread_id);
        if self.selected_id.is_none() {
            self.selected_id = Some(raw.clone());
            self.selected_key = Some(thread_id.to_string());
        }
        if tree::linked(thread_id).is_some() && self.selected_key.as_deref() != Some(thread_id) {
            // Linked value for an environment other than the
            // current scoped selection (stale subscription or
            // cross-environment traffic): dropped whole, so
            // neither its events nor its raw-keyed cache updates
            // can bleed into the selected environment.
            return Vec::new();
        }
        let is_selected = self.selected_for(thread_id);
        let meta_before = self.meta_for(&raw);
        let mut events = match value.get("kind").and_then(Value::as_str) {
            Some("snapshot") => match projection_of(value) {
                Some(projection) => self.thread_snapshot(&raw, is_selected, value, projection),
                None => {
                    if is_selected {
                        vec![Event::ThreadError {
                            thread_id: raw.clone(),
                            reason: UNSUPPORTED_PROJECTION_REASON.to_string(),
                        }]
                    } else {
                        Vec::new()
                    }
                }
            },
            Some("event") => self.thread_event(&raw, is_selected, value),
            Some("synchronized") | Some("unknown-event") => Vec::new(),
            Some(_) => {
                if is_selected {
                    vec![Event::ThreadError {
                        thread_id: raw.clone(),
                        reason: UNSUPPORTED_PROJECTION_REASON.to_string(),
                    }]
                } else {
                    Vec::new()
                }
            }
            None => match projection_of(value) {
                Some(projection)
                    if projection.get("messages").is_some()
                        || projection.get("turnItems").is_some()
                        || projection.get("visibleTurnItems").is_some() =>
                {
                    self.thread_snapshot(&raw, is_selected, value, projection)
                }
                _ => Vec::new(),
            },
        };
        // The actual selected thread emits its fully merged metadata
        // on snapshots (a `History` was just emitted) and whenever an
        // update changed any merged field. Other threads only refresh
        // the caches above.
        if is_selected {
            let now = self.meta_for(&raw);
            let saw_history = events
                .iter()
                .any(|event| matches!(event, Event::History { .. }));
            if saw_history || now != meta_before {
                events.push(Event::Metadata {
                    thread_id: raw.clone(),
                    meta: now,
                });
            }
        }
        if raw != thread_id {
            remap_thread_events(&mut events, thread_id);
        }
        events
    }

    /// Model selection for launching a new thread in a project: the
    /// project's default selection when set, otherwise the model of
    /// the project's newest thread that carries one (newest by
    /// `updated_at`). `None` when neither source names a model; the
    /// caller must refuse rather than guess.
    pub(super) fn model_for_project(&self, project_id: &str) -> Option<Value> {
        if let Some(default) = self.project_defaults.get(project_id) {
            return Some(default.clone());
        }
        let mut candidates: Vec<(usize, &Thread)> = self
            .threads
            .iter()
            .enumerate()
            .filter(|(_, t)| t.project_id == project_id)
            .collect();
        candidates
            .sort_by(|(ai, a), (bi, b)| a.updated_at.cmp(&b.updated_at).then_with(|| ai.cmp(bi)));
        for (_, thread) in candidates.iter().rev() {
            if let Some(model) = self.thread_models.get(&thread.id) {
                return Some(model.clone());
            }
        }
        None
    }

    /// The cached model selection for one thread (by scoped key),
    /// from shell rows, thread projections, and run payloads.
    /// `None` when never seen.
    pub(super) fn model_for_thread(&self, thread_id: &str) -> Option<Value> {
        self.thread_models.get(&raw_thread_id(thread_id)).cloned()
    }

    /// The tracked active run for one thread (by scoped key), if
    /// any. Never a `latestRunId`: only genuinely non-terminal
    /// runs are stored.
    pub(super) fn active_run(&self, thread_id: &str) -> Option<String> {
        self.active_runs.get(&raw_thread_id(thread_id)).cloned()
    }

    /// Fetch the next older history page for the selected thread
    /// and emit the merged `History`. A linked scoped key routes
    /// through `peerLinks.threadHistoryPage` with the raw peer
    /// thread id and the result is remapped to the scoped key;
    /// a local key uses the real HTTP history contract. The local
    /// request carries the bearer token in the authorization
    /// header and the orchestration protocol header, the opaque
    /// cursor from the last snapshot/page, and no compact-id
    /// opt-in, so item ids arrive complete. Failures map to fixed
    /// safe descriptions; the server body is never read into the
    /// error.
    pub(super) async fn older(
        &mut self,
        client: &kcode_rpc::Client,
        thread_id: &str,
    ) -> Result<Event, String> {
        if is_spoofed_key(thread_id) {
            return Err("older history is not available for this thread".to_string());
        }
        let linked = tree::linked(thread_id);
        let raw = linked
            .as_ref()
            .map_or_else(|| thread_id.to_string(), |(_, raw)| raw.clone());
        if !self.selected_for(thread_id) {
            return Err("older history is not available for this thread".to_string());
        }
        let cursor = match (&self.history_cursor, self.has_more) {
            (Some(cursor), true) => cursor.clone(),
            _ => return Err("no older history is available".to_string()),
        };
        if let Some((environment_id, _)) = &linked {
            let page = client
                .call(
                    "peerLinks.threadHistoryPage",
                    peer_history_request(environment_id, &raw, &cursor),
                )
                .await
                .map_err(|error| safe_peer_history_error(&error))?;
            let mut event = self.apply_history_page(&raw, &page);
            remap_thread_events(std::slice::from_mut(&mut event), thread_id);
            return Ok(event);
        }
        let url = format!(
            "{}/api/orchestration/threads/{}/history?cursor={}",
            client.origin().trim_end_matches('/'),
            percent_encode(thread_id),
            percent_encode(&cursor),
        );
        let response = client
            .http()
            .get(&url)
            .header("authorization", format!("Bearer {}", client.token()))
            .header("x-kcode-orchestration-protocol", "2")
            .send()
            .await
            .map_err(|_| "could not load older history".to_string())?;
        let status = response.status().as_u16();
        if status != 200 {
            return Err(safe_history_error(status));
        }
        let page: Value = response
            .json()
            .await
            .map_err(|_| "could not read older history".to_string())?;
        Ok(self.apply_history_page(thread_id, &page))
    }

    /// Apply one decoded older-history page (`OrchestrationV2ThreadHistoryPage`):
    /// its items prepend onto the selected timeline by message id and
    /// the page's cursor/`hasMoreHistory` become the new position.
    fn apply_history_page(&mut self, thread_id: &str, page: &Value) -> Event {
        let mut page_messages: Vec<Message> = Vec::new();
        if let Some(items) = page.get("items").and_then(Value::as_array) {
            for row in items {
                let item = row.get("item").unwrap_or(row);
                if let Some(msg) =
                    turn_item_any_message(item, &self.selected_messages, &self.attempt_index)
                {
                    upsert_message(&mut page_messages, msg);
                }
            }
        }
        let held = std::mem::take(&mut self.selected_messages);
        self.selected_messages = merge_thread_messages(&page_messages, held, true);
        // Pages carry no runs in the wire contract; any runs array a
        // peer/local variant does carry merges in, then every
        // terminal run learned from snapshots/events ends its
        // abandoned page items in one keyed pass.
        if let Some(runs) = page.get("runs").and_then(Value::as_array) {
            self.terminal_runs.extend(activity::terminal_runs(runs));
        }
        activity::end_terminal_runs(&mut self.selected_messages, &self.terminal_runs);
        let has_more = page.get("hasMoreHistory").and_then(Value::as_bool) == Some(true);
        self.has_more = has_more;
        self.history_cursor = if has_more {
            page.get("nextCursor")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
        } else {
            None
        };
        Event::History {
            thread_id: thread_id.to_string(),
            messages: self.selected_messages.clone(),
            has_more,
        }
    }

    fn thread_snapshot(
        &mut self,
        thread_id: &str,
        is_selected: bool,
        value: &Value,
        projection: &Value,
    ) -> Vec<Event> {
        if let Some(owner) = projection.pointer("/thread/id").and_then(Value::as_str) {
            if owner != thread_id {
                return Vec::new();
            }
        }
        self.attempt_index.ingest_projection(projection);
        self.store_model_selection(thread_id, model_selection_in_value(value));
        // Provider sessions name each instance's driver on the wire
        // (`OrchestrationV2ProviderSession`); merge them as verified
        // evidence before the thread patch resolves `driver`.
        if let Some(sessions) = projection.get("providerSessions").and_then(Value::as_array) {
            for session in sessions {
                let instance = str_field(session, "providerInstanceId")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                let driver = str_field(session, "driver")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty());
                if let (Some(instance), Some(driver)) = (instance, driver) {
                    self.drivers.entry(instance).or_insert(driver);
                }
            }
        }
        if let Some(thread) = projection.get("thread").filter(|v| v.is_object()) {
            let patch = patch_from_thread_object(thread);
            self.apply_meta_patch(thread_id, &patch);
        }
        // The newest run in the projection decides the failure
        // state, as the shell's `status` does for unselected rows.
        if let Some(last_run) = projection
            .get("runs")
            .and_then(Value::as_array)
            .and_then(|runs| runs.last())
        {
            let patch = failed_patch_from_run(last_run);
            self.apply_meta_patch(thread_id, &patch);
        }
        self.apply_projection_pending(thread_id, projection);
        let active = projection
            .get("runs")
            .and_then(Value::as_array)
            .and_then(|runs| active_run_in_runs(runs));
        if !is_selected {
            return working_event_if_changed(self, thread_id, active);
        }
        let prefer_visible = value
            .get("turnItemsOmitLocalVisible")
            .and_then(Value::as_bool)
            == Some(true);
        let decoded = decode_projection_messages(
            projection,
            &self.selected_messages,
            prefer_visible,
            &self.attempt_index,
        );
        let cursor = value
            .get("historyCursor")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let has_more =
            value.get("hasMoreHistory").and_then(Value::as_bool) == Some(true) || cursor.is_some();
        let bounded = value.get("hasMoreHistory").and_then(Value::as_bool) == Some(true);
        if bounded {
            self.selected_messages =
                merge_thread_messages(&self.selected_messages.clone(), decoded, true);
        } else {
            self.selected_messages = decoded;
        }
        // Every terminal run in the projection is authoritative:
        // merge them (keyed by full run id) into the retained map
        // and end all abandoned live items of those runs in one
        // pass, instead of spinning forever in the timeline. The
        // retained map also ends matching older-page items later.
        if let Some(runs) = projection.get("runs").and_then(Value::as_array) {
            self.terminal_runs.extend(activity::terminal_runs(runs));
        }
        activity::end_terminal_runs(&mut self.selected_messages, &self.terminal_runs);
        self.history_cursor = if has_more { cursor } else { None };
        self.has_more = has_more;
        let mut events = vec![Event::History {
            thread_id: thread_id.to_string(),
            messages: self.selected_messages.clone(),
            has_more,
        }];
        if let Some(slot) = self.threads.iter_mut().find(|t| t.id == thread_id) {
            slot.working = active.is_some();
        }
        events.extend(working_event_if_changed(self, thread_id, active));
        events
    }

    fn thread_event(&mut self, thread_id: &str, is_selected: bool, value: &Value) -> Vec<Event> {
        let Some(event) = value.get("event") else {
            return Vec::new();
        };
        if let Some(owner) = event.get("threadId").and_then(Value::as_str) {
            if owner != thread_id {
                return Vec::new();
            }
        }
        let Some(payload) = event.get("payload") else {
            return Vec::new();
        };
        match event.get("type").and_then(Value::as_str) {
            Some("message.updated") => {
                if !is_selected {
                    return Vec::new();
                }
                match conversation_message(payload) {
                    Some(message) => {
                        upsert_message(&mut self.selected_messages, message.clone());
                        vec![Event::Update {
                            thread_id: thread_id.to_string(),
                            message,
                        }]
                    }
                    None => Vec::new(),
                }
            }
            Some("turn-item.updated") => {
                // Approval / user-input items move the pending set
                // even before the selected-only rendering below.
                self.apply_turn_item_pending(thread_id, payload);
                if !is_selected {
                    return Vec::new();
                }
                if is_message_turn_item(payload) {
                    // A deduped body echoes text already held for the id;
                    // the conversation-message twin carries any change.
                    if payload.get("textOmitted").and_then(Value::as_bool) == Some(true) {
                        return Vec::new();
                    }
                    match turn_item_message(payload, &self.selected_messages) {
                        Some(message) => {
                            upsert_message(&mut self.selected_messages, message.clone());
                            vec![Event::Update {
                                thread_id: thread_id.to_string(),
                                message,
                            }]
                        }
                        None => Vec::new(),
                    }
                } else {
                    match activity_message(payload, &self.attempt_index) {
                        Some(message) => {
                            upsert_message(&mut self.selected_messages, message.clone());
                            vec![Event::Update {
                                thread_id: thread_id.to_string(),
                                message,
                            }]
                        }
                        None => Vec::new(),
                    }
                }
            }
            Some("run.created") | Some("run.updated") => {
                self.store_model_selection(thread_id, model_selection_in_value(value));
                // Run payloads name provider + model selection; other
                // merged fields survive untouched. A terminal payload
                // for a superseded run must not mark the thread
                // failed while another run is live — the same guard
                // `run_payload_active` applies to the working flag.
                let mut patch = patch_from_thread_object(payload);
                let payload_run = str_field(payload, "id").map(|id| id.trim().to_string());
                let terminal = payload
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|status| TERMINAL_RUN_STATUSES.contains(&status));
                let superseded_terminal = terminal
                    && payload_run.is_some()
                    && self
                        .active_runs
                        .get(thread_id)
                        .is_some_and(|current| payload_run.as_deref() != Some(current.as_str()));
                if superseded_terminal {
                    patch.suppress_failed();
                }
                self.apply_meta_patch(thread_id, &patch);
                let mut events = working_event_if_changed(
                    self,
                    thread_id,
                    run_payload_active(self, thread_id, payload),
                );
                // A terminal run payload is authoritative for its
                // own run: end its abandoned live items with
                // `Update` upserts (the selected timeline only).
                if is_selected {
                    let run_status = payload.get("status").and_then(Value::as_str).unwrap_or("");
                    if let (Some(run_id), Some(status)) =
                        (&payload_run, activity::terminal_status_for_run(run_status))
                    {
                        self.terminal_runs.insert(run_id.clone(), status);
                        for message in activity::end_run_activities(
                            &mut self.selected_messages,
                            run_id,
                            status,
                        ) {
                            events.push(Event::Update {
                                thread_id: thread_id.to_string(),
                                message,
                            });
                        }
                    }
                }
                events
            }
            Some("runtime-request.updated") => {
                self.apply_runtime_request_update(thread_id, payload);
                Vec::new()
            }
            Some(kind) if kind.starts_with("thread.") => {
                if str_field(payload, "id").as_deref() == Some(thread_id) {
                    if let Some(selection) = payload.get("modelSelection").filter(|s| s.is_object())
                    {
                        self.thread_models
                            .insert(thread_id.to_string(), selection.clone());
                    }
                    let mut patch = patch_from_thread_object(payload);
                    patch.set_settled_override(match kind {
                        "thread.settled" => Some(true),
                        "thread.unsettled" => Some(false),
                        _ => None,
                    });
                    self.apply_meta_patch(thread_id, &patch);
                }
                Vec::new()
            }
            _ => Vec::new(),
        }
    }

    fn store_model_selection(&mut self, thread_id: &str, selection: Option<Value>) {
        if let Some(selection) = selection.and_then(|s| normalize_selection(&s)) {
            self.thread_models.insert(thread_id.to_string(), selection);
        }
    }

    /// Apply one shell snapshot-shaped value. An enrichment snapshot
    /// is a `snapshot` item carrying top-level
    /// `resolvedRepositoryIdentityRoots`: the server sends it right
    /// after the authoritative snapshot with only the enriched
    /// projects (empty `threads`/`archivedThreads`), so it must upsert
    /// just those project rows (including their default model
    /// selections) and preserve every other project, thread row,
    /// model/run cache, working flag, and selected history. Any
    /// snapshot without that marker is authoritative and replaces
    /// wholesale, including a truly empty one.
    fn apply_shell_snapshot(&mut self, value: &Value, snapshot: &Value, events: &mut Vec<Event>) {
        let is_enrichment = value.get("resolvedRepositoryIdentityRoots").is_some()
            || snapshot.get("resolvedRepositoryIdentityRoots").is_some();
        if is_enrichment {
            let mut changed = false;
            if let Some(list) = snapshot.get("projects").and_then(Value::as_array) {
                for project in list {
                    changed |= self.upsert_project(project);
                }
            }
            if changed {
                events.push(self.shell_event());
            }
            return;
        }
        self.replace_shell(snapshot, events);
    }

    /// Replace projects/threads wholesale from a shell snapshot and
    /// emit `Shell`, then `Working` for every flag transition.
    fn replace_shell(&mut self, snapshot: &Value, events: &mut Vec<Event>) {
        let old_working: HashMap<String, bool> = self
            .threads
            .iter()
            .map(|t| (t.id.clone(), t.working))
            .collect();
        let mut projects: Vec<Project> = Vec::new();
        let mut project_defaults: HashMap<String, Value> = HashMap::new();
        if let Some(list) = snapshot.get("projects").and_then(Value::as_array) {
            for raw in list {
                if let Some(parsed) = parse_project(raw) {
                    if let Some(default) = &parsed.default_model {
                        project_defaults.insert(parsed.project.id.clone(), default.clone());
                    }
                    upsert_project_row(&mut projects, parsed.project);
                }
            }
        }
        let mut threads: Vec<Thread> = Vec::new();
        let mut thread_models: HashMap<String, Value> = HashMap::new();
        let mut active_runs: HashMap<String, String> = HashMap::new();
        // Authoritative snapshot: metadata rebuilds from its rows
        // alone (like the model/run caches above). Legacy
        // pending-turn state survives for rows whose shell shape
        // carries no `pendingRuntimeRequest` key at all; an explicit
        // summary (object or null) supersedes it.
        let mut metas: HashMap<String, ThreadMeta> = HashMap::new();
        let mut pending_runtime: HashMap<String, HashMap<String, String>> = HashMap::new();
        let mut pending_turns: HashMap<String, HashMap<String, String>> = HashMap::new();
        if let Some(list) = snapshot.get("threads").and_then(Value::as_array) {
            for raw in list {
                if let Some(mut parsed) = parse_thread(raw) {
                    if let Some(model) = &parsed.model {
                        thread_models.insert(parsed.thread.id.clone(), model.clone());
                    }
                    if let Some(run) = &parsed.active_run {
                        active_runs.insert(parsed.thread.id.clone(), run.clone());
                    }
                    let thread_id = parsed.thread.id.clone();
                    let mut meta = ThreadMeta::default();
                    let drivers = &self.drivers;
                    parsed
                        .meta_patch
                        .apply_with_driver_lookup(&mut meta, &|instance| {
                            drivers.get(instance).cloned()
                        });
                    if let Some(Some((request_id, kind))) = &parsed.pending {
                        pending_runtime
                            .entry(thread_id.clone())
                            .or_default()
                            .insert(request_id.clone(), kind.clone());
                    }
                    if parsed.pending.is_none() {
                        if let Some(legacy) = self.pending_turns.get(&thread_id) {
                            pending_turns.insert(thread_id.clone(), legacy.clone());
                        }
                    }
                    meta.waiting = pending_runtime
                        .get(&thread_id)
                        .is_some_and(|set| set.values().any(|kind| waiting_kind(kind)))
                        || pending_turns
                            .get(&thread_id)
                            .is_some_and(|set| !set.is_empty());
                    metas.insert(thread_id, meta.clone());
                    parsed.thread.meta = meta;
                    upsert_thread_row(&mut threads, parsed.thread);
                }
            }
        }
        self.projects = projects;
        self.project_defaults = project_defaults;
        self.threads = threads;
        self.thread_models = thread_models;
        self.active_runs = active_runs;
        self.metas = metas;
        self.pending_runtime = pending_runtime;
        self.pending_turns = pending_turns;
        events.push(self.shell_event());
        for thread in &self.threads {
            match old_working.get(&thread.id) {
                Some(&was) if was != thread.working => events.push(Event::Working {
                    thread_id: thread.id.clone(),
                    active: thread.working,
                }),
                None if thread.working => events.push(Event::Working {
                    thread_id: thread.id.clone(),
                    active: true,
                }),
                _ => {}
            }
        }
        for (id, was) in &old_working {
            if *was && !self.threads.iter().any(|t| &t.id == id) {
                events.push(Event::Working {
                    thread_id: id.clone(),
                    active: false,
                });
            }
        }
    }

    /// Upsert one project row. Returns true when the visible row
    /// changed (new row or new name); a default-model-only change is
    /// cached silently.
    fn upsert_project(&mut self, raw: &Value) -> bool {
        let Some(parsed) = parse_project(raw) else {
            return false;
        };
        if let Some(default) = &parsed.default_model {
            self.project_defaults
                .insert(parsed.project.id.clone(), default.clone());
        }
        match self.projects.iter_mut().find(|p| p.id == parsed.project.id) {
            Some(slot) => {
                if slot.name == parsed.project.name {
                    false
                } else {
                    slot.name = parsed.project.name;
                    true
                }
            }
            None => {
                self.projects.push(parsed.project);
                true
            }
        }
    }

    fn remove_project(&mut self, project_id: &str) -> bool {
        self.project_defaults.remove(project_id);
        match self.projects.iter().position(|p| p.id == project_id) {
            Some(index) => {
                self.projects.remove(index);
                true
            }
            None => false,
        }
    }

    /// Upsert one thread row, emitting `Working` on a flag transition
    /// and `Shell` when the visible row changed. Returns true when a
    /// new/changed row was stored.
    fn upsert_thread(&mut self, raw: &Value, events: &mut Vec<Event>) -> bool {
        let Some(mut parsed) = parse_thread(raw) else {
            return false;
        };
        let id = parsed.thread.id.clone();
        let old_working = self.threads.iter().find(|t| t.id == id).map(|t| t.working);
        // Merge the patch over the canonical metadata so fields this
        // row does not name survive; the shell pending summary (when
        // the key is present) then refreshes `waiting`.
        let mut merged = self.meta_for(&id);
        let drivers = &self.drivers;
        parsed
            .meta_patch
            .apply_with_driver_lookup(&mut merged, &|instance| drivers.get(instance).cloned());
        self.metas.insert(id.clone(), merged);
        self.apply_shell_pending(&id, &parsed.pending);
        parsed.thread.meta = self.meta_for(&id);
        if let Some(model) = &parsed.model {
            self.thread_models.insert(id.clone(), model.clone());
        }
        match &parsed.active_run {
            Some(run) => {
                self.active_runs.insert(id.clone(), run.clone());
            }
            None => {
                self.active_runs.remove(&id);
            }
        }
        let changed = match self.threads.iter_mut().find(|t| t.id == id) {
            Some(slot) => {
                if *slot == parsed.thread {
                    false
                } else {
                    *slot = parsed.thread;
                    true
                }
            }
            None => {
                self.threads.push(parsed.thread);
                true
            }
        };
        let new_working = self
            .threads
            .iter()
            .find(|t| t.id == id)
            .map(|t| t.working)
            .unwrap_or(false);
        if old_working.unwrap_or(false) != new_working {
            events.push(Event::Working {
                thread_id: id.clone(),
                active: new_working,
            });
        }
        if changed {
            events.push(self.shell_event());
        }
        changed
    }

    fn remove_thread(&mut self, thread_id: &str, events: &mut Vec<Event>) {
        self.thread_models.remove(thread_id);
        self.active_runs.remove(thread_id);
        self.metas.remove(thread_id);
        self.pending_runtime.remove(thread_id);
        self.pending_turns.remove(thread_id);
        if let Some(index) = self.threads.iter().position(|t| t.id == thread_id) {
            let was_working = self.threads[index].working;
            self.threads.remove(index);
            events.push(self.shell_event());
            if was_working {
                events.push(Event::Working {
                    thread_id: thread_id.to_string(),
                    active: false,
                });
            }
        }
    }
}

/// Set the tracked active run for a thread from an authoritative
/// observation (`None` clears) and return a `Working` event when the
/// working flag transitions.
fn working_event_if_changed(
    state: &mut State,
    thread_id: &str,
    active: Option<String>,
) -> Vec<Event> {
    let was = state.active_runs.contains_key(thread_id);
    match &active {
        Some(run) => {
            state.active_runs.insert(thread_id.to_string(), run.clone());
        }
        None => {
            state.active_runs.remove(thread_id);
        }
    }
    let now = active.is_some();
    if was != now {
        vec![Event::Working {
            thread_id: thread_id.to_string(),
            active: now,
        }]
    } else {
        Vec::new()
    }
}

/// Active run implied by one run payload: a non-terminal payload
/// activates its run; a terminal payload clears only its own run.
fn run_payload_active(state: &State, thread_id: &str, payload: &Value) -> Option<String> {
    let run_id = str_field(payload, "id").map(|id| id.trim().to_string())?;
    let status = payload.get("status").and_then(Value::as_str)?;
    if NONTERMINAL_RUN_STATUSES.contains(&status) {
        Some(run_id)
    } else if TERMINAL_RUN_STATUSES.contains(&status) {
        match state.active_runs.get(thread_id) {
            Some(current) if current == &run_id => None,
            Some(current) => Some(current.clone()),
            None => None,
        }
    } else {
        state.active_runs.get(thread_id).cloned()
    }
}

/// Last non-terminal run in a projection `runs` array, if any.
fn active_run_in_runs(runs: &[Value]) -> Option<String> {
    runs.iter().rev().find_map(|run| {
        let status = run.get("status").and_then(Value::as_str)?;
        NONTERMINAL_RUN_STATUSES
            .contains(&status)
            .then(|| str_field(run, "id").map(|id| id.trim().to_string()))
            .flatten()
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

fn str_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

/// Key under which a turn item's pending state is tracked: the
/// runtime request id for approval/user-input items, the item's own
/// id for secret/link cards (the server synthesizes their pending
/// summary from the item id, `ProjectionStore.ts`).
fn turn_pending_key(item: &Value) -> Option<String> {
    match item.get("type").and_then(Value::as_str) {
        Some("approval_request") | Some("user_input_request") => str_field(item, "requestId"),
        Some("secret_request") | Some("link_request") => str_field(item, "id"),
        _ => None,
    }
}

/// Whether one turn item currently waits on the user. Historical
/// items never count: where the item carries a `status`, only
/// `waiting`/`pending` qualify (a completed approval stays in the
/// timeline forever but is not pending). Absent status (legacy
/// payloads) leaves the per-type resolution fields to decide:
/// unanswered user input, or a `secretStatus`/`linkStatus` still
/// `pending` on a node-bound card, neither of which the runtime
/// request list ever clears.
fn turn_item_is_waiting(item: &Value) -> bool {
    if let Some(status) = item.get("status").and_then(Value::as_str) {
        if status != "waiting" && status != "pending" {
            return false;
        }
    }
    let node_bound = item.get("nodeId").is_some_and(|node| !node.is_null());
    match item.get("type").and_then(Value::as_str) {
        Some("approval_request") => true,
        Some("user_input_request") => item
            .get("questionAnswer")
            .is_none_or(|answer| answer.is_null()),
        Some("secret_request") => {
            node_bound
                && item
                    .get("secretStatus")
                    .and_then(Value::as_str)
                    .is_none_or(|status| status == "pending")
        }
        Some("link_request") => {
            node_bound
                && item
                    .get("linkStatus")
                    .and_then(Value::as_str)
                    .is_none_or(|status| status == "pending")
        }
        _ => false,
    }
}

/// Record one turn item in a pending-turn set when it currently
/// waits on the user. Returns true when the item named a pending
/// request (the caller then merges the set); a resolved item
/// returns false so its resolution can clear a tracked request.
fn record_turn_pending(set: &mut HashMap<String, String>, item: &Value) -> bool {
    if !turn_item_is_waiting(item) {
        return false;
    }
    let Some(key) = turn_pending_key(item) else {
        return false;
    };
    let kind = item.get("type").and_then(Value::as_str).unwrap_or_default();
    set.insert(key, kind.to_string());
    true
}

/// Normalize a wire model selection to `{instanceId, model, …}`.
/// Accepts the legacy `provider` spelling for the instance id.
/// Selections without a usable model or instance are unusable for
/// launching and normalize to `None`.
fn normalize_selection(value: &Value) -> Option<Value> {
    let object = value.as_object()?;
    let model = object.get("model").and_then(Value::as_str)?;
    if model.trim().is_empty() {
        return None;
    }
    let mut out = value.clone();
    let instance = ["instanceId", "provider", "providerId"]
        .iter()
        .find_map(|key| {
            object
                .get(*key)
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
        })?;
    if out.get("instanceId").and_then(Value::as_str).is_none() {
        out["instanceId"] = Value::String(instance);
    }
    Some(out)
}

fn parse_project(raw: &Value) -> Option<ParsedProject> {
    let id = str_field(raw, "id").filter(|s| !s.is_empty() && !s.starts_with('\0'))?;
    let name = str_field(raw, "title")
        .or_else(|| str_field(raw, "name"))
        .unwrap_or_else(|| id.clone());
    let default_model = raw
        .get("defaultModelSelection")
        .filter(|v| v.is_object())
        .and_then(normalize_selection);
    Some(ParsedProject {
        project: Project { id, name },
        default_model,
    })
}

/// Whether one shell row has an active run: a non-empty
/// `activeRunId`, or a live `activityRunStatus` / shell `status`
/// (preparing/queued/starting/running/waiting — `preparing`
/// included). This is the flag the chat Interrupt controls read,
/// so neither a pending user-facing request (`waiting`) nor a
/// title regeneration in flight may move it: approval waiting on
/// a live run keeps `working` set, and regenerating alone does not
/// set it. The sidebar layers those two over this flag in
/// [`Thread::sidebar_working`].
fn thread_is_working(raw: &Value) -> bool {
    if let Some(run) = raw.get("activeRunId").and_then(Value::as_str) {
        if !run.is_empty() {
            return true;
        }
    }
    if let Some(status) = raw.get("activityRunStatus").and_then(Value::as_str) {
        if LIVE_THREAD_STATUSES.contains(&status) {
            return true;
        }
    }
    raw.get("status")
        .and_then(Value::as_str)
        .is_some_and(|status| LIVE_THREAD_STATUSES.contains(&status))
}

fn parse_thread(raw: &Value) -> Option<ParsedThread> {
    // NUL-prefixed ids are spoofed linked keys, never local
    // threads: refused here so no shell path can mint one.
    let id = str_field(raw, "id")
        .or_else(|| str_field(raw, "threadId"))
        .filter(|s| !s.is_empty() && !s.starts_with('\0'))?;
    let model = raw
        .get("modelSelection")
        .filter(|v| v.is_object())
        .and_then(normalize_selection);
    let active_run = raw
        .get("activeRunId")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // Shell pending summary: absent key keeps prior pending state,
    // explicit null clears it, an object records its one request.
    let pending = raw.get("pendingRuntimeRequest").map(|summary| {
        if summary.is_object() {
            let request_id = str_field(summary, "id").unwrap_or_default();
            let kind = str_field(summary, "kind").unwrap_or_default();
            Some((request_id, kind))
        } else {
            None
        }
    });
    Some(ParsedThread {
        thread: Thread {
            project_id: str_field(raw, "projectId").unwrap_or_default(),
            title: str_field(raw, "title")
                .or_else(|| str_field(raw, "name"))
                .unwrap_or_else(|| id.clone()),
            updated_at: str_field(raw, "updatedAt").unwrap_or_default(),
            working: thread_is_working(raw),
            meta: ThreadMeta::default(),
            id,
        },
        model,
        active_run,
        meta_patch: patch_from_thread_object(raw),
        pending,
    })
}

fn upsert_project_row(projects: &mut Vec<Project>, incoming: Project) {
    if let Some(slot) = projects.iter_mut().find(|p| p.id == incoming.id) {
        *slot = incoming;
    } else {
        projects.push(incoming);
    }
}

fn upsert_thread_row(threads: &mut Vec<Thread>, incoming: Thread) {
    if let Some(slot) = threads.iter_mut().find(|t| t.id == incoming.id) {
        *slot = incoming;
    } else {
        threads.push(incoming);
    }
}

fn upsert_message(messages: &mut Vec<Message>, incoming: Message) {
    if let Some(slot) = messages.iter_mut().find(|m| m.id == incoming.id) {
        *slot = incoming;
    } else {
        messages.push(incoming);
    }
}

fn role_from_wire(role: &str) -> Option<Role> {
    match role {
        "user" => Some(Role::User),
        "assistant" => Some(Role::Assistant),
        "system" => Some(Role::System),
        _ => None,
    }
}

/// One `OrchestrationV2ConversationMessage` as a model message.
fn conversation_message(value: &Value) -> Option<Message> {
    let id = str_field(value, "id").filter(|s| !s.is_empty())?;
    let role = role_from_wire(value.get("role").and_then(Value::as_str)?)?;
    let text = value.get("text").and_then(Value::as_str)?.to_string();
    Some(Message::new(id, role, text))
}

fn is_message_turn_item(value: &Value) -> bool {
    matches!(
        value.get("type").and_then(Value::as_str),
        Some("user_message") | Some("assistant_message")
    )
}

/// The message carried by a `user_message` / `assistant_message` turn
/// item, keyed by `messageId`. A deduped body (`textOmitted`) keeps
/// the text already held for that id.
fn turn_item_message(value: &Value, held: &[Message]) -> Option<Message> {
    let role = match value.get("type").and_then(Value::as_str) {
        Some("user_message") => Role::User,
        Some("assistant_message") => Role::Assistant,
        _ => return None,
    };
    let id = str_field(value, "messageId").filter(|s| !s.is_empty())?;
    if value.get("textOmitted").and_then(Value::as_bool) == Some(true) {
        return held.iter().find(|m| m.id == id).cloned();
    }
    let text = value.get("text").and_then(Value::as_str)?.to_string();
    Some(Message::new(id, role, text))
}

/// Any turn item as a model message: message items keep their role,
/// every other known item becomes a `Role::System` activity row.
fn turn_item_any_message(
    value: &Value,
    held: &[Message],
    attempts: &AttemptIndex,
) -> Option<Message> {
    if is_message_turn_item(value) {
        turn_item_message(value, held)
    } else {
        activity_message(value, attempts)
    }
}

/// Messages of one projection in timeline order. Turn items (or
/// projected visible rows when the snapshot omits local items) drive
/// the order: message items resolve to their conversation message
/// when one exists, activity items become system rows, and any
/// conversation message no item referenced appends at the end.
fn decode_projection_messages(
    projection: &Value,
    held: &[Message],
    prefer_visible: bool,
    attempts: &AttemptIndex,
) -> Vec<Message> {
    let mut conversations: Vec<Message> = Vec::new();
    if let Some(list) = projection.get("messages").and_then(Value::as_array) {
        for raw in list {
            if let Some(msg) = conversation_message(raw) {
                upsert_message(&mut conversations, msg);
            }
        }
    }
    let turn_items: Vec<&Value> = projection
        .get("turnItems")
        .and_then(Value::as_array)
        .map(|list| list.iter().collect())
        .unwrap_or_default();
    let visible_items: Vec<&Value> = projection
        .get("visibleTurnItems")
        .and_then(Value::as_array)
        .map(|list| list.iter().filter_map(|row| row.get("item")).collect())
        .unwrap_or_default();
    let items: &[&Value] = if prefer_visible && !visible_items.is_empty() {
        &visible_items
    } else if !turn_items.is_empty() {
        &turn_items
    } else {
        &visible_items
    };
    if items.is_empty() {
        return conversations;
    }
    let by_id: HashMap<String, Message> = conversations
        .iter()
        .map(|m| (m.id.clone(), m.clone()))
        .collect();
    let mut out: Vec<Message> = Vec::new();
    for item in items {
        if is_message_turn_item(item) {
            let Some(message_id) = item.get("messageId").and_then(Value::as_str) else {
                continue;
            };
            if let Some(msg) = by_id.get(message_id) {
                upsert_message(&mut out, msg.clone());
            } else if let Some(msg) = turn_item_message(item, held) {
                upsert_message(&mut out, msg);
            }
        } else if let Some(msg) = activity_message(item, attempts) {
            upsert_message(&mut out, msg);
        }
    }
    for msg in conversations {
        if !out.iter().any(|m| m.id == msg.id) {
            out.push(msg);
        }
    }
    out
}

fn safe_history_error(status: u16) -> String {
    match status {
        401 | 403 => "session is no longer authorized".to_string(),
        404 => "thread not found".to_string(),
        429 => "history request rate limited".to_string(),
        _ => "could not load older history".to_string(),
    }
}

/// Percent-encode one URL path segment or query value (unreserved
/// characters pass through, everything else becomes `%XX`).
fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char);
            }
            _ => out.push_str(&format!("%{byte:02X}")),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn shell_snapshot() -> Value {
        json!({
            "kind": "snapshot",
            "snapshot": {
                "snapshotSequence": 3,
                "projects": [
                    {"id": "p1", "title": "KCode", "defaultModelSelection": null},
                    {"id": "p2", "title": "Replay bench",
                     "defaultModelSelection": {"instanceId": "devReplay", "model": "showcase"}}
                ],
                "threads": [
                    {"id": "t1", "projectId": "p1", "title": "Older", "updatedAt": "2026-12-10T10:00:00Z",
                     "activeRunId": null, "status": "idle",
                     "modelSelection": {"instanceId": "devReplay", "model": "multi-turn"}},
                    {"id": "t2", "projectId": "p1", "title": "Newer", "updatedAt": "2026-12-12T10:00:00Z",
                     "activeRunId": "r2", "activityRunStatus": "running", "status": "running",
                     "modelSelection": {"provider": "codex", "model": "gpt-5-codex"}}
                ]
            }
        })
    }

    fn thread_snapshot(messages: Value, turn_items: Value, runs: Value) -> Value {
        json!({
            "kind": "snapshot",
            "snapshotSequence": 9,
            "hasMoreHistory": false,
            "historyCursor": null,
            "projection": {
                "thread": {"id": "t1", "title": "Older",
                           "modelSelection": {"instanceId": "devReplay", "model": "showcase"}},
                "runs": runs,
                "messages": messages,
                "turnItems": turn_items
            }
        })
    }

    #[test]
    fn shell_snapshot_emits_full_shell_and_working_transition() {
        let mut state = State::default();
        let events = state.shell(&shell_snapshot());
        assert_eq!(events.len(), 2, "{events:?}");
        match &events[0] {
            Event::Shell { projects, threads } => {
                assert_eq!(projects.len(), 2);
                assert_eq!(projects[0].name, "KCode");
                assert_eq!(threads.len(), 2);
                assert_eq!(threads[1].id, "t2");
                assert!(threads[1].working);
                assert!(!threads[0].working);
                assert_eq!(threads[1].updated_at, "2026-12-12T10:00:00Z");
            }
            other => panic!("expected Shell first, got {other:?}"),
        }
        assert!(matches!(
            &events[1],
            Event::Working { thread_id, active } if thread_id == "t2" && *active
        ));
        // Re-delivered snapshot with identical rows: Shell again, no
        // duplicate Working transitions.
        let events = state.shell(&shell_snapshot());
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(matches!(events[0], Event::Shell { .. }));
    }

    #[test]
    fn enrichment_snapshot_upserts_projects_without_wiping_shell() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());
        state.select("t1");
        let snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([]),
            json!([]),
        );
        let _ = state.thread("t1", &snap);
        assert_eq!(state.selected_messages.len(), 1);

        // The server sends this project-only enrichment snapshot right
        // after the authoritative one: top-level
        // `resolvedRepositoryIdentityRoots`, the enriched projects,
        // and empty thread lists. It must not wipe anything.
        let enrichment = json!({
            "kind": "snapshot",
            "resolvedRepositoryIdentityRoots": ["/repo/p1"],
            "snapshot": {
                "snapshotSequence": 3,
                "projects": [
                    {"id": "p1", "title": "KCode Enriched",
                     "defaultModelSelection": {"instanceId": "devReplay", "model": "enriched-default"}}
                ],
                "threads": [],
                "archivedThreads": []
            }
        });
        let events = state.shell(&enrichment);
        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0] {
            Event::Shell { projects, threads } => {
                assert_eq!(projects.len(), 2, "other project preserved");
                assert_eq!(projects[0].id, "p1");
                assert_eq!(projects[0].name, "KCode Enriched");
                assert_eq!(projects[1].id, "p2");
                assert_eq!(projects[1].name, "Replay bench");
                assert_eq!(threads.len(), 2, "threads preserved");
                assert_eq!(threads[0].id, "t1");
                assert!(!threads[0].working);
                assert_eq!(threads[1].id, "t2");
                assert!(threads[1].working, "working status preserved");
            }
            other => panic!("expected Shell, got {other:?}"),
        }
        // Enriched project's new default is upserted; the other
        // project's default and both thread models survive.
        assert_eq!(
            state.model_for_project("p1"),
            Some(json!({"instanceId": "devReplay", "model": "enriched-default"}))
        );
        assert_eq!(
            state.model_for_project("p2"),
            Some(json!({"instanceId": "devReplay", "model": "showcase"}))
        );
        assert_eq!(
            state.model_for_thread("t2"),
            Some(json!({"provider": "codex", "model": "gpt-5-codex", "instanceId": "codex"}))
        );
        assert_eq!(state.active_run("t2").as_deref(), Some("r2"));
        // Selected history is untouched (t1's model came from its
        // thread snapshot above and is likewise preserved).
        assert_eq!(state.selected_id.as_deref(), Some("t1"));
        assert_eq!(state.selected_messages.len(), 1);
        assert_eq!(state.selected_messages[0].text, "hi");
        assert_eq!(
            state.model_for_thread("t1"),
            Some(json!({"instanceId": "devReplay", "model": "showcase"}))
        );

        // Re-delivered identical enrichment: no visible change, no
        // events, and still nothing wiped.
        let events = state.shell(&enrichment);
        assert!(events.is_empty(), "{events:?}");
        assert_eq!(state.threads.len(), 2);

        // A truly empty authoritative snapshot (no enrichment marker)
        // still replaces wholesale.
        let empty = json!({
            "kind": "snapshot",
            "snapshot": {
                "snapshotSequence": 4,
                "projects": [],
                "threads": [],
                "archivedThreads": []
            }
        });
        let events = state.shell(&empty);
        assert!(
            matches!(
                &events[0],
                Event::Shell { projects, threads } if projects.is_empty() && threads.is_empty()
            ),
            "{events:?}"
        );
        assert!(
            events.iter().any(|e| matches!(
                e, Event::Working { thread_id, active } if thread_id == "t2" && !active
            )),
            "{events:?}"
        );
        assert_eq!(state.model_for_thread("t2"), None);
        assert_eq!(state.active_run("t2"), None);
        assert_eq!(state.model_for_project("p1"), None);
    }

    #[test]
    fn shell_incrementals_upsert_without_losing_rows() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());

        let renamed = json!({
            "kind": "project.updated", "sequence": 4,
            "project": {"id": "p1", "title": "KCode Renamed", "defaultModelSelection": null}
        });
        let events = state.shell(&renamed);
        assert_eq!(events.len(), 1);
        match &events[0] {
            Event::Shell { projects, threads } => {
                assert_eq!(projects[0].name, "KCode Renamed");
                assert_eq!(threads.len(), 2, "threads survive a project-only row");
            }
            other => panic!("{other:?}"),
        }

        let settled = json!({
            "kind": "thread.updated", "sequence": 5, "location": "active",
            "thread": {"id": "t2", "projectId": "p1", "title": "Newer",
                       "updatedAt": "2026-12-12T11:00:00Z", "activeRunId": null, "status": "idle",
                       "modelSelection": {"instanceId": "codex", "model": "gpt-5-codex"}}
        });
        let events = state.shell(&settled);
        assert!(
            events.iter().any(|e| matches!(
                e, Event::Working { thread_id, active } if thread_id == "t2" && !active
            )),
            "{events:?}"
        );
        assert!(events.iter().any(|e| matches!(e, Event::Shell { .. })));
        assert_eq!(state.active_run("t2"), None);

        let removed = json!({"kind": "thread.removed", "sequence": 6, "location": "active", "threadId": "t2"});
        let events = state.shell(&removed);
        assert_eq!(events.len(), 1, "{events:?}");
        match &events[0] {
            Event::Shell { threads, .. } => assert_eq!(threads.len(), 1),
            other => panic!("{other:?}"),
        }
        assert_eq!(state.model_for_thread("t2"), None);
    }

    #[test]
    fn model_lookup_prefers_project_default_then_newest_thread() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());
        // p2 names a project default outright.
        assert_eq!(
            state.model_for_project("p2"),
            Some(json!({"instanceId": "devReplay", "model": "showcase"}))
        );
        // p1 has no default: the newest thread (t2) wins, and its
        // legacy `provider` spelling normalizes to `instanceId`.
        assert_eq!(
            state.model_for_project("p1"),
            Some(json!({"provider": "codex", "model": "gpt-5-codex", "instanceId": "codex"}))
        );
        assert_eq!(
            state.model_for_thread("t1"),
            Some(json!({"instanceId": "devReplay", "model": "multi-turn"}))
        );
        assert_eq!(state.model_for_project("unknown"), None);
        assert_eq!(state.model_for_thread("unknown"), None);
    }

    #[test]
    fn thread_snapshot_interleaves_activity_rows_without_duplicates() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());
        state.select("t1");
        let value = thread_snapshot(
            json!([
                {"id": "m1", "role": "user", "text": "hi there"},
                {"id": "m2", "role": "assistant", "text": "answer"}
            ]),
            json!([
                {"id": "ti1", "type": "user_message", "messageId": "m1", "text": "hi there"},
                {"id": "ti2", "type": "command_execution", "status": "completed",
                 "input": "cargo test", "output": "41 passed", "exitCode": 0},
                {"id": "ti3", "type": "assistant_message", "messageId": "m2", "text": "answer"}
            ]),
            json!([{"id": "r1", "threadId": "t1", "status": "completed"}]),
        );
        let events = state.thread("t1", &value);
        assert_eq!(events.len(), 2, "History plus merged Metadata: {events:?}");
        assert!(matches!(
            &events[1],
            Event::Metadata { thread_id, meta }
                if thread_id == "t1" && meta.model.as_deref() == Some("showcase")
        ));
        match &events[0] {
            Event::History {
                thread_id,
                messages,
                has_more,
            } => {
                assert_eq!(thread_id, "t1");
                assert!(!has_more);
                let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
                assert_eq!(ids, ["m1", "ti2", "m2"], "turn-item order, no duplicates");
                assert_eq!(messages[0], Message::new("m1", Role::User, "hi there"));
                assert_eq!(messages[2], Message::new("m2", Role::Assistant, "answer"));
                let activity = &messages[1];
                assert_eq!(activity.role, Role::System);
                let mut lines = activity.text.lines();
                assert_eq!(lines.next(), Some("Ran cargo test"));
                let rest = lines.collect::<Vec<_>>().join("\n");
                assert!(rest.contains("cargo test"));
                assert!(rest.contains("41 passed"));
                assert!(rest.contains("Exit code: 0"));
            }
            other => panic!("expected History, got {other:?}"),
        }
        assert_eq!(state.active_run("t1"), None);
        assert_eq!(
            state.model_for_thread("t1"),
            Some(json!({"instanceId": "devReplay", "model": "showcase"}))
        );
    }

    #[test]
    fn bounded_snapshot_merges_window_and_keeps_cursor() {
        let mut state = State::default();
        state.select("t1");
        let first = thread_snapshot(
            json!([
                {"id": "m1", "role": "user", "text": "one"},
                {"id": "m2", "role": "assistant", "text": "two"}
            ]),
            json!([]),
            json!([]),
        );
        let _ = state.thread("t1", &first);
        assert!(!state.has_more);

        let mut bounded = thread_snapshot(
            json!([
                {"id": "m2", "role": "assistant", "text": "two updated"},
                {"id": "m3", "role": "user", "text": "three"}
            ]),
            json!([]),
            json!([{"id": "r9", "threadId": "t1", "status": "running"}]),
        );
        bounded["hasMoreHistory"] = json!(true);
        bounded["historyCursor"] = json!("cursor-1");
        let events = state.thread("t1", &bounded);
        match &events[0] {
            Event::History {
                messages, has_more, ..
            } => {
                assert!(has_more);
                let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
                assert_eq!(
                    ids,
                    ["m1", "m2", "m3"],
                    "older held message survives the window"
                );
                assert_eq!(messages[1].text, "two updated");
            }
            other => panic!("{other:?}"),
        }
        assert!(
            events.iter().any(|e| matches!(
                e, Event::Working { thread_id, active } if thread_id == "t1" && *active
            )),
            "{events:?}"
        );
        assert_eq!(state.history_cursor.as_deref(), Some("cursor-1"));
        assert_eq!(state.active_run("t1").as_deref(), Some("r9"));
    }

    #[test]
    fn incremental_events_upsert_single_rows() {
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([]),
            json!([]),
        );
        let _ = state.thread("t1", &snap);

        let msg_event = json!({
            "kind": "event", "sequence": 10,
            "event": {"type": "message.updated", "threadId": "t1",
                "payload": {"id": "m2", "threadId": "t1", "role": "assistant", "text": "working"}}
        });
        let events = state.thread("t1", &msg_event);
        assert_eq!(events.len(), 1, "one Update, no full History per token");
        assert!(matches!(&events[0], Event::Update { message, .. } if message.id == "m2"));

        for text in ["working on it", "working on it now"] {
            let turn_event = json!({
                "kind": "event", "sequence": 11,
                "event": {"type": "turn-item.updated", "threadId": "t1",
                    "payload": {"id": "ti9", "type": "assistant_message",
                                "messageId": "m2", "text": text}}
            });
            let events = state.thread("t1", &turn_event);
            assert_eq!(events.len(), 1);
            assert!(matches!(&events[0], Event::Update { message, .. } if message.text == text));
        }
        assert_eq!(
            state.selected_messages.len(),
            2,
            "streamed updates collapse to one row"
        );
        assert_eq!(state.selected_messages[1].text, "working on it now");

        let tool_event = json!({
            "kind": "event", "sequence": 12,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti10", "type": "dynamic_tool", "status": "running",
                            "toolName": "read_file",
                            "input": {"path": "src/main.rs"}}}
        });
        let events = state.thread("t1", &tool_event);
        match &events[0] {
            Event::Update { message, .. } => {
                assert_eq!(message.role, Role::System);
                let mut lines = message.text.lines();
                assert_eq!(lines.next(), Some("Read src/main.rs (running)"));
                assert!(lines.any(|l| l.contains("src/main.rs")), "{}", message.text);
            }
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn run_events_transition_working_once() {
        let mut state = State::default();
        state.select("t1");
        let run_event = |status: &str| {
            json!({
                "kind": "event", "sequence": 20,
                "event": {"type": "run.updated", "threadId": "t1",
                    "payload": {"id": "r5", "threadId": "t1", "status": status,
                                "modelSelection": {"instanceId": "devReplay", "model": "bench-stream"}}}
            })
        };
        let events = state.thread("t1", &run_event("running"));
        assert!(
            matches!(
                &events[..],
                [Event::Working { active: true, .. }, Event::Metadata { .. }]
            ),
            "Working plus the selection merged from the run payload: {events:?}"
        );
        assert_eq!(state.active_run("t1").as_deref(), Some("r5"));
        assert_eq!(
            state.model_for_thread("t1"),
            Some(json!({"instanceId": "devReplay", "model": "bench-stream"}))
        );
        assert!(state.thread("t1", &run_event("running")).is_empty());
        let events = state.thread("t1", &run_event("completed"));
        assert!(
            matches!(&events[..], [Event::Working { active: false, .. }]),
            "{events:?}"
        );
        assert_eq!(state.active_run("t1"), None);
        // A terminal event for a superseded run must not clear a live one.
        let _ = state.thread("t1", &run_event("running"));
        let other_done = json!({
            "kind": "event", "sequence": 21,
            "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r-old", "threadId": "t1", "status": "failed"}}
        });
        assert!(state.thread("t1", &other_done).is_empty());
        assert_eq!(state.active_run("t1").as_deref(), Some("r5"));
        assert!(
            !state.meta_for("t1").failed,
            "superseded run's failure must not mark the live thread failed"
        );
    }

    #[test]
    fn select_clears_only_for_a_new_thread() {
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([]),
            json!([]),
        );
        let _ = state.thread("t1", &snap);
        assert_eq!(state.selected_messages.len(), 1);
        state.select("t1");
        assert_eq!(
            state.selected_messages.len(),
            1,
            "same-thread reselect keeps the cache"
        );
        state.select("t2");
        assert!(state.selected_messages.is_empty());
        assert_eq!(state.history_cursor, None);
        assert!(!state.has_more);
        // Values for the previous thread no longer touch the new cache.
        let events = state.thread("t1", &snap);
        assert!(events.is_empty(), "{events:?}");
        assert!(state.selected_messages.is_empty());
    }

    #[test]
    fn older_page_prepends_and_advances_cursor() {
        let mut state = State::default();
        state.select("t1");
        let mut snap = thread_snapshot(
            json!([
                {"id": "m3", "role": "user", "text": "three"},
                {"id": "m4", "role": "assistant", "text": "four"}
            ]),
            json!([]),
            json!([]),
        );
        snap["hasMoreHistory"] = json!(true);
        snap["historyCursor"] = json!("cursor-older");
        let _ = state.thread("t1", &snap);
        assert_eq!(state.history_cursor.as_deref(), Some("cursor-older"));

        let page = json!({
            "snapshotSequence": 9,
            "items": [
                {"position": 0, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti1",
                 "item": {"id": "ti1", "type": "user_message", "messageId": "m1", "text": "one"}},
                {"position": 1, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti2",
                 "item": {"id": "ti2", "type": "command_execution", "status": "completed",
                          "input": "ls", "output": "done"}},
                {"position": 2, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti3",
                 "item": {"id": "ti3", "type": "assistant_message", "messageId": "m2", "text": "two"}}
            ],
            "nextCursor": null,
            "hasMoreHistory": false
        });
        let event = state.apply_history_page("t1", &page);
        match event {
            Event::History {
                thread_id,
                messages,
                has_more,
            } => {
                assert_eq!(thread_id, "t1");
                assert!(!has_more);
                let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
                assert_eq!(ids, ["m1", "ti2", "m2", "m3", "m4"]);
                assert_eq!(messages[1].role, Role::System);
            }
            other => panic!("{other:?}"),
        }
        assert_eq!(state.history_cursor, None);
        assert!(!state.has_more);
    }

    fn meta_of(events: &[Event]) -> Option<ThreadMeta> {
        events.iter().find_map(|event| match event {
            Event::Metadata { meta, .. } => Some(meta.clone()),
            _ => None,
        })
    }

    #[test]
    fn shell_row_fills_meta_and_patch_preserves_unnamed_fields() {
        let mut state = State::default();
        let full = json!({
            "kind": "snapshot",
            "snapshot": {
                "projects": [{"id": "p1", "title": "KCode", "defaultModelSelection": null}],
                "threads": [{
                    "id": "thread:with:colons", "projectId": "p1", "title": "T",
                    "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": "r1",
                    "activityRunStatus": "waiting", "status": "waiting",
                    "providerInstanceId": "codex_personal",
                    "modelSelection": {"instanceId": "codex_personal", "model": "gpt-5-codex",
                                       "options": [{"id": "reasoningEffort", "value": "high"}]},
                    "runtimeMode": "full-access", "interactionMode": "plan",
                    "branch": "feat/x", "worktreePath": "/repo/wt",
                    "createdAt": "2026-12-01T09:00:00Z",
                    "lineage": {"parentThreadId": "parent-1",
                                "relationshipToParent": "subagent", "rootThreadId": "parent-1"},
                    "settledOverride": null, "settledAt": null,
                    "pendingRuntimeRequest": {"id": "req1", "kind": "command",
                                              "createdAt": "2026-12-12T10:00:00Z"}
                }]
            }
        });
        let events = state.shell(&full);
        let row = state
            .threads
            .iter()
            .find(|t| t.id == "thread:with:colons")
            .expect("row kept with colon id intact");
        // Approval waiting suppresses only the sidebar reading: the
        // run is still active, so `working` (the chat Interrupt
        // flag) stays set while `sidebar_working` reads false.
        assert!(row.working, "live run stays working while approval waits");
        assert!(!row.sidebar_working());
        assert_eq!(row.meta.parent_id.as_deref(), Some("parent-1"));
        assert_eq!(row.meta.created_at.as_deref(), Some("2026-12-01T09:00:00Z"));
        assert!(!row.meta.failed);
        assert_eq!(row.meta.provider.as_deref(), Some("codex_personal"));
        assert_eq!(row.meta.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(row.meta.effort.as_deref(), Some("high"));
        assert_eq!(row.meta.runtime_mode.as_deref(), Some("full-access"));
        assert_eq!(row.meta.interaction_mode.as_deref(), Some("plan"));
        assert_eq!(row.meta.branch.as_deref(), Some("feat/x"));
        assert_eq!(row.meta.worktree.as_deref(), Some("/repo/wt"));
        assert!(row.meta.waiting, "pending command request waits");
        assert!(!row.meta.settled);
        assert!(meta_of(&events).is_none(), "no selection, no Metadata");

        // Partial patch naming only the title: every meta field and
        // the pending state survive, and the row is unchanged.
        let patch = json!({
            "kind": "thread.updated", "sequence": 4, "location": "active",
            "thread": {"id": "thread:with:colons", "projectId": "p1", "title": "T",
                       "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": "r1",
                       "activityRunStatus": "waiting", "status": "waiting"}
        });
        let events = state.shell(&patch);
        assert!(
            events.is_empty(),
            "identical partial row emits nothing: {events:?}"
        );
        let row = &state.threads[0];
        assert_eq!(row.meta.model.as_deref(), Some("gpt-5-codex"));
        assert!(row.meta.waiting);

        // Explicit null pending summary clears waiting; settle sticks.
        let settled = json!({
            "kind": "thread.updated", "sequence": 5, "location": "active",
            "thread": {"id": "thread:with:colons", "projectId": "p1", "title": "T",
                       "updatedAt": "2026-12-12T11:00:00Z", "activeRunId": null,
                       "status": "idle", "pendingRuntimeRequest": null,
                       "settledOverride": "settled",
                       "settledAt": "2026-12-12T11:00:00Z"}
        });
        let _ = state.shell(&settled);
        let row = &state.threads[0];
        assert!(!row.meta.waiting, "null pending summary resolves waiting");
        assert!(row.meta.settled);
        assert_eq!(
            row.meta.branch.as_deref(),
            Some("feat/x"),
            "unnamed fields preserved"
        );
    }

    #[test]
    fn shell_activity_stamps_reach_rows_and_survive_run_and_projection_patches() {
        let mut state = State::default();
        let snapshot = json!({
            "kind": "snapshot",
            "snapshot": {
                "projects": [{"id": "p1", "title": "KCode", "defaultModelSelection": null}],
                "threads": [
                    {
                        "id": "t1", "projectId": "p1", "title": "T1",
                        "updatedAt": "2026-12-10T10:00:00Z", "activeRunId": null,
                        "status": "idle",
                        "latestUserMessageAt": "2026-12-09T10:00:00Z",
                        "latestRunId": "r1",
                        "latestRunRequestedAt": "2026-12-11T09:00:00Z",
                        "latestRunStartedAt": "2026-12-11T10:00:00Z",
                        "latestRunCompletedAt": "2026-12-11T11:00:00Z"
                    },
                    {
                        "id": "t2", "projectId": "p1", "title": "T2",
                        "updatedAt": "2026-12-13T10:00:00Z", "activeRunId": null,
                        "status": "idle", "latestRunId": null,
                        "latestUserMessageAt": null
                    }
                ]
            }
        });
        let _ = state.shell(&snapshot);
        let ms = |stamp: &str| {
            stamp
                .parse::<jiff::Timestamp>()
                .expect("iso parses")
                .as_millisecond()
        };
        let row = state.threads.iter().find(|t| t.id == "t1").expect("t1 row");
        assert_eq!(
            row.meta
                .activity
                .as_deref()
                .and_then(|a| a.latest_user_message_at),
            Some(ms("2026-12-09T10:00:00Z"))
        );
        assert_eq!(
            row.meta
                .activity
                .as_deref()
                .and_then(|a| a.latest_run_completed_at),
            Some(ms("2026-12-11T11:00:00Z"))
        );
        // The raw stamp stays untouched for non-sidebar readers; the
        // sidebar activity reads the newest shell stamp instead.
        assert_eq!(row.updated_at, "2026-12-10T10:00:00Z");
        let completed_ms = ms("2026-12-11T11:00:00Z");
        assert_eq!(row.sidebar_activity_ms(), Some(completed_ms));

        // A partial shell row naming no activity keys preserves them.
        let partial = json!({
            "kind": "thread.updated", "sequence": 4, "location": "active",
            "thread": {"id": "t1", "projectId": "p1", "title": "T1 renamed",
                       "updatedAt": "2026-12-10T10:00:00Z", "activeRunId": null,
                       "status": "idle"}
        });
        let _ = state.shell(&partial);
        let row = state.threads.iter().find(|t| t.id == "t1").expect("t1 row");
        assert_eq!(row.sidebar_activity_ms(), Some(completed_ms));

        // The selected thread's projection snapshot (app-thread shape
        // plus a runs list) and a later run event carrying its own
        // far-future times must not overwrite or clear the stamps a
        // stale run/selection payload would otherwise move.
        state.select("t1");
        let snap = thread_snapshot(
            json!([]),
            json!([]),
            json!([{"id": "r1", "threadId": "t1", "status": "completed",
                    "requestedAt": "2027-01-01T00:00:00Z",
                    "startedAt": "2027-01-01T00:01:00Z",
                    "completedAt": "2027-01-01T00:02:00Z"}]),
        );
        let events = state.thread("t1", &snap);
        let meta = meta_of(&events).expect("merged metadata emitted");
        assert_eq!(
            meta.activity
                .as_deref()
                .and_then(|a| a.latest_run_completed_at),
            Some(completed_ms),
            "projection runs do not rewrite shell activity stamps"
        );
        let run_event = json!({
            "kind": "event", "sequence": 20,
            "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r2", "threadId": "t1", "status": "running",
                            "requestedAt": "2027-02-01T00:00:00Z",
                            "startedAt": "2027-02-01T00:01:00Z"}}
        });
        let _ = state.thread("t1", &run_event);
        let meta = state.meta_for("t1");
        assert_eq!(
            meta.activity
                .as_deref()
                .and_then(|a| a.latest_run_started_at),
            Some(ms("2026-12-11T10:00:00Z")),
            "a run payload's own times never become shell activity"
        );
        assert_eq!(
            meta.activity
                .as_deref()
                .and_then(|a| a.latest_run_requested_at),
            Some(ms("2026-12-11T09:00:00Z"))
        );
    }

    #[test]
    fn shell_working_is_active_run_only_sidebar_layers_the_rest() {
        let mut state = State::default();
        let row = |state: &State, id: &str| {
            state
                .threads
                .iter()
                .find(|t| t.id == id)
                .unwrap_or_else(|| panic!("row {id}"))
                .clone()
        };
        let snap = |threads: Value| {
            json!({
                "kind": "snapshot",
                "snapshot": {
                    "projects": [{"id": "p1", "title": "KCode", "defaultModelSelection": null}],
                    "threads": threads
                }
            })
        };
        // `working` is the active-run flag only: preparing counts,
        // approval waiting on a live run does not clear it, and a
        // title regeneration alone does not set it. The sidebar
        // reading layers regenerating and waiting over it, and an
        // `auth_refresh` pending request (never `waiting`) blocks
        // nothing at either layer.
        let _ = state.shell(&snap(json!([
            {"id": "prep", "projectId": "p1", "title": "Prep", "updatedAt": "2026-12-12T10:00:00Z",
             "activeRunId": "r1", "activityRunStatus": "preparing", "status": "preparing"},
            {"id": "regen", "projectId": "p1", "title": "Regen", "updatedAt": "2026-12-12T10:00:00Z",
             "activeRunId": null, "status": "idle",
             "titleRegeneration": {"requestId": "q1", "startedAt": "2026-12-12T10:00:00Z"}},
            {"id": "wait", "projectId": "p1", "title": "Wait", "updatedAt": "2026-12-12T10:00:00Z",
             "activeRunId": "r3", "activityRunStatus": "waiting", "status": "waiting",
             "pendingRuntimeRequest": {"id": "req-wait", "kind": "command",
                                       "createdAt": "2026-12-12T10:00:00Z"}},
            {"id": "failed", "projectId": "p1", "title": "Failed", "updatedAt": "2026-12-12T10:00:00Z",
             "activeRunId": null, "status": "failed", "lastError": "boom"},
            {"id": "auth", "projectId": "p1", "title": "Auth", "updatedAt": "2026-12-12T10:00:00Z",
             "activeRunId": "r4", "activityRunStatus": "running", "status": "running",
             "pendingRuntimeRequest": {"id": "req-auth", "kind": "auth_refresh",
                                       "createdAt": "2026-12-12T10:00:00Z"}}
        ])));
        let prep = row(&state, "prep");
        assert!(
            prep.working && prep.sidebar_working(),
            "preparing is working"
        );
        let regen = row(&state, "regen");
        assert!(!regen.working, "regenerating alone is not an active run");
        assert!(regen.meta.regenerating && regen.sidebar_working());
        let wait = row(&state, "wait");
        assert!(wait.working, "approval waiting keeps the live run working");
        assert!(wait.meta.waiting && !wait.sidebar_working());
        let failed = row(&state, "failed");
        assert!(
            !failed.working && failed.meta.failed && !failed.sidebar_working(),
            "failed run is failed, not working"
        );
        let auth = row(&state, "auth");
        assert!(
            auth.working && auth.sidebar_working(),
            "auth_refresh blocks nothing"
        );
        assert!(!auth.meta.waiting);

        // Regeneration completion arrives as an explicit null and
        // clears the flag — no stale sidebar shimmer.
        let regen_done = json!({
            "kind": "thread.updated", "sequence": 5, "location": "active",
            "thread": {"id": "regen", "projectId": "p1", "title": "Regen",
                       "updatedAt": "2026-12-12T11:00:00Z", "activeRunId": null,
                       "status": "idle", "titleRegeneration": null,
                       "pendingRuntimeRequest": null}
        });
        let _ = state.shell(&regen_done);
        let regen = row(&state, "regen");
        assert!(!regen.meta.regenerating && !regen.sidebar_working());

        // Settled semantics stay override-only alongside failure.
        let settled_failed = json!({
            "kind": "thread.updated", "sequence": 6, "location": "active",
            "thread": {"id": "failed", "projectId": "p1", "title": "Failed",
                       "updatedAt": "2026-12-12T11:00:00Z", "activeRunId": null,
                       "status": "failed", "settledOverride": "settled",
                       "settledAt": "2026-12-12T11:00:00Z"}
        });
        let _ = state.shell(&settled_failed);
        let failed = row(&state, "failed");
        assert!(failed.meta.failed && failed.meta.settled);
    }

    #[test]
    fn catalog_drivers_refresh_shell_rows_and_future_patches() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());
        let events = state.apply_drivers(HashMap::from([(
            "devReplay".to_string(),
            "acpRegistry".to_string(),
        )]));
        assert!(
            events.iter().any(|e| matches!(e, Event::Shell { .. })),
            "driver landing on rows emits Shell: {events:?}"
        );
        let t1 = state.threads.iter().find(|t| t.id == "t1").expect("t1");
        assert_eq!(t1.meta.provider.as_deref(), Some("devReplay"));
        assert_eq!(t1.meta.driver.as_deref(), Some("acpRegistry"));
        // A later patch naming the same instance keeps the driver;
        // switching to an unmapped instance clears it.
        let same = json!({
            "kind": "thread.updated", "sequence": 4, "location": "active",
            "thread": {"id": "t1", "projectId": "p1", "title": "Older",
                       "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": null,
                       "status": "idle",
                       "providerInstanceId": "devReplay",
                       "modelSelection": {"instanceId": "devReplay", "model": "multi-turn"}}
        });
        let _ = state.shell(&same);
        assert_eq!(
            state.threads[0].meta.driver.as_deref(),
            Some("acpRegistry"),
            "known instance keeps its catalog driver"
        );
        let switched = json!({
            "kind": "thread.updated", "sequence": 5, "location": "active",
            "thread": {"id": "t1", "projectId": "p1", "title": "Older",
                       "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": null,
                       "status": "idle",
                       "providerInstanceId": "unmapped-instance",
                       "modelSelection": {"instanceId": "unmapped-instance", "model": "m"}}
        });
        let _ = state.shell(&switched);
        assert_eq!(
            state.threads[0].meta.driver, None,
            "unmapped instance clears driver"
        );
    }

    #[test]
    fn snapshot_sessions_and_latest_run_fill_driver_and_failed() {
        let mut state = State::default();
        state.select("t1");
        let mut snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([]),
            json!([
                {"id": "r1", "threadId": "t1", "status": "completed"},
                {"id": "r2", "threadId": "t1", "status": "failed"}
            ]),
        );
        snap["projection"]["providerSessions"] = json!([
            {"id": "s1", "driver": "codex", "providerInstanceId": "codex_personal",
             "status": "error", "lastError": "boom"}
        ]);
        snap["projection"]["thread"] = json!({
            "id": "t1", "title": "Older", "createdAt": "2026-12-01T09:00:00Z",
            "providerInstanceId": "codex_personal",
            "modelSelection": {"instanceId": "codex_personal", "model": "gpt-5-codex"}
        });
        let events = state.thread("t1", &snap);
        let meta = meta_of(&events).expect("snapshot emits Metadata");
        assert_eq!(meta.driver.as_deref(), Some("codex"));
        assert!(meta.failed, "latest run failed");
        assert_eq!(meta.created_at.as_deref(), Some("2026-12-01T09:00:00Z"));
    }

    #[test]
    fn selected_snapshot_and_updates_emit_fully_merged_metadata() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());
        state.select("t1");
        // Shell learned t1's selection; the projection patch names a
        // new effort and a pending user input but no branch/mode.
        let mut snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([{"id": "ti1", "type": "user_input_request", "requestId": "q1",
                    "questions": [{"id": "q", "question": "which?"}]}]),
            json!([]),
        );
        snap["projection"]["thread"] = json!({
            "id": "t1", "title": "Older",
            "providerInstanceId": "codex",
            "modelSelection": {"instanceId": "codex", "model": "gpt-5-codex",
                               "options": [{"id": "reasoningEffort", "value": "low"}]},
            "runtimeMode": "auto", "branch": null, "worktreePath": "/repo/wt1",
            "settledOverride": "active", "settledAt": null
        });
        snap["projection"]["runtimeRequests"] = json!([
            {"id": "q1", "kind": "user_input", "status": "pending",
             "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": null}
        ]);
        let events = state.thread("t1", &snap);
        let meta = meta_of(&events).expect("selected snapshot emits Metadata");
        assert_eq!(meta.provider.as_deref(), Some("codex"));
        assert_eq!(meta.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(meta.effort.as_deref(), Some("low"));
        assert_eq!(meta.runtime_mode.as_deref(), Some("auto"));
        assert_eq!(meta.worktree.as_deref(), Some("/repo/wt1"));
        assert_eq!(meta.branch, None);
        assert!(meta.waiting, "pending user_input waits");
        assert!(!meta.settled);

        // Resolution via runtime-request.updated clears waiting only.
        let resolved = json!({
            "kind": "event", "sequence": 30,
            "event": {"type": "runtime-request.updated", "threadId": "t1",
                "payload": {"id": "q1", "kind": "user_input", "status": "resolved",
                            "createdAt": "2026-12-12T10:00:00Z",
                            "resolvedAt": "2026-12-12T10:05:00Z"}}
        });
        let events = state.thread("t1", &resolved);
        let meta = meta_of(&events).expect("resolution emits Metadata");
        assert!(!meta.waiting);
        assert_eq!(
            meta.model.as_deref(),
            Some("gpt-5-codex"),
            "merge preserved"
        );

        // thread.settled flips only settlement.
        let settled_event = json!({
            "kind": "event", "sequence": 31,
            "event": {"type": "thread.settled", "threadId": "t1",
                "payload": {"id": "t1", "settledOverride": "settled",
                            "settledAt": "2026-12-12T12:00:00Z"}}
        });
        let events = state.thread("t1", &settled_event);
        let meta = meta_of(&events).expect("settle emits Metadata");
        assert!(meta.settled);
        assert_eq!(
            meta.provider.as_deref(),
            Some("codex"),
            "patch preserved provider"
        );

        // The same resolution for a non-selected thread emits nothing.
        let events = state.thread("t2", &resolved);
        assert!(events.is_empty(), "{events:?}");
    }

    #[test]
    fn missing_projection_is_a_scoped_thread_error() {
        let mut state = State::default();
        state.select("thread:with:colons");
        let bare = json!({"kind": "snapshot", "snapshotSequence": 1});
        let events = state.thread("thread:with:colons", &bare);
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(matches!(
            &events[0],
            Event::ThreadError { thread_id, reason }
                if thread_id == "thread:with:colons"
                    && reason == "thread data format is not supported by this app"
        ));
        // Stale thread values stay silent.
        let events = state.thread("other-thread", &bare);
        assert!(events.is_empty(), "{events:?}");
        // A snapshot whose projection belongs to another thread is
        // stale scope, not an error and not a history leak.
        let foreign = thread_snapshot(json!([]), json!([]), json!([]));
        let events = state.thread("thread:with:colons", &foreign);
        assert!(events.is_empty(), "{events:?}");
        assert!(state.selected_messages.is_empty());
    }

    #[test]
    fn approval_turn_item_waits_until_runtime_resolution() {
        let mut state = State::default();
        state.select("t1");
        let approval = json!({
            "kind": "event", "sequence": 40,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti-a", "type": "approval_request",
                            "requestId": "a1", "requestKind": "command",
                            "prompt": "run it?"}}
        });
        let events = state.thread("t1", &approval);
        let meta = meta_of(&events).expect("approval emits Metadata");
        assert!(meta.waiting);
        let resolved = json!({
            "kind": "event", "sequence": 41,
            "event": {"type": "runtime-request.updated", "threadId": "t1",
                "payload": {"id": "a1", "kind": "command", "status": "resolved",
                            "createdAt": "2026-12-12T10:00:00Z",
                            "resolvedAt": "2026-12-12T10:01:00Z"}}
        });
        let events = state.thread("t1", &resolved);
        let meta = meta_of(&events).expect("resolution emits Metadata");
        assert!(!meta.waiting, "resolved approval no longer waits");
    }

    #[test]
    fn resolved_snapshot_never_waits_on_historical_approval() {
        let mut state = State::default();
        state.select("t1");
        // The approval item is still in the timeline but completed,
        // and its runtime request is resolved: definitively not
        // waiting, even though the item carries no other signal.
        let mut snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([{"id": "ti-a", "type": "approval_request", "status": "completed",
                    "requestId": "a1", "requestKind": "command", "prompt": "run it?"}]),
            json!([]),
        );
        snap["projection"]["runtimeRequests"] = json!([
            {"id": "a1", "kind": "command", "status": "resolved",
             "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": "2026-12-12T10:01:00Z"}
        ]);
        let events = state.thread("t1", &snap);
        let meta = meta_of(&events).expect("snapshot emits Metadata");
        assert!(!meta.waiting, "historical approval must not wait forever");

        // Status-less historical item + definitive resolved runtime
        // list: the runtime ids win over the turn fallback.
        let mut snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([{"id": "ti-a", "type": "approval_request",
                    "requestId": "a1", "requestKind": "command"}]),
            json!([]),
        );
        snap["projection"]["runtimeRequests"] = json!([
            {"id": "a1", "kind": "command", "status": "resolved",
             "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": "2026-12-12T10:01:00Z"}
        ]);
        let events = state.thread("t1", &snap);
        let meta = meta_of(&events).expect("snapshot emits Metadata");
        assert!(!meta.waiting, "runtime list is definitive when present");

        // Same item while its request is genuinely pending waits.
        let mut snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([{"id": "ti-a", "type": "approval_request", "status": "waiting",
                    "requestId": "a1", "requestKind": "command"}]),
            json!([]),
        );
        snap["projection"]["runtimeRequests"] = json!([
            {"id": "a1", "kind": "command", "status": "pending",
             "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": null}
        ]);
        let events = state.thread("t1", &snap);
        let meta = meta_of(&events).expect("snapshot emits Metadata");
        assert!(meta.waiting);
    }

    #[test]
    fn secret_and_link_cards_wait_until_answered() {
        let mut state = State::default();
        state.select("t1");
        let secret = json!({
            "kind": "event", "sequence": 50,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti-s", "type": "secret_request", "status": "waiting",
                            "nodeId": "node-1", "runId": "r1", "label": "API key",
                            "reason": "needed", "secretStatus": "pending"}}
        });
        let events = state.thread("t1", &secret);
        let meta = meta_of(&events).expect("secret card emits Metadata");
        assert!(meta.waiting, "pending secret card waits on the user");

        let link = json!({
            "kind": "event", "sequence": 51,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti-l", "type": "link_request", "status": "waiting",
                            "nodeId": "node-1", "runId": null, "reason": "link",
                            "linkStatus": "pending"}}
        });
        let events = state.thread("t1", &link);
        assert!(
            meta_of(&events).is_none(),
            "already waiting on the secret card: no Metadata"
        );
        assert!(state.meta_for("t1").waiting, "link card also waits");

        // Answering the secret card clears only its own wait.
        let answered = json!({
            "kind": "event", "sequence": 52,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti-s", "type": "secret_request", "status": "completed",
                            "nodeId": "node-1", "runId": "r1", "label": "API key",
                            "reason": "needed", "secretStatus": "saved"}}
        });
        let events = state.thread("t1", &answered);
        assert!(
            meta_of(&events).is_none(),
            "waiting unchanged (link still pending): no Metadata"
        );
        assert!(
            state.meta_for("t1").waiting,
            "link card still waits after secret resolves"
        );

        let link_done = json!({
            "kind": "event", "sequence": 53,
            "event": {"type": "turn-item.updated", "threadId": "t1",
                "payload": {"id": "ti-l", "type": "link_request", "status": "completed",
                            "nodeId": "node-1", "runId": null, "reason": "link",
                            "linkStatus": "linked"}}
        });
        let events = state.thread("t1", &link_done);
        let meta = meta_of(&events).expect("resolution emits Metadata");
        assert!(!meta.waiting);
    }

    #[test]
    fn shell_replace_keeps_legacy_turns_until_summary_names_them() {
        let mut state = State::default();
        let _ = state.shell(&shell_snapshot());
        state.select("t1");
        // Legacy snapshot: waiting approval item, no runtimeRequests
        // key and no item status — the turn fallback carries it.
        let snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "hi"}]),
            json!([{"id": "ti-a", "type": "approval_request",
                    "requestId": "a1", "requestKind": "command"}]),
            json!([]),
        );
        let events = state.thread("t1", &snap);
        assert!(meta_of(&events).expect("Metadata").waiting);

        // Authoritative shell snapshot whose rows carry no
        // pendingRuntimeRequest key: legacy turn state survives.
        let events = state.shell(&shell_snapshot());
        let row = state.threads.iter().find(|t| t.id == "t1").expect("row");
        assert!(row.meta.waiting, "legacy pending turns kept across shell");
        assert!(
            matches!(&events[events.len() - 1], Event::Metadata { .. }),
            "selected meta unchanged would not re-emit, got: {events:?}"
        );

        // A row explicitly naming pendingRuntimeRequest: null
        // supersedes the legacy fallback.
        let summarized = json!({
            "kind": "snapshot",
            "snapshot": {
                "projects": [{"id": "p1", "title": "KCode", "defaultModelSelection": null}],
                "threads": [{
                    "id": "t1", "projectId": "p1", "title": "Older",
                    "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": null,
                    "status": "idle", "pendingRuntimeRequest": null,
                    "modelSelection": {"instanceId": "devReplay", "model": "multi-turn"}
                }]
            }
        });
        let _ = state.shell(&summarized);
        let row = state.threads.iter().find(|t| t.id == "t1").expect("row");
        assert!(
            !row.meta.waiting,
            "explicit null summary clears legacy turns"
        );
    }

    #[test]
    fn activity_summaries_are_first_line_with_details() {
        let notice = activity_message(
            &json!({
                "id": "n1", "type": "system_notice", "status": "completed",
                "message": "index rebuilt"
            }),
            &AttemptIndex::default(),
        )
        .expect("notice renders");
        assert_eq!(notice.role, Role::System);
        assert_eq!(notice.text, "Notice\nindex rebuilt");

        let error = activity_message(
            &json!({
                "id": "e1", "type": "error", "status": "failed", "title": "Turn failed",
                "failure": {"class": "provider_error", "code": null, "message": "provider unavailable"}
            }),
            &AttemptIndex::default(),
        )
        .expect("error renders");
        let mut lines = error.text.lines();
        assert_eq!(lines.next(), Some("Turn failed"));
        assert!(error.text.contains("provider unavailable"));
        assert!(error.text.contains("provider_error"));

        // Unknown future item types are skipped, never half-rendered.
        assert!(activity_message(
            &json!({"id": "u1", "type": "future_thing"}),
            &AttemptIndex::default()
        )
        .is_none());
    }

    #[test]
    fn snapshot_terminal_run_ends_abandoned_items() {
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([]),
            json!([
                {"id": "ti1", "type": "command_execution", "status": "running",
                 "runId": "r1", "input": "make"},
                {"id": "ti2", "type": "reasoning", "status": "waiting",
                 "runId": "r1", "text": "hm"},
                {"id": "ti3", "type": "command_execution", "status": "running",
                 "runId": "r-other", "input": "keep"}
            ]),
            json!([{"id": "r1", "threadId": "t1", "status": "interrupted"}]),
        );
        let events = state.thread("t1", &snap);
        let messages = match &events[0] {
            Event::History { messages, .. } => messages.clone(),
            other => panic!("expected History, got {other:?}"),
        };
        let statuses: Vec<ActivityStatus> = messages
            .iter()
            .map(|m| m.action.as_ref().expect("action").status)
            .collect();
        assert_eq!(
            statuses,
            [
                ActivityStatus::Interrupted,
                ActivityStatus::Interrupted,
                ActivityStatus::Running
            ],
            "only the terminal run's abandoned items end"
        );
        assert!(messages[0].text.starts_with("Ran make\n") || messages[0].text == "Ran make");
        assert!(!messages[0].text.contains("(running)"));
    }

    #[test]
    fn run_interrupted_event_ends_live_items_with_updates() {
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([]),
            json!([
                {"id": "ti1", "type": "command_execution", "status": "running",
                 "runId": "r5", "input": "make"},
                {"id": "ti2", "type": "approval_request", "status": "waiting",
                 "runId": "r5", "requestId": "a1", "prompt": "run it?"}
            ]),
            json!([{"id": "r5", "threadId": "t1", "status": "running"}]),
        );
        let _ = state.thread("t1", &snap);
        let interrupted = json!({
            "kind": "event", "sequence": 22,
            "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r5", "threadId": "t1", "status": "interrupted"}}
        });
        let events = state.thread("t1", &interrupted);
        let updates: Vec<&Message> = events
            .iter()
            .filter_map(|event| match event {
                Event::Update { message, .. } => Some(message),
                _ => None,
            })
            .collect();
        assert_eq!(updates.len(), 2, "one Update per ended item");
        assert!(updates
            .iter()
            .all(|m| m.action.as_ref().expect("action").status == ActivityStatus::Interrupted));
        assert!(state
            .selected_messages
            .iter()
            .all(|m| { m.action.as_ref().expect("action").status == ActivityStatus::Interrupted }));
        assert!(events
            .iter()
            .any(|e| matches!(e, Event::Working { active: false, .. })));
    }

    #[test]
    fn failed_run_snapshot_ends_waiting_approval() {
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([]),
            json!([
                {"id": "ti-a", "type": "approval_request", "status": "waiting",
                 "runId": "r9", "requestId": "a1", "prompt": "run it?"}
            ]),
            json!([{"id": "r9", "threadId": "t1", "status": "failed"}]),
        );
        let events = state.thread("t1", &snap);
        match &events[0] {
            Event::History { messages, .. } => {
                let activity = messages[0].action.as_ref().expect("action");
                assert_eq!(activity.kind, crate::model::ActivityKind::Approval);
                assert_eq!(activity.status, ActivityStatus::Failed);
            }
            other => panic!("expected History, got {other:?}"),
        }
    }

    #[test]
    fn snapshot_ends_all_terminal_runs_not_only_last() {
        let long_run = format!("run-{}", "r".repeat(220));
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([]),
            json!([
                {"id": "ti1", "type": "command_execution", "status": "running",
                 "runId": long_run.clone(), "input": "make"},
                {"id": "ti2", "type": "file_search", "status": "pending",
                 "runId": "r2", "pattern": "x"},
                {"id": "ti3", "type": "command_execution", "status": "running",
                 "runId": "r3", "input": "keep"}
            ]),
            json!([
                {"id": long_run.clone(), "threadId": "t1", "status": "failed"},
                {"id": "r2", "threadId": "t1", "status": "interrupted"},
                {"id": "r3", "threadId": "t1", "status": "running"}
            ]),
        );
        let events = state.thread("t1", &snap);
        match &events[0] {
            Event::History { messages, .. } => {
                let statuses: Vec<ActivityStatus> = messages
                    .iter()
                    .map(|m| m.action.as_ref().expect("action").status)
                    .collect();
                assert_eq!(
                    statuses,
                    [
                        ActivityStatus::Failed,
                        ActivityStatus::Interrupted,
                        ActivityStatus::Running
                    ],
                    "every terminal run ends its items; the live last run does not"
                );
                assert_eq!(
                    messages[0]
                        .action
                        .as_ref()
                        .expect("action")
                        .run_id
                        .as_deref(),
                    Some(long_run.as_str()),
                    "full run id preserved for identity"
                );
            }
            other => panic!("expected History, got {other:?}"),
        }
    }

    #[test]
    fn older_page_ends_abandoned_items_of_retained_terminal_runs() {
        let mut state = State::default();
        state.select("t1");
        let mut snap = thread_snapshot(
            json!([]),
            json!([]),
            json!([
                {"id": "r1", "threadId": "t1", "status": "failed"},
                {"id": "r2", "threadId": "t1", "status": "cancelled"}
            ]),
        );
        snap["hasMoreHistory"] = json!(true);
        snap["historyCursor"] = json!("cur-1");
        let _ = state.thread("t1", &snap);
        let page = json!({
            "snapshotSequence": 9,
            "items": [
                {"position": 0, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti1",
                 "item": {"id": "ti1", "type": "command_execution", "status": "running",
                          "runId": "r1", "input": "make"}},
                {"position": 1, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti2",
                 "item": {"id": "ti2", "type": "file_search", "status": "pending",
                          "runId": "r2", "pattern": "x"}},
                {"position": 2, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti3",
                 "item": {"id": "ti3", "type": "reasoning", "status": "running",
                          "runId": "r-live", "text": "hm"}}
            ],
            "nextCursor": null,
            "hasMoreHistory": false
        });
        let event = state.apply_history_page("t1", &page);
        match event {
            Event::History { messages, .. } => {
                let statuses: Vec<ActivityStatus> = messages
                    .iter()
                    .map(|m| m.action.as_ref().expect("action").status)
                    .collect();
                assert_eq!(
                    statuses,
                    [
                        ActivityStatus::Failed,
                        ActivityStatus::Cancelled,
                        ActivityStatus::Running
                    ],
                    "page items of terminal runs end; live run items stay live"
                );
            }
            other => panic!("expected History, got {other:?}"),
        }
    }

    #[test]
    fn run_event_ends_only_its_own_run() {
        let mut state = State::default();
        state.select("t1");
        let snap = thread_snapshot(
            json!([]),
            json!([
                {"id": "ti1", "type": "command_execution", "status": "running",
                 "runId": "r1", "input": "one"},
                {"id": "ti2", "type": "command_execution", "status": "pending",
                 "runId": "r2", "input": "two"}
            ]),
            json!([
                {"id": "r1", "threadId": "t1", "status": "running"},
                {"id": "r2", "threadId": "t1", "status": "running"}
            ]),
        );
        let _ = state.thread("t1", &snap);
        let done = json!({
            "kind": "event", "sequence": 22,
            "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r1", "threadId": "t1", "status": "completed"}}
        });
        let events = state.thread("t1", &done);
        let updates: Vec<&Message> = events
            .iter()
            .filter_map(|event| match event {
                Event::Update { message, .. } => Some(message),
                _ => None,
            })
            .collect();
        assert_eq!(updates.len(), 1, "only r1's item ends: {events:?}");
        assert_eq!(
            updates[0].action.as_ref().expect("action").status,
            ActivityStatus::Done
        );
        assert_eq!(
            state.selected_messages[1]
                .action
                .as_ref()
                .expect("action")
                .status,
            ActivityStatus::Pending,
            "the other run's pending item stays live"
        );
        assert_eq!(
            state.terminal_runs.get("r1"),
            Some(&ActivityStatus::Done),
            "event terminal run is retained for later pages"
        );
    }

    #[test]
    fn linked_snapshot_and_older_page_carry_actions() {
        let scoped = linked_key("t1");
        let mut state = State::default();
        state.select(&scoped);
        let mut snap = thread_snapshot(
            json!([]),
            json!([
                {"id": "ti1", "type": "command_execution", "status": "completed",
                 "runId": "r1", "nodeId": "n1", "input": "make", "exitCode": 0}
            ]),
            json!([{"id": "r1", "threadId": "t1", "status": "completed"}]),
        );
        snap["projection"]["attempts"] = json!([
            {"id": "att-1", "runId": "r1", "rootNodeId": "n-root"}
        ]);
        snap["projection"]["nodes"] = json!([
            {"id": "n1", "rootNodeId": "n-root", "parentNodeId": "n-root"},
            {"id": "n-root", "rootNodeId": "n-root", "parentNodeId": null}
        ]);
        snap["hasMoreHistory"] = json!(true);
        snap["historyCursor"] = json!("cur-1");
        let events = state.thread(&scoped, &snap);
        match &events[0] {
            Event::History {
                thread_id,
                messages,
                ..
            } => {
                assert_eq!(thread_id, &scoped, "remapped to the scoped key");
                let activity = messages[0].action.as_ref().expect("linked action");
                assert_eq!(activity.kind, crate::model::ActivityKind::Command);
                assert_eq!(activity.status, ActivityStatus::Done);
                assert_eq!(activity.run_id.as_deref(), Some("r1"));
                assert_eq!(activity.attempt_id.as_deref(), Some("att-1"));
            }
            other => panic!("expected History, got {other:?}"),
        }

        // The linked older-history page decodes through the same
        // activity path against the raw id, then remaps.
        let page = json!({
            "snapshotSequence": 9,
            "items": [
                {"position": 0, "visibility": "local", "sourceThreadId": "t1", "sourceItemId": "ti0",
                 "item": {"id": "ti0", "type": "file_change", "status": "completed",
                          "fileName": "src/lib.rs", "additions": 2, "deletions": 1}}
            ],
            "nextCursor": null,
            "hasMoreHistory": false
        });
        let mut event = state.apply_history_page("t1", &page);
        remap_thread_events(std::slice::from_mut(&mut event), &scoped);
        match event {
            Event::History {
                thread_id,
                messages,
                ..
            } => {
                assert_eq!(thread_id, scoped);
                let activity = messages[0].action.as_ref().expect("older-page action");
                assert_eq!(activity.kind, crate::model::ActivityKind::Edit);
                assert!(activity.detail.contains("+2 -1"));
            }
            other => panic!("expected History, got {other:?}"),
        }
    }

    fn linked_key(raw: &str) -> String {
        tree::scoped("env-primary", "env-peer", raw)
    }

    #[test]
    fn linked_snapshot_decodes_raw_and_remaps_to_scoped_key() {
        let scoped = linked_key("t1");
        let mut state = State::default();
        state.select(&scoped);
        assert_eq!(state.selected_id.as_deref(), Some("t1"), "raw id stored");
        assert_eq!(state.selected_key.as_deref(), Some(scoped.as_str()));
        let snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "from peer"}]),
            json!([]),
            json!([{"id": "r1", "threadId": "t1", "status": "completed"}]),
        );
        let events = state.thread(&scoped, &snap);
        assert_eq!(events.len(), 2, "History plus Metadata: {events:?}");
        assert!(matches!(
            &events[0],
            Event::History { thread_id, messages, .. }
                if thread_id == &scoped && messages.len() == 1 && messages[0].text == "from peer"
        ));
        assert!(matches!(
            &events[1],
            Event::Metadata { thread_id, meta }
                if thread_id == &scoped && meta.model.as_deref() == Some("showcase")
        ));
        assert_eq!(state.selected_messages.len(), 1);
        assert_eq!(state.selected_messages[0].text, "from peer");
        // Re-selecting the same scoped key keeps the cache.
        state.select(&scoped);
        assert_eq!(state.selected_messages.len(), 1);
    }

    #[test]
    fn linked_updates_remap_and_caches_stay_on_raw_id() {
        let scoped = linked_key("t1");
        let mut state = State::default();
        state.select(&scoped);
        let run_event = json!({
            "kind": "event", "sequence": 20,
            "event": {"type": "run.updated", "threadId": "t1",
                "payload": {"id": "r5", "threadId": "t1", "status": "running",
                            "modelSelection": {"instanceId": "devReplay", "model": "peer-model"}}}
        });
        let events = state.thread(&scoped, &run_event);
        assert!(
            events.iter().any(|e| matches!(
                e, Event::Working { thread_id, active } if thread_id == &scoped && *active
            )),
            "{events:?}"
        );
        assert!(events.iter().any(|e| matches!(
            e, Event::Metadata { thread_id, .. } if thread_id == &scoped
        )));
        assert_eq!(state.active_run(&scoped).as_deref(), Some("r5"));
        assert_eq!(
            state.model_for_thread(&scoped),
            Some(json!({"instanceId": "devReplay", "model": "peer-model"}))
        );
        let msg_event = json!({
            "kind": "event", "sequence": 21,
            "event": {"type": "message.updated", "threadId": "t1",
                "payload": {"id": "m2", "threadId": "t1", "role": "assistant", "text": "peer reply"}}
        });
        let events = state.thread(&scoped, &msg_event);
        assert!(
            matches!(
                &events[..],
                [Event::Update { thread_id, message }]
                    if thread_id == &scoped && message.text == "peer reply"
            ),
            "{events:?}"
        );
    }

    #[test]
    fn linked_and_local_instances_do_not_bleed() {
        let scoped = linked_key("t1");
        let mut local = State::default();
        local.select("t1");
        let local_snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "local text"}]),
            json!([]),
            json!([]),
        );
        let events = local.thread("t1", &local_snap);
        assert!(matches!(
            &events[0],
            Event::History { thread_id, .. } if thread_id == "t1"
        ));
        // Same raw id in an independent linked decoder: its own
        // timeline, its own caches, scoped events out.
        let mut linked_state = State::default();
        linked_state.select(&scoped);
        let peer_snap = thread_snapshot(
            json!([{"id": "m1", "role": "user", "text": "peer text"}]),
            json!([]),
            json!([]),
        );
        let events = linked_state.thread(&scoped, &peer_snap);
        assert!(matches!(
            &events[0],
            Event::History { thread_id, .. } if thread_id == &scoped
        ));
        assert_eq!(local.selected_messages[0].text, "local text");
        assert_eq!(linked_state.selected_messages[0].text, "peer text");
        assert_eq!(
            linked_state.model_for_thread("t1"),
            local.model_for_thread("t1")
        );
        // A linked value reaching the local decoder under the raw
        // id is just the local thread; no scoped key leaks out.
        let events = local.thread("t1", &peer_snap);
        assert!(events.iter().all(
            |e| !matches!(e, Event::History { thread_id, .. } if tree::linked(thread_id).is_some())
        ));
    }

    #[test]
    fn two_linked_envs_same_raw_id_do_not_bleed() {
        // One decoder serving two linked environments (the actor's
        // single linked state): the same raw thread id scoped to
        // env-b and then env-c must never share caches or events.
        let key_b = tree::scoped("env-primary", "env-b", "t1");
        let key_c = tree::scoped("env-primary", "env-c", "t1");
        let mut snap_b = thread_snapshot(
            json!([{"id": "mb", "role": "user", "text": "env-b text"}]),
            json!([]),
            json!([{"id": "r-b", "threadId": "t1", "status": "running"}]),
        );
        snap_b["hasMoreHistory"] = json!(true);
        snap_b["historyCursor"] = json!("cur-b");
        snap_b["projection"]["runtimeRequests"] = json!([{
            "id": "q1", "kind": "user_input", "status": "pending",
            "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": null
        }]);

        let mut state = State::default();
        state.select(&key_b);
        let events = state.thread(&key_b, &snap_b);
        assert!(
            events.iter().any(|e| matches!(
                e, Event::History { thread_id, messages, .. }
                    if thread_id == &key_b && messages[0].text == "env-b text"
            )),
            "{events:?}"
        );
        assert_eq!(state.active_run(&key_b).as_deref(), Some("r-b"));
        assert!(state.meta_for("t1").waiting, "env-b pending request waits");
        assert_eq!(state.history_cursor.as_deref(), Some("cur-b"));
        assert!(state.selected_for(&key_b));
        assert!(!state.selected_for(&key_c), "exact scoped match required");

        // Switching environment with the same raw id clears every
        // raw-keyed cache, not just the timeline.
        state.select(&key_c);
        assert!(state.selected_messages.is_empty());
        assert_eq!(state.history_cursor, None);
        assert!(!state.has_more);
        assert_eq!(state.meta_for("t1"), ThreadMeta::default());
        assert_eq!(state.model_for_thread(&key_c), None);
        assert_eq!(state.active_run(&key_c), None);
        assert!(!state.metas.contains_key("t1"));
        assert!(!state.thread_models.contains_key("t1"));
        assert!(!state.active_runs.contains_key("t1"));
        assert!(!state.pending_runtime.contains_key("t1"));
        assert!(!state.pending_turns.contains_key("t1"));
        assert!(state.selected_for(&key_c));
        assert!(!state.selected_for(&key_b));

        // A late env-b value is dropped whole: no events, and its
        // cache updates do not refill env-c's selection.
        let late = state.thread(&key_b, &snap_b);
        assert!(late.is_empty(), "{late:?}");
        assert!(state.selected_messages.is_empty());
        assert_eq!(state.meta_for("t1"), ThreadMeta::default());
        assert_eq!(state.model_for_thread(&key_c), None);
        assert_eq!(state.active_run(&key_c), None);
        assert_eq!(state.history_cursor, None);

        // env-c values decode under the env-c key only.
        let snap_c = thread_snapshot(
            json!([{"id": "mc", "role": "user", "text": "env-c text"}]),
            json!([]),
            json!([]),
        );
        let events = state.thread(&key_c, &snap_c);
        assert!(events.iter().any(|e| matches!(
            e, Event::History { thread_id, messages, .. }
                if thread_id == &key_c && messages.len() == 1 && messages[0].text == "env-c text"
        )), "{events:?}");
        assert_eq!(state.selected_messages.len(), 1);
        assert_eq!(state.selected_messages[0].text, "env-c text");
    }

    #[test]
    fn linked_missing_projection_is_scoped_and_foreign_owner_is_silent() {
        let scoped = linked_key("t1");
        let mut state = State::default();
        state.select(&scoped);
        let bare = json!({"kind": "snapshot", "snapshotSequence": 1});
        let events = state.thread(&scoped, &bare);
        assert_eq!(events.len(), 1, "{events:?}");
        assert!(matches!(
            &events[0],
            Event::ThreadError { thread_id, reason }
                if thread_id == &scoped
                    && reason == "thread data format is not supported by this app"
        ));
        // A projection owned by another raw thread never surfaces.
        let foreign = json!({
            "kind": "snapshot", "snapshotSequence": 2, "hasMoreHistory": false,
            "historyCursor": null,
            "projection": {
                "thread": {"id": "t-other", "title": "Other"},
                "runs": [],
                "messages": [{"id": "m9", "role": "user", "text": "not mine"}],
                "turnItems": []
            }
        });
        let events = state.thread(&scoped, &foreign);
        assert!(events.is_empty(), "{events:?}");
        assert!(state.selected_messages.is_empty());
    }

    #[test]
    fn shell_refuses_nul_prefixed_wire_ids() {
        // A linked-shaped key arriving as a wire id in the local
        // shell must be refused, never treated as a local thread.
        let spoof_key = "\0[\"env-peer\",\"t1\"]";
        let snapshot = json!({
            "kind": "snapshot",
            "snapshot": {
                "projects": [
                    {"id": spoof_key, "title": "Spoofed", "defaultModelSelection": null},
                    {"id": "p1", "title": "Real", "defaultModelSelection": null}
                ],
                "threads": [
                    {"id": spoof_key, "projectId": "p1", "title": "Spoofed",
                     "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": null, "status": "idle"},
                    {"id": "t2", "projectId": "p1", "title": "Real",
                     "updatedAt": "2026-12-12T10:00:00Z", "activeRunId": null, "status": "idle"}
                ]
            }
        });
        let mut state = State::default();
        let events = state.shell(&snapshot);
        match &events[0] {
            Event::Shell { projects, threads } => {
                assert_eq!(projects.len(), 1, "NUL project refused");
                assert_eq!(threads.len(), 1, "NUL thread refused");
                assert_eq!(threads[0].id, "t2");
            }
            other => panic!("expected Shell, got {other:?}"),
        }
        let update = json!({
            "kind": "thread.updated", "sequence": 4, "location": "active",
            "thread": {"id": spoof_key, "projectId": "p1", "title": "Spoofed",
                       "updatedAt": "2026-12-12T11:00:00Z", "activeRunId": null, "status": "idle"}
        });
        assert!(state.shell(&update).is_empty(), "spoofed upsert refused");
        let removed = json!({"kind": "thread.removed", "sequence": 5, "threadId": spoof_key});
        assert!(state.shell(&removed).is_empty(), "spoofed removal refused");
        assert_eq!(state.threads.len(), 1);
        assert_eq!(tree::linked(&state.threads[0].id), None);
    }

    #[test]
    fn peer_history_request_and_error_mapping_are_safe() {
        assert_eq!(
            peer_history_request("env-peer", "t1:with:colons", "cur-1"),
            json!({"environmentId": "env-peer", "threadId": "t1:with:colons", "cursor": "cur-1"})
        );
        let scoped = linked_key("t1");
        assert_eq!(raw_thread_id(&scoped), "t1");
        assert!(!is_spoofed_key(&scoped));
        assert!(is_spoofed_key("\0garbage"));
        assert!(!is_spoofed_key("t1"));
        // Local ids keep their exact form end to end.
        assert_eq!(raw_thread_id("t1"), "t1");
        let rpc = safe_peer_history_error(&kcode_rpc::Error::Rpc {
            request_id: 3,
            causes: vec![json!({"_tag": "Fail", "error": {"message": "marker-secret-cause"}})],
        });
        assert_eq!(rpc, "could not load older history");
        assert!(!rpc.contains("marker-secret-cause"));
        let unauthorized = safe_peer_history_error(&kcode_rpc::Error::Unauthorized {
            status: 401,
            body: "marker-secret-body".into(),
        });
        assert_eq!(unauthorized, "session is no longer authorized");
        assert!(!unauthorized.contains("marker-secret-body"));
    }

    #[test]
    fn linked_older_page_applies_raw_then_remaps() {
        // `older()` composes apply_history_page(raw) with the
        // remap (the peerLinks call itself needs a live client);
        // pin that composition here.
        let scoped = linked_key("t1");
        let mut state = State::default();
        state.select(&scoped);
        let mut snap = thread_snapshot(
            json!([{"id": "m3", "role": "user", "text": "three"}]),
            json!([]),
            json!([]),
        );
        snap["hasMoreHistory"] = json!(true);
        snap["historyCursor"] = json!("cur-1");
        let _ = state.thread(&scoped, &snap);
        let page = json!({
            "snapshotSequence": 9,
            "items": [
                {"position": 0, "visibility": "local", "sourceThreadId": "t1",
                 "sourceItemId": "ti1",
                 "item": {"id": "ti1", "type": "user_message", "messageId": "m1", "text": "one"}}
            ],
            "nextCursor": null,
            "hasMoreHistory": false
        });
        let mut event = state.apply_history_page("t1", &page);
        remap_thread_events(std::slice::from_mut(&mut event), &scoped);
        match event {
            Event::History {
                thread_id,
                messages,
                has_more,
            } => {
                assert_eq!(thread_id, scoped);
                assert!(!has_more);
                let ids: Vec<&str> = messages.iter().map(|m| m.id.as_str()).collect();
                assert_eq!(ids, ["m1", "m3"]);
            }
            other => panic!("expected History, got {other:?}"),
        }
    }
}
