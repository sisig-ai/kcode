import { assert, it } from "@effect/vitest";
import {
  type AgentRole,
  CommandId,
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  MessageId,
  NodeId,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  SUITES_PROJECT_ID,
  SuiteId,
  ThreadId,
  TurnItemId,
  suiteScopeId,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import { backgroundWorkHoldsCompletion } from "@kcode/shared/orchestrationV2PendingBackgroundWork";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as MaestroService from "./MaestroService.ts";
import * as MaestroThreadReports from "./MaestroThreadReports.ts";
import * as RemoteCoordinatorOutbox from "./RemoteCoordinatorOutbox.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("These tests start no provider process"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

/** The Suite rows these tests do not need a database for: a Suite agent chat id and its title. */
class TestSuiteAgents extends Context.Service<
  TestSuiteAgents,
  { readonly titles: Map<ThreadId, string> }
>()("kcode/maestro/MaestroThreadReports.test/TestSuiteAgents") {}

// A fresh database per test, so thread and message ids can repeat.
const makeLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRuntime = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    RemoteCoordinatorOutbox.layer.pipe(Layer.provide(layerDatabase)),
    IdAllocator.layer,
    Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
    }),
    ControlPlane.layer.pipe(
      Layer.provide(layerDatabase),
      Layer.provide(
        Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
        }),
      ),
    ),
    ProviderReplayHarness.layerWithRegistry(
      { name: "maestro-thread-reports" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  ).pipe(Layer.provideMerge(NodeCrypto.layer));
  const suiteAgents = new Map<ThreadId, string>();
  const layerCoordinators = Layer.mergeAll(
    Layer.succeed(TestSuiteAgents, { titles: suiteAgents }),
    Layer.mock(SuiteService.SuiteService)({
      suiteOfCoordinator: (threadId: ThreadId) =>
        Effect.succeed(
          Option.map(Option.fromUndefinedOr(suiteAgents.get(threadId)), (title) => ({
            id: SuiteId.make(`suite-of-${threadId}`),
            title,
            archivedAt: null,
          })) as never,
        ),
    }),
    Layer.effect(
      MaestroService.MaestroService,
      Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        return {
          workspaceRoot: "/tmp/kcode-maestro-thread-reports-test",
          latestThreadId: projections
            .getShellSnapshot({ location: "active", projectId: MAESTRO_PROJECT_ID })
            .pipe(
              Effect.map(({ threads }) =>
                Option.map(MaestroService.latestConversationOf(threads), (thread) => thread.id),
              ),
              Effect.mapError(
                (cause) =>
                  new MaestroService.MaestroServiceError({
                    message: "Failed to read the Maestro conversation.",
                    cause,
                  }),
              ),
            ),
          ensure: () =>
            Effect.gen(function* () {
              yield* orchestrator.dispatch({
                type: "thread.create",
                commandId: CommandId.make("ensure-maestro-chat"),
                threadId: ensuredMaestroChat,
                projectId: MAESTRO_PROJECT_ID,
                title: "Maestro",
                modelSelection,
                runtimeMode: "full-access",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                createdBy: "system",
                creationSource: "server",
              });
              return { projectId: MAESTRO_PROJECT_ID, threadId: ensuredMaestroChat };
            }).pipe(
              Effect.mapError(
                (cause) =>
                  new MaestroService.MaestroServiceError({
                    message: "Failed to create the Maestro conversation.",
                    cause,
                  }),
              ),
            ),
        } satisfies MaestroService.MaestroServiceShape;
      }),
    ).pipe(Layer.provide(layerRuntime)),
  );
  return MaestroThreadReports.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(layerRuntime, layerCoordinators)),
  );
};

const maestroChat = ThreadId.make("thread:maestro-chat");
const ensuredMaestroChat = ThreadId.make("thread:maestro-chat-ensured");
const worker = ThreadId.make("thread:worker");

type WakeMessage =
  | {
      readonly delegatedCompletion: NonNullable<
        OrchestrationV2ConversationMessage["delegatedCompletion"]
      >;
    }
  | { readonly notification: NonNullable<OrchestrationV2ConversationMessage["notification"]> };

const delegatedCompletionWake = (parentRunId: RunId): WakeMessage => ({
  delegatedCompletion: {
    parentRunId,
    generation: 1,
    taskIds: [NodeId.make("node:delegated-task")],
  },
});

const notificationWake = (): WakeMessage => ({
  notification: {
    source: { kind: "background_task" },
    outcome: "completed",
    summary: "Background task finished",
  },
});

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const reports = yield* MaestroThreadReports.MaestroThreadReports;
  const suiteAgents = yield* TestSuiteAgents;
  const outbox = yield* RemoteCoordinatorOutbox.RemoteCoordinatorOutbox;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const now = yield* DateTime.now;
  let sequence = 0;
  const next = (prefix: string) => `${prefix}:${(sequence += 1)}`;

  const createThread = (
    threadId: ThreadId,
    options: {
      readonly maestro?: boolean;
      readonly suite?: boolean;
      readonly createdBy?: "user" | "agent" | "system";
    } = {},
  ) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(next("create")),
      threadId,
      projectId: options.maestro
        ? MAESTRO_PROJECT_ID
        : options.suite
          ? SUITES_PROJECT_ID
          : ProjectId.make("project:work"),
      title: options.suite
        ? (suiteAgents.titles.get(threadId) ?? "Suite")
        : options.maestro
          ? "Maestro"
          : "Fix the login bug",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: options.createdBy ?? "user",
      creationSource:
        options.createdBy === "agent" ? "mcp" : options.createdBy === "system" ? "server" : "web",
    });

  /** Creates a Suite agent chat: a thread in the Suites project, with the Suite row that claims it. */
  const createSuiteAgent = Effect.fnUntraced(function* (threadId: ThreadId, title: string) {
    suiteAgents.titles.set(threadId, title);
    yield* createThread(threadId, { suite: true, createdBy: "system" });
  });

  const archive = (threadId: ThreadId) =>
    orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make(next("archive")),
      threadId,
    });

  /** Sends a message that starts a turn, and returns the turn's run. */
  const startTurn = Effect.fnUntraced(function* (threadId: ThreadId, from?: ThreadId) {
    const messageId = MessageId.make(next("message"));
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(next("send")),
      threadId,
      messageId,
      text: "Do the work",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: from === undefined ? "user" : "agent",
      creationSource: from === undefined ? "web" : "mcp",
      ...(from === undefined ? {} : { senderThreadId: from }),
    });
    return (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
      (run) => run.userMessageId === messageId,
    )!;
  });

  /** Starts a turn a coordinator on a linked environment sent. */
  const startLinkedTurn = Effect.fnUntraced(function* (
    threadId: ThreadId,
    sender: {
      readonly environmentId: EnvironmentId;
      readonly threadId: ThreadId;
      readonly title: string;
      readonly agentRole?: AgentRole;
    },
  ) {
    const messageId = MessageId.make(next("message"));
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(next("send")),
      threadId,
      messageId,
      text: "Do the work",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "mcp",
      linkedSender: sender,
    });
    return (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
      (run) => run.userMessageId === messageId,
    )!;
  });

  /** Leaves the run waiting for background work, which reports nothing by itself. */
  const markWaiting = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const event = {
      id: EventId.make(next("event")),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status: "waiting", startedAt: now, completedAt: null },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [event] });
    yield* reports.handle(event);
  });

  /** Starts a turn the server wakes, as a finished background task does. */
  const startWakeTurn = Effect.fnUntraced(function* (
    threadId: ThreadId,
    wake: WakeMessage,
    messageId: MessageId = MessageId.make(next("message")),
  ) {
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(next("send")),
      threadId,
      messageId,
      text: "The background task finished.",
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      ...wake,
    });
    return (yield* projections.getThreadRecords(threadId, ["runs"])).runs.find(
      (run) => run.userMessageId === messageId,
    )!;
  });

  /** Records an open delegated completion delivery, which a delegated wake must match. */
  const openDelivery = Effect.fnUntraced(function* (run: OrchestrationV2Run, messageId: MessageId) {
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(next("event")),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status: "completed",
            startedAt: run.startedAt ?? now,
            completedAt: now,
            delegatedCompletion: {
              disposition: "open",
              nextGeneration: 2,
              delivery: {
                generation: 1,
                messageId,
                taskIds: [NodeId.make("node:delegated-task")],
              },
            },
          },
        },
      ],
    });
  });

  /** Seeds active background work, as a running subagent or delegated child does. */
  const hold = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
    const payload = {
      id: TurnItemId.make(next("item")),
      threadId: run.threadId,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      type: "subagent",
      subagentId: NodeId.make(next("subagent")),
      origin: "provider_native",
      driver: ProviderDriverKind.make("codex"),
      providerInstanceId: instanceId,
      childThreadId: null,
      prompt: "Review the change",
      result: null,
    } satisfies Extract<OrchestrationV2TurnItem, { type: "subagent" }>;
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(next("event")),
          type: "turn-item.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload,
        },
      ],
    });
    return payload;
  });

  const release = Effect.fnUntraced(function* (
    item: Extract<OrchestrationV2TurnItem, { type: "subagent" }>,
  ) {
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(next("event")),
          type: "turn-item.updated",
          threadId: item.threadId,
          ...(item.runId === null ? {} : { runId: item.runId }),
          occurredAt: now,
          payload: { ...item, status: "completed", completedAt: now, updatedAt: now },
        },
      ],
    });
  });

  const shell = (threadId: ThreadId) => projections.getThreadShell(threadId);

  const answer = Effect.fnUntraced(function* (run: OrchestrationV2Run, text: string) {
    const messageId = MessageId.make(next("answer"));
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(next("event")),
          type: "message.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId: run.threadId,
            runId: run.id,
            nodeId: null,
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        },
      ],
    });
    return messageId;
  });

  /** An assistant message with its turn item, as a provider writes both in one batch. */
  const answerItem = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    text: string,
    extra: { readonly delivery?: "async" } = {},
    messageId: MessageId = MessageId.make(next("answer")),
  ) {
    yield* eventSink.write({
      events: [
        {
          id: EventId.make(next("event")),
          type: "message.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: messageId,
            threadId: run.threadId,
            runId: run.id,
            nodeId: null,
            role: "assistant",
            text,
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
            createdAt: now,
            updatedAt: now,
          },
        },
        {
          id: EventId.make(next("event")),
          type: "turn-item.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: TurnItemId.make(next("item")),
            threadId: run.threadId,
            runId: run.id,
            nodeId: run.rootNodeId,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "assistant_message",
            messageId,
            text,
            streaming: false,
            ...extra,
          },
        },
      ],
    });
    return messageId;
  });

  /** Ends the run, as the provider would, and lets the service react. */
  const endTurn = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    status: "completed" | "failed" | "interrupted" = "completed",
  ) {
    const event = {
      id: EventId.make(next("event")),
      type: "run.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: { ...run, status, startedAt: now, completedAt: now },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({ events: [event] });
    yield* reports.handle(event);
    return event;
  });

  const request = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    kind: "user_input" | "command",
  ) {
    const requestId = RuntimeRequestId.make(next("request"));
    const base = {
      id: TurnItemId.make(next("item")),
      threadId: run.threadId,
      runId: run.id,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running" as const,
      title: null,
      startedAt: now,
      completedAt: null,
      updatedAt: now,
      requestId,
    };
    const event = {
      id: EventId.make(next("event")),
      type: "runtime-request.updated",
      threadId: run.threadId,
      runId: run.id,
      occurredAt: now,
      payload: {
        id: requestId,
        nodeId: run.rootNodeId!,
        providerTurnId: null,
        nativeRequestRef: null,
        kind,
        status: "pending",
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:worker"),
        },
        createdAt: now,
        resolvedAt: null,
      },
    } satisfies OrchestrationV2DomainEvent;
    yield* eventSink.write({
      events: [
        event,
        {
          id: EventId.make(next("event")),
          type: "turn-item.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload:
            kind === "user_input"
              ? {
                  ...base,
                  type: "user_input_request",
                  questions: [
                    {
                      id: "q1",
                      header: "Database",
                      question: "Which database do I use?",
                      options: [],
                    },
                  ],
                }
              : {
                  ...base,
                  type: "approval_request",
                  requestKind: "command",
                  prompt: "Run rm -rf build",
                },
        },
      ],
    });
    yield* reports.handle(event);
    return event;
  });

  const reportsFrom = (threadId: ThreadId, from: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["messages"])
      .pipe(
        Effect.map(({ messages }) => messages.filter((message) => message.senderThreadId === from)),
      );

  const reportsIn = (threadId: ThreadId) => reportsFrom(threadId, worker);

  const rowsFor = (threadId: ThreadId, toolName: string) =>
    projections
      .getThreadRecords(threadId, ["turnItems"])
      .pipe(
        Effect.map(({ turnItems }) =>
          turnItems.filter((item) => item.type === "dynamic_tool" && item.toolName === toolName),
        ),
      );

  const messagingRows = (threadId: ThreadId) => rowsFor(threadId, "kcode.kcode_maestro_send");

  const suiteRows = (threadId: ThreadId) => rowsFor(threadId, "kcode.kcode_suite_send");

  yield* createThread(maestroChat, { maestro: true });
  return {
    orchestrator,
    projections,
    reports,
    outbox,
    controlPlane,
    createThread,
    createSuiteAgent,
    archive,
    startTurn,
    startLinkedTurn,
    markWaiting,
    startWakeTurn,
    openDelivery,
    hold,
    release,
    shell,
    answer,
    answerItem,
    endTurn,
    request,
    reportsIn,
    reportsFrom,
    messagingRows,
    suiteRows,
  };
});

it.effect("reports a finished turn that Maestro started, once, and no turn a user started", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, maestroChat);
    const answered = yield* t.answer(run, "The login bug is fixed.");
    const ended = yield* t.endTurn(run);
    yield* t.reports.handle(ended);

    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0]!.text,
      "Report from thread [Fix the login bug](kcode-thread://v2/environment/thread:worker): finished.\n\nThe login bug is fixed.",
    );
    assert.equal(sent[0]!.createdBy, "agent");
    assert.equal(sent[0]!.creationSource, "server");
    const rows = yield* t.messagingRows(worker);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe login bug is fixed.",
      runId: run.id,
      sourceMessageId: answered,
    });

    // Rule (b) follows the message that starts each turn.
    const userRun = yield* t.startTurn(worker);
    yield* t.endTurn(userRun);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 1);
    assert.isFalse(yield* t.reports.reportsToMaestro(worker));
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("reports the run's final answer, not an interim message written at the same time", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, maestroChat);
    yield* t.answerItem(run, "Looking at the login form now.", {}, MessageId.make("message:b"));
    const final = yield* t.answerItem(
      run,
      "The login bug is fixed.",
      {},
      MessageId.make("message:c"),
    );
    // A note the provider sends apart from the answer can land after it, in the same run.
    yield* t.answerItem(
      run,
      "Still running the last test file.",
      { delivery: "async" },
      MessageId.make("message:d"),
    );
    yield* t.endTurn(run);

    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0]!.text,
      "Report from thread [Fix the login bug](kcode-thread://v2/environment/thread:worker): finished.\n\nThe login bug is fixed.",
    );
    const rows = yield* t.messagingRows(worker);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe login bug is fixed.",
      runId: run.id,
      sourceMessageId: final,
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("says a finished run left no final message instead of sending older text", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker, { createdBy: "agent" });
    const first = yield* t.startTurn(worker, maestroChat);
    yield* t.answerItem(first, "The first run's answer.");
    yield* t.endTurn(first);
    const second = yield* t.startTurn(worker, maestroChat);
    yield* t.endTurn(second);

    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 2);
    assert.equal(
      sent[1]!.text,
      "Report from thread [Fix the login bug](kcode-thread://v2/environment/thread:worker): finished.\n\nNo final message.",
    );
    const rows = yield* t.messagingRows(worker);
    assert.deepEqual(rows[1]!.type === "dynamic_tool" && rows[1]!.input, {
      message: "finished.\n\nNo final message.",
      runId: second.id,
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("reports every turn of a thread that Maestro created", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker, { createdBy: "agent" });
    yield* t.endTurn(yield* t.startTurn(worker, maestroChat));
    yield* t.endTurn(yield* t.startTurn(worker));

    assert.equal((yield* t.reportsIn(maestroChat)).length, 2);
    assert.isTrue(yield* t.reports.reportsToMaestro(worker));
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("does not report a thread another agent created and a user runs", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const otherAgent = ThreadId.make("thread:other-agent");
    yield* t.createThread(otherAgent);
    yield* t.createThread(worker, { createdBy: "agent" });
    yield* t.endTurn(yield* t.startTurn(worker, otherAgent));
    yield* t.endTurn(yield* t.startTurn(worker), "failed");

    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal((yield* t.reportsIn(otherAgent)).length, 0);
    assert.equal((yield* t.messagingRows(worker)).length, 0);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { status: "failed", text: "blocked. The run failed" },
  { status: "interrupted", text: "blocked. The run was interrupted" },
] as const)("reports a turn that ended $status as blocked", ({ status, text }) =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    yield* t.endTurn(yield* t.startTurn(worker, maestroChat), status);

    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, text);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { kind: "user_input", text: "asked a question", detail: "Which database do I use?" },
  { kind: "command", text: "waits for an approval", detail: "Run rm -rf build" },
] as const)("reports a pending $kind request once, with its text", ({ kind, text, detail }) =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, maestroChat);
    const pending = yield* t.request(run, kind);
    yield* t.reports.handle(pending);

    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, text);
    assert.include(sent[0]!.text, detail);
    assert.include(sent[0]!.text, `requestId ${pending.payload.id}`);

    // The turn's end is a second event, with its own report.
    yield* t.endTurn(run);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 2);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("queues the report behind a busy Maestro chat and starts no turn in the thread", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const maestroRun = yield* t.startTurn(maestroChat);
    const run = yield* t.startTurn(worker, maestroChat);
    yield* t.endTurn(run);

    const [sent] = yield* t.reportsIn(maestroChat);
    const maestroRuns = (yield* t.projections.getThreadRecords(maestroChat, ["runs"])).runs;
    assert.equal(maestroRuns.find((entry) => entry.userMessageId === sent!.id)?.status, "queued");
    assert.notEqual(maestroRuns.find((entry) => entry.id === maestroRun.id)?.status, "interrupted");

    // Maestro's own turns end without a report, so a report cannot start a loop.
    yield* t.endTurn(maestroRuns.find((entry) => entry.userMessageId === sent!.id)!);
    yield* t.endTurn(maestroRun);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 1);
    const worked = yield* t.projections.getThreadRecords(worker, ["runs", "messages"]);
    assert.equal(worked.runs.length, 1);
    assert.equal(worked.messages.length, 1);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("sends the report to the latest active Maestro chat when its own is archived", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    const latestChat = ThreadId.make("thread:maestro-latest");
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, maestroChat);
    yield* t.createThread(latestChat, { maestro: true });
    yield* t.orchestrator.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive-maestro-chat"),
      threadId: maestroChat,
    });
    yield* t.endTurn(run);

    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal((yield* t.reportsIn(latestChat)).length, 1);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("lets the thread agent message Maestro only while the turn is Maestro's", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const userRun = yield* t.startTurn(worker);
    assert.equal((yield* t.reports.send(worker, "Half done")).status, "not_owned");
    yield* t.endTurn(userRun);

    yield* t.startTurn(worker, maestroChat);
    assert.equal((yield* t.reports.send(worker, "Half done")).status, "sent");
    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "Message from thread [Fix the login bug]");
    assert.include(sent[0]!.text, "Half done");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("holds the finished report while background work keeps the thread alive", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, maestroChat);
    yield* t.hold(run);
    yield* t.answer(run, "Started the review.");
    yield* t.endTurn(run);

    const pending = (yield* t.shell(worker))!.pendingBackgroundTasks ?? [];
    assert.isTrue(backgroundWorkHoldsCompletion(pending));
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal((yield* t.messagingRows(worker)).length, 0);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([{ wake: "delegatedCompletion" }, { wake: "notification" }] as const)(
  "reports once when a $wake wake finishes a thread Maestro only messaged",
  ({ wake }) =>
    Effect.gen(function* () {
      const t = yield* harness;
      yield* t.createThread(worker);
      const first = yield* t.startTurn(worker, maestroChat);
      const held = yield* t.hold(first);
      yield* t.endTurn(first);
      assert.equal((yield* t.reportsIn(maestroChat)).length, 0);

      yield* t.release(held);
      const messageId = MessageId.make("message:wake:delegated");
      if (wake === "delegatedCompletion") yield* t.openDelivery(first, messageId);
      const continuation = yield* t.startWakeTurn(
        worker,
        wake === "delegatedCompletion" ? delegatedCompletionWake(first.id) : notificationWake(),
        messageId,
      );
      assert.isTrue(yield* t.reports.reportsToMaestro(worker));
      yield* t.answer(continuation, "The review found nothing.");
      yield* t.endTurn(continuation);

      assert.deepEqual((yield* t.shell(worker))!.pendingBackgroundTasks, []);
      const sent = yield* t.reportsIn(maestroChat);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, "finished.");
      assert.include(sent[0]!.text, "The review found nothing.");
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("reports one finished turn across several waiting cycles", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const first = yield* t.startTurn(worker, maestroChat);
    const firstHold = yield* t.hold(first);
    yield* t.endTurn(first);
    const firstMessageId = MessageId.make("message:wake:first");
    yield* t.openDelivery(first, firstMessageId);

    const second = yield* t.startWakeTurn(
      worker,
      delegatedCompletionWake(first.id),
      firstMessageId,
    );
    const secondHold = yield* t.hold(second);
    yield* t.endTurn(second);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);

    yield* t.release(firstHold);
    yield* t.release(secondHold);
    const secondMessageId = MessageId.make("message:wake:second");
    yield* t.openDelivery(second, secondMessageId);
    const third = yield* t.startWakeTurn(
      worker,
      delegatedCompletionWake(second.id),
      secondMessageId,
    );
    yield* t.answer(third, "Everything is shipped.");
    yield* t.endTurn(third);

    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "finished.");
    assert.include(sent[0]!.text, "Everything is shipped.");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { status: "failed", text: "blocked. The run failed" },
  { status: "interrupted", text: "blocked. The run was interrupted" },
] as const)(
  "reports a $status wake turn as blocked while background work is pending",
  ({ status, text }) =>
    Effect.gen(function* () {
      const t = yield* harness;
      yield* t.createThread(worker);
      const first = yield* t.startTurn(worker, maestroChat);
      yield* t.hold(first);
      yield* t.endTurn(first);
      const continuation = yield* t.startWakeTurn(worker, notificationWake());
      yield* t.endTurn(continuation, status);

      const sent = yield* t.reportsIn(maestroChat);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, text);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { kind: "user_input", text: "asked a question", detail: "Which database do I use?" },
  { kind: "command", text: "waits for an approval", detail: "Run rm -rf build" },
] as const)(
  "reports a pending $kind request on a wake turn while background work is pending",
  ({ kind, text, detail }) =>
    Effect.gen(function* () {
      const t = yield* harness;
      yield* t.createThread(worker);
      const first = yield* t.startTurn(worker, maestroChat);
      yield* t.hold(first);
      yield* t.endTurn(first);
      const continuation = yield* t.startWakeTurn(worker, notificationWake());
      const pending = yield* t.request(continuation, kind);
      yield* t.reports.handle(pending);

      const sent = yield* t.reportsIn(maestroChat);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, text);
      assert.include(sent[0]!.text, detail);
      assert.include(sent[0]!.text, `requestId ${pending.payload.id}`);
    }).pipe(Effect.provide(makeLayer())),
);

const suiteChat = ThreadId.make("thread:suite-agent");
const suiteTitle = "Ship the release";

it.effect("reports the thread's latest run when a late update re-emits the run before it", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    const first = yield* t.startTurn(worker, suiteChat);
    yield* t.answer(first, "Waiting for the delegate to finish.");
    const firstHold = yield* t.hold(first);
    yield* t.endTurn(first);
    assert.equal((yield* t.reportsIn(suiteChat)).length, 0);

    // The delegate finishes, and its wake continues the same turn as a second run.
    yield* t.release(firstHold);
    const wakeMessageId = MessageId.make("message:wake:late");
    yield* t.openDelivery(first, wakeMessageId);
    const continuation = yield* t.startWakeTurn(
      worker,
      delegatedCompletionWake(first.id),
      wakeMessageId,
    );
    const answered = yield* t.answer(continuation, "The release is out.");
    const continuationHold = yield* t.hold(continuation);
    yield* t.endTurn(continuation);
    assert.equal((yield* t.reportsIn(suiteChat)).length, 0);
    yield* t.release(continuationHold);

    // Recording the delivered completion writes the already finished run's own update again.
    yield* t.endTurn(first);

    const sent = yield* t.reportsIn(suiteChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "The release is out.");
    assert.notInclude(sent[0]!.text, "Waiting for the delegate");
    const rows = yield* t.suiteRows(worker);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe release is out.",
      suite: suiteTitle,
      runId: continuation.id,
      sourceMessageId: answered,
    });
  }).pipe(Effect.provide(makeLayer())),
);
it.effect("reports a finished turn a Suite agent started to that Suite agent only", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, suiteChat);
    const answered = yield* t.answer(run, "The release is out.");
    yield* t.endTurn(run);

    const sent = yield* t.reportsIn(suiteChat);
    assert.equal(sent.length, 1);
    assert.equal(
      sent[0]!.text,
      "Report from thread [Fix the login bug](kcode-thread://v2/environment/thread:worker): finished.\n\nThe release is out.",
    );
    const rows = yield* t.suiteRows(worker);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe release is out.",
      suite: suiteTitle,
      runId: run.id,
      sourceMessageId: answered,
    });

    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal((yield* t.messagingRows(worker)).length, 0);
    assert.equal(yield* t.reports.ownerKindOf(worker), "suite");
    assert.equal(yield* t.reports.ownerKindOf(worker), "suite");
    assert.isFalse(yield* t.reports.reportsToMaestro(worker));

    // Rule (b) follows the message that starts each turn.
    yield* t.endTurn(yield* t.startTurn(worker));
    assert.equal((yield* t.reportsIn(suiteChat)).length, 1);
    assert.isNull(yield* t.reports.ownerKindOf(worker));
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("reports every turn of a thread a Suite agent created, to that Suite agent", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker, { createdBy: "agent" });
    yield* t.endTurn(yield* t.startTurn(worker, suiteChat));
    yield* t.endTurn(yield* t.startTurn(worker));

    assert.equal((yield* t.reportsIn(suiteChat)).length, 2);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal(yield* t.reports.ownerKindOf(worker), "suite");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { status: "failed", text: "blocked. The run failed" },
  { status: "interrupted", text: "blocked. The run was interrupted" },
] as const)("reports a $status turn to the Suite agent that owns it", ({ status, text }) =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    yield* t.endTurn(yield* t.startTurn(worker, suiteChat), status);

    const sent = yield* t.reportsIn(suiteChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, text);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect.each([
  { kind: "user_input", text: "asked a question", detail: "Which database do I use?" },
  { kind: "command", text: "waits for an approval", detail: "Run rm -rf build" },
] as const)(
  "reports a pending $kind request to the Suite agent that owns it",
  ({ kind, text, detail }) =>
    Effect.gen(function* () {
      const t = yield* harness;
      yield* t.createSuiteAgent(suiteChat, suiteTitle);
      yield* t.createThread(worker);
      const run = yield* t.startTurn(worker, suiteChat);
      const pending = yield* t.request(run, kind);
      yield* t.reports.handle(pending);

      const sent = yield* t.reportsIn(suiteChat);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, text);
      assert.include(sent[0]!.text, detail);
      assert.include(sent[0]!.text, `requestId ${pending.payload.id}`);
    }).pipe(Effect.provide(makeLayer())),
);

it.effect("drops the report when the owning Suite agent chat was archived", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, suiteChat);
    yield* t.archive(suiteChat);
    yield* t.endTurn(run);
    yield* t.endTurn(yield* t.startTurn(worker, suiteChat), "failed");

    assert.equal((yield* t.reportsIn(suiteChat)).length, 0);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal((yield* t.suiteRows(worker)).length, 0);
    assert.equal((yield* t.reports.send(worker, "Half done")).status, "not_owned");
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("reports a Suite agent turn Maestro started back to Maestro", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.endTurn(yield* t.startTurn(suiteChat, maestroChat));

    const sent = yield* t.reportsFrom(maestroChat, suiteChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "Report from thread [Ship the release]");
    assert.equal((yield* t.messagingRows(suiteChat)).length, 1);
    assert.equal((yield* t.suiteRows(suiteChat)).length, 0);

    // A turn in the Suite agent chat that Maestro did not start reports to nobody.
    yield* t.endTurn(yield* t.startTurn(suiteChat));
    assert.equal((yield* t.reportsFrom(maestroChat, suiteChat)).length, 1);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("sends a Suite agent's own message to it only while it owns the turn", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    assert.equal((yield* t.reports.send(worker, "Half done")).status, "not_owned");
    yield* t.startTurn(worker, suiteChat);

    assert.equal((yield* t.reports.send(worker, "Half done")).status, "sent");
    const sent = yield* t.reportsIn(suiteChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "Message from thread [Fix the login bug]");
    assert.include(sent[0]!.text, "Half done");
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("lets any thread message Maestro, even when Maestro did not start its turn", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    const run = yield* t.startTurn(suiteChat);

    assert.equal(
      (yield* t.reports.sendToMaestro(suiteChat, "The Suite is one decision short.")).status,
      "sent",
    );
    const sent = yield* t.reportsFrom(maestroChat, suiteChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "Message from thread [Ship the release]");
    assert.include(sent[0]!.text, "The Suite is one decision short.");
    assert.equal(yield* t.reports.ownerKindOf(suiteChat), null);

    // An ordinary project thread reaches the latest Maestro chat the same way.
    yield* t.createThread(worker);
    yield* t.startTurn(worker);
    assert.equal((yield* t.reports.sendToMaestro(worker, "Half done")).status, "sent");
    const fromWorker = yield* t.reportsFrom(maestroChat, worker);
    assert.equal(fromWorker.length, 1);
    assert.include(fromWorker[0]!.text, "Message from thread [Fix the login bug]");
    assert.include(fromWorker[0]!.text, "Half done");
    yield* t.endTurn(run);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect(
  "creates a Maestro chat for a thread when Maestro has none, and refuses Maestro's own",
  () =>
    Effect.gen(function* () {
      const t = yield* harness;
      assert.equal((yield* t.reports.sendToMaestro(maestroChat, "Hi")).status, "not_owned");

      // No active Maestro chat to reach: the service creates one and delivers the message to it.
      yield* t.archive(maestroChat);
      yield* t.createThread(worker);
      yield* t.startTurn(worker);
      assert.equal((yield* t.reports.sendToMaestro(worker, "Half done")).status, "sent");
      const sent = yield* t.reportsFrom(ensuredMaestroChat, worker);
      assert.equal(sent.length, 1);
      assert.include(sent[0]!.text, "Message from thread [Fix the login bug]");
      assert.include(sent[0]!.text, "Half done");
    }).pipe(Effect.provide(makeLayer())),
);

const environmentA = EnvironmentId.make("env-a");
const maestroOnA = ThreadId.make("thread:maestro-a");
const linkedMaestroSender = {
  environmentId: environmentA,
  threadId: maestroOnA,
  title: "Maestro",
  agentRole: "maestro",
} as const;

it.effect("queues a linked Maestro's finished report here instead of delivering it", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startLinkedTurn(worker, linkedMaestroSender);
    yield* t.markWaiting(run);
    assert.deepEqual((yield* t.outbox.waitAfter(environmentA, 0, 0)).reports, []);

    yield* t.answer(run, "The login bug is fixed.");
    yield* t.endTurn(run);

    const page = yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal(page.reports.length, 1);
    const [row] = page.reports;
    assert.equal(row!.kind, "report");
    assert.equal(row!.coordinatorThreadId, maestroOnA);
    assert.equal(row!.coordinatorRole, "maestro");
    assert.equal(row!.threadId, worker);
    assert.include(row!.text, "kcode-thread://v2/environment/thread:worker");
    assert.include(row!.text, "The login bug is fixed.");
    assert.equal(page.cursor, row!.id);
    // The local Maestro chat hears nothing, and the thread still shows the Messaged Maestro row.
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal((yield* t.messagingRows(worker)).length, 1);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("queues a linked Maestro's blocked report once, even when the request replays", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startLinkedTurn(worker, linkedMaestroSender);
    const pending = yield* t.request(run, "user_input");

    const first = yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal(first.reports.length, 1);
    assert.equal(first.reports[0]!.kind, "report");
    assert.include(first.reports[0]!.text, "asked a question");
    assert.include(first.reports[0]!.text, "Which database do I use?");

    yield* t.reports.handle(pending);
    assert.equal((yield* t.outbox.waitAfter(environmentA, 0, 0)).reports.length, 1);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("refuses a message to a linked Maestro that is not polling, then queues it", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    yield* t.startLinkedTurn(worker, linkedMaestroSender);

    assert.deepEqual(yield* t.reports.send(worker, "Half done"), {
      status: "unreachable",
      environmentId: environmentA,
    });
    // A wait marks the environment as polling, so its reports may be collected again.
    yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal((yield* t.reports.send(worker, "Half done")).status, "sent");

    const page = yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal(page.reports.length, 1);
    assert.equal(page.reports[0]!.kind, "message");
    assert.equal(page.reports[0]!.coordinatorThreadId, maestroOnA);
    assert.include(page.reports[0]!.text, "Message from thread [Fix the login bug]");
    assert.include(page.reports[0]!.text, "Half done");
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
  }).pipe(Effect.provide(makeLayer())),
);

const suiteOnA = ThreadId.make("thread:suite-a");
const linkedSuiteSender = {
  environmentId: environmentA,
  threadId: suiteOnA,
  title: suiteTitle,
  agentRole: "suite",
} as const;

it.effect("queues a linked Suite agent's finished report here instead of delivering it", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    const run = yield* t.startLinkedTurn(worker, linkedSuiteSender);
    yield* t.markWaiting(run);
    assert.deepEqual((yield* t.outbox.waitAfter(environmentA, 0, 0)).reports, []);

    const answered = yield* t.answer(run, "The release is out.");
    yield* t.endTurn(run);

    const page = yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal(page.reports.length, 1);
    const [row] = page.reports;
    assert.equal(row!.kind, "report");
    assert.equal(row!.coordinatorThreadId, suiteOnA);
    assert.equal(row!.coordinatorRole, "suite");
    assert.equal(row!.threadId, worker);
    assert.include(row!.text, "kcode-thread://v2/environment/thread:worker");
    assert.include(row!.text, "The release is out.");
    assert.equal(page.cursor, row!.id);
    // The local Suite chat and Maestro hear nothing, and the thread shows the Suite it messaged.
    assert.equal((yield* t.reportsIn(suiteChat)).length, 0);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    assert.equal(yield* t.reports.ownerKindOf(worker), "suite");
    const rows = yield* t.suiteRows(worker);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe release is out.",
      suite: suiteTitle,
      runId: run.id,
      sourceMessageId: answered,
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("queues a message for a linked Suite agent there, once it polls", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    yield* t.startLinkedTurn(worker, linkedSuiteSender);

    assert.deepEqual(yield* t.reports.send(worker, "Half done"), {
      status: "unreachable",
      environmentId: environmentA,
    });
    yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal((yield* t.reports.send(worker, "Half done")).status, "sent");

    const page = yield* t.outbox.waitAfter(environmentA, 0, 0);
    assert.equal(page.reports.length, 1);
    assert.equal(page.reports[0]!.kind, "message");
    assert.equal(page.reports[0]!.coordinatorThreadId, suiteOnA);
    assert.equal(page.reports[0]!.coordinatorRole, "suite");
    assert.include(page.reports[0]!.text, "Message from thread [Fix the login bug]");
    assert.include(page.reports[0]!.text, "Half done");
    assert.equal((yield* t.reportsIn(suiteChat)).length, 0);
  }).pipe(Effect.provide(makeLayer())),
);

/** The lease scope of the Suite the test layer's mock stores for a Suite agent chat. */
const suiteScopeOf = (coordinatorThreadId: ThreadId) =>
  suiteScopeId(`suite-of-${coordinatorThreadId}`);

it.effect("queues a member thread's report here while another machine owns its Suite", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createSuiteAgent(suiteChat, suiteTitle);
    yield* t.createThread(worker);
    // The Suite moved to another machine, so this one may not write anything for it.
    yield* t.controlPlane.installStandby({
      scopeId: suiteScopeOf(suiteChat),
      epoch: 2,
      ownerEnvironmentId: environmentA,
    });
    const run = yield* t.startTurn(worker, suiteChat);
    const answered = yield* t.answer(run, "The release is out.");
    yield* t.endTurn(run);

    // This machine's chat is not the owner's, so the report waits in its own outbox for the owner.
    assert.equal((yield* t.reportsIn(suiteChat)).length, 0);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 0);
    const page = yield* t.outbox.waitAfter(EnvironmentId.make("environment"), 0, 0);
    assert.equal(page.reports.length, 1);
    assert.equal(page.reports[0]!.coordinatorThreadId, suiteChat);
    assert.equal(page.reports[0]!.coordinatorRole, "suite");
    assert.equal(page.reports[0]!.kind, "report");
    assert.include(page.reports[0]!.text, "The release is out.");

    // The member thread still shows the report row it recorded.
    const rows = yield* t.suiteRows(worker);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe release is out.",
      suite: suiteTitle,
      runId: run.id,
      sourceMessageId: answered,
    });
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("delivers a report here for a Suite agent that moved to this machine", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    // The Suite agent chat that started the turn now lives here, and this machine owns the Suite.
    yield* t.createSuiteAgent(suiteOnA, suiteTitle);
    yield* t.createThread(worker);
    const run = yield* t.startLinkedTurn(worker, linkedSuiteSender);
    const answered = yield* t.answer(run, "The release is out.");
    yield* t.endTurn(run);

    const sent = yield* t.reportsIn(suiteOnA);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "The release is out.");
    // Nothing is queued for the machine the turn was started from.
    assert.equal((yield* t.outbox.waitAfter(environmentA, 0, 0)).reports.length, 0);
    const rows = yield* t.suiteRows(worker);
    assert.deepEqual(rows[0]!.type === "dynamic_tool" && rows[0]!.input, {
      message: "finished.\n\nThe release is out.",
      suite: suiteTitle,
      runId: run.id,
      sourceMessageId: answered,
    });
  }).pipe(Effect.provide(makeLayer())),
);
