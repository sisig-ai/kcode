//! Thread metadata patches decoded from wire thread-shaped objects.
//!
//! A patch carries one field per wire key that was actually present:
//! `Some(None)` clears the field (explicit JSON null or empty), `Some(Some(v))`
//! sets it, and outer `None` leaves the merged value untouched. That is what
//! lets partial patches (a run payload, a `thread.*` event, a bounded
//! projection) refresh the fields they name without wiping fields learned
//! from earlier shell rows or snapshots.
//!
//! Wire shapes follow `packages/contracts/src/orchestrationV2.ts`:
//! shell rows (`OrchestrationV2ThreadShell`), projection threads and
//! `thread.*` payloads (`OrchestrationV2AppThread`), and run payloads
//! (`OrchestrationV2Run`) all carry `providerInstanceId`, `modelSelection`,
//! `runtimeMode`, `interactionMode`, `branch`, `worktreePath`, and the
//! settlement pair `settledOverride`/`settledAt` (runs carry only the first
//! two). `modelSelection` is `{instanceId | provider, model, options?}` per
//! `modelSelection.ts`; effort rides in `options`, either as a canonical
//! `[{id, value}]` array (`reasoningEffort`) or a legacy object
//! (`{effort}` / `{reasoningEffort}`) per `model.ts`.
//!
//! `parent_id` is the sidebar nesting parent, mirroring
//! `groupSidebarNestedThreads` in
//! `packages/client-runtime/src/state/nestedThreads.ts`: a thread
//! nests only when its lineage says `relationshipToParent` is
//! `"subagent"` with a `parentThreadId`, and neither `sideChat` nor
//! `workflowStep` is set — forks, side chats, and workflow steps stay
//! top-level even though their lineage also names a parent. A
//! delegated task (`delegatedFrom`, another environment running this
//! thread as its subagent) instead names that other-environment
//! parent, scoped with `tree::scoped`. The web additionally nests
//! only live subagent shells (`isLiveSubagentShell` in
//! `packages/contracts/src/orchestrationV2.ts`); that gate lives
//! here too, but only when the payload carries authoritative shell
//! evidence (`status`, `activityRunStatus`,
//! `pendingRuntimeRequest`, or `pendingBackgroundTasks`): an idle
//! shell clears the link, while a partial or projection payload
//! naming no shell evidence leaves a previously learned link
//! untouched. The web's remaining nesting gates (parent row
//! present, coordinator-project parents such as Maestro/`suites`,
//! Suite membership) are display-side rules over the rows
//! themselves, not metadata: a Maestro-owned subagent still records
//! its Maestro parent here, and the sidebar decides not to nest it.
//!
//! `regenerating` mirrors the wire `titleRegeneration` object: an
//! object arms it, an explicit null clears it, and an absent key
//! preserves the merged value (a partial payload must not stale it).
//!
//! `failed` follows the web row status (`threadStatus.ts`): the
//! shell/run `status` is authoritative — `failed` iff it reads
//! `"failed"` — and a `lastError` only decides when no status string
//! is present at all (older/partial payloads). `created_at` is the
//! wire `createdAt` every shell/projection thread carries.
//!
//! The sidebar activity stamps (`activity`) are read from the flat
//! v2 shell fields (`latestUserMessageAt`, `latestRunRequestedAt`,
//! `latestRunStartedAt`, `latestRunCompletedAt`) that feed the
//! web's `resolveThreadActivityTimestamp`. Only shell rows carry
//! those keys: projection threads and `thread.*` payloads
//! (app-thread shapes) and run payloads (their own
//! `requestedAt`/`startedAt`/`completedAt` keys) name none of them,
//! so the present-key merge preserves the shell-learned stamps
//! instead of letting a stale run or selection payload overwrite
//! or clear them. A shell row that names `latestRunId` as
//! null/empty has no latest run (the web's `presentThreadShell`
//! reads it the same way), so its run stamps clear even when the
//! row still carries stale flat times beside the null id. Stamps
//! are stored as parsed epoch milliseconds; a present but
//! unparseable stamp clears its field at decode.

use super::{ActivityStamps, ThreadMeta};
use serde_json::Value;

/// Shell/run statuses that read as an active run, mirroring
/// `LIVE_SHELL_STATUSES` in `packages/contracts/src/orchestrationV2.ts`
/// (`preparing` included). Shared with the shell decoder's working
/// derivation so the two never drift.
pub(super) const LIVE_THREAD_STATUSES: [&str; 5] =
    ["queued", "preparing", "starting", "running", "waiting"];

/// One present-key patch over [`ThreadMeta`]. See the module docs for the
/// `Option<Option<String>>` convention.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct MetaPatch {
    provider: Option<Option<String>>,
    model: Option<Option<String>>,
    effort: Option<Option<String>>,
    runtime_mode: Option<Option<String>>,
    interaction_mode: Option<Option<String>>,
    branch: Option<Option<String>>,
    worktree: Option<Option<String>>,
    parent_id: Option<Option<String>>,
    driver: Option<Option<String>>,
    created_at: Option<Option<String>>,
    latest_user_message_at: Option<Option<i64>>,
    latest_run_requested_at: Option<Option<i64>>,
    latest_run_started_at: Option<Option<i64>>,
    latest_run_completed_at: Option<Option<i64>>,
    settled: Option<bool>,
    failed: Option<bool>,
    regenerating: Option<bool>,
}

impl MetaPatch {
    /// Apply this patch over `meta` in place. Fields the patch does not
    /// name keep their current values.
    pub(super) fn apply(&self, meta: &mut ThreadMeta) {
        if let Some(value) = &self.provider {
            meta.provider.clone_from(value);
        }
        if let Some(value) = &self.model {
            meta.model.clone_from(value);
        }
        if let Some(value) = &self.effort {
            meta.effort.clone_from(value);
        }
        if let Some(value) = &self.runtime_mode {
            meta.runtime_mode.clone_from(value);
        }
        if let Some(value) = &self.interaction_mode {
            meta.interaction_mode.clone_from(value);
        }
        if let Some(value) = &self.branch {
            meta.branch.clone_from(value);
        }
        if let Some(value) = &self.worktree {
            meta.worktree.clone_from(value);
        }
        if let Some(value) = &self.parent_id {
            meta.parent_id.clone_from(value);
        }
        if let Some(value) = &self.driver {
            meta.driver.clone_from(value);
        }
        if let Some(value) = &self.created_at {
            meta.created_at.clone_from(value);
        }
        // Activity stamps merge field by field behind the one box:
        // a set allocates it, a clear only touches an existing box,
        // and a box left with no stamps reads as absent again.
        apply_activity_stamp(meta, self.latest_user_message_at, |a| {
            &mut a.latest_user_message_at
        });
        apply_activity_stamp(meta, self.latest_run_requested_at, |a| {
            &mut a.latest_run_requested_at
        });
        apply_activity_stamp(meta, self.latest_run_started_at, |a| {
            &mut a.latest_run_started_at
        });
        apply_activity_stamp(meta, self.latest_run_completed_at, |a| {
            &mut a.latest_run_completed_at
        });
        if meta.activity.as_deref().is_some_and(|a| {
            a.latest_user_message_at.is_none()
                && a.latest_run_requested_at.is_none()
                && a.latest_run_started_at.is_none()
                && a.latest_run_completed_at.is_none()
        }) {
            meta.activity = None;
        }
        if let Some(value) = self.settled {
            meta.settled = value;
        }
        if let Some(value) = self.failed {
            meta.failed = value;
        }
        if let Some(value) = self.regenerating {
            meta.regenerating = value;
        }
    }

    /// Apply this patch, then resolve `meta.driver` from the
    /// instance->driver evidence the decoder has verified (the
    /// provider catalog and projection provider sessions): a mapped
    /// instance always wins; an unmapped instance clears a driver
    /// the patch did not itself name (the provider changed under a
    /// stale derivation); a driver the patch names on the wire
    /// stands when no evidence maps the instance; an unchanged
    /// provider keeps its previously derived driver.
    pub(super) fn apply_with_driver_lookup(
        &self,
        meta: &mut ThreadMeta,
        lookup: &dyn Fn(&str) -> Option<String>,
    ) {
        let provider_named = self.provider.is_some();
        let driver_named = self.driver.is_some();
        self.apply(meta);
        match meta.provider.as_deref().and_then(lookup) {
            Some(driver) => meta.driver = Some(driver),
            None if meta.provider.is_none() => meta.driver = None,
            None if driver_named => {}
            None if provider_named => meta.driver = None,
            None => {}
        }
    }

    /// Override the settlement read from the payload fields (the
    /// `thread.settled` / `thread.unsettled` event type is itself the
    /// authoritative signal). `None` keeps the payload-derived value.
    pub(super) fn set_settled_override(&mut self, settled: Option<bool>) {
        if settled.is_some() {
            self.settled = settled;
        }
    }

    /// Drop the failure read from the payload fields: a terminal
    /// event for a superseded run must not mark the thread failed
    /// while a different run is live (the caller applies the same
    /// guard to the working flag). The merged `failed` value stands.
    pub(super) fn suppress_failed(&mut self) {
        self.failed = None;
    }
}

/// Merge one activity-stamp patch into `meta`'s boxed stamps (see
/// `MetaPatch::apply`): a set allocates the box, a clear only
/// touches an existing one, an absent patch leaves it untouched.
fn apply_activity_stamp(
    meta: &mut ThreadMeta,
    patch: Option<Option<i64>>,
    pick: impl FnOnce(&mut ActivityStamps) -> &mut Option<i64>,
) {
    match patch {
        Some(Some(ms)) => {
            let activity = meta
                .activity
                .get_or_insert_with(|| Box::new(ActivityStamps::default()));
            *pick(activity) = Some(ms);
        }
        Some(None) => {
            if let Some(activity) = meta.activity.as_mut() {
                *pick(activity) = None;
            }
        }
        None => {}
    }
}

/// Trimmed non-empty string field of a wire object, else `None`.
fn non_empty_str(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A string field patch: outer `None` when the key is absent, inner `None`
/// when the key is present but null/empty/non-string (an explicit clear).
fn present_string(raw: &Value, key: &str) -> Option<Option<String>> {
    raw.get(key).map(non_empty_str)
}

/// A timestamp field patch, parsed to epoch milliseconds at decode
/// so sorting never re-parses: outer `None` when the key is absent,
/// inner `None` when the key is present but null/empty/non-string/
/// unparseable (an explicit clear, matching the web's
/// `toSortableTimestamp` skipping unparseable candidates).
fn present_stamp_ms(raw: &Value, key: &str) -> Option<Option<i64>> {
    raw.get(key).map(|value| {
        value.as_str().and_then(|stamp| {
            let stamp = stamp.trim();
            if stamp.is_empty() {
                None
            } else {
                stamp
                    .parse::<jiff::Timestamp>()
                    .ok()
                    .map(|ts| ts.as_millisecond())
            }
        })
    })
}

/// Provider instance id named by a model selection: the canonical
/// `instanceId`, falling back to the legacy `provider` spelling (and the
/// `providerId` spelling older spike payloads used).
fn selection_provider(selection: &Value) -> Option<String> {
    ["instanceId", "provider", "providerId"]
        .iter()
        .find_map(|key| selection.get(*key).and_then(non_empty_str))
}

/// Effort named by a model selection's options, in either wire form:
/// canonical `[{id: "reasoningEffort", value}]` (or an `effort` id) or the
/// legacy `{reasoningEffort: "high"}` / `{effort: "high"}` object. Only
/// string values count; `reasoningEffort` wins when both ids appear.
fn selection_effort(selection: &Value) -> Option<String> {
    let options = selection.get("options")?;
    if let Some(list) = options.as_array() {
        for wanted in ["reasoningEffort", "effort"] {
            for entry in list {
                if entry.get("id").and_then(Value::as_str) == Some(wanted) {
                    if let Some(value) = entry.get("value").and_then(non_empty_str) {
                        return Some(value);
                    }
                }
            }
        }
        return None;
    }
    if options.is_object() {
        for key in ["reasoningEffort", "effort"] {
            if let Some(value) = options.get(key).and_then(non_empty_str) {
                return Some(value);
            }
        }
    }
    None
}

/// Settlement read from one thread-shaped object, canonical-client
/// semantics (`threadListV2.ts`): settled iff
/// `settledOverride === "settled"`, alone. `settledAt` never settles a
/// thread on its own — the settle command stamps both fields together
/// and unsettle stamps `"active"` while clearing `settledAt`, so the
/// override is the only signal current servers emit. `None` (patch
/// leaves the merged value untouched) when the key is absent.
fn settled_in(raw: &Value) -> Option<bool> {
    raw.get("settledOverride")
        .map(|value| value.as_str() == Some("settled"))
}

/// Whether one thread-shaped object reads as a live subagent
/// shell, mirroring `isLiveSubagentShell` in
/// `packages/contracts/src/orchestrationV2.ts`: a non-null
/// `activityRunStatus`, a live shell `status`, a pending runtime
/// request, or any pending background task. Outer `None` when the
/// object carries none of those keys at all — a partial update or
/// a projection thread, which has no shell evidence to decide with.
fn live_shell_in(raw: &Value) -> Option<bool> {
    let activity = raw.get("activityRunStatus");
    let status = raw.get("status");
    let pending = raw.get("pendingRuntimeRequest");
    let background = raw.get("pendingBackgroundTasks");
    if activity.is_none() && status.is_none() && pending.is_none() && background.is_none() {
        return None;
    }
    Some(
        activity.is_some_and(|value| value.as_str().is_some_and(|s| !s.is_empty()))
            || status
                .and_then(Value::as_str)
                .is_some_and(|s| LIVE_THREAD_STATUSES.contains(&s))
            || pending.is_some_and(Value::is_object)
            || background
                .and_then(Value::as_array)
                .is_some_and(|tasks| !tasks.is_empty()),
    )
}

/// The sidebar nesting parent one thread-shaped object names,
/// before the live-shell gate: outer `None` when the object
/// carries no lineage and no delegated parent at all, inner `None`
/// when it names no sidebar parent (fork, side chat, workflow
/// step). `lineage` is a complete sub-object on every wire shape
/// that carries it, so its presence always decides.
fn nesting_parent_in(raw: &Value) -> Option<Option<String>> {
    if let Some(delegated) = raw.get("delegatedFrom").filter(|v| v.is_object()) {
        if let (Some(environment), Some(thread)) = (
            delegated.get("environmentId").and_then(non_empty_str),
            delegated.get("threadId").and_then(non_empty_str),
        ) {
            // The parent lives on another environment; scope it
            // there so the raw id can never adopt a same-id local
            // thread. `tree::scoped` with an empty primary encodes
            // any non-empty environment as a linked key.
            return Some(Some(crate::tree::scoped("", &environment, &thread)));
        }
    }
    let lineage = raw.get("lineage").filter(|v| v.is_object())?;
    let nests = lineage.get("relationshipToParent").and_then(Value::as_str) == Some("subagent")
        && lineage.get("sideChat").and_then(Value::as_bool) != Some(true)
        && lineage.get("workflowStep").and_then(Value::as_bool) != Some(true);
    Some(if nests {
        lineage.get("parentThreadId").and_then(non_empty_str)
    } else {
        None
    })
}

/// The sidebar nesting parent named by one thread-shaped object
/// (see the module docs), as a present-key patch over `parent_id`.
/// When the object carries authoritative shell evidence the
/// live-shell gate decides: a live shell records the named parent,
/// an idle shell clears it. With no shell evidence (a partial
/// update or a projection thread) the patch leaves any previously
/// learned link untouched instead of clearing a legitimate one.
fn parent_id_in(raw: &Value) -> Option<Option<String>> {
    let candidate = nesting_parent_in(raw)?;
    match live_shell_in(raw) {
        None => None,
        Some(true) => Some(candidate),
        Some(false) => Some(None),
    }
}

/// Failure state read from one thread-shaped object: a present
/// `status` string decides alone (`"failed"` or not); absent that,
/// a present `lastError` decides (non-empty means failed, an
/// explicit clear means not). Outer `None` leaves the merged value
/// untouched (projection threads carry neither field).
fn failed_in(raw: &Value) -> Option<bool> {
    if let Some(status) = raw.get("status").and_then(Value::as_str) {
        return Some(status == "failed");
    }
    raw.get("lastError")
        .map(|value| non_empty_str(value).is_some())
}

/// Title-regeneration state read from one thread-shaped object: a
/// `titleRegeneration` object arms it and any other present value
/// (the server strikes an explicit null on completion) clears it.
/// Outer `None` leaves the merged value untouched (partial payloads
/// that do not name the key).
fn regenerating_in(raw: &Value) -> Option<bool> {
    raw.get("titleRegeneration")
        .map(|value| value.is_object())
}

/// Whether a thread-shaped object names no latest run: a present
/// `latestRunId` that is null, empty, or not a string. An absent key
/// (older/partial payloads) leaves the question open, so the flat
/// run stamps decide by their own presence.
fn latest_run_absent(raw: &Value) -> bool {
    match raw.get("latestRunId") {
        None => false,
        Some(value) => value
            .as_str()
            .is_none_or(|id| id.trim().is_empty()),
    }
}

/// Patch from a shell row, projection thread, `thread.*` payload, or run
/// payload: every metadata field those shapes carry. Absent keys stay
/// absent in the patch, so partial payloads preserve merged values.
pub(super) fn patch_from_thread_object(raw: &Value) -> MetaPatch {
    let selection = raw.get("modelSelection").filter(|v| v.is_object());
    let mut patch = MetaPatch {
        runtime_mode: present_string(raw, "runtimeMode"),
        interaction_mode: present_string(raw, "interactionMode"),
        branch: present_string(raw, "branch"),
        worktree: present_string(raw, "worktreePath"),
        parent_id: parent_id_in(raw),
        driver: present_string(raw, "driver"),
        created_at: present_string(raw, "createdAt"),
        latest_user_message_at: present_stamp_ms(raw, "latestUserMessageAt"),
        latest_run_requested_at: present_stamp_ms(raw, "latestRunRequestedAt"),
        latest_run_started_at: present_stamp_ms(raw, "latestRunStartedAt"),
        latest_run_completed_at: present_stamp_ms(raw, "latestRunCompletedAt"),
        settled: settled_in(raw),
        failed: failed_in(raw),
        regenerating: regenerating_in(raw),
        ..MetaPatch::default()
    };
    // No latest run named: stale flat run stamps beside the null id
    // must not resurrect a run the web would read as absent.
    if latest_run_absent(raw) {
        patch.latest_run_requested_at = Some(None);
        patch.latest_run_started_at = Some(None);
        patch.latest_run_completed_at = Some(None);
    }
    // The selection's instance is the provider when the object itself does
    // not name one (run payloads name both; either route agrees there).
    patch.provider = present_string(raw, "providerInstanceId")
        .or_else(|| selection.and_then(selection_provider).map(Some));
    if let Some(selection) = selection {
        patch.model = Some(selection.get("model").and_then(non_empty_str));
        patch.effort = Some(selection_effort(selection));
    }
    patch
}

/// A patch carrying only the failure state of one run-shaped
/// payload, for folding a projection's latest run into the merged
/// metadata without letting the run rewrite the thread's provider
/// or model fields.
pub(super) fn failed_patch_from_run(raw: &Value) -> MetaPatch {
    MetaPatch {
        failed: failed_in(raw),
        ..MetaPatch::default()
    }
}

/// Whether a pending runtime request of this kind leaves the thread
/// waiting on the user. Mirrors the client-runtime shell derivation
/// (`hasPendingApprovals || hasPendingUserInput`): every pending kind
/// counts except `auth_refresh`, which no user action resolves.
pub(super) fn waiting_kind(kind: &str) -> bool {
    kind != "auth_refresh"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn applied(base: ThreadMeta, raw: &Value) -> ThreadMeta {
        let mut meta = base;
        patch_from_thread_object(raw).apply(&mut meta);
        meta
    }

    #[test]
    fn full_shell_row_fills_every_field() {
        let raw = json!({
            "providerInstanceId": "codex_personal",
            "modelSelection": {
                "instanceId": "codex_personal", "model": "gpt-5-codex",
                "options": [{"id": "reasoningEffort", "value": "high"}]
            },
            "runtimeMode": "full-access",
            "interactionMode": "plan",
            "branch": "feat/thread-meta",
            "worktreePath": "/repo/wt-1",
            "settledOverride": "active",
            "settledAt": null
        });
        let meta = applied(ThreadMeta::default(), &raw);
        assert_eq!(meta.provider.as_deref(), Some("codex_personal"));
        assert_eq!(meta.model.as_deref(), Some("gpt-5-codex"));
        assert_eq!(meta.effort.as_deref(), Some("high"));
        assert_eq!(meta.runtime_mode.as_deref(), Some("full-access"));
        assert_eq!(meta.interaction_mode.as_deref(), Some("plan"));
        assert_eq!(meta.branch.as_deref(), Some("feat/thread-meta"));
        assert_eq!(meta.worktree.as_deref(), Some("/repo/wt-1"));
        assert!(!meta.settled);
        assert!(!meta.waiting);
    }

    #[test]
    fn effort_reads_legacy_object_forms() {
        for options in [json!({"effort": "max"}), json!({"reasoningEffort": "low"})] {
            let raw = json!({
                "modelSelection": {"provider": "claudeAgent", "model": "opus", "options": options}
            });
            let meta = applied(ThreadMeta::default(), &raw);
            assert_eq!(meta.provider.as_deref(), Some("claudeAgent"));
            assert!(meta.effort.is_some(), "{meta:?}");
        }
        // Canonical array with the plain `effort` id.
        let raw = json!({
            "modelSelection": {"instanceId": "codex", "model": "m",
                               "options": [{"id": "effort", "value": "xhigh"}]}
        });
        assert_eq!(
            applied(ThreadMeta::default(), &raw).effort.as_deref(),
            Some("xhigh")
        );
        // No effort option: a present selection clears a stale effort.
        let base = ThreadMeta {
            effort: Some("high".to_string()),
            ..ThreadMeta::default()
        };
        let raw = json!({"modelSelection": {"instanceId": "codex", "model": "m"}});
        assert_eq!(applied(base, &raw).effort, None);
    }

    #[test]
    fn partial_patch_preserves_unnamed_fields_and_null_clears() {
        let base = ThreadMeta {
            provider: Some("codex".to_string()),
            model: Some("gpt-5".to_string()),
            effort: Some("high".to_string()),
            runtime_mode: Some("auto".to_string()),
            interaction_mode: Some("default".to_string()),
            branch: Some("main".to_string()),
            worktree: Some("/repo/wt".to_string()),
            waiting: true,
            settled: true,
            ..ThreadMeta::default()
        };
        // A run-shaped payload names only provider + selection: mode,
        // branch, worktree, waiting, and settled all survive.
        let raw = json!({
            "providerInstanceId": "claudeAgent",
            "modelSelection": {"instanceId": "claudeAgent", "model": "opus",
                               "options": [{"id": "reasoningEffort", "value": "low"}]}
        });
        let meta = applied(base.clone(), &raw);
        assert_eq!(meta.provider.as_deref(), Some("claudeAgent"));
        assert_eq!(meta.model.as_deref(), Some("opus"));
        assert_eq!(meta.runtime_mode.as_deref(), Some("auto"));
        assert_eq!(meta.branch.as_deref(), Some("main"));
        assert_eq!(meta.worktree.as_deref(), Some("/repo/wt"));
        assert!(meta.waiting && meta.settled);
        // Explicit nulls clear branch/worktree; absent keys do not.
        let raw = json!({"branch": null, "worktreePath": null, "runtimeMode": "plan"});
        let meta = applied(base, &raw);
        assert_eq!(meta.branch, None);
        assert_eq!(meta.worktree, None);
        assert_eq!(meta.runtime_mode.as_deref(), Some("plan"));
        assert_eq!(meta.model.as_deref(), Some("gpt-5"));
    }

    #[test]
    fn settled_decided_by_override_alone() {
        let settled = |raw: Value| applied(ThreadMeta::default(), &raw).settled;
        assert!(settled(
            json!({"settledOverride": "settled", "settledAt": "2026-01-01T00:00:00Z"})
        ));
        assert!(settled(
            json!({"settledOverride": "settled", "settledAt": null})
        ));
        assert!(!settled(
            json!({"settledOverride": "active", "settledAt": null})
        ));
        assert!(!settled(
            json!({"settledOverride": null, "settledAt": "2026-01-01T00:00:00Z"})
        ));
        // settledAt alone never settles (canonical client semantics).
        assert!(!settled(json!({"settledAt": "2026-01-01T00:00:00Z"})));
        assert!(!settled(json!({"settledAt": null})));
        // Absent override: the patch leaves the merged value alone.
        let base = ThreadMeta {
            settled: true,
            ..ThreadMeta::default()
        };
        assert!(applied(base.clone(), &json!({"title": "x"})).settled);
        assert!(applied(base, &json!({"settledAt": null})).settled);
    }

    #[test]
    fn waiting_kinds_exclude_only_auth_refresh() {
        for kind in [
            "command",
            "file-read",
            "file-change",
            "mcp-elicitation",
            "permission",
            "dynamic_tool_call",
            "user_input",
            "future_kind",
        ] {
            assert!(waiting_kind(kind), "{kind}");
        }
        assert!(!waiting_kind("auth_refresh"));
    }

    #[test]
    fn parent_id_is_the_sidebar_nesting_parent_only() {
        let parent = |raw: Value| applied(ThreadMeta::default(), &raw).parent_id;
        let subagent = json!({
            "parentThreadId": "p1", "relationshipToParent": "subagent", "rootThreadId": "p1"
        });
        // A live shell subagent nests under its parent: any one of
        // the isLiveSubagentShell clauses makes the shell live.
        for shell in [
            json!({"status": "running"}),
            json!({"status": "preparing"}),
            json!({"status": "waiting"}),
            json!({"status": "idle", "activityRunStatus": "running"}),
            json!({"status": "idle",
                   "pendingRuntimeRequest": {"id": "q1", "kind": "command"}}),
            json!({"status": "idle", "pendingBackgroundTasks": [{"taskId": "bg1"}]}),
        ] {
            let mut raw = shell;
            raw["lineage"] = subagent.clone();
            assert_eq!(parent(raw), Some("p1".to_string()));
        }
        // An idle shell is not live: no nesting, even though the
        // lineage names a subagent parent.
        for shell in [
            json!({"status": "idle", "pendingRuntimeRequest": null}),
            json!({"status": "idle", "activityRunStatus": null,
                   "pendingRuntimeRequest": null, "pendingBackgroundTasks": []}),
            json!({"status": "failed", "pendingRuntimeRequest": null}),
        ] {
            let mut raw = shell;
            raw["lineage"] = subagent.clone();
            assert_eq!(parent(raw), None);
        }
        // Forks, side chats, and workflow steps name a parent in
        // lineage but stay top-level in the sidebar, live or not.
        for lineage in [
            json!({"parentThreadId": "p1", "relationshipToParent": "fork", "rootThreadId": "p1"}),
            json!({"parentThreadId": "p1", "relationshipToParent": "subagent",
                   "rootThreadId": "p1", "sideChat": true}),
            json!({"parentThreadId": "p1", "relationshipToParent": "subagent",
                   "rootThreadId": "p1", "workflowStep": true}),
            json!({"parentThreadId": null, "relationshipToParent": null, "rootThreadId": "t1"}),
        ] {
            assert_eq!(
                parent(json!({"lineage": lineage, "status": "running"})),
                None
            );
        }
        // No shell evidence (a partial update or a projection
        // thread): the learned link is preserved, never cleared,
        // and a first sighting establishes nothing.
        let base = ThreadMeta {
            parent_id: Some("p1".to_string()),
            ..ThreadMeta::default()
        };
        for raw in [
            json!({"title": "x"}),
            json!({"lineage": subagent.clone()}),
            json!({"lineage": {"parentThreadId": "p2", "relationshipToParent": "fork",
                               "rootThreadId": "p2"}}),
        ] {
            assert_eq!(
                applied(base.clone(), &raw).parent_id,
                Some("p1".to_string()),
                "{raw}"
            );
        }
        assert_eq!(parent(json!({"lineage": subagent.clone()})), None);
        // An authoritative idle shell does clear a previously
        // learned link.
        let mut idle = json!({"status": "idle", "pendingRuntimeRequest": null});
        idle["lineage"] = subagent.clone();
        assert_eq!(applied(base, &idle).parent_id, None);
        // A delegated task names its other-environment parent,
        // scoped there rather than as a raw local id — gated on
        // live shell evidence like any subagent.
        let delegated = |shell: Value| {
            let mut raw = shell;
            raw["delegatedFrom"] = json!({
                "environmentId": "env-peer", "threadId": "remote-parent",
                "title": "Remote parent"
            });
            raw["lineage"] = json!({
                "parentThreadId": null, "relationshipToParent": "subagent",
                "rootThreadId": "t1"
            });
            parent(raw)
        };
        assert_eq!(
            delegated(json!({"status": "running"})),
            Some(crate::tree::scoped("", "env-peer", "remote-parent"))
        );
        assert_eq!(
            delegated(json!({"status": "idle", "pendingRuntimeRequest": null})),
            None
        );
    }

    #[test]
    fn regenerating_follows_title_regeneration_object() {
        let regen = |raw: Value| applied(ThreadMeta::default(), &raw).regenerating;
        assert!(regen(json!({
            "titleRegeneration": {"requestId": "q1", "startedAt": "2026-01-01T00:00:00Z"}
        })));
        assert!(!regen(json!({"titleRegeneration": null})));
        assert!(!regen(json!({"title": "x"})));
        // Explicit null clears an armed regeneration; an absent key
        // preserves it (partial payloads must not stale the flag).
        let base = ThreadMeta {
            regenerating: true,
            ..ThreadMeta::default()
        };
        assert!(!applied(
            base.clone(),
            &json!({"titleRegeneration": null})
        )
        .regenerating);
        assert!(applied(base, &json!({"title": "x"})).regenerating);
    }

    #[test]
    fn created_at_and_failed_follow_their_wire_fields() {
        let meta = applied(
            ThreadMeta::default(),
            &json!({"createdAt": "2026-01-02T03:04:05Z", "status": "failed",
                    "lastError": "boom"}),
        );
        assert_eq!(meta.created_at.as_deref(), Some("2026-01-02T03:04:05Z"));
        assert!(meta.failed);
        // A non-failed status decides alone, even with a stale error.
        let meta = applied(
            ThreadMeta {
                failed: true,
                ..ThreadMeta::default()
            },
            &json!({"status": "idle", "lastError": "boom"}),
        );
        assert!(!meta.failed);
        // No status string: lastError decides; explicit null clears.
        let meta = applied(
            ThreadMeta {
                failed: true,
                ..ThreadMeta::default()
            },
            &json!({"lastError": null}),
        );
        assert!(!meta.failed);
        // Neither field (a projection thread) preserves prior state.
        let meta = applied(
            ThreadMeta {
                failed: true,
                created_at: Some("2026-01-01T00:00:00Z".to_string()),
                ..ThreadMeta::default()
            },
            &json!({"title": "x"}),
        );
        assert!(meta.failed);
        assert_eq!(meta.created_at.as_deref(), Some("2026-01-01T00:00:00Z"));
        // The run-only patch reads failure without touching the rest.
        let mut meta = ThreadMeta {
            provider: Some("codex".to_string()),
            failed: false,
            ..ThreadMeta::default()
        };
        failed_patch_from_run(&json!({"id": "r1", "status": "failed"})).apply(&mut meta);
        assert!(meta.failed);
        assert_eq!(meta.provider.as_deref(), Some("codex"));
    }

    #[test]
    fn driver_lookup_maps_instance_and_clears_stale_derivations() {
        let lookup = |instance: &str| match instance {
            "codex" => Some("codex".to_string()),
            _ => None,
        };
        let mut meta = ThreadMeta::default();
        patch_from_thread_object(&json!({"providerInstanceId": "codex"}))
            .apply_with_driver_lookup(&mut meta, &lookup);
        assert_eq!(meta.driver.as_deref(), Some("codex"));
        // Provider changes to an unmapped instance: derivation clears.
        patch_from_thread_object(&json!({"providerInstanceId": "mystery"}))
            .apply_with_driver_lookup(&mut meta, &lookup);
        assert_eq!(meta.provider.as_deref(), Some("mystery"));
        assert_eq!(meta.driver, None);
        // A wire-named driver stands when no evidence maps it.
        let mut meta = ThreadMeta::default();
        patch_from_thread_object(&json!({"providerInstanceId": "mystery", "driver": "pi"}))
            .apply_with_driver_lookup(&mut meta, &lookup);
        assert_eq!(meta.driver.as_deref(), Some("pi"));
    }

    #[test]
    fn activity_stamps_follow_shell_keys_and_survive_partial_patches() {
        let ms = |stamp: &str| {
            stamp
                .parse::<jiff::Timestamp>()
                .expect("iso parses")
                .as_millisecond()
        };
        // A full v2 shell row fills every activity stamp, parsed to
        // epoch milliseconds at decode.
        let base = applied(
            ThreadMeta::default(),
            &json!({
                "createdAt": "2026-12-01T00:00:00Z",
                "latestUserMessageAt": "2026-12-11T10:00:00Z",
                "latestRunId": "r9",
                "latestRunRequestedAt": "2026-12-12T09:00:00Z",
                "latestRunStartedAt": "2026-12-12T09:30:00Z",
                "latestRunCompletedAt": "2026-12-12T10:00:00Z",
            }),
        );
        assert_eq!(
            base.activity.as_deref(),
            Some(&ActivityStamps {
                latest_user_message_at: Some(ms("2026-12-11T10:00:00Z")),
                latest_run_requested_at: Some(ms("2026-12-12T09:00:00Z")),
                latest_run_started_at: Some(ms("2026-12-12T09:30:00Z")),
                latest_run_completed_at: Some(ms("2026-12-12T10:00:00Z")),
            })
        );
        // A present but unparseable stamp clears only its own field.
        let meta = applied(base.clone(), &json!({"latestUserMessageAt": "junk"}));
        assert_eq!(
            meta.activity.as_deref().and_then(|a| a.latest_user_message_at),
            None
        );
        assert_eq!(
            meta.activity
                .as_deref()
                .and_then(|a| a.latest_run_completed_at),
            Some(ms("2026-12-12T10:00:00Z"))
        );
        // Partial payloads that name none of the shell activity keys
        // preserve all four: an app-thread projection/`thread.*`
        // shape, a shell row naming only its title, and a run payload
        // carrying its own (non-flat) time keys — a superseded run
        // must not overwrite or clear the shell stamps.
        for raw in [
            json!({"id": "t1", "title": "x", "createdAt": "2026-12-01T00:00:00Z"}),
            json!({"id": "r10", "status": "completed",
                   "requestedAt": "2027-01-01T00:00:00Z",
                   "startedAt": "2027-01-01T00:01:00Z",
                   "completedAt": "2027-01-01T00:02:00Z"}),
            json!({"title": "renamed"}),
        ] {
            assert_eq!(applied(base.clone(), &raw), base, "{raw}");
        }
        // An explicit null clears only its own stamp.
        let meta = applied(
            base.clone(),
            &json!({"latestUserMessageAt": null}),
        );
        assert_eq!(
            meta.activity.as_deref().and_then(|a| a.latest_user_message_at),
            None
        );
        assert_eq!(
            meta.activity
                .as_deref()
                .and_then(|a| a.latest_run_completed_at),
            Some(ms("2026-12-12T10:00:00Z")),
            "run stamps survive a user-stamp clear"
        );
        // `latestRunId: null` names no latest run: the run trio
        // clears even when stale flat stamps ride beside it, while
        // the user stamp still merges by its own key.
        let meta = applied(
            base.clone(),
            &json!({
                "latestRunId": null,
                "latestRunRequestedAt": "2026-12-12T09:00:00Z",
                "latestRunStartedAt": "2026-12-12T09:30:00Z",
                "latestRunCompletedAt": "2026-12-12T10:00:00Z",
                "latestUserMessageAt": "2026-12-12T08:00:00Z",
            }),
        );
        assert_eq!(
            meta.activity.as_deref(),
            Some(&ActivityStamps {
                latest_run_requested_at: None,
                latest_run_started_at: None,
                latest_run_completed_at: None,
                latest_user_message_at: Some(ms("2026-12-12T08:00:00Z")),
            })
        );
        // The run-only failure patch never touches activity stamps.
        let mut meta = base;
        failed_patch_from_run(&json!({"id": "r9", "status": "failed"})).apply(&mut meta);
        assert!(meta.failed);
        assert_eq!(
            meta.activity
                .as_deref()
                .and_then(|a| a.latest_run_completed_at),
            Some(ms("2026-12-12T10:00:00Z"))
        );
    }
}
