//! Interactive runtime requests for the selected thread: permission
//! approvals and multi-question user-input prompts.
//!
//! One [`Tracker`] per thread selection. Feed it the same raw
//! `subscribeThread` values the session actor passes to
//! `decode::State::thread` ([`Tracker::apply`]): authoritative
//! snapshots (`kind: "snapshot"` projections, plus the bare-projection
//! form the decoder also accepts) and incremental `event` items. It
//! returns `Some(pending)` whenever the visible pending list changes
//! (a snapshot always returns `Some`, including `Some(empty)` on
//! clear) and `None` when the value changes nothing visible.
//!
//! Derivation mirrors the web client's
//! `derivePendingThreadRequests` (`packages/client-runtime/src/state/
//! threadRequests.ts`) over `OrchestrationV2RuntimeRequest`s
//! (`packages/contracts/src/orchestrationV2.ts`): only `pending`
//! requests surface; `auth_refresh` and `dynamic_tool_call` never do.
//! Response capability gates visibility, because [`Request`] carries
//! no capability field for the UI to disable a button with, under a
//! strict allowlist: an approval surfaces only when its capability
//! is absent (legacy payloads) or `live` (the web client coerces
//! every other approval capability, `message` included, to
//! not-resumable and refuses to respond), and a user-input request
//! only when absent, `live`, or `message`. Any other capability
//! value — `not_resumable` or an unknown future one — never
//! surfaces either kind. Capability is tracked per pending
//! request, so a later pending update that drops or restores it
//! shows or hides the request again; a non-`pending` status always
//! resolves it outright.
//! a user-input request surfaces only once its `user_input_request`
//! turn item is known (an empty `questions` list means approval in
//! this module's [`Request`] shape, so a question-less user input
//! must stay hidden); an approval surfaces from its runtime request
//! alone and gains its `prompt`/`reason` detail when the matching
//! `approval_request` item arrives (the server emits the item before
//! the runtime request). When a snapshot projection carries a
//! `runtimeRequests` list it is definitive — pending ids only, and
//! historical turn items for ids outside the list never surface —
//! matching `decode`'s pending-set rules. Without that key (legacy
//! payloads) currently-waiting turn items alone carry the fallback,
//! again like `decode`. A request resolved elsewhere (another
//! device, an interrupt) arrives as a non-`pending`
//! `runtime-request.updated`, or as a `user_input_request` item now
//! carrying `questionAnswer`; either removes it and tombstones the
//! id so a late historical item cannot resurrect it. Persisted
//! resolved requests in snapshots never enter the list.
//!
//! [`response`] builds the frozen `runtime-request.respond` command
//! (the shape from `packages/client-runtime/src/operations/
//! commands.ts`): a fresh command UUID is frozen into the payload at
//! build time, so resending the identical payload is the retry.
//! [`already_resolved`] recognizes only the server's exact
//! not-pending refusal for that command (see its docs); every other
//! error stays visible to the caller. No struct here derives
//! `Debug`: request text is user-facing content and must never reach
//! logs through formatting.

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{json, Value};

/// One pending interactive request. An empty `questions` list marks
/// a permission approval; a non-empty list marks a user-input
/// request whose questions must all be answered (see [`response`]).
#[derive(Clone, PartialEq, Eq)]
pub struct Request {
    pub id: String,
    pub title: String,
    pub detail: String,
    pub questions: Vec<Question>,
}

/// One offered option of a user-input question. `label` is what the
/// UI shows; `value` is what submitting it sends: the wire
/// `option.value` exactly (provider values keep their whitespace,
/// [pendingUserInput.ts](../../../../../packages/client-runtime/src/state/pendingUserInput.ts)
/// rule), or the trimmed `option.label` when no value is carried.
#[derive(Clone, PartialEq, Eq)]
pub struct QuestionOption {
    pub label: String,
    pub value: String,
}

/// One question of a user-input request, with the wire's answer
/// constraints resolved to the web client's defaults
/// (`pendingUserInput.ts`): `multiple` mirrors `multiSelect`
/// (absent = single-select); `required` keeps the wire's three
/// states (`required: false` = optional, `true` = required, absent =
/// `None`, under which a single-select blocks empty but a
/// multi-select empty answer means "none of these");
/// `min_selections` is the wire `minSelections` (positive only,
/// absent = `None`, effective minimum 1 for a non-empty answer);
/// `allow_custom_answer` is the wire `allowCustomAnswer` (absent =
/// allowed); `initial_answer` is the wire `initialAnswer` verbatim
/// (absent = `None`, present even when empty = `Some`).
#[derive(Clone, PartialEq, Eq)]
pub struct Question {
    pub id: String,
    pub prompt: String,
    pub options: Vec<QuestionOption>,
    pub multiple: bool,
    pub required: Option<bool>,
    pub min_selections: Option<usize>,
    pub allow_custom_answer: bool,
    pub initial_answer: Option<String>,
}

impl Question {
    /// Fewest checked options a non-empty multi-select answer needs.
    pub fn effective_min_selections(&self) -> usize {
        self.min_selections.unwrap_or(1)
    }

    /// True only for a required multi-select with an explicit
    /// minimum: neither free text nor an empty answer can stand in
    /// for the checked options (the web client's rule).
    pub fn selections_required(&self) -> bool {
        self.multiple && self.required == Some(true) && self.min_selections.is_some()
    }

    /// Whether `value` names one of the offered submitted values.
    pub fn is_option_value(&self, value: &str) -> bool {
        self.options.iter().any(|option| option.value == value)
    }
}

/// The answer to one [`Request`]. `Approve`/`Deny` answer approvals
/// (`accept`/`decline` on the wire); `Input` answers user-input
/// requests with one value list per question id (submitted option
/// values, or a lone custom free-text string; the two never mix —
/// [`response`] refuses a list holding both, a custom answer where
/// the question forbids one, and answers that miss the question's
/// `required`/`minSelections` rules).
#[derive(Clone)]
pub enum Answer {
    Approve,
    Deny,
    Input(BTreeMap<String, Vec<String>>),
}

/// Latest turn-item detail cached per request id.
#[derive(Clone, PartialEq, Eq)]
enum Item {
    Approval { title: String, detail: String, waiting: bool },
    UserInput {
        title: String,
        questions: Vec<Question>,
        answered: bool,
        waiting: bool,
    },
}

/// Pending interactive requests for one thread selection. See the
/// module docs for the derivation rules.
#[derive(Clone, Default)]
pub struct Tracker {
    /// Request id -> (runtime kind, capability type), pending
    /// runtime requests only; capability is the empty string when
    /// the payload names none.
    runtime: HashMap<String, (String, String)>,
    /// Request id -> latest approval/user-input turn item seen.
    items: HashMap<String, Item>,
    /// Ids known resolved/expired/cancelled (or answered): their
    /// items stay cached but never surface again until a later
    /// snapshot or runtime event lists the id pending again.
    resolved: HashSet<String>,
    /// First-appearance order of every tracked id; the visible list
    /// preserves it (snapshots rebuild it in projection order).
    order: Vec<String>,
    /// Visible list as last reported, for change detection.
    visible: Vec<Request>,
}

const ERR_THREAD: &str = "thread selection is not valid";
const ERR_REQUEST: &str = "request is not valid";
const ERR_MISMATCH: &str = "answer does not match this request";

/// Presentation label for an approval kind with no prompt of its
/// own (the web timeline's per-kind labels).
fn approval_label(kind: &str) -> String {
    match kind {
        "command" => "Command approval",
        "file-change" => "File change approval",
        "file-read" => "File read approval",
        "permission" => "App permission approval",
        "mcp-elicitation" => "App access approval",
        _ => "Approval requested",
    }
    .to_string()
}

fn str_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn non_empty(value: &Value, key: &str) -> Option<String> {
    str_field(value, key).filter(|s| !s.trim().is_empty())
}

/// The `responseCapability.type` of one runtime request payload
/// (`live` / `message` / `not_resumable`), or the empty string when
/// the payload carries no capability object.
fn capability_of(payload: &Value) -> String {
    payload
        .get("responseCapability")
        .and_then(|capability| capability.get("type"))
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string()
}

/// The projection inside one subscribeThread value: `projection`,
/// `snapshot.projection`, or the value itself when it already is a
/// projection-shaped object (the bare form `decode` accepts).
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
        .or_else(|| {
            ["runtimeRequests", "turnItems", "visibleTurnItems", "messages"]
                .iter()
                .any(|key| value.get(key).is_some())
                .then_some(value)
        })
}

/// Every turn item of a projection in order: `turnItems` first, then
/// `visibleTurnItems` rows unwrapped, so a later duplicate wins when
/// folded into the cache (the client's `findLast` rule).
fn projection_items(projection: &Value) -> Vec<&Value> {
    let mut items = Vec::new();
    for key in ["turnItems", "visibleTurnItems"] {
        if let Some(list) = projection.get(key).and_then(Value::as_array) {
            for row in list {
                items.push(row.get("item").unwrap_or(row));
            }
        }
    }
    items
}

/// A turn item is currently waiting when its `status`, where
/// carried, is `waiting`/`pending` (`decode`'s rule; legacy items
/// without a status decide by type and answer fields alone).
fn status_waiting(item: &Value) -> bool {
    match item.get("status").and_then(Value::as_str) {
        None => true,
        Some(status) => status == "waiting" || status == "pending",
    }
}

/// One wire question as a [`Question`]. Returns `None` without a
/// usable id; the prompt falls back to the header.
fn parse_question(raw: &Value) -> Option<(String, Question)> {
    let id = non_empty(raw, "id")?;
    let prompt = str_field(raw, "question")
        .filter(|s| !s.trim().is_empty())
        .or_else(|| non_empty(raw, "header"))
        .unwrap_or_default();
    let mut options = Vec::new();
    if let Some(list) = raw.get("options").and_then(Value::as_array) {
        for option in list {
            // Label is display text (trimmed, per the wire schema);
            // the submitted value is the exact wire `value` when
            // carried, else that trimmed label.
            let parsed = match option {
                Value::String(s) => {
                    let label = s.trim().to_string();
                    (!label.is_empty()).then(|| QuestionOption { value: label.clone(), label })
                }
                _ => {
                    let label = str_field(option, "label")
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty());
                    let value = str_field(option, "value");
                    match (label, value) {
                        (Some(label), Some(value)) => {
                            Some(QuestionOption { label, value })
                        }
                        (Some(label), None) => {
                            Some(QuestionOption { value: label.clone(), label })
                        }
                        (None, Some(value)) if !value.trim().is_empty() => {
                            let label = value.trim().to_string();
                            Some(QuestionOption { label, value })
                        }
                        _ => None,
                    }
                }
            };
            if let Some(option) = parsed {
                options.push(option);
            }
        }
    }
    let multiple = raw.get("multiSelect").and_then(Value::as_bool) == Some(true);
    let required = raw.get("required").and_then(Value::as_bool);
    let min_selections = raw
        .get("minSelections")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| *n > 0);
    let allow_custom_answer =
        raw.get("allowCustomAnswer").and_then(Value::as_bool) != Some(false);
    let initial_answer = str_field(raw, "initialAnswer");
    Some((
        id.clone(),
        Question {
            id,
            prompt,
            options,
            multiple,
            required,
            min_selections,
            allow_custom_answer,
            initial_answer,
        },
    ))
}

/// Parse one approval/user-input turn item into its cache entry,
/// keyed by runtime request id.
fn parse_item(raw: &Value) -> Option<(String, Item)> {
    let request_id = non_empty(raw, "requestId")?;
    match raw.get("type").and_then(Value::as_str) {
        Some("approval_request") => {
            let kind = str_field(raw, "requestKind").unwrap_or_default();
            let title = non_empty(raw, "prompt").unwrap_or_else(|| approval_label(&kind));
            let detail = [non_empty(raw, "reason"), non_empty(raw, "appName")]
                .into_iter()
                .flatten()
                .collect::<Vec<String>>()
                .join("\n");
            Some((request_id, Item::Approval { title, detail, waiting: status_waiting(raw) }))
        }
        Some("user_input_request") => {
            let mut questions = Vec::new();
            if let Some(list) = raw.get("questions").and_then(Value::as_array) {
                for entry in list {
                    if let Some((_, question)) = parse_question(entry) {
                        questions.push(question);
                    }
                }
            }
            let answered = raw
                .get("questionAnswer")
                .is_some_and(|answer| !answer.is_null());
            let header = raw
                .get("questions")
                .and_then(Value::as_array)
                .and_then(|list| list.first())
                .and_then(|first| non_empty(first, "header"));
            let title = header
                .filter(|h| !h.trim().is_empty())
                .or_else(|| questions.first().map(|q| q.prompt.clone()))
                .filter(|t| !t.trim().is_empty())
                .unwrap_or_else(|| "Question for you".to_string());
            let waiting = !answered && status_waiting(raw);
            Some((request_id, Item::UserInput { title, questions, answered, waiting }))
        }
        _ => None,
    }
}

impl Tracker {
    /// Fold one raw subscribeThread value (the same value passed to
    /// `decode::State::thread`) into the pending set. Returns the
    /// new visible list when it changed — snapshots always return
    /// `Some`, including `Some(empty)` when a snapshot clears every
    /// pending request — and `None` when nothing visible changed.
    pub fn apply(&mut self, raw: &Value) -> Option<Vec<Request>> {
        match raw.get("kind").and_then(Value::as_str) {
            Some("snapshot") => {
                let projection = projection_of(raw)?;
                Some(self.apply_snapshot(projection))
            }
            Some("event") => {
                let event = raw.get("event")?;
                match event.get("type").and_then(Value::as_str) {
                    Some("runtime-request.updated") => {
                        self.apply_runtime_event(event.get("payload")?);
                        self.changed()
                    }
                    Some("turn-item.updated") => {
                        self.apply_item_event(event.get("payload")?);
                        self.changed()
                    }
                    _ => None,
                }
            }
            Some(_) => None,
            None => {
                // Bare projection form (no `kind`): only values the
                // decoder would treat as a snapshot count.
                let projection = projection_of(raw)?;
                if ["messages", "turnItems", "visibleTurnItems", "runtimeRequests"]
                    .iter()
                    .all(|key| projection.get(key).is_none())
                {
                    return None;
                }
                Some(self.apply_snapshot(projection))
            }
        }
    }

    /// The visible list after one incremental fold, when it changed.
    fn changed(&mut self) -> Option<Vec<Request>> {
        let now = self.derive_visible();
        if now == self.visible {
            None
        } else {
            self.visible = now.clone();
            Some(now)
        }
    }

    fn note_order(&mut self, id: &str) {
        if !self.order.iter().any(|known| known == id) {
            self.order.push(id.to_string());
        }
    }

    /// Fold one `runtime-request.updated` payload: `pending` records
    /// (or confirms) the request; every other status resolves it
    /// wherever the resolution came from.
    fn apply_runtime_event(&mut self, payload: &Value) {
        let Some(id) = non_empty(payload, "id") else {
            return;
        };
        if payload.get("status").and_then(Value::as_str) == Some("pending") {
            self.resolved.remove(&id);
            let kind = str_field(payload, "kind").unwrap_or_default();
            let capability = capability_of(payload);
            self.runtime.insert(id.clone(), (kind, capability));
        } else {
            self.runtime.remove(&id);
            self.resolved.insert(id.clone());
        }
        self.note_order(&id);
    }

    /// Fold one `turn-item.updated` payload into the item cache. An
    /// answered user-input item resolves its request even if the
    /// runtime event has not landed yet.
    fn apply_item_event(&mut self, payload: &Value) {
        let Some((id, item)) = parse_item(payload) else {
            return;
        };
        if matches!(item, Item::UserInput { answered: true, .. }) {
            self.resolved.insert(id.clone());
        }
        self.items.insert(id.clone(), item);
        self.note_order(&id);
    }

    /// Apply one authoritative projection. Its turn items refresh
    /// the cache first; when it carries a `runtimeRequests` list
    /// that list replaces the pending runtime set wholesale (and
    /// prunes tracked ids it does not name, so historical items in
    /// the timeline cannot surface as fallbacks). Without the list
    /// the pending runtime set survives and items alone may carry
    /// currently-waiting requests.
    fn apply_snapshot(&mut self, projection: &Value) -> Vec<Request> {
        for item in projection_items(projection) {
            if let Some((id, parsed)) = parse_item(item) {
                if matches!(parsed, Item::UserInput { answered: true, .. }) {
                    self.resolved.insert(id.clone());
                }
                self.items.insert(id.clone(), parsed);
                self.note_order(&id);
            }
        }
        if let Some(list) = projection.get("runtimeRequests").and_then(Value::as_array) {
            let mut listed: HashSet<String> = HashSet::new();
            let mut new_order: Vec<String> = Vec::new();
            let mut new_runtime: HashMap<String, (String, String)> = HashMap::new();
            for request in list {
                let Some(id) = non_empty(request, "id") else {
                    continue;
                };
                if listed.insert(id.clone()) {
                    new_order.push(id.clone());
                }
                if request.get("status").and_then(Value::as_str) == Some("pending") {
                    self.resolved.remove(&id);
                    let kind = str_field(request, "kind").unwrap_or_default();
                    let capability = capability_of(request);
                    new_runtime.insert(id, (kind, capability));
                } else {
                    new_runtime.remove(&id);
                    self.resolved.insert(id);
                }
            }
            self.runtime = new_runtime;
            self.items.retain(|id, _| listed.contains(id));
            self.order = new_order;
        }
        let now = self.derive_visible();
        self.visible = now.clone();
        now
    }

    /// The currently visible pending requests, in tracked order.
    /// Runtime-pending requests surface per the client derivation
    /// (user input only with a known unanswered item); requests
    /// known only by a waiting turn item surface as the legacy
    /// fallback `decode` keeps.
    fn derive_visible(&self) -> Vec<Request> {
        let mut out = Vec::new();
        for id in &self.order {
            if self.resolved.contains(id) {
                continue;
            }
            match self.runtime.get(id) {
                Some((kind, capability)) => {
                    if kind == "auth_refresh" || kind == "dynamic_tool_call" {
                        continue;
                    }
                    // Capability gates actionable visibility (see the
                    // module docs) under a strict allowlist: approvals
                    // surface only when the capability is absent (the
                    // legacy form) or `live`; user input also surfaces
                    // on `message`, whose answers ride a follow-up
                    // message instead of the live session. Any other
                    // value (`not_resumable`, or unknown) hides both.
                    let actionable = match kind.as_str() {
                        "user_input" => matches!(capability.as_str(), "" | "live" | "message"),
                        _ => matches!(capability.as_str(), "" | "live"),
                    };
                    if !actionable {
                        continue;
                    }
                    if kind == "user_input" {
                        if let Some(Item::UserInput { title, questions, answered: false, .. }) =
                            self.items.get(id)
                        {
                            if !questions.is_empty() {
                                out.push(Request {
                                    id: id.clone(),
                                    title: title.clone(),
                                    detail: String::new(),
                                    questions: questions.clone(),
                                });
                            }
                        }
                        continue;
                    }
                    let (title, detail) = match self.items.get(id) {
                        Some(Item::Approval { title, detail, .. }) => (title.clone(), detail.clone()),
                        _ => (approval_label(kind), String::new()),
                    };
                    out.push(Request { id: id.clone(), title, detail, questions: Vec::new() });
                }
                None => match self.items.get(id) {
                    Some(Item::Approval { title, detail, waiting: true }) => {
                        out.push(Request {
                            id: id.clone(),
                            title: title.clone(),
                            detail: detail.clone(),
                            questions: Vec::new(),
                        });
                    }
                    Some(Item::UserInput { title, questions, answered: false, waiting: true })
                        if !questions.is_empty() =>
                    {
                        out.push(Request {
                            id: id.clone(),
                            title: title.clone(),
                            detail: String::new(),
                            questions: questions.clone(),
                        });
                    }
                    _ => {}
                },
            }
        }
        out
    }
}

/// Validate one question's submitted values (`None` = no entry for
/// the question) against its wire rules, mirroring the web client's
/// answer resolution: an optional question (`required: false`) may
/// be skipped; absent `required` blocks an empty single-select but
/// lets a multi-select answer empty ("none of these"); a required
/// multi-select may not answer empty; a non-empty multi-select needs
/// at least the effective minimum checked options, and free text
/// cannot satisfy a required minimum. Option values and a custom
/// free-text value never mix in one list, a custom value is a single
/// string, and custom text requires `allow_custom_answer`.
fn validate_question_answer(question: &Question, values: Option<&Vec<String>>) -> Result<(), String> {
    let mismatch = || ERR_MISMATCH.to_string();
    let Some(values) = values else {
        return match question.required {
            Some(false) => Ok(()),
            _ if question.multiple && question.required.is_none() => Ok(()),
            _ => Err(mismatch()),
        };
    };
    if values.is_empty() {
        return if question.multiple {
            if question.required == Some(true) {
                Err(mismatch())
            } else {
                Ok(())
            }
        } else if question.required == Some(false) {
            Ok(())
        } else {
            Err(mismatch())
        };
    }
    let mut seen: HashSet<&str> = HashSet::new();
    if !values.iter().all(|value| seen.insert(value.as_str())) {
        return Err(mismatch());
    }
    let mut option_count = 0usize;
    let mut custom_count = 0usize;
    for value in values {
        if question.is_option_value(value) {
            option_count += 1;
        } else {
            custom_count += 1;
        }
    }
    if custom_count > 0 && !question.allow_custom_answer {
        return Err(mismatch());
    }
    if custom_count > 0 && option_count > 0 {
        return Err(mismatch());
    }
    if custom_count > 1 {
        return Err(mismatch());
    }
    if question.multiple {
        if option_count > 0 && option_count < question.effective_min_selections() {
            return Err(mismatch());
        }
        if question.selections_required() && option_count < question.effective_min_selections() {
            return Err(mismatch());
        }
    } else if values.len() > 1 {
        return Err(mismatch());
    }
    Ok(())
}

/// Build the frozen `runtime-request.respond` dispatch payload for
/// `answer` to `request` on `thread`, with a fresh command UUID
/// frozen in (resending the identical payload is the retry; the
/// server dedups by `commandId`). Approvals take `accept`/`decline`
/// decisions. User input takes an `answers` object: a string per
/// single-select question (an empty value list omits the entry,
/// the skipped-optional form) and an array per multi-select
/// question, matching the web client's answer builder. Errors are
/// fixed safe strings; the payload never contains them.
pub fn response(
    thread: &str,
    request: &Request,
    answer: &Answer,
) -> Result<Value, String> {
    if thread.trim().is_empty() {
        return Err(ERR_THREAD.to_string());
    }
    if request.id.trim().is_empty() {
        return Err(ERR_REQUEST.to_string());
    }
    let mut payload = json!({
        "type": "runtime-request.respond",
        "commandId": uuid::Uuid::new_v4().to_string(),
        "threadId": thread,
        "requestId": request.id,
    });
    match answer {
        Answer::Approve | Answer::Deny => {
            if !request.questions.is_empty() {
                return Err(ERR_MISMATCH.to_string());
            }
            payload["decision"] = json!(if matches!(answer, Answer::Approve) {
                "accept"
            } else {
                "decline"
            });
        }
        Answer::Input(answers) => {
            if request.questions.is_empty() {
                return Err(ERR_MISMATCH.to_string());
            }
            for question_id in answers.keys() {
                if !request.questions.iter().any(|q| &q.id == question_id) {
                    return Err(ERR_MISMATCH.to_string());
                }
            }
            let mut wire = serde_json::Map::new();
            for question in &request.questions {
                let values = answers.get(&question.id);
                validate_question_answer(question, values)?;
                match (question.multiple, values) {
                    // Skipped optional question: no entry (single
                    // absent/empty, or any absent entry).
                    (_, None) => {}
                    (false, Some(values)) if values.is_empty() => {}
                    (false, Some(values)) => {
                        wire.insert(question.id.clone(), json!(values[0]));
                    }
                    (true, Some(values)) => {
                        wire.insert(question.id.clone(), json!(values));
                    }
                }
            }
            payload["answers"] = Value::Object(wire);
        }
    }
    Ok(payload)
}

/// The RPC dispatch wrapper (`ws.ts` maps every non-auth dispatch
/// cause into it, preserving the original error as `cause` and the
/// command type alongside).
const RPC_DISPATCH_WRAPPER_TAG: &str = "OrchestrationV2DispatchCommandError";
/// The orchestrator's internal generic dispatch wrapper, preserved
/// inside the RPC wrapper's defect-encoded `cause` chain.
const DISPATCH_WRAPPER_TAG: &str = "OrchestratorDispatchError";
const RESPOND_COMMAND_TYPE: &str = "runtime-request.respond";

/// True only when `error` is the server's exact refusal of a
/// `runtime-request.respond` dispatch because the request is no
/// longer pending: `dispatchRuntimeRequestRespond` in
/// `Orchestrator.ts` raises `OrchestratorDispatchError` (wrapped by
/// `OrchestrationV2DispatchCommandError` at the RPC boundary) with
/// the cause ``Runtime request <id> is resolved.`` (likewise
/// `expired`/`cancelled`) when the stored status is not `pending`.
/// The generic dispatch tags also carry unrelated refusals (not
/// resumable, invalid feedback, unanswered questions), so the
/// wrapper chain, the `runtime-request.respond` command type, and
/// that exact cause template must all line up; every cause in the
/// RPC failure must match. Anything else — mixed or empty causes,
/// `Die` frames, defect frames, transport/auth failures, the
/// template appearing only inside unrelated message text — stays
/// false and is never swallowed as already-resolved.
///
/// On the actual wire the RPC wrapper's `commandType` is always
/// present: `ws.ts` sets it from the command unconditionally and
/// the contracts schema requires it, so the chain walk requires it
/// on that wrapper. The nested orchestrator wrapper arrives
/// defect-encoded (Effect defect encoding keeps only
/// name/message/cause), which strips its `commandType`, so there
/// an absent field is allowed and a present one must still match.
/// When nested serialization strips the cause chain entirely (a
/// genuine wrapper ends with no `cause`), the handler's
/// `detail`/`message` — which `ws.ts` derives from the deepest
/// cause message — still carries the exact template next to the
/// required `runtime-request.respond` command type, and that
/// counts too ([`stripped_outer_is_not_pending`]).
pub fn already_resolved(error: &kcode_rpc::Error) -> bool {
    match error {
        kcode_rpc::Error::Rpc { causes, .. } => {
            !causes.is_empty() && causes.iter().all(cause_is_already_resolved)
        }
        _ => false,
    }
}

fn cause_is_already_resolved(cause: &Value) -> bool {
    cause.get("_tag").and_then(Value::as_str) == Some("Fail")
        && cause.get("error").is_some_and(error_is_already_resolved)
}

/// Walk one `Fail` error down the genuine wrapper chain only,
/// accepting the exact not-pending cause template at the leaf, or
/// the stripped-chain fallback on the outer wrapper.
fn error_is_already_resolved(error: &Value) -> bool {
    chain_is_not_pending(error) || stripped_outer_is_not_pending(error)
}

/// The wrapper-chain walk: genuine dispatch wrappers only, exact
/// template at the leaf. The schema-encoded RPC wrapper must carry
/// `runtime-request.respond` (always present on the wire, see
/// [`already_resolved`]); the defect-encoded inner wrapper may
/// have had its `commandType` stripped, so there only a present
/// mismatching value refuses.
fn chain_is_not_pending(error: &Value) -> bool {
    let mut current = error;
    let mut seen_wrapper = false;
    loop {
        match current {
            Value::String(text) => {
                return seen_wrapper && cause_template_is_not_pending(text);
            }
            Value::Object(_) => {}
            _ => return false,
        }
        // A bare defect-encoded leaf object (message only, under no
        // tag or the plain `Error` name a string defect encodes to)
        // counts only below a genuine wrapper, never on its own.
        if matches!(error_tag(current), None | Some("Error")) {
            return seen_wrapper
                && current
                    .get("message")
                    .and_then(Value::as_str)
                    .is_some_and(cause_template_is_not_pending);
        }
        let Some(tag) = error_tag(current) else {
            return false;
        };
        if tag != RPC_DISPATCH_WRAPPER_TAG && tag != DISPATCH_WRAPPER_TAG {
            return false;
        }
        let command_type = current.get("commandType").and_then(Value::as_str);
        if tag == RPC_DISPATCH_WRAPPER_TAG {
            if command_type != Some(RESPOND_COMMAND_TYPE) {
                return false;
            }
        } else if let Some(command_type) = command_type {
            if command_type != RESPOND_COMMAND_TYPE {
                return false;
            }
        }
        seen_wrapper = true;
        let Some(cause) = current.get("cause") else {
            return false;
        };
        current = cause;
    }
}

/// Fallback for a stripped nested cause chain: the top error is the
/// schema-encoded RPC wrapper, its required `commandType` is
/// `runtime-request.respond`, its `detail` or `message` is exactly
/// the not-pending template, and the chain below it is genuine
/// wrappers ending in one with no `cause`. An unrelated error at
/// the leaf still refuses, so template text sitting next to a
/// foreign cause never counts.
fn stripped_outer_is_not_pending(error: &Value) -> bool {
    if error.get("_tag").and_then(Value::as_str) != Some(RPC_DISPATCH_WRAPPER_TAG) {
        return false;
    }
    if error.get("commandType").and_then(Value::as_str) != Some(RESPOND_COMMAND_TYPE) {
        return false;
    }
    let detail_matches = ["detail", "message"].iter().any(|key| {
        error
            .get(*key)
            .and_then(Value::as_str)
            .is_some_and(cause_template_is_not_pending)
    });
    if !detail_matches {
        return false;
    }
    let mut current = error;
    loop {
        let Some(tag) = error_tag(current) else {
            return false;
        };
        if tag != RPC_DISPATCH_WRAPPER_TAG && tag != DISPATCH_WRAPPER_TAG {
            return false;
        }
        if let Some(command_type) = current.get("commandType").and_then(Value::as_str) {
            if command_type != RESPOND_COMMAND_TYPE {
                return false;
            }
        }
        match current.get("cause") {
            None => return true,
            Some(cause) => current = cause,
        }
    }
}

/// The error identity of one encoded error object: `_tag` when the
/// object was schema-encoded, else `name` when it was
/// defect-encoded.
fn error_tag(error: &Value) -> Option<&str> {
    error
        .get("_tag")
        .and_then(Value::as_str)
        .or_else(|| error.get("name").and_then(Value::as_str))
}

/// ``Runtime request <id> is resolved.`` and its `expired` /
/// `cancelled` forms: the exact cause `dispatchRuntimeRequestRespond`
/// raises for a non-pending request. The id itself is opaque here;
/// the wrapper chain and command type above carry the exactness, so
/// the template appearing in unrelated text never matches alone.
fn cause_template_is_not_pending(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("Runtime request ") else {
        return false;
    };
    [" is resolved.", " is expired.", " is cancelled."]
        .iter()
        .any(|suffix| rest.strip_suffix(suffix).is_some_and(|id| !id.is_empty()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn request(id: &str, title: &str, detail: &str, questions: Vec<Question>) -> Request {
        Request {
            id: id.to_string(),
            title: title.to_string(),
            detail: detail.to_string(),
            questions,
        }
    }

    fn question(id: &str, prompt: &str, options: Vec<&str>, multiple: bool) -> Question {
        Question {
            id: id.to_string(),
            prompt: prompt.to_string(),
            options: options
                .into_iter()
                .map(|value| QuestionOption { label: value.to_string(), value: value.to_string() })
                .collect(),
            multiple,
            required: None,
            min_selections: None,
            allow_custom_answer: true,
            initial_answer: None,
        }
    }

    fn option(label: &str, value: &str) -> QuestionOption {
        QuestionOption { label: label.to_string(), value: value.to_string() }
    }

    fn snapshot(projection: Value) -> Value {
        json!({ "kind": "snapshot", "projection": projection })
    }

    fn event(event_type: &str, payload: Value) -> Value {
        json!({
            "kind": "event",
            "event": {"type": event_type, "threadId": "t1", "payload": payload}
        })
    }

    fn runtime_event(id: &str, kind: &str, status: &str) -> Value {
        event(
            "runtime-request.updated",
            json!({
                "id": id, "kind": kind, "status": status,
                "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": null
            }),
        )
    }

    fn rpc_error(causes: Vec<Value>) -> kcode_rpc::Error {
        kcode_rpc::Error::Rpc { request_id: 7, causes }
    }

    fn fail(error: Value) -> Value {
        json!({ "_tag": "Fail", "error": error })
    }

    fn not_pending_cause(status: &str) -> String {
        format!("Runtime request req-1 is {status}.")
    }

    fn wrapped_respond_error(leaf: Value) -> kcode_rpc::Error {
        rpc_error(vec![fail(json!({
            "_tag": "OrchestrationV2DispatchCommandError",
            "commandId": "c-1",
            "commandType": "runtime-request.respond",
            "message": "Failed to dispatch orchestration V2 command",
            "cause": {
                "name": "OrchestratorDispatchError",
                "message": "Failed to dispatch orchestration command runtime-request.respond (c-1).",
                "cause": leaf,
            },
        }))])
    }

    #[test]
    fn snapshot_surfaces_pending_approval_and_questions_only() {
        let mut tracker = Tracker::default();
        let got = tracker.apply(&snapshot(json!({
            "runtimeRequests": [
                {"id": "a1", "kind": "command", "status": "pending",
                 "responseCapability": {"type": "live", "providerSessionId": "ps1"},
                 "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": null},
                {"id": "q1", "kind": "user_input", "status": "pending",
                 "responseCapability": {"type": "message"},
                 "createdAt": "2026-12-12T10:01:00Z", "resolvedAt": null},
                {"id": "a2", "kind": "command", "status": "resolved",
                 "responseCapability": {"type": "live", "providerSessionId": "ps1"},
                 "createdAt": "2026-12-12T10:02:00Z", "resolvedAt": "2026-12-12T10:03:00Z"},
                {"id": "s1", "kind": "auth_refresh", "status": "pending",
                 "responseCapability": {"type": "live", "providerSessionId": "ps1"},
                 "createdAt": "2026-12-12T10:04:00Z", "resolvedAt": null},
            ],
            "turnItems": [
                {"id": "ti-a1", "type": "approval_request", "requestId": "a1",
                 "requestKind": "command", "prompt": "run it?", "reason": "shell"},
                {"id": "ti-a2", "type": "approval_request", "status": "completed",
                 "requestId": "a2", "requestKind": "command", "prompt": "old?"},
                {"id": "ti-q1", "type": "user_input_request", "requestId": "q1",
                 "questions": [
                     {"id": "next", "header": "Next", "question": "What next?",
                      "options": [{"label": "Continue", "value": "  continue  ", "description": "d"},
                                  {"label": "Stop", "description": "d"}]},
                     {"id": "pick", "header": "Pick", "question": "Pick any",
                      "multiSelect": true,
                      "options": [{"label": "A", "description": "d"}]},
                 ]},
            ],
        })));
        let expected = Some(vec![
            request("a1", "run it?", "shell", vec![]),
            request(
                "q1",
                "Next",
                "",
                vec![
                    Question {
                        // Display label and submitted value stay
                        // separate: the exact wire value (whitespace
                        // kept) submits, the label shows.
                        options: vec![
                            option("Continue", "  continue  "),
                            option("Stop", "Stop"),
                        ],
                        ..question("next", "What next?", vec![], false)
                    },
                    question("pick", "Pick any", vec!["A"], true),
                ],
            ),
        ]);
        assert!(got == expected);
    }

    #[test]
    fn question_wire_constraints_parse_with_web_defaults() {
        let mut tracker = Tracker::default();
        let got = tracker.apply(&snapshot(json!({
            "runtimeRequests": [
                {"id": "q1", "kind": "user_input", "status": "pending",
                 "responseCapability": {"type": "live", "providerSessionId": "ps1"}},
            ],
            "turnItems": [
                {"id": "ti-q1", "type": "user_input_request", "requestId": "q1",
                 "questions": [
                     {"id": "full", "header": "Full", "question": "All fields?",
                      "options": [{"label": "One", "description": "d"}],
                      "multiSelect": true, "required": true, "minSelections": 2,
                      "allowCustomAnswer": false, "initialAnswer": "seed"},
                     {"id": "bare", "header": "Bare", "question": "Defaults?",
                      "options": [{"label": "Two", "description": "d"}]},
                     {"id": "emptyseed", "header": "Empty", "question": "Empty seed?",
                      "options": [], "required": false, "initialAnswer": ""},
                 ]},
            ],
        })));
        let questions = &got.expect("snapshot reports")[0].questions;
        let full = &questions[0];
        assert!(full.multiple);
        assert_eq!(full.required, Some(true));
        assert_eq!(full.min_selections, Some(2));
        assert_eq!(full.effective_min_selections(), 2);
        assert!(full.selections_required());
        assert!(!full.allow_custom_answer);
        assert_eq!(full.initial_answer.as_deref(), Some("seed"));
        let bare = &questions[1];
        assert!(!bare.multiple, "multiSelect absent = single-select");
        assert_eq!(bare.required, None, "required absent stays absent");
        assert_eq!(bare.min_selections, None);
        assert_eq!(bare.effective_min_selections(), 1);
        assert!(bare.allow_custom_answer, "allowCustomAnswer absent = allowed");
        assert_eq!(bare.initial_answer, None);
        let emptyseed = &questions[2];
        assert_eq!(emptyseed.required, Some(false));
        assert_eq!(
            emptyseed.initial_answer.as_deref(),
            Some(""),
            "a present-but-empty initialAnswer stays present"
        );
    }

    #[test]
    fn capability_gates_actionable_visibility() {
        // `Request` carries no capability field, so a request the
        // web client would render without actionable buttons must
        // not surface at all, under a strict allowlist: approvals
        // only absent (legacy) or `live` (a `message` approval is
        // coerced to not-resumable there), user input absent,
        // `live`, or `message`, and never an explicit
        // `not_resumable` or any unknown capability value.
        // Resolved requests never surface either kind.
        let mut tracker = Tracker::default();
        let got = tracker.apply(&snapshot(json!({
            "runtimeRequests": [
                {"id": "a-live", "kind": "command", "status": "pending",
                 "responseCapability": {"type": "live", "providerSessionId": "ps1"}},
                {"id": "a-msg", "kind": "command", "status": "pending",
                 "responseCapability": {"type": "message"}},
                {"id": "a-dead", "kind": "command", "status": "pending",
                 "responseCapability": {"type": "not_resumable", "reason": "gone"}},
                {"id": "q-msg", "kind": "user_input", "status": "pending",
                 "responseCapability": {"type": "message"}},
                {"id": "q-dead", "kind": "user_input", "status": "pending",
                 "responseCapability": {"type": "not_resumable", "reason": "gone"}},
                {"id": "a-legacy", "kind": "command", "status": "pending"},
                {"id": "a-unknown", "kind": "command", "status": "pending",
                 "responseCapability": {"type": "future_capability"}},
                {"id": "q-unknown", "kind": "user_input", "status": "pending",
                 "responseCapability": {"type": "future_capability"}},
            ],
            "turnItems": [
                {"id": "ti-1", "type": "approval_request", "requestId": "a-live",
                 "requestKind": "command", "prompt": "live?"},
                {"id": "ti-2", "type": "approval_request", "requestId": "a-msg",
                 "requestKind": "command", "prompt": "msg?"},
                {"id": "ti-3", "type": "approval_request", "requestId": "a-dead",
                 "requestKind": "command", "prompt": "dead?"},
                {"id": "ti-4", "type": "user_input_request", "requestId": "q-msg",
                 "questions": [{"id": "n", "header": "N", "question": "Go?",
                                "options": [{"label": "Go", "description": "d"}]}]},
                {"id": "ti-5", "type": "user_input_request", "requestId": "q-dead",
                 "questions": [{"id": "n", "header": "N", "question": "Go?",
                                "options": [{"label": "Go", "description": "d"}]}]},
                {"id": "ti-6", "type": "approval_request", "requestId": "a-legacy",
                 "requestKind": "command", "prompt": "legacy?"},
                {"id": "ti-7", "type": "approval_request", "requestId": "a-unknown",
                 "requestKind": "command", "prompt": "unknown?"},
                {"id": "ti-8", "type": "user_input_request", "requestId": "q-unknown",
                 "questions": [{"id": "n", "header": "N", "question": "Go?",
                                "options": [{"label": "Go", "description": "d"}]}]},
            ],
        })));
        let ids: Vec<String> = got
            .expect("snapshot reports")
            .iter()
            .map(|request| request.id.clone())
            .collect();
        assert_eq!(ids, vec!["a-live", "q-msg", "a-legacy"]);

        // A pending update that drops capability to `not_resumable`
        // (provider session released) hides the request again
        // without resolving it: restoring `live` brings it back.
        let dead = event(
            "runtime-request.updated",
            json!({"id": "a-live", "kind": "command", "status": "pending",
                   "responseCapability": {"type": "not_resumable", "reason": "gone"}}),
        );
        let got = tracker.apply(&dead);
        let ids: Vec<String> =
            got.expect("capability drop reports").iter().map(|r| r.id.clone()).collect();
        assert_eq!(ids, vec!["q-msg", "a-legacy"]);
        let live = event(
            "runtime-request.updated",
            json!({"id": "a-live", "kind": "command", "status": "pending",
                   "responseCapability": {"type": "live", "providerSessionId": "ps2"}}),
        );
        let got = tracker.apply(&live);
        let ids: Vec<String> =
            got.expect("capability restore reports").iter().map(|r| r.id.clone()).collect();
        assert_eq!(ids, vec!["a-live", "q-msg", "a-legacy"]);

        // An unknown capability value hides the request just like
        // `not_resumable` (strict allowlist); `live` restores it.
        let unknown = event(
            "runtime-request.updated",
            json!({"id": "a-live", "kind": "command", "status": "pending",
                   "responseCapability": {"type": "future_capability"}}),
        );
        let got = tracker.apply(&unknown);
        let ids: Vec<String> =
            got.expect("unknown capability reports").iter().map(|r| r.id.clone()).collect();
        assert_eq!(ids, vec!["q-msg", "a-legacy"]);
        let got = tracker.apply(&live);
        let ids: Vec<String> =
            got.expect("capability restore reports").iter().map(|r| r.id.clone()).collect();
        assert_eq!(ids, vec!["a-live", "q-msg", "a-legacy"]);

        // Resolved is resolved whatever the capability says.
        let resolved = event(
            "runtime-request.updated",
            json!({"id": "a-live", "kind": "command", "status": "resolved",
                   "responseCapability": {"type": "live", "providerSessionId": "ps2"}}),
        );
        let got = tracker.apply(&resolved);
        let ids: Vec<String> =
            got.expect("resolution reports").iter().map(|r| r.id.clone()).collect();
        assert_eq!(ids, vec!["q-msg", "a-legacy"]);
    }

    #[test]
    fn snapshot_clear_reports_some_empty() {
        let mut tracker = Tracker::default();
        let got = tracker.apply(&runtime_event("a1", "command", "pending"));
        assert!(matches!(&got, Some(list) if list.len() == 1));
        let got = tracker.apply(&snapshot(json!({
            "runtimeRequests": [
                {"id": "a1", "kind": "command", "status": "resolved",
                 "createdAt": "2026-12-12T10:00:00Z", "resolvedAt": "2026-12-12T10:01:00Z"},
            ],
            "turnItems": [
                {"id": "ti-a1", "type": "approval_request", "status": "completed",
                 "requestId": "a1", "requestKind": "command", "prompt": "run it?"},
            ],
        })));
        assert!(matches!(&got, Some(list) if list.is_empty()));
        // The historical completed item must not resurface on a
        // later incremental echo either.
        let got = tracker.apply(&event(
            "turn-item.updated",
            json!({"id": "ti-a1", "type": "approval_request", "status": "completed",
                   "requestId": "a1", "requestKind": "command", "prompt": "run it?"}),
        ));
        assert!(got.is_none());
    }

    #[test]
    fn incremental_approval_flow_and_resolution_elsewhere() {
        let mut tracker = Tracker::default();
        // Item first (server order), then the runtime request.
        let got = tracker.apply(&event(
            "turn-item.updated",
            json!({"id": "ti-a1", "type": "approval_request", "requestId": "a1",
                   "requestKind": "command", "prompt": "run it?", "reason": "shell"}),
        ));
        assert!(got == Some(vec![request("a1", "run it?", "shell", vec![])]));
        // Runtime pending confirms; nothing visible changes.
        assert!(tracker.apply(&runtime_event("a1", "command", "pending")).is_none());
        // Resolved on another device clears.
        let got = tracker.apply(&runtime_event("a1", "command", "resolved"));
        assert!(matches!(&got, Some(list) if list.is_empty()));
        // A repeated resolution changes nothing.
        assert!(tracker.apply(&runtime_event("a1", "command", "resolved")).is_none());
    }

    #[test]
    fn approval_without_item_uses_kind_label_then_item_detail() {
        let mut tracker = Tracker::default();
        let got = tracker.apply(&runtime_event("a1", "file-change", "pending"));
        assert!(got == Some(vec![request("a1", "File change approval", "", vec![])]));
        let got = tracker.apply(&event(
            "turn-item.updated",
            json!({"id": "ti-a1", "type": "approval_request", "requestId": "a1",
                   "requestKind": "file-change", "prompt": "edit x.ts?", "appName": "Editor"}),
        ));
        assert!(got == Some(vec![request("a1", "edit x.ts?", "Editor", vec![])]));
    }

    #[test]
    fn user_input_waits_for_item_then_answer_clears() {
        let mut tracker = Tracker::default();
        // Runtime pending alone stays hidden: shape would read as approval.
        assert!(tracker.apply(&runtime_event("q1", "user_input", "pending")).is_none());
        let item = json!({
            "id": "ti-q1", "type": "user_input_request", "requestId": "q1",
            "questions": [{"id": "next", "header": "Next", "question": "What next?",
                           "options": [{"label": "Go", "description": "d"}]}],
        });
        let got = tracker.apply(&event("turn-item.updated", item.clone()));
        assert!(
            got == Some(vec![request("q1", "Next", "", vec![question("next", "What next?", vec!["Go"], false)])])
        );
        // Answered elsewhere: the item now carries questionAnswer.
        let mut answered = item;
        answered["questionAnswer"] = json!({"requestId": "q1", "answers": {"next": "Go"}});
        let got = tracker.apply(&event("turn-item.updated", answered));
        assert!(matches!(&got, Some(list) if list.is_empty()));
    }

    #[test]
    fn unrelated_and_malformed_values_change_nothing() {
        let mut tracker = Tracker::default();
        assert!(tracker.apply(&json!({"kind": "synchronized"})).is_none());
        assert!(tracker.apply(&json!({"kind": "snapshot"})).is_none());
        assert!(tracker.apply(&event("message.updated", json!({"id": "m1"}))).is_none());
        assert!(tracker.apply(&json!({"kind": "event"})).is_none());
    }

    #[test]
    fn legacy_snapshot_without_runtime_list_uses_waiting_items() {
        let mut tracker = Tracker::default();
        let got = tracker.apply(&snapshot(json!({
            "turnItems": [
                {"id": "ti-a1", "type": "approval_request", "requestId": "a1",
                 "requestKind": "command", "prompt": "run it?"},
                {"id": "ti-a2", "type": "approval_request", "status": "completed",
                 "requestId": "a2", "requestKind": "command", "prompt": "old?"},
            ],
        })));
        assert!(got == Some(vec![request("a1", "run it?", "", vec![])]));
    }

    fn assert_uuid_shape(id: &str) {
        let bytes = id.as_bytes();
        assert_eq!(bytes.len(), 36);
        for dash in [8usize, 13, 18, 23] {
            assert_eq!(bytes[dash], b'-');
        }
        assert_eq!(bytes[14], b'4');
        assert!(matches!(bytes[19], b'8' | b'9' | b'a' | b'b'));
    }

    fn approval_request() -> Request {
        request("a1", "run it?", "", vec![])
    }

    fn user_input_request() -> Request {
        request(
            "q1",
            "Next",
            "",
            vec![
                question("next", "What next?", vec!["Go", "Stop"], false),
                question("pick", "Pick any", vec!["A", "B"], true),
            ],
        )
    }

    #[test]
    fn response_approve_and_deny_build_frozen_payloads() {
        for (answer, decision) in [(Answer::Approve, "accept"), (Answer::Deny, "decline")] {
            let payload = response("t1", &approval_request(), &answer).expect("approval answer");
            assert_eq!(payload["type"], "runtime-request.respond");
            assert_eq!(payload["threadId"], "t1");
            assert_eq!(payload["requestId"], "a1");
            assert_eq!(payload["decision"], decision);
            assert!(payload.get("answers").is_none());
            assert_uuid_shape(payload["commandId"].as_str().expect("commandId"));
        }
        let first = response("t1", &approval_request(), &Answer::Approve).expect("first");
        let second = response("t1", &approval_request(), &Answer::Approve).expect("second");
        assert_ne!(first["commandId"], second["commandId"]);
    }

    #[test]
    fn response_input_maps_single_and_multi_answers() {
        let mut answers = BTreeMap::new();
        answers.insert("next".to_string(), vec!["Go".to_string()]);
        answers.insert("pick".to_string(), vec!["A".to_string(), "B".to_string()]);
        let payload = response("t1", &user_input_request(), &Answer::Input(answers))
            .expect("user input answer");
        assert_eq!(payload["answers"]["next"], "Go");
        assert_eq!(payload["answers"]["pick"], json!(["A", "B"]));
        assert!(payload.get("decision").is_none());

        // An empty single-select list is a skipped optional question:
        // no entry is sent for it.
        let mut optional = user_input_request();
        optional.questions[0].required = Some(false);
        let mut answers = BTreeMap::new();
        answers.insert("next".to_string(), Vec::new());
        answers.insert("pick".to_string(), Vec::new());
        let payload = response("t1", &optional, &Answer::Input(answers))
            .expect("skipped optional answers");
        assert!(payload["answers"].as_object().expect("answers").get("next").is_none());
        assert_eq!(payload["answers"]["pick"], json!([]));
    }

    #[test]
    fn response_rejects_mismatched_answers_with_fixed_errors() {
        assert_eq!(
            response("t1", &user_input_request(), &Answer::Approve).unwrap_err(),
            ERR_MISMATCH
        );
        assert_eq!(
            response("t1", &approval_request(), &Answer::Input(BTreeMap::new())).unwrap_err(),
            ERR_MISMATCH
        );
        let mut unknown = BTreeMap::new();
        unknown.insert("nope".to_string(), vec!["x".to_string()]);
        assert_eq!(
            response("t1", &user_input_request(), &Answer::Input(unknown)).unwrap_err(),
            ERR_MISMATCH
        );
        let mut doubled = BTreeMap::new();
        doubled.insert("next".to_string(), vec!["Go".to_string(), "Stop".to_string()]);
        assert_eq!(
            response("t1", &user_input_request(), &Answer::Input(doubled)).unwrap_err(),
            ERR_MISMATCH
        );
        assert_eq!(
            response(" ", &approval_request(), &Answer::Approve).unwrap_err(),
            ERR_THREAD
        );
        assert_eq!(
            response("t1", &request("", "t", "", vec![]), &Answer::Approve).unwrap_err(),
            ERR_REQUEST
        );
    }

    #[test]
    fn response_enforces_required_min_and_custom_rules() {
        let mut req = user_input_request();
        // Single-select with absent `required` blocks empty/absent;
        // multi-select with absent `required` allows empty.
        let mut answers = BTreeMap::new();
        answers.insert("pick".to_string(), Vec::new());
        assert_eq!(
            response("t1", &req, &Answer::Input(answers.clone())).unwrap_err(),
            ERR_MISMATCH,
            "absent single-select answer blocks"
        );
        answers.insert("next".to_string(), vec!["Go".to_string()]);
        let payload = response("t1", &req, &Answer::Input(answers)).expect("empty multi ok");
        assert_eq!(payload["answers"]["pick"], json!([]));

        // Required multi-select with a minimum: empty and partial
        // block, the minimum passes, free text cannot substitute.
        req.questions[1].required = Some(true);
        req.questions[1].min_selections = Some(2);
        let mut answers = BTreeMap::new();
        answers.insert("next".to_string(), vec!["Go".to_string()]);
        answers.insert("pick".to_string(), Vec::new());
        assert_eq!(
            response("t1", &req, &Answer::Input(answers.clone())).unwrap_err(),
            ERR_MISMATCH
        );
        answers.insert("pick".to_string(), vec!["A".to_string()]);
        assert_eq!(
            response("t1", &req, &Answer::Input(answers.clone())).unwrap_err(),
            ERR_MISMATCH,
            "below minSelections blocks"
        );
        answers.insert("pick".to_string(), vec!["note".to_string()]);
        assert_eq!(
            response("t1", &req, &Answer::Input(answers.clone())).unwrap_err(),
            ERR_MISMATCH,
            "custom text cannot satisfy a required minimum"
        );
        answers.insert("pick".to_string(), vec!["A".to_string(), "B".to_string()]);
        assert!(response("t1", &req, &Answer::Input(answers)).is_ok());

        // Custom and option values never mix; a forbidden custom
        // blocks; a lone custom passes where allowed.
        req.questions[1].required = None;
        req.questions[1].min_selections = None;
        let mut answers = BTreeMap::new();
        answers.insert("next".to_string(), vec!["Go".to_string()]);
        answers.insert("pick".to_string(), vec!["A".to_string(), "note".to_string()]);
        assert_eq!(
            response("t1", &req, &Answer::Input(answers.clone())).unwrap_err(),
            ERR_MISMATCH,
            "option + custom mix blocks"
        );
        answers.insert("pick".to_string(), vec!["note".to_string()]);
        assert!(response("t1", &req, &Answer::Input(answers.clone())).is_ok());
        req.questions[1].allow_custom_answer = false;
        assert_eq!(
            response("t1", &req, &Answer::Input(answers)).unwrap_err(),
            ERR_MISMATCH,
            "custom answer where allowCustomAnswer is false blocks"
        );
    }

    #[test]
    fn already_resolved_matches_only_the_exact_not_pending_refusal() {
        for status in ["resolved", "expired", "cancelled"] {
            let wrapped = wrapped_respond_error(json!(not_pending_cause(status)));
            assert!(already_resolved(&wrapped), "{status}");
            // Direct orchestrator wrapper, schema-encoded tags.
            let direct = rpc_error(vec![fail(json!({
                "_tag": "OrchestratorDispatchError",
                "commandId": "c-1",
                "commandType": "runtime-request.respond",
                "cause": not_pending_cause(status),
            }))]);
            assert!(already_resolved(&direct), "direct {status}");
            // Defect-encoded leaf object carrying the exact message.
            let leaf_object = wrapped_respond_error(json!({
                "name": "Error",
                "message": not_pending_cause(status),
            }));
            assert!(already_resolved(&leaf_object), "leaf object {status}");
            // Nested cause stripped by defect serialization: the
            // inner wrapper keeps name/message only, and the outer
            // detail (derived by ws.ts from the deepest cause) exact.
            let stripped_inner = rpc_error(vec![fail(json!({
                "_tag": "OrchestrationV2DispatchCommandError",
                "commandId": "c-1",
                "commandType": "runtime-request.respond",
                "message": not_pending_cause(status),
                "detail": not_pending_cause(status),
                "cause": {
                    "name": "OrchestratorDispatchError",
                    "message": "Failed to dispatch orchestration command runtime-request.respond (c-1).",
                },
            }))]);
            assert!(already_resolved(&stripped_inner), "stripped inner {status}");
            // Outer cause stripped entirely; message exact.
            let stripped_outer = rpc_error(vec![fail(json!({
                "_tag": "OrchestrationV2DispatchCommandError",
                "commandId": "c-1",
                "commandType": "runtime-request.respond",
                "message": not_pending_cause(status),
            }))]);
            assert!(already_resolved(&stripped_outer), "stripped outer {status}");
        }
    }

    #[test]
    fn already_resolved_never_swallows_other_errors() {
        let cases: Vec<(&str, kcode_rpc::Error)> = vec![
            ("empty causes", rpc_error(vec![])),
            (
                "not resumable reason",
                wrapped_respond_error(json!("The provider session ended.")),
            ),
            (
                "not found is not a resolution",
                wrapped_respond_error(json!("Runtime request req-1 was not found.")),
            ),
            (
                "wrong command type",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "commandId": "c-1",
                    "commandType": "message.dispatch",
                    "cause": {"name": "OrchestratorDispatchError",
                              "cause": not_pending_cause("resolved")},
                }))]),
            ),
            (
                "rpc wrapper without commandType",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "commandId": "c-1",
                    "message": "Failed to dispatch orchestration V2 command",
                    "cause": {"name": "OrchestratorDispatchError",
                              "cause": not_pending_cause("resolved")},
                }))]),
            ),
            (
                "stripped chain with wrong command type",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "commandId": "c-1",
                    "commandType": "message.dispatch",
                    "detail": not_pending_cause("resolved"),
                    "cause": {"name": "OrchestratorDispatchError",
                              "message": "Failed to dispatch orchestration command message.dispatch (c-1)."},
                }))]),
            ),
            (
                "template only in unrelated message text",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "commandId": "c-1",
                    "commandType": "runtime-request.respond",
                    "detail": not_pending_cause("resolved"),
                    "cause": {"name": "UnknownError", "message": "boom"},
                }))]),
            ),
            (
                "bare template without wrappers",
                rpc_error(vec![fail(json!(not_pending_cause("resolved")))]),
            ),
            (
                "mixed resolved and other refusal",
                rpc_error(vec![
                    fail(json!({
                        "_tag": "OrchestrationV2DispatchCommandError",
                        "commandType": "runtime-request.respond",
                        "cause": {"name": "OrchestratorDispatchError",
                                  "cause": not_pending_cause("resolved")},
                    })),
                    fail(json!({"_tag": "OrchestratorCommandRejectedError"})),
                ]),
            ),
            (
                "die frame",
                rpc_error(vec![json!({"_tag": "Die", "defect": not_pending_cause("resolved")})]),
            ),
            (
                "defect frame",
                kcode_rpc::Error::Defect { defect: json!({"name": "OrchestratorDispatchError"}) },
            ),
            (
                "transport",
                kcode_rpc::Error::Transport(not_pending_cause("resolved")),
            ),
            ("disconnected", kcode_rpc::Error::Disconnected),
        ];
        for (why, error) in &cases {
            assert!(!already_resolved(error), "{why}");
        }
    }
}
