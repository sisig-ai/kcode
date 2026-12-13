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

use super::ThreadMeta;
use serde_json::Value;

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
    settled: Option<bool>,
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
        if let Some(value) = self.settled {
            meta.settled = value;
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
        settled: settled_in(raw),
        ..MetaPatch::default()
    };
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
}
