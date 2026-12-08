/**
 * A Suite's launch chat, as a move touches it: where the chat is in a handoff, whether a turn holds
 * it, and how to stop that turn. A move freezes the chat and nothing else of the Suite, so every
 * step that reads or marks the chat goes through here.
 */
import {
  CommandId,
  type OrchestrationV2ThreadHandoff,
  type RunId,
  type SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { isActiveRun } from "../orchestration-v2/CommandPolicy.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";

const REFUSED = "The Suite's chat did not accept the move command.";
const UNREADABLE = "The Suite's chat could not be read here.";

/** What stopping a turn for a move says in the chat it stopped. */
const MOVE_STOP_REASON = "Stopped so this Suite can move to another machine.";

/** A step of a move could not read or mark the chat. */
export class ControlPlaneChatError extends Schema.TaggedError<ControlPlaneChatError>()(
  "ControlPlaneChatError",
  {
    reason: Schema.Literals(["refused", "unavailable"]),
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

const refused = (cause: unknown) =>
  new ControlPlaneChatError({ reason: "refused", message: REFUSED, cause });

const unreadable = (cause: unknown) =>
  new ControlPlaneChatError({ reason: "unavailable", message: UNREADABLE, cause });

/** Whether two chats are at the same place in a move, so writing it again would change nothing. */
const sameChatHandoff = (
  left: OrchestrationV2ThreadHandoff,
  right: OrchestrationV2ThreadHandoff,
): boolean =>
  left.state === right.state &&
  left.handoffId === right.handoffId &&
  left.environmentId === right.environmentId &&
  left.label === right.label &&
  (left.state !== "departed" || (right.state === "departed" && left.threadId === right.threadId));

export class ControlPlaneChat extends Context.Service<
  ControlPlaneChat,
  {
    /** The Suite's launch chat, or null when this environment knows no such Suite. */
    readonly coordinatorThreadOf: (
      suiteId: SuiteId,
    ) => Effect.Effect<ThreadId | null, ControlPlaneChatError>;
    /** Where the chat is in a move, or null when it is not moving. */
    readonly chatHandoffState: (
      threadId: ThreadId,
    ) => Effect.Effect<OrchestrationV2ThreadHandoff | null, ControlPlaneChatError>;
    /**
     * Puts the chat at `next`, from whatever it is at now. Answers false when it was already there;
     * `key` names the move and `step` the transition, so a repeated step is the same command.
     */
    readonly setChatHandoff: (
      threadId: ThreadId,
      next: OrchestrationV2ThreadHandoff | null,
      step: string,
      key: string,
    ) => Effect.Effect<boolean, ControlPlaneChatError>;
    /** Runs that hold the chat: still running, or queued behind one that is. */
    readonly chatActivity: (threadId: ThreadId) => Effect.Effect<
      {
        readonly activeRunIds: ReadonlyArray<RunId>;
        readonly queuedRunIds: ReadonlyArray<RunId>;
      },
      ControlPlaneChatError
    >;
    /** Stops every run the chat holds, active or queued, so `key`'s move can take it. */
    readonly stopChat: (
      threadId: ThreadId,
      key: string,
    ) => Effect.Effect<void, ControlPlaneChatError>;
  }
>()("kcode/controlPlane/ControlPlaneChat") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const coordinatorThreadOf: ControlPlaneChat["Service"]["coordinatorThreadOf"] = Effect.fn(
    "ControlPlaneChat.coordinatorThreadOf",
  )(function* (suiteId) {
    const rows = yield* sql<{ readonly coordinatorThreadId: string }>`
      SELECT coordinator_thread_id AS "coordinatorThreadId"
      FROM suites
      WHERE suite_id = ${suiteId}
    `.pipe(Effect.mapError(unreadable));
    const row = rows[0];
    return row === undefined ? null : ThreadId.make(row.coordinatorThreadId);
  });

  const chatHandoffState: ControlPlaneChat["Service"]["chatHandoffState"] = Effect.fn(
    "ControlPlaneChat.chatHandoffState",
  )(function* (threadId) {
    const shell = yield* projections.getThreadShell(threadId).pipe(Effect.mapError(unreadable));
    return shell?.handoff ?? null;
  });

  const chatActivity: ControlPlaneChat["Service"]["chatActivity"] = Effect.fn(
    "ControlPlaneChat.chatActivity",
  )(function* (threadId) {
    const { runs } = yield* projections
      .getThreadRecords(threadId, ["runs"])
      .pipe(Effect.mapError(unreadable));
    return {
      activeRunIds: runs.filter(isActiveRun).map((run) => run.id),
      queuedRunIds: runs.filter((run) => run.status === "queued").map((run) => run.id),
    };
  });

  const setChatHandoff: ControlPlaneChat["Service"]["setChatHandoff"] = Effect.fn(
    "ControlPlaneChat.setChatHandoff",
  )(function* (threadId, next, step, key) {
    const current = yield* chatHandoffState(threadId);
    if (current === null ? next === null : next !== null && sameChatHandoff(current, next)) {
      return false;
    }
    yield* engine
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(`command:control-plane:${threadId}:${key}:${step}`),
        threadId,
        expected: current?.state ?? null,
        handoff: next,
      })
      .pipe(Effect.asVoid, Effect.mapError(refused));
    return true;
  });

  /** A run that ended between the read and the stop is not a failure: the chat is where we want it. */
  const alreadySettled = {
    OrchestratorCommandRejectedError: (cause: unknown) =>
      Effect.logDebug("control-plane.stop-chat: the run already settled", { cause }),
    OrchestratorDispatchError: (cause: unknown) =>
      Effect.logDebug("control-plane.stop-chat: the run was no longer interruptible", { cause }),
  };

  const stopChat: ControlPlaneChat["Service"]["stopChat"] = Effect.fn("ControlPlaneChat.stopChat")(
    function* (threadId, key) {
      const { activeRunIds, queuedRunIds } = yield* chatActivity(threadId);
      for (const runId of activeRunIds) {
        yield* engine
          .dispatch({
            type: "run.interrupt",
            commandId: CommandId.make(
              `command:control-plane:${threadId}:${key}:interrupt:${runId}`,
            ),
            threadId,
            runId,
            reason: MOVE_STOP_REASON,
            holdQueue: true,
          })
          .pipe(Effect.asVoid, Effect.catchTags(alreadySettled), Effect.mapError(unreadable));
      }
      for (const runId of queuedRunIds) {
        yield* engine
          .dispatch({
            type: "queued-run.cancel",
            commandId: CommandId.make(`command:control-plane:${threadId}:${key}:cancel:${runId}`),
            threadId,
            runId,
          })
          .pipe(Effect.asVoid, Effect.catchTags(alreadySettled), Effect.mapError(unreadable));
      }
    },
  );

  return ControlPlaneChat.of({
    coordinatorThreadOf,
    chatHandoffState,
    setChatHandoff,
    chatActivity,
    stopChat,
  });
});

export const layer = Layer.effect(ControlPlaneChat, make);
