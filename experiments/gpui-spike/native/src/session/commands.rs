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

use std::future::Future;
use std::time::Duration;

use serde_json::{Value, json};

const DISPATCH_TAG: &str = "orchestration.dispatchCommand";
const REPLAY_INSTANCE_ID: &str = "devReplay";
const REPLAY_SCENARIO: &str = "bench-stream";
const SAFE_RUNTIME_MODE: &str = "approval-required";
const DISPATCH_TIMEOUT: Duration = Duration::from_secs(15);
const DISPATCH_TIMEOUT_MESSAGE: &str = "dispatch timed out";

/// Server dispatch failures that precede commit (`dispatchWasNotAccepted`
/// in `ThreadMessageIntake.ts`): only these prove the command was refused
/// rather than possibly applied. Every other failure stays ambiguous.
const REFUSED_TAGS: [&str; 13] = [
    "OrchestratorCommandRejectedError",
    "OrchestratorThreadAlreadyExistsError",
    "OrchestratorProjectionError",
    "OrchestratorProviderAdapterError",
    "OrchestratorCommandPreviouslyRejectedError",
    "OrchestratorCommandIdConflictError",
    "OrchestratorSubagentThreadReadOnlyError",
    "OrchestratorThreadMovedError",
    "OrchestratorThreadAboveModeLimitError",
    "OrchestratorProviderSelectionBusyError",
    "OrchestratorRuntimeModeAboveCeilingError",
    "ThreadManagementProviderInstanceDisabledError",
    "ThreadManagementWorktreeRestoreError",
];

/// The RPC dispatch wrapper (`ws.ts` maps every non-auth dispatch cause
/// into it, preserving the original error as `cause`).
const RPC_DISPATCH_WRAPPER_TAG: &str = "OrchestrationV2DispatchCommandError";
/// The orchestrator's internal generic dispatch wrapper, preserved inside
/// the RPC wrapper's defect-encoded `cause` chain.
const DISPATCH_WRAPPER_TAG: &str = "OrchestratorDispatchError";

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

/// True only when `e` is an RPC failure whose every cause is a `Fail`
/// carrying one of [`REFUSED_TAGS`] — the failures the server raises
/// before committing the command. The tag may sit directly on the
/// `Fail` error, or nested under the genuine dispatch wrappers: the RPC
/// wrapper preserves the original error as `cause`, where the defect
/// encoding carries its tag in `name` (a tagged error's prototype name
/// is its tag), and the orchestrator wrapper may sit between them. Any
/// unknown, mixed, empty, or non-`Fail` cause — and every non-RPC error
/// (defect, protocol, transport, auth, disconnect) — stays ambiguous.
pub(super) fn definitely_refused(e: &kcode_rpc::Error) -> bool {
    match e {
        kcode_rpc::Error::Rpc { causes, .. } => {
            !causes.is_empty() && causes.iter().all(fail_is_definitely_refused)
        }
        _ => false,
    }
}

fn fail_is_definitely_refused(cause: &Value) -> bool {
    cause.get("_tag").and_then(Value::as_str) == Some("Fail")
        && cause.get("error").is_some_and(error_is_definitely_refused)
}

/// Walk one `Fail` error value: accept a listed tag at any genuine level,
/// descend only through the known dispatch wrappers, refuse the rest.
fn error_is_definitely_refused(error: &Value) -> bool {
    let mut current = error;
    loop {
        let Some(tag) = error_tag(current) else {
            return false;
        };
        if REFUSED_TAGS.contains(&tag) {
            return true;
        }
        if tag != RPC_DISPATCH_WRAPPER_TAG && tag != DISPATCH_WRAPPER_TAG {
            return false;
        }
        let Some(cause) = current.get("cause") else {
            return false;
        };
        current = cause;
    }
}

/// The error identity of one encoded error object: `_tag` when the object
/// was schema-encoded, else `name` when it was defect-encoded.
fn error_tag(error: &Value) -> Option<&str> {
    error
        .get("_tag")
        .and_then(Value::as_str)
        .or_else(|| error.get("name").and_then(Value::as_str))
}

/// Bound one dispatch reply wait by `timeout`. An expired wait maps to a
/// transport error with a fixed message: the reply may still arrive, so
/// the caller keeps the identical payload for replay instead of treating
/// the send as refused.
async fn with_dispatch_timeout<Fut, T>(
    timeout: Duration,
    future: Fut,
) -> Result<T, kcode_rpc::Error>
where
    Fut: Future<Output = Result<T, kcode_rpc::Error>>,
{
    match tokio::time::timeout(timeout, future).await {
        Ok(result) => result,
        Err(_) => Err(kcode_rpc::Error::Transport(
            DISPATCH_TIMEOUT_MESSAGE.to_string(),
        )),
    }
}

/// Send one prebuilt command payload via `orchestration.dispatchCommand`,
/// bounded by [`DISPATCH_TIMEOUT`]. The payload goes out exactly as
/// built — ids are never regenerated here — so a retry after a lost or
/// timed-out reply resends the identical payload and the server dedupes
/// it by `commandId`.
pub(super) async fn dispatch(
    client: &kcode_rpc::Client,
    payload: &Value,
) -> Result<(), kcode_rpc::Error> {
    with_dispatch_timeout(DISPATCH_TIMEOUT, async {
        client.call(DISPATCH_TAG, payload.clone()).await.map(|_| ())
    })
    .await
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

    fn rpc_error(causes: Vec<Value>) -> kcode_rpc::Error {
        kcode_rpc::Error::Rpc {
            request_id: 7,
            causes,
        }
    }

    fn fail(error: Value) -> Value {
        json!({ "_tag": "Fail", "error": error })
    }

    #[test]
    fn every_listed_tag_is_definitely_refused() {
        for tag in REFUSED_TAGS {
            // Direct schema-encoded error.
            let direct = rpc_error(vec![fail(json!({ "_tag": tag, "message": "refused" }))]);
            assert!(definitely_refused(&direct), "direct {tag}");
            // RPC wrapper with a defect-encoded nested cause (`name`).
            let wrapped = rpc_error(vec![fail(json!({
                "_tag": "OrchestrationV2DispatchCommandError",
                "commandId": "c-1",
                "commandType": "message.dispatch",
                "message": "Failed to dispatch orchestration V2 command",
                "cause": { "name": tag, "message": "refused" },
            }))]);
            assert!(definitely_refused(&wrapped), "wrapped {tag}");
            // RPC wrapper over the orchestrator wrapper over the cause.
            let dispatch_wrapped = rpc_error(vec![fail(json!({
                "_tag": "OrchestrationV2DispatchCommandError",
                "commandId": "c-1",
                "commandType": "message.dispatch",
                "message": "Failed to dispatch orchestration V2 command",
                "cause": {
                    "name": "OrchestratorDispatchError",
                    "message": "Failed to dispatch orchestration command message.dispatch (c-1).",
                    "cause": { "name": tag, "message": "refused" },
                },
            }))]);
            assert!(
                definitely_refused(&dispatch_wrapped),
                "dispatch-wrapped {tag}"
            );
            // Nested schema-encoded cause (`_tag`).
            let nested_tag = rpc_error(vec![fail(json!({
                "_tag": "OrchestrationV2DispatchCommandError",
                "commandId": "c-1",
                "commandType": "message.dispatch",
                "message": "Failed to dispatch orchestration V2 command",
                "cause": { "_tag": tag, "message": "refused" },
            }))]);
            assert!(definitely_refused(&nested_tag), "nested-tag {tag}");
        }
        // Every cause listed is still definitely refused.
        let all_listed = rpc_error(vec![
            fail(json!({ "_tag": "OrchestratorCommandRejectedError" })),
            fail(json!({ "_tag": REFUSED_TAGS[1] })),
        ]);
        assert!(definitely_refused(&all_listed));
    }

    #[test]
    fn everything_else_stays_ambiguous() {
        let cases: Vec<(&str, kcode_rpc::Error)> = vec![
            ("empty causes", rpc_error(vec![])),
            (
                "unlisted orchestrator error",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestratorDomainEventStreamError",
                }))]),
            ),
            (
                "auth error passed through unwrapped",
                rpc_error(vec![fail(
                    json!({ "_tag": "EnvironmentAuthorizationError" }),
                )]),
            ),
            (
                "wrapper with unknown nested cause",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "message": "Failed to dispatch orchestration V2 command",
                    "cause": { "name": "SqliteError", "message": "database is locked" },
                }))]),
            ),
            (
                "wrapper without a cause",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "message": "Failed to dispatch orchestration V2 command",
                }))]),
            ),
            (
                "dispatch wrapper ending in an unknown cause",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "cause": {
                        "name": "OrchestratorDispatchError",
                        "cause": { "name": "WeirdError", "message": "boom" },
                    },
                }))]),
            ),
            (
                "listed tag only inside message text",
                rpc_error(vec![fail(json!({
                    "_tag": "OrchestrationV2DispatchCommandError",
                    "detail": "OrchestratorCommandRejectedError",
                    "cause": { "name": "UnknownError", "message": "OrchestratorCommandRejectedError" },
                }))]),
            ),
            (
                "mixed listed and unknown fails",
                rpc_error(vec![
                    fail(json!({ "_tag": "OrchestratorCommandRejectedError" })),
                    fail(json!({ "_tag": "OrchestratorDomainEventStreamError" })),
                ]),
            ),
            (
                "mixed fail and die",
                rpc_error(vec![
                    fail(json!({ "_tag": "OrchestratorCommandRejectedError" })),
                    json!({ "_tag": "Die", "defect": "boom" }),
                ]),
            ),
            (
                "die only",
                rpc_error(vec![json!({ "_tag": "Die", "defect": "boom" })]),
            ),
            (
                "fail without an error",
                rpc_error(vec![json!({ "_tag": "Fail" })]),
            ),
            (
                "fail error is a bare listed string",
                rpc_error(vec![fail(json!("OrchestratorCommandRejectedError"))]),
            ),
            (
                "defect frame",
                kcode_rpc::Error::Defect {
                    defect: json!({ "name": "OrchestratorCommandRejectedError" }),
                },
            ),
            (
                "protocol",
                kcode_rpc::Error::Protocol("OrchestratorCommandRejectedError".into()),
            ),
            (
                "transport",
                kcode_rpc::Error::Transport("OrchestratorCommandRejectedError".into()),
            ),
            ("disconnected", kcode_rpc::Error::Disconnected),
            ("subscription ended", kcode_rpc::Error::SubscriptionEnded),
        ];
        for (why, error) in &cases {
            assert!(!definitely_refused(error), "{why}");
        }
    }

    #[test]
    fn never_resolving_reply_times_out_as_transport() {
        assert_eq!(DISPATCH_TIMEOUT, Duration::from_secs(15));
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime");
        let result = runtime.block_on(with_dispatch_timeout(
            Duration::from_millis(10),
            std::future::pending::<Result<(), kcode_rpc::Error>>(),
        ));
        match &result {
            Err(kcode_rpc::Error::Transport(message)) => {
                assert_eq!(message, DISPATCH_TIMEOUT_MESSAGE);
            }
            other => panic!("expected fixed transport timeout, got {other:?}"),
        }
        assert!(!definitely_refused(&result.unwrap_err()));
    }

    #[test]
    fn ready_reply_passes_timeout_helper_unchanged() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("runtime");
        let ok = runtime.block_on(with_dispatch_timeout(Duration::from_secs(15), async {
            Ok::<(), kcode_rpc::Error>(())
        }));
        assert_eq!(ok, Ok(()));
        let err = runtime.block_on(with_dispatch_timeout(Duration::from_secs(15), async {
            Err::<(), kcode_rpc::Error>(kcode_rpc::Error::Disconnected)
        }));
        assert!(matches!(err, Err(kcode_rpc::Error::Disconnected)));
    }
}
