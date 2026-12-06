import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as MaestroThreadReports from "./MaestroThreadReports.ts";

const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("These tests start no provider process"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

// A fresh database per test, so thread and message ids can repeat.
const makeLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerRuntime = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
    EffectOutbox.layer.pipe(Layer.provide(layerDatabase)),
    IdAllocator.layer,
    Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
    }),
    ProviderReplayHarness.layerWithRegistry(
      { name: "maestro-thread-reports" },
      ProviderAdapterRegistry.layerFromAdapters([adapter]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return MaestroThreadReports.layer.pipe(Layer.provideMerge(layerRuntime));
};

const maestroChat = ThreadId.make("thread:maestro-chat");
const worker = ThreadId.make("thread:worker");

const harness = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const reports = yield* MaestroThreadReports.MaestroThreadReports;
  const now = yield* DateTime.now;
  let sequence = 0;
  const next = (prefix: string) => `${prefix}:${(sequence += 1)}`;

  const createThread = (
    threadId: ThreadId,
    options: { readonly maestro?: boolean; readonly createdBy?: "user" | "agent" } = {},
  ) =>
    orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(next("create")),
      threadId,
      projectId: options.maestro ? MAESTRO_PROJECT_ID : ProjectId.make("project:work"),
      title: options.maestro ? "Maestro" : "Fix the login bug",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: options.createdBy ?? "user",
      creationSource: options.createdBy === "agent" ? "mcp" : "web",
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

  const answer = (run: OrchestrationV2Run, text: string) =>
    eventSink.write({
      events: [
        {
          id: EventId.make(next("event")),
          type: "message.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            id: MessageId.make(next("answer")),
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

  const reportsIn = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["messages"])
      .pipe(
        Effect.map(({ messages }) =>
          messages.filter((message) => message.senderThreadId === worker),
        ),
      );

  const messagingRows = (threadId: ThreadId) =>
    projections
      .getThreadRecords(threadId, ["turnItems"])
      .pipe(
        Effect.map(({ turnItems }) =>
          turnItems.filter(
            (item) => item.type === "dynamic_tool" && item.toolName === "kcode.kcode_maestro_send",
          ),
        ),
      );

  yield* createThread(maestroChat, { maestro: true });
  return {
    orchestrator,
    projections,
    reports,
    createThread,
    startTurn,
    answer,
    endTurn,
    request,
    reportsIn,
    messagingRows,
  };
});

it.effect("reports a finished turn that Maestro started, once, and no turn a user started", () =>
  Effect.gen(function* () {
    const t = yield* harness;
    yield* t.createThread(worker);
    const run = yield* t.startTurn(worker, maestroChat);
    yield* t.answer(run, "The login bug is fixed.");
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
    });

    // Rule (b) follows the message that starts each turn.
    const userRun = yield* t.startTurn(worker);
    yield* t.endTurn(userRun);
    assert.equal((yield* t.reportsIn(maestroChat)).length, 1);
    assert.isFalse(yield* t.reports.reportsToMaestro(worker));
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
    assert.isFalse(yield* t.reports.send(worker, "Half done"));
    yield* t.endTurn(userRun);

    yield* t.startTurn(worker, maestroChat);
    assert.isTrue(yield* t.reports.send(worker, "Half done"));
    const sent = yield* t.reportsIn(maestroChat);
    assert.equal(sent.length, 1);
    assert.include(sent[0]!.text, "Message from thread [Fix the login bug]");
    assert.include(sent[0]!.text, "Half done");
  }).pipe(Effect.provide(makeLayer())),
);
