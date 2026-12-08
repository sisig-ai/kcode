/**
 * Threads that a coordinator chat owns report to it by themselves: Maestro, or the Suite agent that
 * created the thread or sent the message that started the turn. A coordinator chat never reports.
 */
import {
  type AgentRole,
  CommandId,
  type EnvironmentId,
  MAESTRO_PROJECT_ID,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadShell,
  type RunId,
  SUITES_PROJECT_ID,
  type Suite,
  type ThreadId,
  idleCompactionOf,
  isCoordinatorProjectId,
  suiteScopeId,
} from "@kcode/contracts";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import * as KeyedLock from "@kcode/shared/KeyedLock";
import {
  KCODE_MAESTRO_SEND_TOOL,
  KCODE_SUITE_SEND_TOOL,
} from "@kcode/shared/kcodeMcpToolPresentation";
import { backgroundWorkHoldsCompletion } from "@kcode/shared/orchestrationV2PendingBackgroundWork";
import { formatThreadLink } from "@kcode/shared/threadLinks";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as MaestroService from "./MaestroService.ts";
import { latestConversationOf } from "./MaestroService.ts";
import { RemoteCoordinatorOutbox } from "./RemoteCoordinatorOutbox.ts";

const REPORT_BODY_MAX_CHARS = 4_000;
// A finished run with no answer of its own says so, rather than repeat an earlier run's text.
const NO_FINAL_MESSAGE = "No final message.";
/** The status word of a report whose run finished; every other report says the thread is blocked. */
export const FINISHED_STATUS = "finished.";

type CoordinatorKind = "maestro" | "suite";

interface CoordinatorOwner {
  readonly thread: OrchestrationV2ThreadShell;
  readonly kind: CoordinatorKind;
  /** A Suite agent chat's title, which its reports name. */
  readonly suiteTitle: string | null;
}

/** The coordinator chat that owns a turn, here or on the linked environment that started it. */
type Owner =
  | CoordinatorOwner
  | {
      readonly kind: "remote";
      readonly environmentId: EnvironmentId;
      readonly coordinatorThreadId: ThreadId;
      readonly role: AgentRole;
      /** A linked Suite agent's title, which the row on the member thread names. */
      readonly suiteTitle: string | null;
    };

/** What a thread agent's message did: delivered, not its to send, or its Maestro is away. */
export type MaestroSendOutcome =
  | { readonly status: "sent" }
  | { readonly status: "not_owned" }
  | { readonly status: "unreachable"; readonly environmentId: EnvironmentId };

/**
 * Where a report goes: that chat while it is an active Maestro chat, else the
 * latest active one, or none when Maestro has no chat.
 */
export const maestroReportTarget = Effect.fnUntraced(function* (threadId: ThreadId | null) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const owner = threadId === null ? null : yield* projections.getThreadShell(threadId);
  if (
    owner !== null &&
    owner.projectId === MAESTRO_PROJECT_ID &&
    owner.archivedAt === null &&
    owner.deletedAt === null
  ) {
    return owner.id;
  }
  const { threads } = yield* projections.getShellSnapshot({
    location: "active",
    projectId: MAESTRO_PROJECT_ID,
  });
  return Option.getOrNull(Option.map(latestConversationOf(threads), (thread) => thread.id));
});

/**
 * Where a Suite report goes: that chat while its Suite exists and neither it nor the chat
 * was archived or deleted, else none.
 */
export const suiteReportTarget = Effect.fnUntraced(function* (threadId: ThreadId | null) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const suites = yield* SuiteService.SuiteService;
  const thread = threadId === null ? null : yield* projections.getThreadShell(threadId);
  if (
    thread === null ||
    thread.projectId !== SUITES_PROJECT_ID ||
    thread.archivedAt !== null ||
    thread.deletedAt !== null
  ) {
    return null;
  }
  const suite = yield* suites.suiteOfCoordinator(thread.id);
  return Option.isSome(suite) && suite.value.archivedAt === null ? thread.id : null;
});

export class MaestroThreadReports extends Context.Service<
  MaestroThreadReports,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
    /** The kind of coordinator the thread's current turn reports to, or null when none owns it. */
    readonly ownerKindOf: (threadId: ThreadId) => Effect.Effect<CoordinatorKind | null>;
    /** Whether the thread's current turn is Maestro's. */
    readonly reportsToMaestro: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Sends the thread agent's own message to whoever owns its turn; `not_owned` when nobody does. */
    readonly send: (threadId: ThreadId, message: string) => Effect.Effect<MaestroSendOutcome>;
    /**
     * Sends a thread agent's message to Maestro: the owner when Maestro owns the turn, otherwise
     * the latest active Maestro chat, which any thread can reach. It creates one when Maestro has
     * none, and `not_owned` for a thread in the Maestro project.
     */
    readonly sendToMaestro: (
      threadId: ThreadId,
      message: string,
    ) => Effect.Effect<MaestroSendOutcome>;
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
  const suites = yield* SuiteService.SuiteService;
  const maestro = yield* MaestroService.MaestroService;
  const outbox = yield* RemoteCoordinatorOutbox;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;

  const coordinatorSenderOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const message = (yield* projections.getMessagesById(run.threadId, [run.userMessageId])).get(
      run.userMessageId,
    );
    if (message === undefined) return { message, owner: null };
    const linked = message.linkedSender;
    if (linked !== undefined && linked.agentRole !== undefined) {
      return {
        message,
        owner: {
          kind: "remote",
          environmentId: linked.environmentId,
          coordinatorThreadId: linked.threadId,
          role: linked.agentRole,
          suiteTitle: linked.agentRole === "suite" ? linked.title : null,
        } satisfies Owner,
      };
    }
    const sender =
      message.senderThreadId === undefined
        ? null
        : yield* projections.getThreadShell(message.senderThreadId);
    if (sender === null || !isCoordinatorProjectId(sender.projectId)) {
      return { message, owner: null };
    }
    return { message, owner: yield* ownerFromShell(sender) };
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
      const started = yield* coordinatorSenderOf(current);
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
    return yield* coordinatorSenderOf(current);
  });

  const ownerFromShell = Effect.fnUntraced(function* (sender: OrchestrationV2ThreadShell) {
    if (sender.projectId === MAESTRO_PROJECT_ID) {
      return { thread: sender, kind: "maestro", suiteTitle: null } satisfies CoordinatorOwner;
    }
    const suite = yield* suites.suiteOfCoordinator(sender.id);
    return Option.match(suite, {
      onNone: () => null,
      onSome: (found) =>
        ({ thread: sender, kind: "suite", suiteTitle: found.title }) satisfies CoordinatorOwner,
    });
  });

  /** The Suite a coordinator chat belongs to here, if this machine still stores it. */
  const suiteOfChat = Effect.fnUntraced(function* (coordinatorThreadId: ThreadId) {
    return yield* suites
      .suiteOfCoordinator(coordinatorThreadId)
      .pipe(Effect.orElseSucceed(() => Option.none<Suite>()));
  });

  /** Whether this machine may write the Suite's state; a Suite that moved away is read-only here. */
  const suiteWritableHere = Effect.fnUntraced(function* (coordinatorThreadId: ThreadId) {
    const suite = yield* suiteOfChat(coordinatorThreadId);
    return Option.isSome(suite) && (yield* controlPlane.isOwnedHere(suiteScopeId(suite.value.id)));
  });

  /** A Suite agent chat whose Suite moved here, so turns its old machine started report to it again. */
  const movedSuiteChat = Effect.fnUntraced(function* (
    owner: Extract<Owner, { readonly kind: "remote" }>,
  ) {
    if (!(yield* suiteWritableHere(owner.coordinatorThreadId))) return null;
    const suite = yield* suiteOfChat(owner.coordinatorThreadId);
    if (Option.isNone(suite)) return null;
    const thread = yield* projections.getThreadShell(owner.coordinatorThreadId);
    if (thread === null) return null;
    return {
      thread,
      kind: "suite",
      suiteTitle: suite.value.title,
    } satisfies CoordinatorOwner;
  });

  const ownerStartOf = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    run: OrchestrationV2Run,
  ) {
    const started = yield* ownershipStartOf(run);
    if (started.message !== undefined && idleCompactionOf(started.message) !== undefined) {
      return null;
    }
    if (started.owner !== null) return started.owner;
    if (thread.createdBy !== "agent") return null;
    const { runs } = yield* projections.getThreadRecords(thread.id, ["runs"]);
    const first = runs.reduce<OrchestrationV2Run | undefined>(
      (earliest, candidate) =>
        earliest === undefined || candidate.ordinal < earliest.ordinal ? candidate : earliest,
      undefined,
    );
    return first === undefined ? null : (yield* coordinatorSenderOf(first)).owner;
  });

  /** The coordinator chat that owns this run's turn, by the two ownership rules. */
  const ownerOf = Effect.fnUntraced(function* (
    thread: OrchestrationV2ThreadShell,
    run: OrchestrationV2Run,
  ) {
    if (thread.projectId === MAESTRO_PROJECT_ID) return null;
    const owner = yield* ownerStartOf(thread, run);
    // A Suite agent chat reports only to Maestro, which is how Maestro hears back from it.
    const maestroOwned =
      owner !== null &&
      (owner.kind === "remote" ? owner.role === "maestro" : owner.kind === "maestro");
    return owner !== null && thread.projectId === SUITES_PROJECT_ID && !maestroOwned ? null : owner;
  });

  /**
   * Where a report goes: a Suite agent's own chat while it is active, and an archived or deleted
   * Maestro chat hands its reports to the latest active one. A Suite agent chat has no successor.
   */
  const targetOf = Effect.fnUntraced(function* (owner: CoordinatorOwner) {
    if (owner.kind === "suite") {
      return yield* suiteReportTarget(owner.thread.id).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
        Effect.provideService(SuiteService.SuiteService, suites),
      );
    }
    if (owner.thread.archivedAt === null && owner.thread.deletedAt === null) return owner.thread.id;
    return yield* maestroReportTarget(owner.thread.id).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
    );
  });

  /** The newest active Maestro chat, creating one when Maestro has none yet. */
  const latestMaestroChat = Effect.gen(function* () {
    const latest = yield* maestro.latestThreadId;
    return Option.isSome(latest) ? latest.value : (yield* maestro.ensure()).threadId;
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
    readonly kind: CoordinatorKind;
  }) {
    const prefix = input.kind === "maestro" ? "maestro" : "suite";
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:${prefix}-report:${input.key}`),
      threadId: input.target,
      messageId: MessageId.make(`message:${prefix}-report:${input.key}`),
      text: input.text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      senderThreadId: input.thread.id,
    });
  });

  // The thread shows the report as the same row the agent's own send call gets.
  const recordReport = Effect.fnUntraced(function* (
    threadId: ThreadId,
    runId: RunId,
    signal: string,
    message: string,
    owner: Owner,
    identity?: { readonly runId: RunId; readonly sourceMessageId?: MessageId },
  ) {
    const kind = owner.kind === "remote" ? owner.role : owner.kind;
    const prefix = kind === "maestro" ? "maestro" : "suite";
    const suiteTitle = owner.kind === "suite" || owner.kind === "remote" ? owner.suiteTitle : null;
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
            id: ids.derive.runSignalTurnItem({ runId, signal: `${prefix}-report:${signal}` }),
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
            toolName: `kcode.${kind === "maestro" ? KCODE_MAESTRO_SEND_TOOL : KCODE_SUITE_SEND_TOOL}`,
            input: {
              message,
              ...(suiteTitle === null ? {} : { suite: suiteTitle }),
              ...identity,
            },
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
    /** Which run and message the report speaks for, kept on the member thread's report row. */
    readonly identity?: { readonly runId: RunId; readonly sourceMessageId?: MessageId };
  }) {
    const found = yield* ownerOf(input.thread, input.run);
    if (found === null) return;
    // A Suite that moved here owns the turns its old machine started, so their reports come home.
    const owner: Owner =
      found.kind === "remote" && found.role === "suite"
        ? ((yield* movedSuiteChat(found)) ?? found)
        : found;
    const message = [
      input.status,
      ...(input.body === null || input.body.trim() === ""
        ? []
        : [clip(input.body.trim(), input.thread.id)]),
      ...(input.next === undefined ? [] : [input.next]),
    ].join("\n\n");
    const link = formatThreadLink({ environmentId, threadId: input.thread.id }, input.thread.title);
    const key = `${input.thread.id}:${input.run.id}:${input.signal}`;
    const text = `Report from thread ${link}: ${message}`;
    if (owner.kind === "remote") {
      yield* outbox.enqueue({
        originEnvironmentId: owner.environmentId,
        coordinatorThreadId: owner.coordinatorThreadId,
        coordinatorRole: owner.role,
        threadId: input.thread.id,
        threadTitle: input.thread.title,
        kind: "report",
        text,
        dedupeKey: key,
      });
      yield* recordReport(
        input.thread.id,
        input.run.id,
        input.signal,
        message,
        owner,
        input.identity,
      );
      return;
    }
    // A Suite that moved away is read-only here, and this thread keeps addressing the machine that
    // ran its turn, so the report waits in the local outbox for whoever owns the Suite now.
    if (owner.kind === "suite" && !(yield* suiteWritableHere(owner.thread.id))) {
      yield* outbox.enqueue({
        originEnvironmentId: environmentId,
        coordinatorThreadId: owner.thread.id,
        coordinatorRole: "suite",
        threadId: input.thread.id,
        threadTitle: input.thread.title,
        kind: "report",
        text,
        dedupeKey: key,
      });
      yield* recordReport(
        input.thread.id,
        input.run.id,
        input.signal,
        message,
        owner,
        input.identity,
      );
      return;
    }
    const target = yield* targetOf(owner);
    if (target === null) {
      yield* Effect.logWarning("no active coordinator chat to report to", {
        threadId: input.thread.id,
        ownerKind: owner.kind,
      });
      return;
    }
    // A late update can report the same run again; only a new report moves a commitment.
    const delivered =
      (yield* projections.getThreadRecords(target, ["messages"], {
        messageIds: [
          MessageId.make(`message:${owner.kind === "maestro" ? "maestro" : "suite"}-report:${key}`),
        ],
      })).messages.length > 0;
    yield* deliver({ thread: input.thread, target, key, text, kind: owner.kind });
    if (owner.kind === "suite" && !delivered) {
      yield* suites
        .noteThreadReport({
          environmentId,
          threadId: input.thread.id,
          runId: input.run.id,
          blocked: input.status !== FINISHED_STATUS,
          summary: message,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("moving a Suite commitment on a report failed", { cause }),
          ),
        );
    }
    yield* recordReport(
      input.thread.id,
      input.run.id,
      input.signal,
      message,
      owner,
      input.identity,
    );
  });

  /**
   * The run's answer: its root agent's last assistant message by item position. A note the provider
   * sent apart from the answer, a commentary line, or a subagent's message can land later and is
   * not the answer. Timestamps cannot order them: a provider batch writes them at one instant.
   */
  const finalAnswerOf = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
    });
    const answers = turnItems
      .filter(
        (item) =>
          item.type === "assistant_message" &&
          item.delivery !== "async" &&
          (run.rootNodeId === null || item.nodeId === null || item.nodeId === run.rootNodeId),
      )
      .toSorted((left, right) => left.ordinal - right.ordinal);
    const answer =
      answers.findLast(
        (item) => item.type === "assistant_message" && item.phase !== "commentary",
      ) ?? answers.at(-1);
    if (answer?.type === "assistant_message") {
      const text =
        answer.textOmitted === true
          ? ((yield* projections.getThreadRecords(run.threadId, ["messages"], {
              messageIds: [answer.messageId],
            })).messages[0]?.text ?? answer.text)
          : answer.text;
      return { text, messageId: answer.messageId };
    }
    // Messages written without items: the last one of this run, never an earlier run's.
    const { messages } = yield* projections.getThreadRecords(run.threadId, ["messages"], {
      messageRunIds: [run.id],
      messageRoles: ["assistant"],
    });
    const last = messages.at(-1);
    return last === undefined ? null : { text: last.text, messageId: last.id };
  });

  const lastErrorText = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const { turnItems } = yield* projections.getThreadRecords(run.threadId, ["turnItems"], {
      turnItemRunId: run.id,
    });
    const error = turnItems.findLast((item) => item.type === "error");
    return error?.type === "error" ? error.failure.message : null;
  });

  const reportRunEnd = Effect.fnUntraced(function* (ended: OrchestrationV2Run, endStatus: RunEnd) {
    // A queued message that was cancelled never became a turn.
    if (endStatus === "cancelled" && ended.startedAt === null) return;
    // Bookkeeping writes `run.updated` again for a run that already ended, after the thread moved
    // on. A report speaks for the thread's newest run, so a superseded run reports that one instead.
    const latest = yield* currentRunOf(ended.threadId);
    const superseded = latest !== undefined && latest.ordinal > ended.ordinal;
    if (superseded && !isRunEnd(latest.status)) return;
    const run = superseded ? latest : ended;
    const status = superseded && isRunEnd(latest.status) ? latest.status : endStatus;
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
    const answer = yield* finalAnswerOf(run);
    const identity = {
      runId: run.id,
      ...(answer === null ? {} : { sourceMessageId: answer.messageId }),
    };
    yield* report({
      thread,
      run,
      signal: "end",
      identity,
      ...(status === "completed"
        ? { status: FINISHED_STATUS, body: answer?.text ?? NO_FINAL_MESSAGE }
        : status === "failed"
          ? {
              status: "blocked. The run failed and the thread cannot continue by itself.",
              body: (yield* lastErrorText(run)) ?? answer?.text ?? null,
            }
          : {
              status: "blocked. The run was interrupted before it finished.",
              body: answer?.text ?? null,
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
          Effect.logWarning("reporting a thread to its coordinator failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  const ownerKindOf: MaestroThreadReports["Service"]["ownerKindOf"] = Effect.fn(
    "MaestroThreadReports.ownerKindOf",
  )(
    function* (threadId) {
      const thread = yield* projections.getThreadShell(threadId);
      const run = thread === null ? undefined : yield* currentRunOf(threadId);
      const owner = thread === null || run === undefined ? null : yield* ownerOf(thread, run);
      return owner === null ? null : owner.kind === "remote" ? owner.role : owner.kind;
    },
    Effect.orElseSucceed(() => null),
  );

  const reportsToMaestro: MaestroThreadReports["Service"]["reportsToMaestro"] = Effect.fn(
    "MaestroThreadReports.reportsToMaestro",
  )(function* (threadId) {
    return (yield* ownerKindOf(threadId)) === "maestro";
  });

  const send: MaestroThreadReports["Service"]["send"] = Effect.fn("MaestroThreadReports.send")(
    function* (threadId, message) {
      const thread = yield* projections.getThreadShell(threadId);
      const run = thread === null ? undefined : yield* currentRunOf(threadId);
      const found = thread === null || run === undefined ? null : yield* ownerOf(thread, run);
      if (thread === null || found === null) {
        return { status: "not_owned" } satisfies MaestroSendOutcome;
      }
      const owner: Owner =
        found.kind === "remote" && found.role === "suite"
          ? ((yield* movedSuiteChat(found)) ?? found)
          : found;
      const link = formatThreadLink({ environmentId, threadId }, thread.title);
      const text = `Message from thread ${link}: ${message}`;
      if (owner.kind === "remote") {
        if (!(yield* outbox.consumerAlive(owner.environmentId))) {
          return {
            status: "unreachable",
            environmentId: owner.environmentId,
          } satisfies MaestroSendOutcome;
        }
        yield* outbox.enqueue({
          originEnvironmentId: owner.environmentId,
          coordinatorThreadId: owner.coordinatorThreadId,
          coordinatorRole: owner.role,
          threadId,
          threadTitle: thread.title,
          kind: "message",
          text,
          dedupeKey: `${threadId}:message:${yield* randomUuidV4}`,
        });
        return { status: "sent" } satisfies MaestroSendOutcome;
      }
      // The Suite moved away, so the message waits in this machine's outbox for its new owner.
      if (owner.kind === "suite" && !(yield* suiteWritableHere(owner.thread.id))) {
        yield* outbox.enqueue({
          originEnvironmentId: environmentId,
          coordinatorThreadId: owner.thread.id,
          coordinatorRole: "suite",
          threadId,
          threadTitle: thread.title,
          kind: "message",
          text,
          dedupeKey: `${threadId}:message:${yield* randomUuidV4}`,
        });
        return { status: "sent" } satisfies MaestroSendOutcome;
      }
      const target = yield* targetOf(owner);
      if (target === null) return { status: "not_owned" } satisfies MaestroSendOutcome;
      yield* deliver({
        thread,
        target,
        key: `${threadId}:message:${yield* randomUuidV4}`,
        text,
        kind: owner.kind,
      });
      return { status: "sent" } satisfies MaestroSendOutcome;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("sending a thread's message to its coordinator failed", { cause }).pipe(
        Effect.as({ status: "not_owned" } as MaestroSendOutcome),
      ),
    ),
  );

  // Any thread can reach Maestro, even for a turn Maestro did not start.
  const sendToMaestro: MaestroThreadReports["Service"]["sendToMaestro"] = Effect.fn(
    "MaestroThreadReports.sendToMaestro",
  )(
    function* (threadId, message) {
      const thread = yield* projections.getThreadShell(threadId);
      if (thread === null || thread.projectId === MAESTRO_PROJECT_ID) {
        return { status: "not_owned" } satisfies MaestroSendOutcome;
      }
      const run = yield* currentRunOf(threadId);
      const owner = run === undefined ? null : yield* ownerOf(thread, run);
      const link = formatThreadLink({ environmentId, threadId }, thread.title);
      const text = `Message from thread ${link}: ${message}`;
      if (owner !== null && owner.kind === "remote") {
        if (!(yield* outbox.consumerAlive(owner.environmentId))) {
          return {
            status: "unreachable",
            environmentId: owner.environmentId,
          } satisfies MaestroSendOutcome;
        }
        yield* outbox.enqueue({
          originEnvironmentId: owner.environmentId,
          coordinatorThreadId: owner.coordinatorThreadId,
          coordinatorRole: owner.role,
          threadId,
          threadTitle: thread.title,
          kind: "message",
          text,
          dedupeKey: `${threadId}:message:${yield* randomUuidV4}`,
        });
        return { status: "sent" } satisfies MaestroSendOutcome;
      }
      const owned = owner !== null && owner.kind === "maestro" ? yield* targetOf(owner) : null;
      const target = owned ?? (yield* latestMaestroChat);
      yield* deliver({
        thread,
        target,
        key: `${threadId}:message:${yield* randomUuidV4}`,
        text,
        kind: "maestro",
      });
      return { status: "sent" } satisfies MaestroSendOutcome;
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("sending a thread's message to Maestro failed", { cause }).pipe(
        Effect.as({ status: "not_owned" } as MaestroSendOutcome),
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
            Effect.logWarning("a thread report event stream failed", { cause }),
          ),
        ),
      );
    },
  );

  return {
    start,
    handle,
    ownerKindOf,
    reportsToMaestro,
    send,
    sendToMaestro,
  } satisfies MaestroThreadReports["Service"];
});

export const layer = Layer.effect(MaestroThreadReports, make);
