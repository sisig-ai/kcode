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
//! remaining lines details.
//!
//! Older history pages come from the real HTTP contract
//! (`GET /api/orchestration/threads/:threadId/history?cursor=…`,
//! `OrchestrationV2ThreadHistoryPage`), fetched with the client's own
//! HTTP client and bearer token. Error strings returned to the actor
//! are fixed safe descriptions; server bodies are never surfaced.

use super::metadata::{patch_from_thread_object, waiting_kind, MetaPatch};
use super::{Event, Thread, ThreadMeta};
use crate::live::{merge_thread_messages, model_selection_in_value};
use crate::model::{Message, Project, Role};
use serde_json::Value;
use std::collections::HashMap;

/// Run statuses on a shell thread row that mean the thread is working.
const LIVE_THREAD_STATUSES: [&str; 5] = ["queued", "preparing", "starting", "running", "waiting"];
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
    /// Thread id -> pending runtime request id -> kind, from shell
    /// summaries, projection `runtimeRequests`, and
    /// `runtime-request.updated` events (pending status only).
    pending_runtime: HashMap<String, HashMap<String, String>>,
    /// Thread id -> unresolved approval/user-input turn-item request
    /// id -> item type. A fallback pending signal for payloads whose
    /// runtime requests are absent; resolution still arrives via
    /// runtime-request events or an answered user-input item.
    pending_turns: HashMap<String, HashMap<String, String>>,
    selected_id: Option<String>,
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

impl State {
    fn shell_event(&self) -> Event {
        Event::Shell {
            projects: self.projects.clone(),
            threads: self.threads.clone(),
        }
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
        let entry = self.metas.entry(thread_id.to_string()).or_default();
        patch.apply(entry);
        let merged = entry.clone();
        self.sync_meta_row(thread_id);
        merged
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
                if let Some(id) = str_field(value, "projectId") {
                    if self.remove_project(&id) {
                        events.push(self.shell_event());
                    }
                }
            }
            Some("thread.updated") => {
                let archived = value.get("location").and_then(Value::as_str) == Some("archive");
                if let Some(thread) = value.get("thread") {
                    if archived {
                        if let Some(id) = str_field(thread, "id") {
                            self.remove_thread(&id, &mut events);
                        }
                    } else {
                        self.upsert_thread(thread, &mut events);
                    }
                }
            }
            Some("thread.removed") => {
                if let Some(id) = str_field(value, "threadId") {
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

    /// Select a thread. Switching to a different thread clears the
    /// selected timeline and history cursor so no stale messages can
    /// surface under the new thread; re-selecting the same thread
    /// (resubscribe after reconnect) keeps the cache.
    pub(super) fn select(&mut self, thread_id: &str) {
        if self.selected_id.as_deref() == Some(thread_id) {
            return;
        }
        self.selected_id = Some(thread_id.to_string());
        self.selected_messages.clear();
        self.history_cursor = None;
        self.has_more = false;
    }

    /// Decode one thread stream value for `thread_id`. Snapshots emit
    /// `History` with the merged selected timeline; message and
    /// turn-item events emit one `Update` upsert each; run events emit
    /// `Working` on transitions. Values for a thread other than the
    /// selected one only refresh the model/run caches.
    pub(super) fn thread(&mut self, thread_id: &str, value: &Value) -> Vec<Event> {
        if self.selected_id.is_none() {
            self.selected_id = Some(thread_id.to_string());
        }
        let is_selected = self.selected_id.as_deref() == Some(thread_id);
        let meta_before = self.meta_for(thread_id);
        let mut events = match value.get("kind").and_then(Value::as_str) {
            Some("snapshot") => match projection_of(value) {
                Some(projection) => self.thread_snapshot(thread_id, is_selected, value, projection),
                None => {
                    if is_selected {
                        vec![Event::ThreadError {
                            thread_id: thread_id.to_string(),
                            reason: UNSUPPORTED_PROJECTION_REASON.to_string(),
                        }]
                    } else {
                        Vec::new()
                    }
                }
            },
            Some("event") => self.thread_event(thread_id, is_selected, value),
            Some("synchronized") | Some("unknown-event") => Vec::new(),
            Some(_) => {
                if is_selected {
                    vec![Event::ThreadError {
                        thread_id: thread_id.to_string(),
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
                    self.thread_snapshot(thread_id, is_selected, value, projection)
                }
                _ => Vec::new(),
            },
        };
        // The actual selected thread emits its fully merged metadata
        // on snapshots (a `History` was just emitted) and whenever an
        // update changed any merged field. Other threads only refresh
        // the caches above.
        if is_selected {
            let now = self.meta_for(thread_id);
            let saw_history = events
                .iter()
                .any(|event| matches!(event, Event::History { .. }));
            if saw_history || now != meta_before {
                events.push(Event::Metadata {
                    thread_id: thread_id.to_string(),
                    meta: now,
                });
            }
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

    /// The cached model selection for one thread, from shell rows,
    /// thread projections, and run payloads. `None` when never seen.
    pub(super) fn model_for_thread(&self, thread_id: &str) -> Option<Value> {
        self.thread_models.get(thread_id).cloned()
    }

    /// The tracked active run for one thread, if any. Never a
    /// `latestRunId`: only genuinely non-terminal runs are stored.
    pub(super) fn active_run(&self, thread_id: &str) -> Option<String> {
        self.active_runs.get(thread_id).cloned()
    }

    /// Fetch the next older history page for the selected thread over
    /// the real HTTP history contract and emit the merged `History`.
    /// The request carries the bearer token in the authorization
    /// header and the orchestration protocol header, the opaque
    /// cursor from the last snapshot/page, and no compact-id opt-in,
    /// so item ids arrive complete. Failures map to fixed safe
    /// descriptions; the server body is never read into the error.
    pub(super) async fn older(
        &mut self,
        client: &kcode_rpc::Client,
        thread_id: &str,
    ) -> Result<Event, String> {
        if self.selected_id.as_deref() != Some(thread_id) {
            return Err("older history is not available for this thread".to_string());
        }
        let cursor = match (&self.history_cursor, self.has_more) {
            (Some(cursor), true) => cursor.clone(),
            _ => return Err("no older history is available".to_string()),
        };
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
                if let Some(msg) = turn_item_any_message(item, &self.selected_messages) {
                    upsert_message(&mut page_messages, msg);
                }
            }
        }
        let held = std::mem::take(&mut self.selected_messages);
        self.selected_messages = merge_thread_messages(&page_messages, held, true);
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
        self.store_model_selection(thread_id, model_selection_in_value(value));
        if let Some(thread) = projection.get("thread").filter(|v| v.is_object()) {
            let patch = patch_from_thread_object(thread);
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
        let decoded =
            decode_projection_messages(projection, &self.selected_messages, prefer_visible);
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
                    match activity_message(payload) {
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
                // merged fields survive untouched.
                let patch = patch_from_thread_object(payload);
                self.apply_meta_patch(thread_id, &patch);
                working_event_if_changed(
                    self,
                    thread_id,
                    run_payload_active(self, thread_id, payload),
                )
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
                    parsed.meta_patch.apply(&mut meta);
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
        parsed.meta_patch.apply(&mut merged);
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
    let run_id = str_field(payload, "id")?;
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
            .then(|| str_field(run, "id"))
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
    let id = str_field(raw, "id").filter(|s| !s.is_empty())?;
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
    let id = str_field(raw, "id")
        .or_else(|| str_field(raw, "threadId"))
        .filter(|s| !s.is_empty())?;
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
fn turn_item_any_message(value: &Value, held: &[Message]) -> Option<Message> {
    if is_message_turn_item(value) {
        turn_item_message(value, held)
    } else {
        activity_message(value)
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
        } else if let Some(msg) = activity_message(item) {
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

fn clip(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut out: String = text.chars().take(max_chars).collect();
    out.push('…');
    out
}

fn field_text(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_string)
        .filter(|s| !s.trim().is_empty())
}

fn push_detail(details: &mut Vec<String>, text: Option<String>, max_chars: usize) {
    if let Some(text) = text {
        let clipped = clip(text.trim(), max_chars);
        if !clipped.is_empty() {
            details.push(clipped);
        }
    }
}

/// Compact rendering of an unknown-valued tool input/output field.
fn render_unknown(value: &Value) -> String {
    match value {
        Value::String(s) => s.clone(),
        Value::Null => String::new(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::Array(_) | Value::Object(_) => serde_json::to_string(value).unwrap_or_default(),
    }
}

/// First line of `text`, clipped, for building one-line summaries.
fn first_line(text: &str, max_chars: usize) -> String {
    let line = text.lines().next().unwrap_or("").trim();
    clip(line, max_chars)
}

/// Summary line for an activity item: its wire title when present,
/// else the per-type fallback, with a live/failed status suffix.
fn activity_summary(item: &Value, fallback: &str) -> String {
    let mut summary = field_text(item, "title")
        .map(|t| clip(t.trim(), 200))
        .unwrap_or_else(|| fallback.to_string());
    let status = item.get("status").and_then(Value::as_str).unwrap_or("");
    const SUFFIX_STATUSES: [&str; 8] = [
        "preparing",
        "queued",
        "starting",
        "running",
        "waiting",
        "pending",
        "failed",
        "cancelled",
    ];
    if SUFFIX_STATUSES.contains(&status) && !summary.ends_with(status) {
        summary.push_str(&format!(" ({status})"));
    }
    summary
}

/// Render one non-message turn item as a `Role::System` row: first
/// line summary, remaining lines details. Unknown item types yield
/// nothing, matching the wire forward-compatibility rule.
#[allow(clippy::too_many_lines)]
fn activity_message(item: &Value) -> Option<Message> {
    let id = str_field(item, "id").filter(|s| !s.is_empty())?;
    let kind = item.get("type").and_then(Value::as_str)?;
    let mut details: Vec<String> = Vec::new();
    let summary = match kind {
        "reasoning" => {
            push_detail(&mut details, field_text(item, "text"), 4000);
            activity_summary(item, "Reasoning")
        }
        "proposed_plan" => {
            push_detail(&mut details, field_text(item, "markdown"), 4000);
            activity_summary(item, "Plan")
        }
        "todo_list" => {
            push_detail(&mut details, field_text(item, "explanation"), 1000);
            if let Some(steps) = item.get("steps").and_then(Value::as_array) {
                for step in steps {
                    let text = field_text(step, "text").unwrap_or_default();
                    let step_status = field_text(step, "status").unwrap_or_default();
                    let mark = if step_status == "completed" {
                        "x"
                    } else if step_status == "running" {
                        "…"
                    } else {
                        " "
                    };
                    if !text.is_empty() {
                        details.push(clip(&format!("- [{mark}] {text}"), 500));
                    }
                }
            }
            activity_summary(item, "Plan checklist")
        }
        "user_input_request" => {
            if let Some(questions) = item.get("questions").and_then(Value::as_array) {
                for question in questions {
                    if let Some(text) = field_text(question, "question") {
                        details.push(clip(text.trim(), 1000));
                    }
                }
            }
            if item.get("questionAnswer").is_some_and(|v| !v.is_null()) {
                details.push("Answered".to_string());
            }
            activity_summary(item, "Question for you")
        }
        "file_change" => {
            let file_name = field_text(item, "fileName").unwrap_or_default();
            push_detail(&mut details, field_text(item, "path"), 1000);
            if let Some(old_path) = field_text(item, "oldPath") {
                details.push(format!("from {old_path}"));
            }
            if let (Some(adds), Some(dels)) = (
                item.get("additions").and_then(Value::as_i64),
                item.get("deletions").and_then(Value::as_i64),
            ) {
                details.push(format!("+{adds} -{dels}"));
            }
            push_detail(&mut details, field_text(item, "diffStr"), 4000);
            let fallback = if file_name.is_empty() {
                "Edited file".to_string()
            } else {
                format!("Edited {file_name}")
            };
            activity_summary(item, &fallback)
        }
        "command_execution" => {
            let input = field_text(item, "input").unwrap_or_default();
            push_detail(
                &mut details,
                Some(input.clone()).filter(|s| !s.trim().is_empty()),
                4000,
            );
            push_detail(&mut details, field_text(item, "output"), 4000);
            if item.get("outputOmitted").and_then(Value::as_bool) == Some(true) {
                details.push("Output withheld by provider.".to_string());
            }
            if let Some(code) = item.get("exitCode").and_then(Value::as_i64) {
                details.push(format!("Exit code: {code}"));
            }
            let fallback = if input.trim().is_empty() {
                "Ran command".to_string()
            } else {
                format!("Ran {}", first_line(&input, 160))
            };
            activity_summary(item, &fallback)
        }
        "file_search" => {
            if let Some(pattern) = field_text(item, "pattern") {
                details.push(clip(pattern.trim(), 500));
            }
            if let Some(results) = item.get("results").and_then(Value::as_array) {
                for result in results {
                    let name = field_text(result, "fileName").unwrap_or_default();
                    let line = result.get("line").and_then(Value::as_i64);
                    let preview = field_text(result, "preview").unwrap_or_default();
                    let mut row = name;
                    if let Some(line) = line {
                        row.push_str(&format!(":{line}"));
                    }
                    if !preview.is_empty() {
                        row.push_str(&format!(" {}", clip(preview.trim(), 200)));
                    }
                    if !row.trim().is_empty() {
                        details.push(clip(row.trim(), 500));
                    }
                }
            }
            activity_summary(item, "Searched files")
        }
        "web_search" => {
            if let Some(patterns) = item.get("patterns").and_then(Value::as_array) {
                for pattern in patterns {
                    if let Some(text) = pattern.as_str() {
                        if !text.trim().is_empty() {
                            details.push(clip(text.trim(), 500));
                        }
                    }
                }
            }
            if let Some(results) = item.get("results").and_then(Value::as_array) {
                for result in results {
                    let mut row = field_text(result, "title").unwrap_or_default();
                    if let Some(url) = field_text(result, "url") {
                        if !row.is_empty() {
                            row.push(' ');
                        }
                        row.push_str(&url);
                    }
                    if !row.trim().is_empty() {
                        details.push(clip(row.trim(), 500));
                    }
                    push_detail(&mut details, field_text(result, "snippet"), 500);
                }
            }
            activity_summary(item, "Searched the web")
        }
        "approval_request" => {
            push_detail(&mut details, field_text(item, "prompt"), 1000);
            push_detail(&mut details, field_text(item, "reason"), 1000);
            push_detail(&mut details, field_text(item, "appName"), 200);
            activity_summary(item, "Approval requested")
        }
        "checkpoint" => {
            push_detail(&mut details, field_text(item, "checkpointId"), 200);
            if let Some(files) = item.get("files").and_then(Value::as_array) {
                details.push(format!("Files: {}", files.len()));
                for file in files {
                    if let Some(path) = field_text(file, "path") {
                        details.push(clip(&format!("- {path}"), 500));
                    }
                }
            }
            if let Some(total) = item.get("filesTotal").and_then(|t| t.get("count")) {
                details.push(format!("Total files: {total}"));
            }
            activity_summary(item, "Checkpoint")
        }
        "run_interrupt_request" => {
            push_detail(&mut details, field_text(item, "message"), 1000);
            activity_summary(item, "Interrupt requested")
        }
        "run_interrupt_result" => {
            push_detail(&mut details, field_text(item, "message"), 1000);
            activity_summary(item, "Run interrupted")
        }
        "system_notice" => {
            push_detail(&mut details, field_text(item, "message"), 4000);
            if field_text(item, "mcpSignIn").is_some() {
                details.push("Sign-in required.".to_string());
            }
            activity_summary(item, "Notice")
        }
        "error" => {
            if let Some(failure) = item.get("failure") {
                push_detail(&mut details, field_text(failure, "message"), 2000);
                let class = field_text(failure, "class").unwrap_or_default();
                let code = field_text(failure, "code").unwrap_or_default();
                if !class.is_empty() || !code.is_empty() {
                    details.push(clip(format!("{class} {code}").trim(), 300));
                }
            }
            activity_summary(item, "Error")
        }
        "compaction" => {
            push_detail(&mut details, field_text(item, "summary"), 4000);
            if let Some(before) = item.get("beforeTokenCount").and_then(Value::as_i64) {
                if let Some(after) = item.get("afterTokenCount").and_then(Value::as_i64) {
                    details.push(format!("Tokens: {before} -> {after}"));
                }
            }
            activity_summary(item, "Compacted context")
        }
        "handoff" => {
            push_detail(&mut details, field_text(item, "strategy"), 200);
            push_detail(&mut details, field_text(item, "summary"), 4000);
            activity_summary(item, "Handoff")
        }
        "fork" => {
            if let Some(target) = field_text(item, "targetThreadId") {
                details.push(format!("Thread: {target}"));
            }
            activity_summary(item, "Forked thread")
        }
        "thread_created" => {
            if let Some(target) = field_text(item, "targetThreadId") {
                details.push(format!("Thread: {target}"));
            }
            if let Some(model) = field_text(item, "targetModel") {
                details.push(format!("Model: {model}"));
            }
            activity_summary(item, "Created thread")
        }
        "secret_request" => {
            push_detail(&mut details, field_text(item, "reason"), 1000);
            let status = field_text(item, "secretStatus").unwrap_or_default();
            if !status.is_empty() {
                details.push(format!("Status: {status}"));
            }
            // Field definitions only; secret values never ride this wire.
            activity_summary(item, "Secret requested")
        }
        "link_request" => {
            push_detail(&mut details, field_text(item, "reason"), 1000);
            push_detail(&mut details, field_text(item, "url"), 500);
            push_detail(&mut details, field_text(item, "label"), 200);
            activity_summary(item, "Link request")
        }
        "feedback_request" => {
            if let Some(preview) = item.get("preview") {
                push_detail(&mut details, field_text(preview, "subject"), 500);
                push_detail(&mut details, field_text(preview, "actual"), 2000);
            }
            activity_summary(item, "Feedback request")
        }
        "handoff_request" => {
            push_detail(&mut details, field_text(item, "label"), 200);
            push_detail(&mut details, field_text(item, "hint"), 500);
            let status = field_text(item, "handoffStatus").unwrap_or_default();
            if !status.is_empty() {
                details.push(format!("Status: {status}"));
            }
            activity_summary(item, "Handoff request")
        }
        "subagent" => {
            if item.get("promptOmitted").and_then(Value::as_bool) != Some(true) {
                push_detail(&mut details, field_text(item, "prompt"), 2000);
            }
            push_detail(&mut details, field_text(item, "progress"), 1000);
            if item.get("resultOmitted").and_then(Value::as_bool) != Some(true) {
                push_detail(&mut details, field_text(item, "result"), 4000);
            }
            activity_summary(item, "Subagent")
        }
        "dynamic_tool" => {
            let tool_name = field_text(item, "toolName").unwrap_or_default();
            if !tool_name.is_empty() {
                details.push(format!("Tool: {tool_name}"));
            }
            if let Some(input) = item.get("input") {
                let rendered = render_unknown(input);
                if !rendered.trim().is_empty() {
                    details.push(clip(rendered.trim(), 2000));
                }
            }
            if item.get("outputOmitted").and_then(Value::as_bool) == Some(true) {
                details.push("Output withheld by provider.".to_string());
            } else if let Some(output) = item.get("output") {
                let rendered = render_unknown(output);
                if !rendered.trim().is_empty() {
                    details.push(clip(rendered.trim(), 4000));
                }
            }
            push_detail(&mut details, field_text(item, "viewedImagePath"), 500);
            let fallback = if tool_name.is_empty() {
                "Tool call".to_string()
            } else {
                tool_name
            };
            activity_summary(item, &fallback)
        }
        "notification" => {
            push_detail(&mut details, field_text(item, "detail"), 4000);
            let fallback =
                field_text(item, "summary").unwrap_or_else(|| "Notification".to_string());
            activity_summary(item, &fallback)
        }
        _ => return None,
    };
    let mut text = summary;
    for line in details {
        text.push('\n');
        text.push_str(&line);
    }
    Some(Message::new(id, Role::System, text))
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
                assert!(rest.contains("cargo test"), "{rest}");
                assert!(rest.contains("41 passed"), "{rest}");
                assert!(rest.contains("Exit code: 0"), "{rest}");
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
                assert_eq!(lines.next(), Some("read_file (running)"));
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
        assert!(row.working);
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
        let notice = activity_message(&json!({
            "id": "n1", "type": "system_notice", "status": "completed",
            "message": "index rebuilt"
        }))
        .expect("notice renders");
        assert_eq!(notice.role, Role::System);
        assert_eq!(notice.text, "Notice\nindex rebuilt");

        let error = activity_message(&json!({
            "id": "e1", "type": "error", "status": "failed", "title": "Turn failed",
            "failure": {"class": "provider_error", "code": null, "message": "provider unavailable"}
        }))
        .expect("error renders");
        let mut lines = error.text.lines();
        assert_eq!(lines.next(), Some("Turn failed"));
        assert!(error.text.contains("provider unavailable"));
        assert!(error.text.contains("provider_error"));

        // Unknown future item types are skipped, never half-rendered.
        assert!(activity_message(&json!({"id": "u1", "type": "future_thing"})).is_none());
    }
}
