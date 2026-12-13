//! Pure payload builders for `orchestration.dispatchCommand`.
//!
//! Each builder freezes every id into the payload it returns: `commandId`,
//! `threadId`, and `messageId` are generated once, at build time. [`dispatch`]
//! sends a prebuilt payload verbatim and never rebuilds or regenerates
//! anything, so retrying a dispatch resends the identical payload (the
//! server dedupes by `commandId`), matching the rpc contract test's
//! identical-retry pattern.
//!
//! Shapes follow `orchestrationV2.ts` (`OrchestrationV2Command`) and the
//! client-runtime builders in `commands.ts`: `thread.create` carries the
//! project, model selection, and creation fields; `message.dispatch`
//! starts immediately; `run.interrupt` holds the queue. New threads always
//! use the `approval-required` runtime mode — the safest mode — and nothing
//! here can escalate permissions. The caller-supplied model selection
//! (provider instance, model, options) is preserved verbatim, with one
//! exception: a Replay creation (`replay == true` on the `devReplay`
//! instance) selects the long-running `bench-stream` scenario instead of
//! whatever scenario the selection named.

use serde_json::{Value, json};

const DISPATCH_TAG: &str = "orchestration.dispatchCommand";
const REPLAY_INSTANCE_ID: &str = "devReplay";
const REPLAY_SCENARIO: &str = "bench-stream";
const SAFE_RUNTIME_MODE: &str = "approval-required";

/// Fresh UUIDv4 string for a command, thread, or message id. Generated
/// once when a payload is built and frozen into it (see the module docs).
fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}

/// Complete `thread.create` command for a new thread in `project_id`,
/// returned with the new thread id it carries. `model` is the caller's
/// model selection (`{instanceId, model, options?}`), preserved as given
/// except that a Replay creation on the `devReplay` instance selects the
/// `bench-stream` scenario. The thread always starts in the
/// `approval-required` runtime mode in the `default` interaction mode, in
/// the project root (`branch`/`worktreePath` null).
pub(super) fn create(project_id: &str, model: Value, replay: bool) -> (String, Value) {
    let thread_id = new_id();
    let mut selection = model;
    if replay
        && selection.get("instanceId").and_then(Value::as_str) == Some(REPLAY_INSTANCE_ID)
    {
        selection["model"] = json!(REPLAY_SCENARIO);
    }
    let payload = json!({
        "type": "thread.create",
        "commandId": new_id(),
        "createdBy": "user",
        "creationSource": "web",
        "threadId": thread_id,
        "projectId": project_id,
        "title": "New thread",
        "modelSelection": selection,
        "runtimeMode": SAFE_RUNTIME_MODE,
        "interactionMode": "default",
        "branch": null,
        "worktreePath": null,
    });
    (thread_id, payload)
}

/// `message.dispatch` command that starts a run now on `thread_id`.
/// `model` is a model selection object preserved verbatim as
/// `modelSelection` when it is one; a null or non-object value omits the
/// field, so the server applies the thread's own selection (the same rule
/// as the live actor's override path).
pub(super) fn send(thread_id: &str, text: &str, model: Value) -> Value {
    let mut payload = json!({
        "type": "message.dispatch",
        "commandId": new_id(),
        "messageId": new_id(),
        "threadId": thread_id,
        "text": text,
        "attachments": [],
        "createdBy": "user",
        "creationSource": "web",
        "dispatchMode": { "type": "start_immediately" },
    });
    if model.is_object() {
        payload["modelSelection"] = model;
    }
    payload
}

/// `run.interrupt` command for `run_id` on `thread_id`. Clients send Stop
/// without a reason and hold the queue (the client-runtime default), so
/// queued messages stay queued behind the interrupted run.
pub(super) fn cancel(thread_id: &str, run_id: &str) -> Value {
    json!({
        "type": "run.interrupt",
        "commandId": new_id(),
        "threadId": thread_id,
        "runId": run_id,
        "holdQueue": true,
    })
}

/// Send one prebuilt command payload via `orchestration.dispatchCommand`.
/// The payload goes out exactly as built — ids are never regenerated here —
/// so a retry after a lost reply resends the identical payload and the
/// server dedupes it by `commandId`.
pub(super) async fn dispatch(
    client: &kcode_rpc::Client,
    payload: &Value,
) -> Result<(), kcode_rpc::Error> {
    client
        .call(DISPATCH_TAG, payload.clone())
        .await
        .map(|_| ())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn selection(instance: &str, model: &str) -> Value {
        json!({
            "instanceId": instance,
            "model": model,
            "options": {"effort": "high"},
        })
    }

    fn assert_uuid_shape(id: &str) {
        let bytes = id.as_bytes();
        assert_eq!(bytes.len(), 36, "{id}");
        for dash in [8usize, 13, 18, 23] {
            assert_eq!(bytes[dash], b'-', "{id}");
        }
        assert_eq!(bytes[14], b'4', "version nibble: {id}");
        assert!(
            matches!(bytes[19], b'8' | b'9' | b'a' | b'b'),
            "variant nibble: {id}"
        );
        assert!(
            id.chars()
                .all(|c| c.is_ascii_hexdigit() || c == '-'),
            "{id}"
        );
    }

    #[test]
    fn create_builds_complete_thread_create() {
        let (thread_id, payload) = create("proj-1", selection("inst-a", "gpt-x"), false);
        assert_uuid_shape(&thread_id);
        assert_eq!(payload["type"], "thread.create");
        assert_eq!(payload["threadId"], thread_id);
        assert_eq!(payload["projectId"], "proj-1");
        let command_id = payload["commandId"].as_str().expect("commandId");
        assert_uuid_shape(command_id);
        assert_ne!(command_id, thread_id);
        assert_eq!(payload["createdBy"], "user");
        assert_eq!(payload["creationSource"], "web");
        let title = payload["title"].as_str().expect("title");
        assert_eq!(title, title.trim());
        assert!(!title.is_empty());
        // Approval-required safe mode; never escalated.
        assert_eq!(payload["runtimeMode"], "approval-required");
        assert_eq!(payload["interactionMode"], "default");
        assert_eq!(payload["branch"], Value::Null);
        assert_eq!(payload["worktreePath"], Value::Null);
        // Provider, model, and options preserved verbatim.
        assert_eq!(payload["modelSelection"], selection("inst-a", "gpt-x"));
    }

    #[test]
    fn create_replay_devreplay_selects_bench_stream() {
        let (_id, payload) = create("proj-1", selection("devReplay", "showcase"), true);
        assert_eq!(payload["runtimeMode"], "approval-required");
        assert_eq!(payload["modelSelection"]["instanceId"], "devReplay");
        assert_eq!(payload["modelSelection"]["model"], "bench-stream");
        assert_eq!(payload["modelSelection"]["options"], json!({"effort": "high"}));
    }

    #[test]
    fn create_replay_override_needs_both_replay_and_devreplay() {
        // Replay flag off: the named scenario is preserved.
        let (_id, payload) = create("proj-1", selection("devReplay", "showcase"), false);
        assert_eq!(payload["modelSelection"]["model"], "showcase");
        // Replay flag on but a real provider: preserved, never rewritten.
        let (_id, payload) = create("proj-1", selection("inst-a", "gpt-x"), true);
        assert_eq!(payload["modelSelection"]["instanceId"], "inst-a");
        assert_eq!(payload["modelSelection"]["model"], "gpt-x");
    }

    #[test]
    fn send_builds_message_dispatch_with_selection() {
        let payload = send("t-1", "hello", selection("inst-a", "gpt-x"));
        assert_eq!(payload["type"], "message.dispatch");
        assert_eq!(payload["threadId"], "t-1");
        assert_eq!(payload["text"], "hello");
        assert_eq!(payload["attachments"], json!([]));
        assert_eq!(payload["createdBy"], "user");
        assert_eq!(payload["creationSource"], "web");
        assert_eq!(payload["dispatchMode"], json!({"type": "start_immediately"}));
        assert_eq!(payload["modelSelection"], selection("inst-a", "gpt-x"));
        let command_id = payload["commandId"].as_str().expect("commandId");
        let message_id = payload["messageId"].as_str().expect("messageId");
        assert_uuid_shape(command_id);
        assert_uuid_shape(message_id);
        assert_ne!(command_id, message_id);
    }

    #[test]
    fn send_without_selection_object_omits_model_selection() {
        for model in [Value::Null, json!("gpt-x"), json!(42)] {
            let payload = send("t-1", "hello", model);
            assert!(
                payload.as_object().expect("object").get("modelSelection").is_none(),
                "{payload}"
            );
        }
    }

    #[test]
    fn cancel_builds_run_interrupt() {
        let payload = cancel("t-1", "r-9");
        assert_eq!(payload["type"], "run.interrupt");
        assert_eq!(payload["threadId"], "t-1");
        assert_eq!(payload["runId"], "r-9");
        assert_eq!(payload["holdQueue"], true);
        assert_uuid_shape(payload["commandId"].as_str().expect("commandId"));
        assert!(payload.as_object().expect("object").get("reason").is_none());
    }

    #[test]
    fn ids_are_fresh_per_builder_call() {
        let (t1, p1) = create("proj-1", selection("inst-a", "gpt-x"), false);
        let (t2, p2) = create("proj-1", selection("inst-a", "gpt-x"), false);
        assert_ne!(t1, t2);
        assert_ne!(p1["commandId"], p2["commandId"]);
        let s1 = send("t-1", "hi", Value::Null);
        let s2 = send("t-1", "hi", Value::Null);
        assert_ne!(s1["commandId"], s2["commandId"]);
        assert_ne!(s1["messageId"], s2["messageId"]);
        assert_ne!(cancel("t-1", "r-1")["commandId"], cancel("t-1", "r-1")["commandId"]);
    }
}
