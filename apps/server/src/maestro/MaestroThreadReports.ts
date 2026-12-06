/**
 * Threads that Maestro owns report to it by themselves. A turn is Maestro's when Maestro created
 * the thread or sent the message that started the turn.
 */
import {
  CommandId,
  MAESTRO_PROJECT_ID,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type RunId,
  type ThreadId,
  idleCompactionOf,
} from "@kcode/contracts";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import * as KeyedLock from "@kcode/shared/KeyedLock";
import { KCODE_MAESTRO_SEND_TOOL } from "@kcode/shared/kcodeMcpToolPresentation";
import { backgroundWorkHoldsCompletion } from "@kcode/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@kcode/shared/threadLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import { latestConversationOf } from "./MaestroService.ts";

const REPORT_BODY_MAX_CHARS = 4_000;

export class MaestroThreadReports extends Context.Service<
  MaestroThreadReports,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** Whether the thread's current turn is Maestro's. */
    readonly reportsToMaestro: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Sends the thread agent's own message to Maestro; false when the turn is not Maestro's. */
    readonly send: (threadId: ThreadId, message: string) => Effect.Effect<boolean>;
  }
>()("kcode/maestro/MaestroThreadReports") {}

type RunEnd = "completed" | "failed" | "interrupted" | "cancelled";

const isRunEnd = (status: OrchestrationV2Run["status"]): status is RunEnd =>
  status === "completed" ||
  status === "failed" ||
  status === "interrupted" ||
  status === "cancelled";

const clip = (text: string, threadId: ThreadId) =>
  text.length <= REPORT_BODY_MAX_CHARS
    ? text
    : `${text.slice(0, REPORT_BODY_MAX_CHARS)}\n\n[Cut here. Read the rest with kcode_thread_read, threadId ${threadId}.]`;

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;

  const maestroSenderOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const message = (yield* projections.getMessagesById(run.threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    if (message === undefined) return { message, sender: null };
    const sender =
      message.senderThreadId === undefined
        ? null
        : yield* projections.getThreadShell(message.senderThreadId);
    return { message, sender: sender?.projectId === MAESTRO_PROJECT_ID ? sender : null };
  });

  // A restart or a usage-limit resume continues the same turn as a new run.
  const turnStartOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    let current = run;
    for (let hops = 0; hops < 20; hops += 1) {
      const previousId =
        current.restartContinuationOfRunId ?? current.usageLimitContinuationOfRunId;
      if (previousId === undefined) break;
      const { runs } = yield* projections.getThreadRecords(run.threadId, ["runs"], {
        runIds: [previousId],
      });
      const previous = runs.find((candidate) => candidate.id === previousId);
      if (previous === undefined) break;
      current = previous;
    }
    return current;
  });

  const previousRunOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { runs } = yield* projections.getThreadRecords(run.threadId, ["runs"]);
    return runs
      .filter(
        (candidate) =>
          candidate.status !== "queued" &&
          candidate.status !== "rolled_back" &&
          candidate.ordinal < run.ordinal,
      )
      .reduce<OrchestrationV2Run | undefined>(
        (latest, candidate) =>
          latest === undefined || candidate.ordinal > latest.ordinal ? candidate : latest,
        undefined,
      );
  });

  // A wake turn starts from a message the server sent, so it belongs to the turn it continues.
  const ownershipStartOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    let current = yield* turnStartOf(run);
    for (let hops = 0; hops < 20; hops += 1) {
      const started = yield* maestroSenderOf(current);
      if (
        started.message === undefined ||
        (started.message.delegatedCompletion === undefined &&
          started.message.notification === undefined)
      ) {
        return started;
      }
      const previous = yield* previousRunOf(current);
      if (previous === undefined) return started;
      current = yield* turnStartOf(previous);
    }
    return yield* maestroSenderOf(current);
  });

  /** The Maestro chat that owns this run's turn, by the two ownership rules. */
  const ownerOf = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    run: OrchestrationV2Run,
  ) {
    if (thread.projectId === MAESTRO_PROJECT_ID) return null;
    const started = yield* ownershipStartOf(run);
    if (started.message !== undefined && idleCompactionOf(started.message) !== undefined) {
      return null;
    }
    if (started.sender !== null) return started.sender;
    if (thread.createdBy !== "agent") return null;
    const { runs } = yield* projections.getThreadRecords(thread.id, ["runs"]);
    const first = runs.reduce<OrchestrationV2Run | undefined>(
      (earliest, candidate) =>
        earliest === undefined || candidate.ordinal < earliest.ordinal ? candidate : earliest,
      undefined,
    );
    return first === undefined ? null : (yield* maestroSenderOf(first)).sender;
  });

  /** An archived or deleted Maestro chat hands its reports to the latest active one. */
  const targetOf = Effect.fnUntraced(function* (owner: OrchestrationV2ThreadShell) {
    if (owner.archivedAt === null && owner.deletedAt === null) return owner.id;
    const { threads } = yield* projections.getShellSnapshot({
      location: "active",
      projectId: MAESTRO_PROJECT_ID,
    });
    return Option.getOrNull(Option.map(latestConversationOf(threads), (thread) => thread.id));
  });

  const currentRunOf = Effect.fnUntraced(function* (threadId: ThreadId) {
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"]);
    return runs
      .filter((run) => run.status !== "queued" && run.status !== "rolled_back")
      .reduce<OrchestrationV2Run | undefined>(
        (latest, candidate) =>
          latest === undefined || candidate.ordinal > latest.ordinal ? candidate : latest,
        undefined,
      );
  });

  const deliver = Effect.fnUntraced(function* (input: {
    readonly thread: OrchestrationV2ThreadShell;
    readonly target: ThreadId;
    readonly key: string;
    readonly text: string;
  }) {
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:maestro-report:${input.key}`),
      threadId: input.target,
      messageId: MessageId.make(`message:maestro-report:${input.key}`),
      text: input.text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: input.thread.id,
    });
  });

  // The thread shows the report as the same row the agent's own kcode_maestro_send call gets.
  const recordReport = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    signal: string,
    message: string,
  ) {
    const now = yield* DateTime.now;
    yield* eventSink.write({
      events: [
        {
          id: yield* ids.allocate.event({ threadId }),
          type: "turn-item.updated",
          threadId,
          runId,
          occurredAt: now,
          payload: {
            id: ids.derive.runSignalTurnItem({ runId, signal: `maestro-report:${signal}` }),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            // EventSink allocates the real position, after the run's existing items.
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "dynamic_tool",
            toolName: `kcode.${KCODE_MAESTRO_SEND_TOOL}`,
            input: { message },
          },
        },
      ],
    });
  });

  const report = Effect.fnUntraced(function* (input: {
    readonly thread: OrchestrationV2ThreadShell;
    readonly run: OrchestrationV2Run;
    readonly signal: string;
    readonly status: string;
    readonly body: string | null;
    readonly next?: string;
  }) {
    const owner = yield* ownerOf(input.thread, input.run);
    if (owner === null) return;
    const target = yield* targetOf(owner);
    if (target === null) {
      yield* Effect.logWarning("no active Maestro chat to report to", {
        threadId: input.thread.id,
      });
      return;
    }
    const message = [
      input.status,
      ...(input.body === null || input.body.trim() === ""
        ? []
        : [clip(input.body.trim(), input.thread.id)]),
      ...(input.next === undefined ? [] : [input.next]),
    ].join("\n\n");
    const link = formatThreadLink({ environmentId, threadId: input.thread.id }, input.thread.title);
    yield* deliver({
      thread: input.thread,
      target,
      key: `${input.thread.id}:${input.run.id}:${input.signal}`,
      text: `Report from thread ${link}: ${message}`,
    });
    yield* recordReport(input.thread.id, input.run.id, input.signal, message);
  });

  const lastAssistantText = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { messages } = yield* projections.getThreadRecords(run.threadId, ["messages"], {
      messageRunIds: [run.id],
      messageRoles: ["assistant"],
    });
    return messages.at(-1)?.text ?? null;
  });

  const lastErrorText = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
    });
    const error = turnItems.findLast((item) => item.type === "error");
    return error?.type === "error" ? error.failure.message : null;
  });

  const reportRunEnd = Effect.fnUntraced(function* (run: OrchestrationV2Run, status: RunEnd) {
    // A queued message that was cancelled never became a turn.
    if (status === "cancelled" && run.startedAt === null) return;
    if (yield* engine.restartContinuationPending(run)) return;
    const thread = yield* projections.getThreadShell(run.threadId);
    if (thread === null || thread.projectId === MAESTRO_PROJECT_ID) return;
    if (
      status === "completed" &&
      backgroundWorkHoldsCompletion(thread.pendingBackgroundTasks ?? [])
    ) {
      return;
    }
    const answer = yield* lastAssistantText(run);
    yield* report({
      thread,
      run,
      signal: "end",
      ...(status === "completed"
        ? { status: "finished.", body: answer }
        : status === "failed"
          ? {
              status: "blocked. The run failed and the thread cannot continue by itself.",
              body: (yield* lastErrorText(run)) ?? answer,
            }
          : {
              status: "blocked. The run was interrupted before it finished.",
              body: answer,
            }),
    });
  });

  const reportRequest = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    request: OrchestrationV2RuntimeRequest,
  ) {
    const thread = yield* projections.getThreadShell(threadId);
    if (thread === null || thread.projectId === MAESTRO_PROJECT_ID) return;
    const current = yield* projections.getRuntimeRequest(threadId, request.id);
    if (current?.status !== "pending") return;
    const { runs, turnItems } = yield* projections.getThreadRecords(
      threadId,
      ["runs", "turnItems"],
      { runIds: [runId], turnItemRunId: runId },
    );
    const run = runs.find((candidate) => candidate.id === runId);
    if (run === undefined) return;
    const item = turnItems.find(
      (candidate) =>
        (candidate.type === "approval_request" || candidate.type === "user_input_request") &&
        candidate.requestId === request.id,
    );
    const question = request.kind === "user_input";
    yield* report({
      thread,
      run,
      signal: `request:${request.id}`,
      status: question
        ? "blocked. It asked a question and waits for the answer."
        : "blocked. It waits for an approval.",
      body:
        item?.type === "user_input_request"
          ? item.questions.map((entry) => entry.question).join("\n")
          : item?.type === "approval_request"
            ? [item.prompt ?? item.requestKind, item.reason]
                .filter((line) => line !== undefined)
                .join("\n")
            : null,
      next: `Read it with kcode_pending_request action read, threadId ${threadId}, and requestId ${request.id}. Answer it with action respond when the answer follows from the user's instructions; otherwise ask the user, then answer it.`,
    });
  });

  // Runs for every domain event; most events return before any work is needed.
  const handle: MaestroThreadReports["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (isRunEnd(event.payload.status)) {
          yield* reportRunEnd(event.payload, event.payload.status);
        }
        return;
      }
      if (
        event.type !== "runtime-request.updated" ||
        event.payload.status !== "pending" ||
        event.runId === undefined ||
        event.payload.kind === "dynamic_tool_call" ||
        event.payload.kind === "auth_refresh"
      ) {
        return;
      }
      yield* reportRequest(event.threadId, event.runId, event.payload);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("reporting a thread to Maestro failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const reportsToMaestro: MaestroThreadReports["Service"]["reportsToMaestro"] = Effect.fn(
    "MaestroThreadReports.reportsToMaestro",
  )(
    function* (threadId) {
      const thread = yield* projections.getThreadShell(threadId);
      const run = thread === null ? undefined : yield* currentRunOf(threadId);
      return thread !== null && run !== undefined && (yield* ownerOf(thread, run)) !== null;
    },
    Effect.orElseSucceed(() => false),
  );

  const send: MaestroThreadReports["Service"]["send"] = Effect.fn("MaestroThreadReports.send")(
    function* (threadId, message) {
      const thread = yield* projections.getThreadShell(threadId);
      const run = thread === null ? undefined : yield* currentRunOf(threadId);
      const owner = thread === null || run === undefined ? null : yield* ownerOf(thread, run);
      const target = owner === null ? null : yield* targetOf(owner);
      if (thread === null || target === null) return false;
      const link = formatThreadLink({ environmentId, threadId }, thread.title);
      yield* deliver({
        thread,
        target,
        key: `${threadId}:message:${yield* randomUuidV4}`,
        text: `Message from thread ${link}: ${message}`,
      });
      return true;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("sending a thread's message to Maestro failed", { cause }).pipe(
        Effect.as(false),
      ),
    ),
  );

  const start: MaestroThreadReports["Service"]["start"] = Effect.fn("MaestroThreadReports.start")(
    function* () {
      // One thread's reports stay in order while a slow one delays only that thread.
      const reactions = yield* KeyedLock.makeRunner<ThreadId>();
      yield* forkParked(
        Stream.runForEach(engine.streamDomainEvents, (event) =>
          event.type === "run.updated" || event.type === "runtime-request.updated"
            ? reactions.run(event.threadId, handle(event))
            : Effect.void,
        ).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Maestro thread report event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return { start, handle, reportsToMaestro, send } satisfies MaestroThreadReports["Service"];
});

export const layer = Layer.effect(MaestroThreadReports, make);
