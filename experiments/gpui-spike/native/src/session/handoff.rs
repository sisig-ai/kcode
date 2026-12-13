//! Provider-switch policy for one selected thread: whether the thread
//! has started, and whether its provider may be switched via handoff.
//!
//! Pure decoding over the raw selected-subscription values
//! `decode::State::thread` consumes (the `snapshot` envelope carrying
//! `projection`, or a bare projection object). No state is kept here;
//! the actor owns the previous tuple and folds incremental events
//! through [`update`].
//!
//! The rules transcribe the Electron/client-runtime originals:
//!
//! - `started` follows `threadHasStarted`
//!   (`apps/web/src/lib/chatThreadActions.ts`): shell `latestRun != null
//!   || itemCount > 0 || runtime != null`, read over the projection
//!   equivalents — a presented latest run (`latestUnheldRun` in
//!   `packages/shared/src/orchestrationV2ThreadError.ts`: queued-held
//!   runs and cancelled-before-start runs outlived by an earlier run
//!   do not present), any timeline row (`messages` / `turnItems` /
//!   `visibleTurnItems`), or a held pull-request watch
//!   (`deriveThreadStructureRuntime` in
//!   `packages/client-runtime/src/state/threadExecution.ts` stays
//!   non-null on background work alone; with no presented run the only
//!   holding work `derivePendingBackgroundWork` returns is a PR watch).
//!   The usage-limit presented-run retention is not replicated: it
//!   returns a run from the same list, and a list holding such a run
//!   already presents through the unheld rule or its error timeline
//!   row, so the boolean outcome does not change.
//! - `supports_handoff` follows `threadSupportsProviderHandoff`
//!   (`packages/client-runtime/src/state/threadWorkflows.ts`) exactly,
//!   including `resolveThreadProviderSession` and
//!   `resolveActiveThreadRun`: the last active run in array order
//!   (`preparing`/`starting`/`running`/`waiting`) chooses the provider
//!   thread ahead of `thread.activeProviderThreadId`; a thread found
//!   that way (or the first thread attached to this app thread with a
//!   session) resolves its session by id, and a missing session there
//!   is final (no fallback). Only with no attached session does the
//!   live-session `findLast` fallback run. With no session at all, an
//!   active run blocks handoff, a `v1_import` thread or a thread with
//!   no runs allows it, and otherwise the detached-thread match
//!   (active provider thread of this app thread on the selection's
//!   instance) decides.
//! - `runtime_instance` is the exact instance lock evidence
//!   behind `getStartedThreadModelChangeBlockReason`
//!   (`apps/web/src/components/ChatView.logic.ts`, fed by
//!   `useComposerSelection.ts` with `hasStartedSession =
//!   activeRuntime !== null`): `deriveThreadStructureRuntime`
//!   (`packages/client-runtime/src/state/threadExecution.ts`) is
//!   non-null exactly when a run presents or a pull-request watch
//!   holds, and its `providerInstanceId` is
//!   `projection.thread.providerInstanceId`. With a runtime and
//!   no handoff support, any other instance is blocked —
//!   same-driver instances included — while same-instance
//!   model/effort edits stay allowed. With no runtime there is
//!   no instance lock: a merely started (timeline-only) thread
//!   keeps the driver lock alone, so a same-driver instance
//!   stays selectable there. The anchor falls back to
//!   `thread.modelSelection.instanceId` when the thread names
//!   no provider instance (the `lockedInstanceId` fallback in
//!   `ChatView.tsx`), and is `None` when a runtime names
//!   neither.
//!
//! Bounded snapshots (`hasMoreHistory: true`, accepted via
//! `acceptBoundedSnapshot`) window only the timeline: the server's
//! `buildBoundedThreadProjection`
//! (`apps/server/src/orchestration-v2/threadHistoryPaging.ts`) spreads
//! the full control projection and replaces only `messages` /
//! `turnItems` / `visibleTurnItems`. `runs`, `providerSessions`, and
//! `providerThreads` therefore stay complete to judge from, and a
//! bounded snapshot with empty control state is a genuinely unstarted
//! thread — never a blanket `started = true` on empty evidence. A
//! bounded envelope whose projection omits `runs` entirely is
//! incomplete evidence and yields `None`.
//!
//! Fail-closed edges: a resolved session whose
//! `capabilities.sessions.supportsProviderSwitchingViaHandoff` is
//! missing or not `true` does not support handoff, and malformed
//! identity fields (absent thread id, absent instance id) never match
//! the detached rule. [`update`] likewise never grants handoff from
//! incremental data alone.
//!
//! Limitations: the shell-row inputs to `threadHasStarted` (shell
//! `itemCount`, shell runtime) are approximated by their projection
//! equivalents above; a thread whose only evidence lives in the shell
//! row is invisible here until a snapshot names it. Timestamps compare
//! as ISO strings, matching the server's UTC wire format.
//! `Event::Policy` forwards all three fields to the picker, so
//! the actor gate and the UI lock apply the same instance rule.

use serde_json::Value;

/// Run statuses `resolveActiveThreadRun` treats as active.
const ACTIVE_RUN_STATUSES: [&str; 4] = ["preparing", "starting", "running", "waiting"];

/// `(started, supports_handoff, runtime_instance)`: whether the
/// thread has started, whether it may switch provider via
/// handoff, and — when a runtime exists — the exact provider
/// instance it is locked to (see the module docs).
pub(super) type Policy = (bool, bool, Option<String>);

/// Evaluate the [`Policy`] from one selected thread snapshot
/// value (the same envelope `decode::State::thread` accepts:
/// `kind: "snapshot"` with a `projection`, a bare projection, or
/// a direct projection object). Returns `None` for incremental
/// events, markers, and values without a usable projection, so
/// the caller keeps its previous policy instead of guessing.
pub(super) fn policy(raw: &Value) -> Option<Policy> {
    let projection = snapshot_projection(raw)?;
    let thread = projection.get("thread").filter(|v| v.is_object())?;
    let runs = projection
        .get("runs")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    // A bounded snapshot always carries the full runs list (see the
    // module docs); its absence is incomplete evidence, not an empty
    // thread.
    if is_bounded(raw) && projection.get("runs").is_none() {
        return None;
    }
    let started = thread_started(projection, thread, runs);
    let supports_handoff = thread_supports_handoff(projection, thread, runs);
    let runtime_instance = runtime_instance_lock(thread, runs);
    Some((started, supports_handoff, runtime_instance))
}

/// The exact instance a runtime is locked to: the thread's
/// `providerInstanceId`, falling back to its model selection's
/// instance. `Some` only when a runtime exists (a presented run
/// or a held pull-request watch, the `deriveThreadStructureRuntime`
/// non-null condition) and one of those names an instance.
fn runtime_instance_lock(thread: &Value, runs: &[Value]) -> Option<String> {
    if presented_latest_run(runs).is_none() && !pull_request_watch_holds(thread) {
        return None;
    }
    payload_instance(thread)
}

/// The provider instance a thread- or run-shaped payload names:
/// its `providerInstanceId`, else its model selection's instance
/// (`instanceId`, or the legacy `provider`/`providerId` spelling).
fn payload_instance(payload: &Value) -> Option<String> {
    let named = |value: &Value, key: &str| {
        str_field(value, key)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_string)
    };
    named(payload, "providerInstanceId").or_else(|| {
        payload.get("modelSelection").and_then(|selection| {
            ["instanceId", "provider", "providerId"]
                .iter()
                .find_map(|key| named(selection, key))
        })
    })
}

/// Fold one raw selected-subscription value into the previous policy.
/// A snapshot replaces the policy outright (see [`policy`]). For
/// incremental events the policy only ever ratchets: timeline events
/// prove the thread started without touching handoff, an active run
/// naming a provider thread or a provider-thread/switch event revokes
/// handoff (the session behind it is not resolved here, so the actor
/// needs snapshot renewal — a resubscribe — before handoff can be
/// granted again), and a session event keeps a previously granted
/// handoff only when the payload itself still reports the capability
/// on a live session. Unknown and malformed values keep `previous`
/// unchanged. The actor must reset `previous` to
/// `(false, false, None)` on every selection change. The
/// runtime instance anchor ratchets with an active run event
/// naming an instance (an active run presents, so a runtime
/// exists); every other incremental event keeps the previous
/// anchor for snapshot renewal to correct.
pub(super) fn update(raw: &Value, previous: Policy) -> Policy {
    if let Some(snapshot) = policy(raw) {
        return snapshot;
    }
    let Some(event) = raw.get("event").filter(|v| v.is_object()) else {
        return previous;
    };
    let Some(kind) = event.get("type").and_then(Value::as_str) else {
        return previous;
    };
    let payload = event.get("payload").filter(|v| v.is_object());
    let has_id = payload.is_some_and(|p| {
        p.get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| !id.is_empty())
    });
    match kind {
        "message.updated" | "turn-item.updated" => {
            if has_id {
                (true, previous.1, previous.2.clone())
            } else {
                previous
            }
        }
        "run.created" | "run.updated" => {
            let Some(payload) = payload else {
                return previous;
            };
            if !has_id {
                return previous;
            }
            let status = payload
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let names_provider_thread = payload
                .get("providerThreadId")
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty());
            let supports = if ACTIVE_RUN_STATUSES.contains(&status) && names_provider_thread {
                false
            } else {
                previous.1
            };
            let runtime_instance = match payload_instance(payload) {
                Some(instance) if ACTIVE_RUN_STATUSES.contains(&status) => Some(instance),
                _ => previous.2.clone(),
            };
            (true, supports, runtime_instance)
        }
        "provider-session.attached" | "provider-session.updated" => {
            let Some(payload) = payload else {
                return previous;
            };
            if !has_id {
                return previous;
            }
            let live = !matches!(
                payload.get("status").and_then(Value::as_str),
                Some("stopped") | Some("error")
            );
            let supports = previous.1 && live && supports_handoff_capability(payload) == Some(true);
            (previous.0, supports, previous.2.clone())
        }
        "provider-session.detached" => {
            let named = payload.is_some_and(|p| {
                p.get("providerSessionId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| !id.is_empty())
            });
            if named {
                (previous.0, false, previous.2.clone())
            } else {
                previous
            }
        }
        "provider-thread.updated" => {
            if has_id {
                (previous.0, false, previous.2.clone())
            } else {
                previous
            }
        }
        "thread.created" | "thread.provider-switched" | "thread.model-selection-updated" => {
            if has_id {
                (previous.0, false, previous.2.clone())
            } else {
                previous
            }
        }
        _ => previous,
    }
}

/// The projection of a snapshot value: `projection`, or
/// `snapshot.projection`, mirroring `decode`'s extraction. Event,
/// marker, and unknown-kind envelopes carry no snapshot policy.
fn snapshot_projection(raw: &Value) -> Option<&Value> {
    match raw.get("kind").and_then(Value::as_str) {
        Some("snapshot") => raw.get("projection").filter(|v| v.is_object()).or_else(|| {
            raw.get("snapshot")
                .and_then(|s| s.get("projection"))
                .filter(|v| v.is_object())
        }),
        Some(_) => None,
        None => raw
            .get("projection")
            .filter(|v| v.is_object())
            .or_else(|| {
                raw.get("snapshot")
                    .and_then(|s| s.get("projection"))
                    .filter(|v| v.is_object())
            })
            .or_else(|| {
                // A direct projection object (no envelope).
                if raw.get("thread").is_some_and(Value::is_object)
                    && raw.get("runs").is_some_and(Value::is_array)
                {
                    Some(raw)
                } else {
                    None
                }
            }),
    }
}

/// Whether the envelope advertises older history (a bounded window).
fn is_bounded(raw: &Value) -> bool {
    raw.get("hasMoreHistory").and_then(Value::as_bool) == Some(true)
}

fn str_field<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn non_empty_array(projection: &Value, key: &str) -> bool {
    projection
        .get(key)
        .and_then(Value::as_array)
        .is_some_and(|list| !list.is_empty())
}

/// `threadHasStarted` over projection evidence: a presented latest
/// run, any timeline row, or a held pull-request watch.
fn thread_started(projection: &Value, thread: &Value, runs: &[Value]) -> bool {
    if presented_latest_run(runs).is_some() {
        return true;
    }
    if non_empty_array(projection, "messages")
        || non_empty_array(projection, "turnItems")
        || non_empty_array(projection, "visibleTurnItems")
    {
        return true;
    }
    pull_request_watch_holds(thread)
}

/// The latest unheld run (`latestUnheldRun`): highest ordinal among
/// runs that are not queued-held and not cancelled-before-start runs
/// outlived by an earlier run. A missing ordinal falls back to array
/// position, preserving order.
fn presented_latest_run(runs: &[Value]) -> Option<&Value> {
    let mut latest: Option<(i64, &Value)> = None;
    for (index, run) in runs.iter().enumerate() {
        if run.get("status").and_then(Value::as_str) == Some("queued")
            && run.get("queueHeld").and_then(Value::as_bool) == Some(true)
        {
            continue;
        }
        let ordinal = run
            .get("ordinal")
            .and_then(Value::as_i64)
            .unwrap_or(index as i64);
        if outlived_before_start(run, ordinal, runs) {
            continue;
        }
        if latest.is_none_or(|(best, _)| ordinal > best) {
            latest = Some((ordinal, run));
        }
    }
    latest.map(|(_, run)| run)
}

/// A cancelled run that never started (`startedAt` null) whose
/// cancellation is preceded by an earlier, non-queued run still open
/// at that moment presents as outlived and never as latest.
fn outlived_before_start(run: &Value, ordinal: i64, runs: &[Value]) -> bool {
    if run.get("status").and_then(Value::as_str) != Some("cancelled") {
        return false;
    }
    if run.get("startedAt").is_some_and(|v| !v.is_null()) {
        return false;
    }
    let Some(cancelled_at) = str_field(run, "completedAt") else {
        return false;
    };
    runs.iter().enumerate().any(|(index, earlier)| {
        let earlier_ordinal = earlier
            .get("ordinal")
            .and_then(Value::as_i64)
            .unwrap_or(index as i64);
        earlier_ordinal < ordinal
            && earlier.get("status").and_then(Value::as_str) != Some("queued")
            && earlier
                .get("completedAt")
                .and_then(Value::as_str)
                .is_none_or(|completed| completed >= cancelled_at)
    })
}

/// Whether a pull-request watch holds the thread with no presented
/// run (the only background work that yields a runtime then): a watch
/// that is not stack-dismissed and not finished awaiting a merge.
fn pull_request_watch_holds(thread: &Value) -> bool {
    let Some(links) = thread.get("pullRequests").and_then(Value::as_array) else {
        return false;
    };
    links.iter().any(|link| {
        let Some(watch) = link.get("watch").filter(|v| v.is_object()) else {
            return false;
        };
        if watch.get("source").and_then(Value::as_str) == Some("stack-dismissed") {
            return false;
        }
        let finished = watch.get("checksPending").and_then(Value::as_bool) == Some(false)
            && watch.get("until").and_then(Value::as_str) != Some("merged")
            && link.pointer("/snapshot/state").and_then(Value::as_str) != Some("merged");
        !finished
    })
}

/// `resolveActiveThreadRun`: the last active run in array order.
fn resolve_active_run(runs: &[Value]) -> Option<&Value> {
    runs.iter().rev().find(|run| {
        run.get("status")
            .and_then(Value::as_str)
            .is_some_and(|status| ACTIVE_RUN_STATUSES.contains(&status))
    })
}

fn array_field<'a>(projection: &'a Value, key: &str) -> &'a [Value] {
    // Lifetime tied to `projection` deliberately: callers borrow the
    // projection's lists while naming keys from other values.
    projection
        .get(key)
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or(&[])
}

/// `supportsProviderSwitchingViaHandoff` of one session payload,
/// `Some` only on an exact boolean `true`.
fn supports_handoff_capability(session: &Value) -> Option<bool> {
    session
        .pointer("/capabilities/sessions/supportsProviderSwitchingViaHandoff")
        .and_then(Value::as_bool)
}

/// `threadSupportsProviderHandoff`, transcribed: resolved session
/// capability first, then the active-run block, the `v1_import` /
/// no-runs allowance, and the detached provider-thread match.
fn thread_supports_handoff(projection: &Value, thread: &Value, runs: &[Value]) -> bool {
    if let Some(session) = resolve_provider_session(projection, thread, runs) {
        return supports_handoff_capability(session) == Some(true);
    }
    if resolve_active_run(runs).is_some() {
        return false;
    }
    if str_field(thread, "historyOrigin") == Some("v1_import") || runs.is_empty() {
        return true;
    }
    let (Some(active_thread_id), Some(thread_id), Some(instance_id)) = (
        str_field(thread, "activeProviderThreadId"),
        str_field(thread, "id"),
        thread
            .get("modelSelection")
            .and_then(|selection| selection.get("instanceId"))
            .and_then(Value::as_str),
    ) else {
        return false;
    };
    array_field(projection, "providerThreads")
        .iter()
        .any(|candidate| {
            str_field(candidate, "id") == Some(active_thread_id)
                && str_field(candidate, "appThreadId") == Some(thread_id)
                && str_field(candidate, "providerInstanceId") == Some(instance_id)
        })
}

/// `resolveThreadProviderSession`: the session behind the active
/// provider thread (the active run's thread winning over
/// `thread.activeProviderThreadId`), else the first thread attached
/// to this app thread with a session, else the last live session.
fn resolve_provider_session<'a>(
    projection: &'a Value,
    thread: &Value,
    runs: &[Value],
) -> Option<&'a Value> {
    let provider_threads = array_field(projection, "providerThreads");
    let sessions = array_field(projection, "providerSessions");
    let thread_id = str_field(thread, "id");
    // `??` in the original: a null/absent run thread falls through to
    // the app thread's active provider thread.
    let provider_thread_id = resolve_active_run(runs)
        .and_then(|run| run.get("providerThreadId"))
        .and_then(Value::as_str)
        .or_else(|| str_field(thread, "activeProviderThreadId"));
    let active_thread = provider_thread_id.and_then(|id| {
        provider_threads
            .iter()
            .find(|candidate| str_field(candidate, "id") == Some(id))
    });
    let attached = active_thread.or_else(|| {
        provider_threads.iter().find(|candidate| {
            thread_id.is_some()
                && str_field(candidate, "appThreadId") == thread_id
                && candidate
                    .get("providerSessionId")
                    .is_some_and(|value| !value.is_null())
        })
    });
    if let Some(session_id) =
        attached.and_then(|candidate| candidate.get("providerSessionId").and_then(Value::as_str))
    {
        // A named session that is gone from the list is final: the
        // original returns null here without the fallback below.
        return sessions
            .iter()
            .find(|session| str_field(session, "id") == Some(session_id));
    }
    sessions.iter().rev().find(|session| {
        !matches!(
            session.get("status").and_then(Value::as_str),
            Some("stopped") | Some("error")
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn session(id: &str, status: &str, handoff: impl Into<Value>) -> Value {
        json!({
            "id": id,
            "status": status,
            "capabilities": {
                "sessions": { "supportsProviderSwitchingViaHandoff": handoff.into() }
            }
        })
    }

    fn provider_thread(
        id: &str,
        app_thread: impl Into<Value>,
        instance: &str,
        session_id: impl Into<Value>,
    ) -> Value {
        json!({
            "id": id,
            "appThreadId": app_thread.into(),
            "providerInstanceId": instance,
            "providerSessionId": session_id.into(),
        })
    }

    fn run(id: &str, ordinal: i64, status: &str, provider_thread_id: impl Into<Value>) -> Value {
        json!({
            "id": id,
            "ordinal": ordinal,
            "status": status,
            "providerThreadId": provider_thread_id.into(),
            "startedAt": "2026-12-13T10:00:00Z",
            "completedAt": Value::Null,
        })
    }

    fn snapshot(projection: Value) -> Value {
        json!({ "kind": "snapshot", "hasMoreHistory": false, "projection": projection })
    }

    fn projection(overrides: Value) -> Value {
        let mut base = json!({
            "thread": {
                "id": "t1",
                "activeProviderThreadId": Value::Null,
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
            },
            "runs": [],
            "providerSessions": [],
            "providerThreads": [],
            "messages": [],
            "turnItems": [],
            "visibleTurnItems": [],
        });
        base.as_object_mut()
            .expect("object")
            .extend(overrides.as_object().expect("object").clone());
        base
    }

    #[test]
    fn empty_snapshot_is_unstarted_and_detached_handoff_allowed() {
        // Electron: no session, no active run, no runs -> handoff true;
        // threadHasStarted false on empty evidence (no blanket lock).
        assert_eq!(
            policy(&snapshot(projection(json!({})))),
            Some((false, true, None))
        );
    }

    #[test]
    fn non_snapshot_values_have_no_policy() {
        assert_eq!(policy(&json!({})), None);
        assert_eq!(policy(&json!({ "kind": "snapshot" })), None);
        let event = json!({
            "kind": "event",
            "event": { "type": "message.updated", "payload": { "id": "m1" } }
        });
        assert_eq!(policy(&event), None);
        // A direct projection object is accepted.
        assert_eq!(policy(&projection(json!({}))), Some((false, true, None)));
    }

    #[test]
    fn started_by_completed_run_and_resolved_session_capability() {
        let value = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": "pt1",
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
            },
            "runs": [run("r1", 1, "completed", "pt1")],
            "providerThreads": [provider_thread("pt1", "t1", "codex", "s1")],
            "providerSessions": [session("s1", "ready", true)],
        })));
        assert_eq!(
            policy(&value),
            Some((true, true, Some("codex".to_string())))
        );
        let mut denied = value.clone();
        denied["projection"]["providerSessions"][0]["capabilities"]["sessions"]
            ["supportsProviderSwitchingViaHandoff"] = json!(false);
        assert_eq!(
            policy(&denied),
            Some((true, false, Some("codex".to_string())))
        );
        // Missing capability on the resolved session fails closed.
        let mut missing = value.clone();
        missing["projection"]["providerSessions"][0]
            .as_object_mut()
            .expect("object")
            .remove("capabilities");
        assert_eq!(
            policy(&missing),
            Some((true, false, Some("codex".to_string())))
        );
    }

    #[test]
    fn active_run_provider_thread_wins_over_app_thread_pointer() {
        let value = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": "pt-old",
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
            },
            "runs": [run("r2", 2, "running", "pt-new")],
            "providerThreads": [
                provider_thread("pt-old", "t1", "codex", "s-old"),
                provider_thread("pt-new", "t1", "pi", "s-new"),
            ],
            "providerSessions": [
                session("s-old", "ready", false),
                session("s-new", "running", true),
            ],
        })));
        assert_eq!(
            policy(&value),
            Some((true, true, Some("codex".to_string())))
        );
    }

    #[test]
    fn attached_thread_fallback_resolves_its_session() {
        let value = snapshot(projection(json!({
            "runs": [run("r1", 1, "completed", Value::Null)],
            "providerThreads": [
                provider_thread("pt-x", "other", "codex", "s-x"),
                provider_thread("pt1", "t1", "codex", "s1"),
            ],
            "providerSessions": [session("s1", "ready", true), session("s-x", "ready", false)],
        })));
        assert_eq!(
            policy(&value),
            Some((true, true, Some("codex".to_string())))
        );
    }

    #[test]
    fn named_but_missing_session_is_final_without_fallback() {
        // The active provider thread names s-gone: no session resolves,
        // the thread has runs, and the detached match fails on the
        // instance, so handoff stays closed despite a live session.
        let value = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": "pt1",
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
            },
            "runs": [run("r1", 1, "completed", "pt1")],
            "providerThreads": [provider_thread("pt1", "t1", "pi", "s-gone")],
            "providerSessions": [session("s-live", "ready", true)],
        })));
        assert_eq!(
            policy(&value),
            Some((true, false, Some("codex".to_string())))
        );
    }

    #[test]
    fn live_session_fallback_takes_the_last_live_entry() {
        let value = snapshot(projection(json!({
            "runs": [run("r1", 1, "completed", Value::Null)],
            "providerSessions": [
                session("s1", "ready", true),
                session("s2", "stopped", true),
                session("s3", "error", true),
            ],
        })));
        assert_eq!(
            policy(&value),
            Some((true, true, Some("codex".to_string())))
        );
        let mut last_denied = value.clone();
        last_denied["projection"]["providerSessions"][0]["capabilities"]["sessions"]
            ["supportsProviderSwitchingViaHandoff"] = json!(false);
        last_denied["projection"]["providerSessions"]
            .as_array_mut()
            .expect("array")
            .remove(0);
        // Only stopped/error sessions remain: none resolves, runs are
        // present, and no detached thread matches.
        assert_eq!(
            policy(&last_denied),
            Some((true, false, Some("codex".to_string())))
        );
    }

    #[test]
    fn active_run_without_session_blocks_handoff() {
        let value = snapshot(projection(json!({
            "runs": [run("r1", 1, "running", Value::Null)],
        })));
        assert_eq!(
            policy(&value),
            Some((true, false, Some("codex".to_string())))
        );
    }

    #[test]
    fn detached_match_and_v1_import_allow_handoff_without_session() {
        let detached = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": "pt1",
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
            },
            "runs": [run("r1", 1, "completed", Value::Null)],
            "providerThreads": [provider_thread("pt1", "t1", "codex", Value::Null)],
        })));
        assert_eq!(
            policy(&detached),
            Some((true, true, Some("codex".to_string())))
        );
        let mut imported = detached.clone();
        imported["projection"]["providerThreads"] = json!([]);
        imported["projection"]["thread"]["historyOrigin"] = json!("v1_import");
        assert_eq!(
            policy(&imported),
            Some((true, true, Some("codex".to_string())))
        );
        // Wrong app thread or wrong instance: no detached allowance.
        let mut wrong_app = detached.clone();
        wrong_app["projection"]["providerThreads"][0]["appThreadId"] = json!("t-other");
        assert_eq!(
            policy(&wrong_app),
            Some((true, false, Some("codex".to_string())))
        );
        let mut wrong_instance = detached.clone();
        wrong_instance["projection"]["providerThreads"][0]["providerInstanceId"] = json!("pi");
        assert_eq!(
            policy(&wrong_instance),
            Some((true, false, Some("codex".to_string())))
        );
    }

    #[test]
    fn started_by_timeline_rows_without_runs() {
        let by_message = snapshot(projection(json!({
            "messages": [{ "id": "m1", "role": "user", "text": "hi" }],
        })));
        assert_eq!(policy(&by_message), Some((true, true, None)));
        let by_item = snapshot(projection(json!({
            "turnItems": [{ "id": "ti1", "type": "user_message" }],
        })));
        assert_eq!(policy(&by_item), Some((true, true, None)));
    }

    #[test]
    fn queued_held_only_run_does_not_start_the_thread() {
        let mut held = run("r1", 1, "queued", Value::Null);
        held["queueHeld"] = json!(true);
        let value = snapshot(projection(json!({ "runs": [held] })));
        // No presented run and no timeline: unstarted. Handoff follows
        // the no-runs allowance being false here (a run exists), the
        // active-run set excludes queued, and no thread matches.
        assert_eq!(policy(&value), Some((false, false, None)));
    }

    #[test]
    fn bounded_snapshot_judges_runs_not_the_window() {
        // Bounded windows carry the full control lists: a completed
        // run with an empty timeline window is still started.
        let value = json!({
            "kind": "snapshot",
            "hasMoreHistory": true,
            "projection": projection(json!({
                "runs": [run("r1", 1, "completed", Value::Null)],
                "providerSessions": [session("s1", "ready", true)],
            })),
        });
        assert_eq!(
            policy(&value),
            Some((true, true, Some("codex".to_string())))
        );
        // Empty control state under a bounded envelope is genuinely
        // unstarted, not blanket-locked.
        let empty = json!({
            "kind": "snapshot",
            "hasMoreHistory": true,
            "projection": projection(json!({})),
        });
        assert_eq!(policy(&empty), Some((false, true, None)));
        // A bounded envelope missing its runs list is incomplete.
        let mut incomplete = empty.clone();
        incomplete["projection"]
            .as_object_mut()
            .expect("object")
            .remove("runs");
        assert_eq!(policy(&incomplete), None);
    }

    #[test]
    fn held_pull_request_watch_starts_the_thread() {
        let holding = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": Value::Null,
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
                "pullRequests": [{ "watch": { "checksPending": true } }],
            },
        })));
        assert_eq!(
            policy(&holding),
            Some((true, true, Some("codex".to_string())))
        );
        let finished = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": Value::Null,
                "modelSelection": { "instanceId": "codex", "model": "gpt-5.4" },
                "pullRequests": [{
                    "watch": { "checksPending": false, "until": "checks" },
                    "snapshot": { "state": "open" },
                }],
            },
        })));
        assert_eq!(policy(&finished), Some((false, true, None)));
    }

    #[test]
    fn runtime_instance_anchors_on_thread_provider_instance() {
        // Electron: `activeRuntime.providerInstanceId` is the
        // thread's `providerInstanceId`, even when the pending
        // model selection names another instance.
        let diverged = snapshot(projection(json!({
            "thread": {
                "id": "t1", "activeProviderThreadId": "pt1",
                "providerInstanceId": "codex",
                "modelSelection": { "instanceId": "codex_alt", "model": "gpt-5.4" },
            },
            "runs": [run("r1", 1, "completed", "pt1")],
        })));
        assert_eq!(
            policy(&diverged),
            Some((true, false, Some("codex".to_string())))
        );
        // A runtime naming neither instance carries no anchor.
        let unnamed = snapshot(projection(json!({
            "thread": { "id": "t1", "activeProviderThreadId": Value::Null },
            "runs": [run("r1", 1, "completed", Value::Null)],
        })));
        assert_eq!(policy(&unnamed), Some((true, false, None)));
    }

    #[test]
    fn timeline_only_started_thread_has_no_runtime_instance() {
        // A queued-held first run with its user message in the
        // timeline: started (item count) but no presented run,
        // so no runtime and no instance lock — driver lock only.
        let mut held = run("r1", 1, "queued", Value::Null);
        held["queueHeld"] = json!(true);
        let value = snapshot(projection(json!({
            "runs": [held],
            "messages": [{ "id": "m1", "role": "user", "text": "hi" }],
        })));
        assert_eq!(policy(&value), Some((true, false, None)));
    }

    fn event(kind: &str, payload: Value) -> Value {
        json!({
            "kind": "event",
            "event": { "type": kind, "threadId": "t1", "payload": payload }
        })
    }

    #[test]
    fn update_snapshot_replaces_previous() {
        let snap = snapshot(projection(json!({})));
        assert_eq!(
            update(&snap, (true, false, Some("stale".to_string()))),
            (false, true, None)
        );
    }

    #[test]
    fn update_timeline_events_start_without_touching_handoff() {
        let message = event(
            "message.updated",
            json!({ "id": "m1", "role": "assistant", "text": "hi" }),
        );
        assert_eq!(
            update(&message, (false, true, None)),
            (true, true, None)
        );
        // A timeline event alone proves no runtime: the previous
        // anchor (or its absence) is kept untouched.
        assert_eq!(
            update(&message, (true, false, Some("codex".to_string()))),
            (true, false, Some("codex".to_string()))
        );
        let item = event(
            "turn-item.updated",
            json!({ "id": "ti1", "type": "reasoning" }),
        );
        assert_eq!(
            update(&item, (false, false, None)),
            (true, false, None)
        );
        let malformed = event("message.updated", json!({ "role": "assistant" }));
        assert_eq!(
            update(&malformed, (false, true, None)),
            (false, true, None)
        );
    }

    #[test]
    fn update_active_run_with_provider_thread_revokes_handoff() {
        let active = event(
            "run.updated",
            json!({
                "id": "r1", "status": "running", "providerThreadId": "pt1",
                "providerInstanceId": "pi-run",
            }),
        );
        // An active run presents, so it also anchors the runtime
        // instance lock to the instance its payload names.
        assert_eq!(
            update(&active, (false, true, None)),
            (true, false, Some("pi-run".to_string()))
        );
        let unnamed = event(
            "run.created",
            json!({ "id": "r1", "status": "preparing", "providerThreadId": Value::Null }),
        );
        assert_eq!(
            update(&unnamed, (false, true, None)),
            (true, true, None)
        );
        let terminal = event(
            "run.updated",
            json!({
                "id": "r1", "status": "completed", "providerThreadId": "pt1",
                "providerInstanceId": "pi-run",
            }),
        );
        assert_eq!(
            update(&terminal, (false, true, None)),
            (true, true, None)
        );
    }

    #[test]
    fn update_session_events_never_grant_and_revoke_on_loss() {
        let capable = event(
            "provider-session.attached",
            session("s1", "ready", json!(true)),
        );
        // A capability seen incrementally never grants handoff on its
        // own; snapshot renewal decides. A prior grant survives only
        // while the payload still reports the capability live.
        assert_eq!(
            update(&capable, (true, false, None)),
            (true, false, None)
        );
        assert_eq!(
            update(&capable, (true, true, None)),
            (true, true, None)
        );
        let incapable = event(
            "provider-session.updated",
            session("s1", "running", json!(false)),
        );
        assert_eq!(
            update(&incapable, (true, true, Some("codex".to_string()))),
            (true, false, Some("codex".to_string()))
        );
        let stopped = event(
            "provider-session.updated",
            session("s1", "stopped", json!(true)),
        );
        assert_eq!(
            update(&stopped, (true, true, None)),
            (true, false, None)
        );
        let detached = event(
            "provider-session.detached",
            json!({ "providerSessionId": "s1" }),
        );
        assert_eq!(
            update(&detached, (true, true, None)),
            (true, false, None)
        );
    }

    #[test]
    fn update_thread_and_provider_thread_events_revoke_handoff() {
        let provider_thread = event(
            "provider-thread.updated",
            provider_thread("pt1", "t1", "codex", "s1"),
        );
        assert_eq!(
            update(&provider_thread, (false, true, None)),
            (false, false, None)
        );
        let switched = event(
            "thread.provider-switched",
            json!({ "id": "t1", "activeProviderThreadId": "pt2" }),
        );
        assert_eq!(
            update(&switched, (true, true, None)),
            (true, false, None)
        );
        let visited = event("thread.visited", json!({ "id": "t1" }));
        assert_eq!(
            update(&visited, (true, true, None)),
            (true, true, None)
        );
    }

    #[test]
    fn update_unknown_values_keep_previous() {
        assert_eq!(
            update(&json!({}), (true, false, None)),
            (true, false, None)
        );
        assert_eq!(
            update(&json!({ "kind": "synchronized" }), (false, true, None)),
            (false, true, None)
        );
        let other = event("runtime-request.updated", json!({ "id": "q1" }));
        assert_eq!(
            update(&other, (true, true, None)),
            (true, true, None)
        );
    }
}
