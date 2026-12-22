import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { historyResponseItems } from "@kcode/provider-core/server/handoffBudget";
import { assert, describe, it } from "@effect/vitest";
import {
  CommandId,
  type ChatAttachment,
  MessageId,
  type ModelSelection,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadProjection,
  ProjectId,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  SUITES_PROJECT_ID,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../../src/persistence/Sqlite.ts";
import { ClaudeBackgroundWorkBlocksQueryReplacementError } from "../../src/orchestration-v2/Adapters/ClaudeAdapter.ts";
import { ClaudeProviderCapabilities } from "../../src/orchestration-v2/Adapters/ClaudeAdapterSupport.ts";
import * as Orchestrator from "../../src/orchestration-v2/Orchestrator.ts";
import * as EffectWorker from "../../src/orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistry from "../../src/orchestration-v2/ProviderAdapterRegistry.ts";
import { makeProviderFailure } from "@kcode/provider-core/server/failure";
import * as RolloverStore from "../../src/rollover/RolloverStore.ts";
import { CLAUDE_MODEL_SELECTION } from "../fixtures/shared.ts";
import * as ProviderReplayHarness from "../ProviderReplayHarness.ts";
import { checkpointWorkspace } from "@kcode/provider-testing/replayWorkspace";
import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";

const projectId = ProjectId.make("project:provider-switch");
const CLAUDE_DRIVER = ProviderDriverKind.make("claudeAgent");

interface CapturedTurn {
  readonly driver: ProviderDriverKind;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly text: string;
  readonly modelSelection: ModelSelection;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly nativeThreadId?: string | null;
  readonly providerTurnOrdinal?: number;
  readonly nativeThreadHasTurns?: boolean;
}

function unimplemented(driver: ProviderDriverKind, detail: string) {
  return Effect.fail(new ProviderAdapter.ProviderAdapterProtocolError({ driver, detail }));
}

function makeTestAdapter(input: {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly capabilities: OrchestrationV2ProviderCapabilities;
  readonly modelSelection: ModelSelection;
  readonly responseByRunOrdinal: Readonly<Record<number, string>>;
  readonly responseByThreadId?: Readonly<Record<string, Readonly<Record<number, string>>>>;
  readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
  readonly injectedHistory?: Ref.Ref<ReadonlyArray<unknown>>;
  readonly failStartOnce?: Ref.Ref<boolean>;
  /** Like an ACP agent restarted under a loaded thread whose native session is gone. */
  readonly loseNativeSessionOnce?: Ref.Ref<boolean>;
  readonly lostNativeSessionCause?: unknown;
  readonly refuseStarts?: Ref.Ref<number>;
  readonly refusalCause?: unknown;
  readonly failInjectionOnce?: Ref.Ref<boolean>;
  readonly nativeThreadGeneration?: Ref.Ref<number>;
  readonly failResume?: boolean;
  readonly failResumeOnce?: Ref.Ref<boolean>;
  /** Like a replacement runtime whose initialize timed out. */
  readonly failForcedNativeThreadOnce?: Ref.Ref<boolean>;
  readonly initialContextUsage?: OrchestrationV2ProviderThread["contextUsage"];
  readonly getModelContextWindow?: (selection: ModelSelection) => number | undefined;
  readonly canReuseContextUsage?: ProviderAdapter.ProviderAdapterSessionRuntime["canReuseContextUsage"];
  readonly tokenUsageByRunOrdinal?: Readonly<
    Record<number, Omit<OrchestrationV2ProviderTurnTokenUsage, "updatedAt">>
  >;
  readonly failure?: ReturnType<typeof makeProviderFailure>;
  readonly rejectedNativeThreads?: Ref.Ref<ReadonlySet<string>>;
  readonly failedRunOrdinals?: ReadonlySet<number>;
  readonly promptDroppedRunOrdinals?: ReadonlySet<number>;
  readonly nativeTurnKept?: (nativeTurnId: string) => boolean;
  readonly brokenRunOrdinals?: ReadonlySet<number>;
  readonly interruptedRunOrdinals?: ReadonlySet<number>;
  readonly cancelledRunOrdinals?: ReadonlySet<number>;
  readonly holdRunOrdinal?: number;
  readonly pendingBackgroundWork?: Ref.Ref<boolean>;
  readonly subagentOnlyBackgroundWork?: boolean;
  readonly holdFirstTurn?: Deferred.Deferred<void>;
  readonly releaseFirstTurn?: Deferred.Deferred<void>;
  readonly holdOpenSession?: Deferred.Deferred<void>;
  /** A tool call the held turn reports running before it holds. */
  readonly heldRunningToolCall?: {
    readonly id: TurnItemId;
    readonly toolName: string;
  };
  readonly backgroundTasksEndWithProcess?: true;
  readonly backgroundWork?: Ref.Ref<boolean>;
  readonly closedSessions?: Ref.Ref<ReadonlyArray<string>>;
  /** Like ACP: opening resumes the initial native id, and forcing a new thread restarts the runtime. */
  readonly runtimeStarts?: Ref.Ref<ReadonlyArray<string>>;
  // ACP cannot truncate, so its rollback answers with a fresh, empty native session.
  // Claude answers a rewind to the start of a thread with a new provider thread on an empty session.
  readonly rollback?: "truncates" | "replaces_native_thread" | "replaces_provider_thread";
  readonly beforeForcedNativeThread?: Effect.Effect<void>;
  readonly unloadThread?: ProviderAdapter.ProviderAdapterSessionRuntime["unloadThread"];
}): ProviderAdapter.ProviderAdapter["Service"] {
  return {
    instanceId: input.instanceId,
    driver: input.driver,
    getCapabilities: () => Effect.succeed(input.capabilities),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: (sessionInput) =>
      Effect.gen(function* () {
        if (input.holdOpenSession !== undefined) yield* Deferred.await(input.holdOpenSession);
        const events = yield* PubSub.unbounded<ProviderAdapter.ProviderAdapterEvent>();
        if (input.runtimeStarts !== undefined) {
          yield* Ref.update(input.runtimeStarts, (starts) => [
            ...starts,
            sessionInput.initialNativeThreadId ?? "new",
          ]);
        }
        if (input.closedSessions !== undefined) {
          const closedSessions = input.closedSessions;
          yield* Effect.addFinalizer(() =>
            Ref.update(closedSessions, (ids) => [...ids, sessionInput.providerSessionId]),
          );
        }
        const now = yield* DateTime.now;
        const providerSession: OrchestrationV2ProviderSession = {
          id: sessionInput.providerSessionId,
          driver: input.driver,
          providerInstanceId: input.instanceId,
          status: "ready",
          cwd: sessionInput.runtimePolicy.cwd ?? process.cwd(),
          model: input.modelSelection.model,
          capabilities: input.capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        };

        const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
          instanceId: input.instanceId,
          driver: input.driver,
          providerSessionId: sessionInput.providerSessionId,
          providerSession,
          events: Stream.fromPubSub(events),
          ...(input.unloadThread === undefined ? {} : { unloadThread: input.unloadThread }),
          ...(input.backgroundTasksEndWithProcess === undefined
            ? {}
            : { backgroundTasksEndWithProcess: input.backgroundTasksEndWithProcess }),
          ...(input.pendingBackgroundWork === undefined
            ? {}
            : {
                hasPendingBackgroundWorkForThread: (_thread, options) =>
                  input.subagentOnlyBackgroundWork && options?.includeSubagents !== true
                    ? Effect.succeed(false)
                    : Ref.get(input.pendingBackgroundWork!),
              }),
          ...(input.getModelContextWindow === undefined
            ? {}
            : { getModelContextWindow: input.getModelContextWindow }),
          ...(input.canReuseContextUsage === undefined
            ? {}
            : { canReuseContextUsage: input.canReuseContextUsage }),
          ...(input.nativeTurnKept === undefined
            ? {}
            : {
                nativeTurnKept: ({ nativeTurnId }) =>
                  Effect.succeed(input.nativeTurnKept!(nativeTurnId)),
              }),
          ...(input.backgroundWork === undefined
            ? {}
            : {
                // Like Claude: native subagents are visible only to the session-wide
                // probe, never to the per-thread roster probe.
                hasPendingBackgroundWork: Ref.get(input.backgroundWork),
                hasPendingBackgroundWorkForThread: () => Effect.succeed(false),
              }),
          ensureThread: (threadInput) =>
            Effect.gen(function* () {
              if (threadInput.forceNewNativeThread && input.runtimeStarts !== undefined) {
                yield* Ref.update(input.runtimeStarts, (starts) => [...starts, "replacement"]);
              }
              if (threadInput.forceNewNativeThread && input.beforeForcedNativeThread !== undefined)
                yield* input.beforeForcedNativeThread;
              if (
                threadInput.forceNewNativeThread &&
                input.failForcedNativeThreadOnce !== undefined &&
                (yield* Ref.getAndSet(input.failForcedNativeThreadOnce, false))
              )
                return yield* unimplemented(input.driver, "initialize timed out");
              const createdAt = yield* DateTime.now;
              const generation =
                input.nativeThreadGeneration === undefined
                  ? ""
                  : `:${yield* Ref.getAndUpdate(input.nativeThreadGeneration, (value) => value + 1)}`;
              const nativeThreadId = `${input.driver}:${threadInput.threadId}${generation}`;
              return {
                id: ProviderThreadId.make(`provider-thread:${nativeThreadId}`),
                driver: input.driver,
                providerInstanceId: input.instanceId,
                providerSessionId: sessionInput.providerSessionId,
                appThreadId: threadInput.threadId,
                ownerNodeId: null,
                nativeThreadRef: {
                  driver: input.driver,
                  nativeId: nativeThreadId,
                  strength: "strong",
                },
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                contextUsage: input.initialContextUsage ?? null,
                forkedFrom: null,
                createdAt,
                updatedAt: createdAt,
              } satisfies OrchestrationV2ProviderThread;
            }),
          resumeThread: ({ providerThread }) =>
            Effect.gen(function* () {
              if (
                (input.brokenRunOrdinals !== undefined && providerThread.status === "error") ||
                input.failResume ||
                (input.failResumeOnce !== undefined &&
                  (yield* Ref.getAndSet(input.failResumeOnce, false)))
              )
                return yield* unimplemented(input.driver, "simulated native resume failure");
              return providerThread;
            }),
          ...(input.injectedHistory === undefined
            ? {}
            : {
                injectHistory: (history: ProviderAdapter.ProviderAdapterHistoricalContext) =>
                  Ref.update(input.injectedHistory!, (current) => [
                    ...current,
                    ...historyResponseItems(history.messages, history.context),
                  ]).pipe(
                    Effect.andThen(
                      Effect.gen(function* () {
                        if (
                          input.failInjectionOnce !== undefined &&
                          (yield* Ref.getAndSet(input.failInjectionOnce, false))
                        )
                          return yield* unimplemented(
                            input.driver,
                            "lost injection acknowledgement",
                          );
                        return true;
                      }),
                    ),
                  ),
              }),
          compactThread: (turnInput) => runtime.startTurn(turnInput),
          startTurn: (turnInput) =>
            Effect.gen(function* () {
              if (
                input.failStartOnce !== undefined &&
                (yield* Ref.getAndSet(input.failStartOnce, false))
              )
                return yield* unimplemented(input.driver, "turn start failed after injection");
              if (
                input.loseNativeSessionOnce !== undefined &&
                (yield* Ref.getAndSet(input.loseNativeSessionOnce, false))
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.lostNativeSessionCause ??
                    EffectAcpErrors.AcpRequestError.fromProtocolError(
                      {
                        code: -32603,
                        message: `Session not found: ${turnInput.providerThread.nativeThreadRef?.nativeId}`,
                      },
                      { method: "session/load" },
                    ),
                });
              if (
                input.refuseStarts !== undefined &&
                (yield* Ref.getAndUpdate(input.refuseStarts, (left) => Math.max(0, left - 1))) > 0
              )
                return yield* new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  runId: turnInput.runId,
                  cause:
                    input.refusalCause ?? new ClaudeBackgroundWorkBlocksQueryReplacementError(),
                });
              yield* Effect.yieldNow;
              yield* Ref.update(input.capturedTurns, (turns) => [
                ...turns,
                {
                  driver: input.driver,
                  threadId: turnInput.threadId,
                  providerThreadId: turnInput.providerThread.id,
                  text: turnInput.message.text,
                  modelSelection: turnInput.modelSelection,
                  attachments: turnInput.message.attachments,
                  nativeThreadId: turnInput.providerThread.nativeThreadRef?.nativeId ?? null,
                  providerTurnOrdinal: turnInput.providerTurnOrdinal,
                  ...(turnInput.nativeThreadHasTurns === undefined
                    ? {}
                    : { nativeThreadHasTurns: turnInput.nativeThreadHasTurns }),
                },
              ]);
              const providerTurnId = ProviderTurnId.make(
                `provider-turn:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}`,
              );
              if (
                turnInput.runOrdinal === (input.holdRunOrdinal ?? 1) &&
                input.holdFirstTurn !== undefined
              ) {
                if (input.heldRunningToolCall !== undefined) {
                  const startedAt = yield* DateTime.now;
                  yield* PubSub.publish(events, {
                    type: "provider_turn.updated",
                    driver: input.driver,
                    providerTurn: {
                      id: providerTurnId,
                      providerThreadId: turnInput.providerThread.id,
                      nodeId: turnInput.rootNodeId,
                      runAttemptId: turnInput.attemptId,
                      nativeTurnRef: null,
                      ordinal: turnInput.runOrdinal,
                      status: "running",
                      startedAt,
                      completedAt: null,
                    },
                  });
                  yield* PubSub.publish(events, {
                    type: "turn_item.updated",
                    driver: input.driver,
                    turnItem: {
                      id: input.heldRunningToolCall.id,
                      threadId: turnInput.threadId,
                      runId: turnInput.runId,
                      nodeId: turnInput.rootNodeId,
                      providerThreadId: turnInput.providerThread.id,
                      providerTurnId,
                      nativeItemRef: null,
                      parentItemId: null,
                      ordinal: turnInput.runOrdinal * 100 + 1,
                      status: "running",
                      title: null,
                      startedAt,
                      completedAt: null,
                      updatedAt: startedAt,
                      type: "dynamic_tool",
                      toolName: input.heldRunningToolCall.toolName,
                      input: {},
                    },
                  });
                }
                yield* Deferred.succeed(input.holdFirstTurn, undefined);
                if (input.releaseFirstTurn === undefined) return;
                yield* Deferred.await(input.releaseFirstTurn);
              }
              const eventTime = yield* DateTime.now;
              const nativeThreadId = turnInput.providerThread.nativeThreadRef?.nativeId ?? "";
              if (
                input.rejectedNativeThreads &&
                input.failedRunOrdinals?.has(turnInput.runOrdinal)
              ) {
                yield* Ref.update(
                  input.rejectedNativeThreads,
                  (ids) => new Set([...ids, nativeThreadId]),
                );
              }
              const rejectedHistory =
                input.rejectedNativeThreads !== undefined &&
                (yield* Ref.get(input.rejectedNativeThreads)).has(nativeThreadId);
              const terminalStatus =
                input.failedRunOrdinals?.has(turnInput.runOrdinal) || rejectedHistory
                  ? "failed"
                  : input.interruptedRunOrdinals?.has(turnInput.runOrdinal)
                    ? "interrupted"
                    : input.cancelledRunOrdinals?.has(turnInput.runOrdinal)
                      ? "cancelled"
                      : "completed";
              const response =
                input.responseByThreadId?.[turnInput.threadId]?.[turnInput.runOrdinal] ??
                input.responseByRunOrdinal[turnInput.runOrdinal] ??
                `${input.driver} response for run ${turnInput.runOrdinal}`;
              const providerEvents: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent> = [
                {
                  type: "provider_turn.updated",
                  driver: input.driver,
                  providerTurn: {
                    id: providerTurnId,
                    providerThreadId: turnInput.providerThread.id,
                    nodeId: turnInput.rootNodeId,
                    runAttemptId: turnInput.attemptId,
                    nativeTurnRef: {
                      driver: input.driver,
                      nativeId: `native-turn:${turnInput.threadId}:${turnInput.runOrdinal}`,
                      strength: "strong",
                    },
                    ordinal: turnInput.runOrdinal,
                    status: terminalStatus,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                      ? { promptDropped: true as const }
                      : {}),
                  },
                },
                {
                  type: "turn_item.updated",
                  driver: input.driver,
                  turnItem: {
                    id: TurnItemId.make(
                      `turn-item:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    threadId: turnInput.threadId,
                    runId: turnInput.runId,
                    nodeId: turnInput.rootNodeId,
                    providerThreadId: turnInput.providerThread.id,
                    providerTurnId,
                    nativeItemRef: null,
                    parentItemId: null,
                    ordinal: turnInput.runOrdinal * 100 + 1,
                    status: terminalStatus,
                    title: null,
                    startedAt: eventTime,
                    completedAt: eventTime,
                    updatedAt: eventTime,
                    type: "assistant_message",
                    messageId: MessageId.make(
                      `message:${input.driver}:${turnInput.threadId}:${turnInput.runOrdinal}:assistant`,
                    ),
                    text: rejectedHistory ? "" : response,
                    streaming: false,
                  },
                },
                {
                  type: "turn.terminal",
                  driver: input.driver,
                  providerThreadId: turnInput.providerThread.id,
                  providerTurnId,
                  runOrdinal: turnInput.runOrdinal,
                  ...(terminalStatus === "failed"
                    ? {
                        status: terminalStatus,
                        failureItemOrdinal: turnInput.runOrdinal * 100 + 2,
                        failure:
                          input.failure ??
                          makeProviderFailure({
                            message: "Simulated provider failure.",
                            code: "simulated_failure",
                            class: "provider_error",
                          }),
                      }
                    : { status: terminalStatus, failure: null }),
                  threadDisposition: input.brokenRunOrdinals?.has(turnInput.runOrdinal)
                    ? "broken"
                    : "reusable",
                  ...(input.promptDroppedRunOrdinals?.has(turnInput.runOrdinal)
                    ? { promptDropped: true as const }
                    : {}),
                },
              ];
              const reportedUsage = input.tokenUsageByRunOrdinal?.[turnInput.runOrdinal];
              const turnEvent = providerEvents[0];
              if (reportedUsage && turnEvent?.type === "provider_turn.updated") {
                yield* PubSub.publish(events, {
                  ...turnEvent,
                  providerTurn: {
                    ...turnEvent.providerTurn,
                    status: "running",
                    completedAt: null,
                    tokenUsage: { ...reportedUsage, updatedAt: DateTime.formatIso(eventTime) },
                  },
                });
              }
              if (input.brokenRunOrdinals?.has(turnInput.runOrdinal)) {
                yield* PubSub.publish(events, {
                  type: "provider_thread.updated",
                  driver: input.driver,
                  providerThread: {
                    ...turnInput.providerThread,
                    status: "error",
                    updatedAt: eventTime,
                  },
                });
              }
              for (const event of providerEvents) {
                yield* PubSub.publish(events, event);
              }
            }),
          steerTurn: () => Effect.void,
          interruptTurn: () => Effect.void,
          respondToRuntimeRequest: () => Effect.void,
          readThreadSnapshot: () =>
            unimplemented(input.driver, "readThreadSnapshot unused in provider switch test"),
          rollbackThread: ({ providerThread }) =>
            input.rollback === undefined
              ? unimplemented(input.driver, "rollbackThread unused in provider switch test")
              : Effect.succeed({
                  providerThread:
                    input.rollback === "truncates" || providerThread.nativeThreadRef === null
                      ? providerThread
                      : {
                          ...providerThread,
                          ...(input.rollback === "replaces_provider_thread"
                            ? {
                                id: ProviderThreadId.make(`${providerThread.id}:after-rollback`),
                                firstRunOrdinal: null,
                                lastRunOrdinal: null,
                              }
                            : {}),
                          nativeThreadRef: {
                            ...providerThread.nativeThreadRef,
                            nativeId: `${providerThread.nativeThreadRef.nativeId}:after-rollback`,
                          },
                          nativeConversationHeadRef: null,
                        },
                  providerTurns: [],
                  messages: [],
                  runtimeRequests: [],
                }),
          forkThread: () =>
            unimplemented(input.driver, "forkThread unused in provider switch test"),
        };
        return runtime;
      }),
  };
}

describe("KCode coordinator transplant and daily rollover", () => {
  // Replacement bookkeeping is a full-thread summary handoff plus a resume-fallback transfer.
  const replacementRecordsFor = (projection: OrchestrationV2ThreadProjection, runId: string) => [
    ...projection.contextHandoffs.filter(
      (handoff) => handoff.targetRunId === runId && handoff.strategy === "full_thread_summary",
    ),
    ...projection.contextTransfers.filter(
      (transfer) =>
        transfer.targetRunId === runId && transfer.id.includes("provider_resume_fallback"),
    ),
  ];

  // A Suite's coordinator chat moved between machines: its projection rows arrive, its provider
  // rows (sessions, threads, turns) do not, so the fresh session has no earlier conversation.
  it.live("carries a transplanted coordinator chat's history into its fresh native session", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* Effect.acquireRelease(
        fs.makeTempDirectory({ prefix: "kcode-transplanted-coordinator-" }),
        (directory) => fs.remove(directory, { recursive: true, force: true }).pipe(Effect.orDie),
      );
      const cwd = yield* checkpointWorkspace("transplanted-coordinator");
      // A file database lets the test delete the machine-local provider rows a transplant omits.
      const databaseLayer = SqlitePersistence.layerFromPath(
        path.join(tempDir, "state.sqlite"),
      ).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const nativeThreadGeneration = yield* Ref.make(0);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 1: "Noted.", 2: "PELICAN" },
          capturedTurns,
          nativeThreadGeneration,
        }),
      ]);
      const coordinatorThreadId = ThreadId.make("thread:transplanted-coordinator");
      const plainThreadId = ThreadId.make("thread:transplanted-plain");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const sql = yield* SqlClient.SqlClient;
        const create = (threadId: ThreadId, project: ProjectId) =>
          orchestrator.dispatch({
            type: "thread.create",
            commandId: CommandId.make(`transplanted:create:${threadId}`),
            threadId,
            projectId: project,
            createdBy: "user",
            creationSource: "web",
            title: "Transplanted chat",
            modelSelection: CLAUDE_MODEL_SELECTION,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
          });
        const send = (threadId: ThreadId, ordinal: number, text: string) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`transplanted:${threadId}:${ordinal}`),
              threadId,
              messageId: MessageId.make(`transplanted:${threadId}:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.threadId === threadId &&
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" ||
                    event.payload.status === "failed" ||
                    event.payload.status === "interrupted"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        // What the transplant keeps: runs, messages, turn items. What it drops: provider rows.
        const transplant = Effect.gen(function* () {
          for (const threadId of [coordinatorThreadId, plainThreadId]) {
            yield* sql`DELETE FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId}`;
            yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE thread_id = ${threadId}`;
            yield* sql`DELETE FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ${threadId}`;
            yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
          }
        });
        const assertTransplanted = (projection: OrchestrationV2ThreadProjection) => {
          assert.deepEqual(projection.providerThreads, []);
          assert.deepEqual(projection.providerTurns, []);
          assert.equal(projection.runs[0]?.status, "completed");
          assert.isTrue(
            projection.turnItems.some(
              (item) => item.type === "user_message" && item.text === "Remember PELICAN.",
            ),
          );
        };

        yield* create(coordinatorThreadId, SUITES_PROJECT_ID);
        yield* create(plainThreadId, projectId);
        yield* send(coordinatorThreadId, 1, "Remember PELICAN.");
        yield* send(plainThreadId, 1, "Remember PELICAN.");
        yield* transplant;
        assertTransplanted(yield* orchestrator.getThreadProjection(coordinatorThreadId));
        assertTransplanted(yield* orchestrator.getThreadProjection(plainThreadId));

        const coordinator = yield* send(coordinatorThreadId, 2, "What was the code word?");
        const coordinatorRun = coordinator.runs.at(-1)!;
        assert.equal(coordinatorRun.status, "completed");
        const coordinatorTurns = (yield* Ref.get(capturedTurns)).filter(
          (turn) => turn.threadId === coordinatorThreadId,
        );
        // A fresh native thread, carrying the transplanted history in its first prompt.
        assert.lengthOf(coordinatorTurns, 2);
        assert.notEqual(coordinatorTurns[1]!.nativeThreadId, coordinatorTurns[0]!.nativeThreadId);
        assert.isNotEmpty(replacementRecordsFor(coordinator, coordinatorRun.id));
        assert.equal(
          coordinator.turnItems.find(
            (item) => item.type === "handoff" && item.runId === coordinatorRun.id,
          )?.title,
          "Recovered context",
        );
        assert.include(coordinatorTurns[1]!.text, "Remember PELICAN.");
        assert.include(coordinatorTurns[1]!.text, "What was the code word?");

        // A chat that is not a coordinator keeps today's behaviour: the history stays behind.
        const plain = yield* send(plainThreadId, 2, "What was the code word?");
        const plainRun = plain.runs.at(-1)!;
        assert.equal(plainRun.status, "completed");
        const plainTurn = (yield* Ref.get(capturedTurns)).findLast(
          (turn) => turn.threadId === plainThreadId,
        )!;
        assert.deepEqual(replacementRecordsFor(plain, plainRun.id), []);
        assert.notInclude(plainTurn.text, "Remember PELICAN.");
      }).pipe(
        Effect.provide(
          Layer.merge(
            ProviderReplayHarness.layerWithRegistry(
              {
                name: "transplanted-coordinator-chat",
                runtimePolicyOverride: {
                  cwd,
                  approvalPolicy: "never",
                  sandboxPolicy: { type: "readOnly" },
                },
              },
              layerRegistry,
              { databaseLayer },
            ),
            databaseLayer,
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // A ready day checkpoint is consumed by the chat's next eligible turn: the native session is
  // replaced and the checkpoint arrives as the recovery summary.
  const rolloverCheckpoint = (input: {
    readonly localDate: string;
    readonly messageId: string;
    readonly text: string;
  }) => ({
    version: 1,
    localDate: input.localDate,
    previousLocalDate: null,
    coveredRuns: { from: 1, to: 1 },
    direction: "Ship the daily rollover.",
    momentum: "The store and the setting landed.",
    dayOutcomes: [{ text: "The owner set the code word.", messageIds: [input.messageId] }],
    nextActions: [{ text: "Ask for the code word." }],
    ledger: [
      {
        id: `L${input.localDate}-1`,
        kind: "decision_uncaptured",
        quote: input.text,
        gloss: "The owner set the code word.",
        source: { messageId: input.messageId, role: "user", at: "2026-01-19T20:00:00.000Z" },
        firstSeen: input.localDate,
        status: "open",
      },
    ],
    userMessages: [
      { messageId: input.messageId, at: "2026-01-19T20:00:00.000Z", text: input.text },
    ],
    dropped: { source: 0, quote: 0, health: 0 },
  });

  const seedReadyRollover = (
    rollovers: RolloverStore.RolloverStore["Service"],
    input: {
      readonly threadId: ThreadId;
      readonly localDate: string;
      readonly coveredToOrdinal: number;
      readonly messageId: string;
      readonly text: string;
    },
  ) =>
    Effect.gen(function* () {
      const now = `${input.localDate}T04:00:00.000Z`;
      const claimed = yield* rollovers.claim({
        threadId: input.threadId,
        localDate: input.localDate,
        scopeId: "suite:test",
        epoch: 0,
        coveredFromOrdinal: 1,
        coveredToOrdinal: input.coveredToOrdinal,
        now,
      });
      assert.isTrue(claimed);
      yield* rollovers.markReady({
        threadId: input.threadId,
        localDate: input.localDate,
        checkpointJson: JSON.stringify(rolloverCheckpoint(input)),
        modelJson: "{}",
        inputChars: 200,
        now,
      });
    });

  // A coordinator chat on a replay adapter, a rollover store the test seeds, and a send that
  // settles one run at a time.
  type RolloverChatError =
    | Orchestrator.OrchestratorV2Error
    | EffectWorker.OrchestrationEffectWorkerError
    | SqlError.SqlError;
  const withRolloverChat = (
    input: {
      readonly name: string;
      readonly enabled: boolean;
      readonly responseByRunOrdinal: Readonly<Record<number, string>>;
    },
    body: (context: {
      readonly threadId: ThreadId;
      readonly rollovers: RolloverStore.RolloverStore["Service"];
      readonly capturedTurns: Ref.Ref<ReadonlyArray<CapturedTurn>>;
      readonly sql: SqlClient.SqlClient;
      readonly send: (
        ordinal: number,
        text: string,
        extra?: {
          readonly scheduledTaskId?: ScheduledTaskId;
          readonly freshContext?: boolean;
        },
      ) => Effect.Effect<OrchestrationV2ThreadProjection, RolloverChatError>;
    }) => Effect.Effect<void, RolloverChatError>,
  ) =>
    Effect.gen(function* () {
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const nativeThreadGeneration = yield* Ref.make(0);
      // The same database layer feeds the harness and the test body, so the body can inspect rows.
      const databaseLayer = SqlitePersistence.layerMemory;
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: input.responseByRunOrdinal,
          capturedTurns,
          nativeThreadGeneration,
        }),
      ]);
      const threadId = ThreadId.make(`thread:${input.name}`);
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const rollovers = yield* RolloverStore.RolloverStore;
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`${input.name}:create`),
          threadId,
          projectId: SUITES_PROJECT_ID,
          createdBy: "user",
          creationSource: "web",
          title: "Rollover chat",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const send = (
          ordinal: number,
          text: string,
          extra: {
            readonly scheduledTaskId?: ScheduledTaskId;
            readonly freshContext?: boolean;
          } = {},
        ) =>
          Effect.gen(function* () {
            yield* orchestrator.dispatch({
              type: "message.dispatch",
              commandId: CommandId.make(`${input.name}:${ordinal}`),
              threadId,
              messageId: MessageId.make(`${input.name}:${ordinal}`),
              createdBy: "user",
              creationSource: "web",
              text,
              attachments: [],
              modelSelection: CLAUDE_MODEL_SELECTION,
              dispatchMode: { type: "start_immediately" },
              ...extra,
            });
            yield* orchestrator.streamStoredEvents.pipe(
              Stream.filter(
                ({ event }) =>
                  event.threadId === threadId &&
                  event.type === "run.updated" &&
                  event.payload.ordinal === ordinal &&
                  (event.payload.status === "completed" ||
                    event.payload.status === "failed" ||
                    event.payload.status === "interrupted"),
              ),
              Stream.runHead,
            );
            yield* worker.drain();
            return yield* orchestrator.getThreadProjection(threadId);
          });
        const sql = yield* SqlClient.SqlClient;
        yield* body({ threadId, rollovers, capturedTurns, sql, send });
      }).pipe(
        Effect.provide(
          Layer.merge(
            ProviderReplayHarness.layerWithRegistry({ name: input.name }, layerRegistry, {
              dailyRollover: { enabled: input.enabled },
              databaseLayer,
            }),
            databaseLayer,
          ),
        ),
      );
    });

  const newDayHandoffFor = (projection: OrchestrationV2ThreadProjection, runId: string) =>
    projection.turnItems.find((item) => item.type === "handoff" && item.runId === runId);

  it.live("consumes a ready day checkpoint on the next eligible coordinator turn", () =>
    withRolloverChat(
      {
        name: "daily-rollover-consume",
        enabled: true,
        responseByRunOrdinal: { 1: "Noted.", 2: "The code word is PELICAN." },
      },
      ({ threadId, rollovers, capturedTurns, send }) =>
        Effect.gen(function* () {
          const first = yield* send(1, "Set the code word.");
          assert.equal(first.runs.at(-1)?.status, "completed");
          yield* seedReadyRollover(rollovers, {
            threadId,
            localDate: "2026-01-20",
            coveredToOrdinal: 1,
            messageId: "rollover-message:1",
            text: "Remember PELICAN.",
          });

          const projection = yield* send(2, "What was the code word?");
          const run = projection.runs.at(-1)!;
          assert.equal(run.status, "completed");
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.threadId === threadId,
          );
          assert.lengthOf(turns, 2);
          // The replacement session, not the session that holds run 1.
          assert.notEqual(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
          assert.isNotEmpty(replacementRecordsFor(projection, run.id));
          // The checkpoint rides in the recovery summary, ahead of the rendered history.
          const summary = projection.contextHandoffs.find(
            (handoff) =>
              handoff.targetRunId === run.id && handoff.strategy === "full_thread_summary",
          )!;
          assert.isTrue(summary.summaryText.startsWith("<day_handoff>"));
          assert.include(
            summary.summaryText,
            "- 2026-01-19T20:00:00.000Z rollover-message:1\nRemember PELICAN.",
          );
          assert.include(turns[1]!.text, "Remember PELICAN.");
          const handoffItem = newDayHandoffFor(projection, run.id);
          assert.equal(handoffItem?.type === "handoff" ? handoffItem.title : null, "New day");
          assert.deepEqual(handoffItem?.type === "handoff" ? handoffItem.rollover : undefined, {
            localDate: "2026-01-20",
          });
          assert.isNull(yield* rollovers.readyFor(threadId));
          const applied = yield* rollovers.latestFinished(threadId);
          assert.equal(applied?.state, "applied");
          assert.equal(applied?.consumedByRunId, run.id);
        }),
    ),
  );

  it.live("resumes the native session while a day checkpoint is still generating", () =>
    withRolloverChat(
      {
        name: "daily-rollover-generating",
        enabled: true,
        responseByRunOrdinal: { 1: "Noted.", 2: "The code word is PELICAN." },
      },
      ({ threadId, rollovers, capturedTurns, sql, send }) =>
        Effect.gen(function* () {
          yield* send(1, "Set the code word.");
          const claimed = yield* rollovers.claim({
            threadId,
            localDate: "2026-01-20",
            scopeId: "suite:test",
            epoch: 0,
            coveredFromOrdinal: 1,
            coveredToOrdinal: 1,
            now: "2026-01-20T04:00:00.000Z",
          });
          assert.isTrue(claimed);
          assert.isNull(yield* rollovers.readyFor(threadId));

          const projection = yield* send(2, "What was the code word?");
          const run = projection.runs.at(-1)!;
          assert.equal(run.status, "completed");
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.threadId === threadId,
          );
          // The generating row is invisible to the turn, so the old session answers.
          assert.equal(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
          assert.isUndefined(newDayHandoffFor(projection, run.id));
          const rows = yield* sql<{ readonly state: string }>`
            SELECT state FROM coordinator_rollovers WHERE thread_id = ${threadId}
          `;
          assert.equal(rows[0]?.state, "generating");
        }),
    ),
  );

  it.live("leaves a ready day checkpoint alone when the turn is ineligible", () =>
    withRolloverChat(
      {
        name: "daily-rollover-ineligible",
        enabled: true,
        responseByRunOrdinal: { 1: "Noted.", 2: "Noted.", 3: "Noted.", 4: "Noted." },
      },
      ({ threadId, rollovers, capturedTurns, send }) =>
        Effect.gen(function* () {
          yield* send(1, "Set the code word.");
          yield* send(2, "Continue.");
          // The checkpoint covers run 1, but run 2 started after it.
          yield* seedReadyRollover(rollovers, {
            threadId,
            localDate: "2026-01-20",
            coveredToOrdinal: 1,
            messageId: "rollover-message:1",
            text: "Remember PELICAN.",
          });
          const behind = yield* send(3, "What now?");
          const behindRun = behind.runs.at(-1)!;
          assert.equal(behindRun.status, "completed");
          const afterBehind = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.threadId === threadId,
          );
          assert.equal(afterBehind[2]!.nativeThreadId, afterBehind[1]!.nativeThreadId);
          assert.isUndefined(newDayHandoffFor(behind, behindRun.id));
          assert.isNotNull(yield* rollovers.readyFor(threadId));

          // A scheduled task delivery is never the turn that consumes the checkpoint.
          yield* seedReadyRollover(rollovers, {
            threadId,
            localDate: "2026-01-21",
            coveredToOrdinal: 3,
            messageId: "rollover-message:2",
            text: "Remember PELICAN.",
          });
          const scheduled = yield* send(4, "Background check.", {
            scheduledTaskId: ScheduledTaskId.make("scheduled-task:rollover"),
          });
          const scheduledRun = scheduled.runs.at(-1)!;
          assert.equal(scheduledRun.status, "completed");
          const afterScheduled = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.threadId === threadId,
          );
          assert.equal(afterScheduled[3]!.nativeThreadId, afterScheduled[2]!.nativeThreadId);
          assert.isUndefined(newDayHandoffFor(scheduled, scheduledRun.id));
          assert.equal((yield* rollovers.readyFor(threadId))?.localDate, "2026-01-21");
        }),
    ),
  );

  it.live("leaves a ready day checkpoint alone while the feature is off", () =>
    withRolloverChat(
      {
        name: "daily-rollover-disabled",
        enabled: false,
        responseByRunOrdinal: { 1: "Noted.", 2: "Noted." },
      },
      ({ threadId, rollovers, capturedTurns, send }) =>
        Effect.gen(function* () {
          yield* send(1, "Set the code word.");
          yield* seedReadyRollover(rollovers, {
            threadId,
            localDate: "2026-01-20",
            coveredToOrdinal: 1,
            messageId: "rollover-message:1",
            text: "Remember PELICAN.",
          });
          const projection = yield* send(2, "What was the code word?");
          const run = projection.runs.at(-1)!;
          assert.equal(run.status, "completed");
          const turns = (yield* Ref.get(capturedTurns)).filter(
            (turn) => turn.threadId === threadId,
          );
          assert.equal(turns[1]!.nativeThreadId, turns[0]!.nativeThreadId);
          assert.isUndefined(newDayHandoffFor(projection, run.id));
          assert.isNotNull(yield* rollovers.readyFor(threadId));
        }),
    ),
  );

  it.live("marks a ready day checkpoint stale when the user clears the context", () =>
    withRolloverChat(
      {
        name: "daily-rollover-cleared",
        enabled: true,
        responseByRunOrdinal: { 1: "Noted.", 2: "Fresh." },
      },
      ({ threadId, rollovers, send }) =>
        Effect.gen(function* () {
          yield* send(1, "Set the code word.");
          yield* seedReadyRollover(rollovers, {
            threadId,
            localDate: "2026-01-20",
            coveredToOrdinal: 1,
            messageId: "rollover-message:1",
            text: "Remember PELICAN.",
          });
          const projection = yield* send(2, "Start over.", { freshContext: true });
          assert.equal(projection.runs.at(-1)?.status, "completed");
          assert.isNull(yield* rollovers.readyFor(threadId));
          const row = yield* rollovers.latestFinished(threadId);
          assert.equal(row?.state, "stale");
          assert.equal(row?.reason, "cleared");
        }),
    ),
  );

  // A coordinator chat that never moved: its first run was stopped while it was still starting, so
  // there is no earlier provider turn. That is not a transplant and must not get a recovery handoff.
  it.live("leaves a coordinator chat whose first run was stopped before it started alone", () =>
    Effect.gen(function* () {
      const cwd = yield* checkpointWorkspace("stopped-coordinator-run");
      const capturedTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const layerRegistry = ProviderAdapterRegistry.layerFromAdapters([
        makeTestAdapter({
          instanceId: CLAUDE_MODEL_SELECTION.instanceId,
          driver: CLAUDE_DRIVER,
          capabilities: ClaudeProviderCapabilities,
          modelSelection: CLAUDE_MODEL_SELECTION,
          responseByRunOrdinal: { 2: "Noted." },
          capturedTurns,
        }),
      ]);
      const threadId = ThreadId.make("thread:stopped-coordinator");
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const settle = (status: "interrupted" | "completed", ordinal: number) =>
          orchestrator.streamStoredEvents.pipe(
            Stream.filter(
              ({ event }) =>
                event.threadId === threadId &&
                event.type === "run.updated" &&
                event.payload.ordinal === ordinal &&
                event.payload.status === status,
            ),
            Stream.runHead,
            Effect.andThen(worker.drain()),
          );
        const send = (
          ordinal: number,
          dispatchMode: { readonly type: "defer_start" | "start_immediately" },
        ) =>
          orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make(`stopped-coordinator:${ordinal}`),
            threadId,
            messageId: MessageId.make(`stopped-coordinator:${ordinal}`),
            createdBy: "user",
            creationSource: "web",
            text: `Prompt ${ordinal}`,
            attachments: [],
            modelSelection: CLAUDE_MODEL_SELECTION,
            dispatchMode,
          });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("stopped-coordinator:create"),
          threadId,
          projectId: SUITES_PROJECT_ID,
          createdBy: "user",
          creationSource: "web",
          title: "Coordinator",
          modelSelection: CLAUDE_MODEL_SELECTION,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        // The user stops the first run while it is still preparing, before its provider turn exists.
        yield* send(1, { type: "defer_start" });
        yield* worker.drain();
        assert.equal(
          (yield* orchestrator.getThreadProjection(threadId)).runs[0]?.status,
          "preparing",
        );
        yield* orchestrator.dispatch({
          type: "thread.stop",
          commandId: CommandId.make("stopped-coordinator:stop"),
          threadId,
        });
        yield* settle("interrupted", 1);
        const stopped = yield* orchestrator.getThreadProjection(threadId);
        assert.equal(stopped.runs[0]?.status, "interrupted");
        assert.deepEqual(stopped.providerTurns, []);

        yield* send(2, { type: "start_immediately" });
        yield* settle("completed", 2);
        const projection = yield* orchestrator.getThreadProjection(threadId);
        const run = projection.runs.at(-1)!;
        assert.equal(run.status, "completed");
        // Only the ordinary delta handoff for what the provider never saw; no recovery summary.
        assert.deepEqual(
          projection.contextHandoffs.filter(
            (handoff) =>
              handoff.targetRunId === run.id && handoff.strategy === "full_thread_summary",
          ),
          [],
        );
        assert.deepEqual(
          projection.contextTransfers.filter(
            (transfer) =>
              transfer.targetRunId === run.id && transfer.id.includes("provider_resume_fallback"),
          ),
          [],
        );
        assert.isFalse(
          projection.turnItems.some(
            (item) =>
              item.type === "handoff" &&
              item.runId === run.id &&
              item.title === "Recovered context",
          ),
        );
      }).pipe(
        Effect.provide(
          ProviderReplayHarness.layerWithRegistry(
            {
              name: "stopped-coordinator-run",
              runtimePolicyOverride: {
                cwd,
                approvalPolicy: "never",
                sandboxPolicy: { type: "readOnly" },
              },
            },
            layerRegistry,
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});
