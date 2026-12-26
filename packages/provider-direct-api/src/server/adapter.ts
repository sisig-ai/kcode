import { MessageId, isRuntimeModeAbove } from "@kcode/contracts";
import type {
  ChatImageAttachment,
  NodeId,
  OrchestrationV2ConversationMessage,
  OrchestrationV2ExecutionNode,
  OrchestrationV2PlanArtifact,
  OrchestrationV2ProviderRef,
  OrchestrationV2ProviderSession,
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
  OrchestrationV2RuntimeRequest,
  OrchestrationV2TurnItem,
  OrchestrationV2TurnItemStatus,
  PlanId,
  ProviderApprovalOption,
  ProviderApprovalPushHooks,
  ProviderDriverKind,
  ProviderInstanceId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { formatDuration } from "@kcode/shared/orchestrationTiming";
import { HTML_RENDER_TOOL_NAME } from "@kcode/shared/htmlRender";
import { resolveKCodeMcpToolId } from "@kcode/shared/kcodeMcpToolPresentation";
import {
  compactKCodeMcpToolOutput,
  omitToolOutputImageData,
  toolOutputImages,
} from "@kcode/shared/toolOutput";

import { providerMessageTextWithAttachmentPaths } from "@kcode/provider-core/server/attachmentPrompt";
import {
  makeProviderFailure,
  makeProviderFailureTurnItem,
  makeProviderRetryTurnItem,
} from "@kcode/provider-core/server/failure";
import * as IdAllocator from "@kcode/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import { withAgentDeviceEnvironment } from "@kcode/provider-core/server/mcpSession";
import { mcpToolPresentation } from "@kcode/provider-core/server/mcpToolPresentation";
import { summarizeNativeProtocolPayload } from "@kcode/provider-core/server/nativeProtocolLogging";
import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import type * as ProviderEventLoggers from "@kcode/provider-core/server/ProviderEventLoggers";
import { turnScopedSelectionTransition } from "@kcode/provider-core/server/selectionTransition";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";

import { DirectApiProviderCapabilities } from "./capabilities.ts";
import { DEFAULT_CONTEXT_WINDOW, compactionThreshold } from "./compaction.ts";
import {
  INTERRUPTED_TOOL_OUTPUT,
  entriesFromTranscriptRows,
  imageUnavailableText,
  repairHistory,
  transcriptRowsForEntries,
} from "./history.ts";
import { makeImageStore, type ImageStore } from "./images.ts";
import { buildDirectApiInstructions } from "./instructions.ts";
import {
  makeTurnSteering,
  runCompaction,
  runTurn,
  type LoopApprovalRequest,
  type LoopApprovalResult,
  type LoopEvent,
  type LoopToolInfo,
  type LoopToolStatus,
  type TurnSteering,
} from "./loop.ts";
import type { openMcpConnection } from "./mcp/connection.ts";
import { makeMcpToolSession, type McpToolStatus } from "./mcp/session.ts";
import { directApiEffort } from "./status.ts";
import { providerFailureFields } from "./wire/errors.ts";
import { DirectApiError } from "./types.ts";
import type {
  DirectApiClient,
  ImageRef,
  ReasoningBlock,
  Redact,
  TokenUsage,
  ToolContext,
  ToolElicitation,
  ToolElicitationAnswer,
  ToolPolicyInput,
  ToolResult,
  ToolRuntime,
  TranscriptEntry,
  WireRetry,
} from "./types.ts";

export interface DirectApiAdapterOptions {
  readonly driver: ProviderDriverKind;
  readonly instanceId: ProviderInstanceId;
  readonly providerLabel: string;
  readonly client: DirectApiClient | Effect.Effect<DirectApiClient>;
  readonly tools: ToolRuntime;
  readonly redact: Redact;
  readonly maxSteps: number;
  readonly maxOutputTokens: number | undefined;
  readonly environment: NodeJS.ProcessEnv;
  readonly contextWindow: (model: string) => number | undefined;
  readonly nativeEventLogger?: ProviderEventLoggers.EventNdjsonLogger;
  readonly apiKey?: Redacted.Redacted<string>;
  readonly openMcp?: typeof openMcpConnection;
}

interface StreamItemMeta {
  readonly nativeItemId: string;
  readonly itemId: TurnItemId;
  readonly nodeId: NodeId;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  readonly nativeItemRef: OrchestrationV2ProviderRef;
  readonly messageId?: MessageId;
}

interface StepStreamState {
  readonly step: number;
  text: string;
  reasoning: string;
  textItem: StreamItemMeta | undefined;
  reasoningItem: StreamItemMeta | undefined;
  textScheduled: boolean;
  reasoningScheduled: boolean;
  textFlush: Fiber.Fiber<void> | undefined;
  reasoningFlush: Fiber.Fiber<void> | undefined;
  lastText: string;
  lastReasoning: string;
  finalized: boolean;
}

interface RetryRowState {
  readonly nativeItemId: string;
  readonly itemId: TurnItemId;
  readonly ordinal: number;
  readonly startedAt: DateTime.Utc;
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  baseMessage: string;
  failureClass: ReturnType<typeof makeProviderFailure>["class"];
  code: string;
  retryable: boolean;
  running: boolean;
}

interface ToolItemState {
  readonly info: LoopToolInfo;
  readonly identity: StreamItemMeta;
  item: OrchestrationV2TurnItem;
  node: OrchestrationV2ExecutionNode;
  planId?: PlanId;
}

interface PendingApproval {
  readonly turn: ActiveTurn;
  readonly request: OrchestrationV2RuntimeRequest;
  readonly node: OrchestrationV2ExecutionNode;
  readonly item: OrchestrationV2TurnItem;
  readonly deferred: Deferred.Deferred<LoopApprovalResult>;
}

interface CompactionItemState {
  readonly identity: StreamItemMeta;
  readonly beforeTokenCount?: number;
}

interface ActiveTurn {
  readonly input: ProviderAdapter.ProviderAdapterTurnInput;
  readonly compact: boolean;
  providerTurn: OrchestrationV2ProviderTurn;
  readonly nativeTurnId: string;
  readonly steering: TurnSteering;
  readonly interrupt: Deferred.Deferred<void>;
  readonly done: Deferred.Deferred<void>;
  readonly readablePaths: Set<string>;
  readonly toolItems: Map<string, ToolItemState>;
  readonly retryRows: Array<RetryRowState>;
  readonly retriesByKey: Map<string, RetryRowState>;
  readonly compactions: Map<string, CompactionItemState>;
  stepStream: StepStreamState | undefined;
  nextItemOrdinal: number;
  approvalSequence: number;
  servedModel: string | undefined;
  usageSteps: number;
  usageStepsWithData: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  reasoningTokens: number;
  recoveredImageChars: number;
  finished: boolean;
}

interface ThreadState {
  providerThread: OrchestrationV2ProviderThread;
  readonly threadId: ThreadId;
  readonly nativeThreadId: string;
  readonly key: ProviderHost.ProviderTranscriptKey;
  entries: ReadonlyArray<TranscriptEntry>;
}

const KCODE_MCP_SERVER_NAME = "kcode";

const APPROVAL_OPTIONS: ReadonlyArray<ProviderApprovalOption> = [
  { decision: "cancel", label: "Cancel" },
  { decision: "decline", label: "Decline" },
  { decision: "acceptForSession", label: "Allow for this session" },
  { decision: "accept", label: "Approve" },
];

const ELICITATION_OPTIONS: ReadonlyArray<ProviderApprovalOption> = APPROVAL_OPTIONS.filter(
  (option) => option.decision !== "acceptForSession",
);

type OfferedDecision = "accept" | "acceptForSession" | "decline" | "cancel";

const isApprovalDecision = (value: string | undefined): value is OfferedDecision =>
  value === "accept" || value === "acceptForSession" || value === "decline" || value === "cancel";

const makeProtocolFailure = (detail: string): DirectApiError =>
  new DirectApiError({
    kind: "protocol",
    detail,
    status: null,
    retryable: false,
    retryAfterMs: null,
  });

const parseArguments = (raw: string): Record<string, unknown> | undefined => {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
};

const redactJsonValue = (value: unknown, redact: Redact): unknown => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, redact));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        redact(key),
        redactJsonValue(item, redact),
      ]),
    );
  }
  return value;
};

const MAX_RECOVERED_IMAGE_CHARS_PER_TURN = 32 * 1024 * 1024;

const withinRecoveredImageBudget = (
  turn: Pick<ActiveTurn, "recoveredImageChars">,
  output: unknown,
): unknown => {
  const chars = toolOutputImages(output).reduce(
    (total, image) => total + (image.data?.length ?? 0),
    0,
  );
  if (chars === 0) return output;
  if (turn.recoveredImageChars + chars > MAX_RECOVERED_IMAGE_CHARS_PER_TURN) {
    return omitToolOutputImageData(output);
  }
  turn.recoveredImageChars += chars;
  return output;
};

const redactRecoveredJsonValue = (value: unknown, redact: Redact): unknown => {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((item) => redactRecoveredJsonValue(item, redact));
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const isImagePayload =
      (record.type === "image" && typeof record.mimeType === "string") ||
      (record.type === "base64" && typeof record.media_type === "string");
    return Object.fromEntries(
      Object.entries(record).map(([key, item]) => {
        const keepImageData = isImagePayload && key === "data" && typeof item === "string";
        return [
          keepImageData ? key : redact(key),
          keepImageData ? item : redactRecoveredJsonValue(item, redact),
        ];
      }),
    );
  }
  return value;
};

const thinkingTextOf = (blocks: ReadonlyArray<ReasoningBlock>): string =>
  blocks
    .map((block) => (block.type === "thinking" || block.type === "encrypted" ? block.text : ""))
    .join("");

const clampCount = (value: number): number => Math.max(0, Math.trunc(value));

const compactionTitle = (status: "running" | "completed" | "failed" | "interrupted"): string => {
  switch (status) {
    case "running":
      return "Compacting context...";
    case "completed":
      return "Context compacted";
    case "failed":
      return "Context compaction failed";
    case "interrupted":
      return "Context compaction stopped";
  }
};

const redactPushHooks = (
  pushHooks: ProviderApprovalPushHooks,
  redact: Redact,
): ProviderApprovalPushHooks => ({
  branch: redact(pushHooks.branch),
  files: pushHooks.files.map(redact),
  commands: pushHooks.commands.map((command) => ({
    name: redact(command.name),
    command: redact(command.command),
  })),
});

const isImageAttachment = (attachment: {
  readonly type: string;
}): attachment is ChatImageAttachment => attachment.type === "image";

export const makeDirectApiAdapter = Effect.fn("makeDirectApiAdapter")(function* (
  options: DirectApiAdapterOptions,
) {
  const client = Effect.isEffect(options.client) ? yield* options.client : options.client;
  const idAllocator = yield* IdAllocator.IdAllocatorV2;
  const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
  const httpClient = yield* HttpClient.HttpClient;
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const providerHost = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* mcpSessions.showsApprovalRequests(options.instanceId);
  yield* mcpSessions.recoversToolResultImages(options.instanceId);

  const driver = options.driver;
  const providerRef = (nativeId: string): OrchestrationV2ProviderRef => ({
    driver,
    nativeId,
    strength: "strong",
  });

  const canonicalPath = Effect.fnUntraced(function* (value: string) {
    const resolved = path.resolve(value);
    return yield* fileSystem.realPath(resolved).pipe(Effect.orElseSucceed(() => resolved));
  });

  const buildPolicy = (
    runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  ): ToolPolicyInput => {
    const runtimeMode =
      runtimePolicy.maxRuntimeMode !== undefined &&
      isRuntimeModeAbove(runtimePolicy.runtimeMode, runtimePolicy.maxRuntimeMode)
        ? runtimePolicy.maxRuntimeMode
        : runtimePolicy.runtimeMode;
    return {
      runtimeMode,
      interactionMode: runtimePolicy.interactionMode,
      ...(runtimePolicy.agentRole === undefined ? {} : { agentRole: runtimePolicy.agentRole }),
      ...(runtimePolicy.sandboxPolicy === undefined
        ? {}
        : { sandboxPolicy: runtimePolicy.sandboxPolicy }),
      ...(runtimePolicy.approvalPolicy === undefined
        ? {}
        : { approvalPolicy: runtimePolicy.approvalPolicy }),
    };
  };

  const buildEnvironment = (
    runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy,
    threadId: ThreadId,
    redact: Redact,
    mcpConfig: Parameters<typeof withAgentDeviceEnvironment>[1],
  ): NodeJS.ProcessEnv => {
    const combined: NodeJS.ProcessEnv = {
      ...options.environment,
      ...ProviderAdapter.runtimePolicyEnvironment(runtimePolicy),
      KCODE_THREAD_ID: threadId,
    };
    const configuredKey = options.apiKey === undefined ? "" : Redacted.value(options.apiKey);
    const safe: NodeJS.ProcessEnv = {};
    for (const [name, value] of Object.entries(combined)) {
      if (value === undefined) continue;
      if (configuredKey.length > 0 && value === configuredKey) continue;
      if (value.length > 0 && redact(value) !== value) continue;
      safe[name] = value;
    }
    return withAgentDeviceEnvironment(safe, mcpConfig);
  };

  const buildUserText = Effect.fnUntraced(function* (
    message: ProviderAdapter.ProviderAdapterTurnMessage,
    readablePaths: Set<string>,
    imageStore: ImageStore,
    redact: Redact,
  ): Effect.fn.Return<{ readonly text: string; readonly images: ReadonlyArray<ImageRef> }, never> {
    const resolvedPaths: Array<string> = [];
    const images: Array<ImageRef> = [];
    const acceptedImageIds = new Set<string>();
    const imageLines: Array<string> = [];
    for (const attachment of message.attachments) {
      if (!isImageAttachment(attachment)) continue;
      const ref = yield* imageStore.fromAttachment(attachment);
      if (ref === undefined) {
        imageLines.push(
          imageUnavailableText({
            key: `attachment:${attachment.id}`,
            name: attachment.name,
            mimeType: attachment.mimeType,
            sizeBytes: attachment.sizeBytes,
          }),
        );
      } else {
        images.push(ref);
        acceptedImageIds.add(attachment.id);
      }
    }
    const attachmentText = yield* providerMessageTextWithAttachmentPaths({
      text: message.text,
      attachments: message.attachments.filter(
        (attachment) =>
          !isImageAttachment(attachment) ||
          (attachment.source !== undefined && acceptedImageIds.has(attachment.id)),
      ),
      resolveAttachmentPath: (attachment) => {
        const resolved = providerHost.resolveAttachmentPath(attachment);
        if (resolved !== null) resolvedPaths.push(resolved);
        return resolved;
      },
      ...(providerHost.resolveExtractedTextPath === undefined
        ? {}
        : { resolveExtractedTextPath: providerHost.resolveExtractedTextPath }),
    });
    for (const attachmentPath of resolvedPaths) {
      readablePaths.add(attachmentPath);
      const real = yield* fileSystem
        .realPath(attachmentPath)
        .pipe(Effect.orElseSucceed(() => attachmentPath));
      readablePaths.add(real);
    }
    return {
      text: redact([attachmentText, ...imageLines].filter((part) => part.length > 0).join("\n\n")),
      images,
    };
  });

  return ProviderAdapter.ProviderAdapter.of({
    instanceId: options.instanceId,
    driver,
    getCapabilities: Effect.fn("DirectApiAdapter.getCapabilities")(function () {
      return Effect.succeed(DirectApiProviderCapabilities);
    }),
    planSelectionTransition: Effect.fn("DirectApiAdapter.planSelectionTransition")(function () {
      return Effect.succeed(turnScopedSelectionTransition());
    }),
    openSession: Effect.fn("DirectApiAdapter.openSession")(function* (
      input: ProviderAdapter.ProviderAdapterOpenSessionInput,
    ) {
      const scope = yield* Effect.scope;
      const mcp = yield* makeMcpToolSession({
        instanceId: options.instanceId,
        builtIn: options.tools,
        redact: options.redact,
        ...(options.openMcp === undefined ? {} : { open: options.openMcp }),
      }).pipe(
        Effect.provideService(McpProviderSessions.McpProviderSessions, mcpSessions),
        Effect.provideService(HttpClient.HttpClient, httpClient),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
      );
      const redact = mcp.redact;
      const imageStore = yield* makeImageStore.pipe(
        Effect.provideService(ProviderHost.ProviderHost, providerHost),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
      );
      const turnScope = yield* Scope.make();
      yield* Scope.addFinalizerExit(scope, (exit) => Scope.close(turnScope, exit));
      const requestedCwd = input.runtimePolicy.cwd ?? providerHost.paths.cwd;
      const cwd = yield* canonicalPath(requestedCwd);
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      let session: OrchestrationV2ProviderSession = {
        id: input.providerSessionId,
        driver,
        providerInstanceId: options.instanceId,
        status: "ready",
        cwd,
        model: input.modelSelection.model,
        capabilities: DirectApiProviderCapabilities,
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      let threadState: ThreadState | undefined;
      let active: ActiveTurn | undefined;
      let startReserved = false;
      let closed = false;
      const pendingApprovals = new Map<RuntimeRequestId, PendingApproval>();
      const sessionGrants = new Set<string>();

      const emit = (event: ProviderAdapter.ProviderAdapterEvent) =>
        Queue.offer(events, event).pipe(Effect.asVoid);

      const protocolError = (detail: string, payload?: unknown) =>
        new ProviderAdapter.ProviderAdapterProtocolError({
          driver,
          detail,
          ...(payload === undefined ? {} : { payload }),
        });

      const updateSession = Effect.fnUntraced(function* (
        status: OrchestrationV2ProviderSession["status"],
        lastError: string | null = null,
      ) {
        const time = yield* DateTime.now;
        session = {
          ...session,
          status,
          lastError:
            lastError === null ? null : makeProviderFailure({ message: redact(lastError) }).message,
          updatedAt: time,
        };
        yield* emit({
          type: "provider_session.updated",
          driver,
          providerSession: session,
        });
      });

      const updateThread = Effect.fnUntraced(function* (
        patch: Partial<OrchestrationV2ProviderThread>,
      ) {
        if (threadState === undefined) return;
        const time = yield* DateTime.now;
        threadState = {
          ...threadState,
          providerThread: { ...threadState.providerThread, ...patch, updatedAt: time },
        };
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: threadState.providerThread,
        });
      });

      const transcriptKey = (
        nativeThreadId: string,
        threadId: ThreadId,
      ): ProviderHost.ProviderTranscriptKey => ({
        providerInstanceId: options.instanceId,
        nativeThreadId,
        threadId,
      });

      const providerThreadIdentityError = (
        candidate: OrchestrationV2ProviderThread,
      ): string | undefined =>
        candidate.driver !== driver || candidate.providerInstanceId !== options.instanceId
          ? "Provider thread belongs to another provider instance."
          : undefined;

      type AttachedProviderThreadMatch =
        | { readonly kind: "matched" }
        | { readonly kind: "no-native" }
        | { readonly kind: "different-native" }
        | { readonly kind: "error"; readonly detail: string };

      const matchAttachedProviderThread = (
        candidate: OrchestrationV2ProviderThread,
        expectedAppThreadId?: ThreadId,
      ): AttachedProviderThreadMatch => {
        const identity = providerThreadIdentityError(candidate);
        if (identity !== undefined) return { kind: "error", detail: identity };
        const attached = threadState;
        if (attached === undefined) {
          return { kind: "error", detail: "No provider thread is attached to this session." };
        }
        if (candidate.appThreadId !== null && candidate.appThreadId !== attached.threadId) {
          return { kind: "error", detail: "Provider thread belongs to another app thread." };
        }
        if (expectedAppThreadId !== undefined && expectedAppThreadId !== attached.threadId) {
          return { kind: "error", detail: "Provider thread belongs to another app thread." };
        }
        const candidateNativeId = candidate.nativeThreadRef?.nativeId;
        if (
          candidateNativeId === undefined ||
          candidateNativeId === null ||
          candidateNativeId.length === 0
        ) {
          return { kind: "no-native" };
        }
        if (candidateNativeId !== attached.nativeThreadId) {
          return { kind: "different-native" };
        }
        return { kind: "matched" };
      };

      // The native id plus the app thread identify an attached thread; a caller's row id and
      // fields win because the orchestrator plans the row it persists.
      const adoptAttachedProviderThread = (
        candidate: OrchestrationV2ProviderThread,
        expectedAppThreadId?: ThreadId,
      ): string | undefined => {
        const match = matchAttachedProviderThread(candidate, expectedAppThreadId);
        if (match.kind === "error") return match.detail;
        if (match.kind !== "matched") {
          return "Provider thread native id does not match this session.";
        }
        const attached = threadState;
        if (attached !== undefined && attached.providerThread !== candidate) {
          threadState = { ...attached, providerThread: candidate };
        }
        return undefined;
      };

      const allocateIdentity = (
        turn: ActiveTurn,
        nativeItemId: string,
        startedAt: DateTime.Utc,
      ): StreamItemMeta => {
        const ordinal = turn.nextItemOrdinal;
        turn.nextItemOrdinal += 1;
        return {
          nativeItemId,
          itemId: idAllocator.derive.turnItemFromProviderItem({ driver, nativeItemId }),
          nodeId: idAllocator.derive.nodeFromProviderItem({ driver, nativeItemId }),
          ordinal,
          startedAt,
          nativeItemRef: providerRef(nativeItemId),
        };
      };

      const nodeFor = (input: {
        readonly turn: ActiveTurn;
        readonly nodeId: NodeId;
        readonly nativeItemRef: OrchestrationV2ProviderRef;
        readonly kind: OrchestrationV2ExecutionNode["kind"];
        readonly status: OrchestrationV2ExecutionNode["status"];
        readonly startedAt: DateTime.Utc;
        readonly completedAt: DateTime.Utc | null;
        readonly runtimeRequestId?: RuntimeRequestId;
      }): OrchestrationV2ExecutionNode => ({
        id: input.nodeId,
        threadId: input.turn.input.threadId,
        runId: input.turn.input.runId,
        parentNodeId: input.turn.input.rootNodeId,
        rootNodeId: input.turn.input.rootNodeId,
        kind: input.kind,
        status: input.status,
        countsForRun: false,
        providerThreadId: input.turn.input.providerThread.id,
        providerTurnId: input.turn.providerTurn.id,
        nativeItemRef: input.nativeItemRef,
        runtimeRequestId: input.runtimeRequestId ?? null,
        checkpointScopeId: null,
        startedAt: input.startedAt,
        completedAt: input.completedAt,
      });

      const buildTurnTokenUsage = (
        turn: ActiveTurn,
        usageStatus: "complete" | "partial" | "unavailable",
      ) => {
        const models = turn.servedModel === undefined ? {} : { models: [turn.servedModel] };
        if (usageStatus === "unavailable" && turn.usageStepsWithData === 0) {
          return {
            usageScope: "main_agent" as const,
            usageStatus,
            hasSubagents: false,
            ...models,
          };
        }
        return {
          usageScope: "main_agent" as const,
          usageStatus,
          inputTokens: turn.inputTokens,
          outputTokens: turn.outputTokens,
          cachedInputTokens: turn.cachedInputTokens,
          reasoningTokens: turn.reasoningTokens,
          hasSubagents: false,
          ...models,
        };
      };

      const resolvedContextWindow = (model: string | undefined): number => {
        const raw = options.contextWindow(model ?? "");
        const value =
          raw !== undefined && Number.isFinite(raw) && raw > 0
            ? Math.floor(raw)
            : DEFAULT_CONTEXT_WINDOW;
        return Math.max(1, value);
      };

      const windowFields = (maxTokens: number) => ({
        maxTokens,
        autoCompactThreshold: Math.max(1, compactionThreshold(maxTokens)),
      });

      const addUsageCounters = (turn: ActiveTurn, usage: TokenUsage) => {
        const inputTokens = clampCount(usage.inputTokens);
        const outputTokens = clampCount(usage.outputTokens);
        const cachedInputTokens = clampCount(usage.cachedInputTokens);
        const reasoningTokens = clampCount(usage.reasoningTokens);
        turn.usageStepsWithData += 1;
        turn.inputTokens += inputTokens;
        turn.outputTokens += outputTokens;
        turn.cachedInputTokens += cachedInputTokens;
        turn.reasoningTokens += reasoningTokens;
        return { inputTokens, outputTokens, cachedInputTokens, reasoningTokens };
      };

      const updateUsage = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        usage: TokenUsage | undefined,
        model: string | undefined,
      ) {
        turn.usageSteps += 1;
        if (usage === undefined) return;
        const { inputTokens, outputTokens, cachedInputTokens, reasoningTokens } = addUsageCounters(
          turn,
          usage,
        );
        const time = yield* DateTime.now;
        const updatedAt = DateTime.formatIso(time);
        const contextModel = model ?? turn.providerTurn.model ?? turn.input.modelSelection.model;
        const maxTokens = resolvedContextWindow(contextModel);
        const usedTokens = inputTokens + outputTokens;
        yield* updateThread({
          contextUsage: {
            usedTokens,
            ...windowFields(maxTokens),
          },
        });
        const tokenUsage = {
          usedTokens,
          ...windowFields(maxTokens),
          inputTokens,
          cachedInputTokens,
          outputTokens,
          reasoningOutputTokens: reasoningTokens,
          updatedAt,
        };
        turn.providerTurn = {
          ...turn.providerTurn,
          tokenUsage,
          turnTokenUsage: buildTurnTokenUsage(turn, "partial"),
        };
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
      });

      const applyCompactionUsage = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        usage: TokenUsage | undefined,
        afterTokens: number | undefined,
      ) {
        if (usage !== undefined) turn.usageSteps += 1;
        const counted = usage === undefined ? undefined : addUsageCounters(turn, usage);
        if (counted === undefined && afterTokens === undefined) return;
        const time = yield* DateTime.now;
        const updatedAt = DateTime.formatIso(time);
        const contextModel =
          turn.servedModel ?? turn.providerTurn.model ?? turn.input.modelSelection.model;
        const maxTokens = resolvedContextWindow(contextModel);
        if (afterTokens !== undefined) {
          yield* updateThread({
            contextUsage: {
              usedTokens: afterTokens,
              ...windowFields(maxTokens),
            },
          });
        }
        const previous = turn.providerTurn.tokenUsage;
        const tokenUsage = {
          ...previous,
          usedTokens: afterTokens ?? previous?.usedTokens ?? 0,
          ...windowFields(maxTokens),
          ...(counted === undefined
            ? {}
            : {
                inputTokens: counted.inputTokens,
                cachedInputTokens: counted.cachedInputTokens,
                outputTokens: counted.outputTokens,
                reasoningOutputTokens: counted.reasoningTokens,
              }),
          updatedAt,
        };
        turn.providerTurn = {
          ...turn.providerTurn,
          tokenUsage,
          turnTokenUsage: buildTurnTokenUsage(turn, "partial"),
        };
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
      });

      const buildRetryFailure = (row: RetryRowState, running: boolean) => {
        const baseMessage = row.baseMessage.replace(/\.+$/, "");
        return makeProviderFailure({
          message:
            running && row.delayMs > 0
              ? `${baseMessage}. Retrying in ${formatDuration(row.delayMs)}.`
              : row.baseMessage,
          class: row.failureClass,
          code: row.code,
          retryable: row.retryable,
        });
      };

      const emitRetryRow = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        row: RetryRowState,
        status: "running" | "completed" | "failed" | "interrupted" | "cancelled",
      ) {
        const time = yield* DateTime.now;
        const item = makeProviderRetryTurnItem({
          id: row.itemId,
          driver,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: turn.input.rootNodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          itemOrdinal: row.ordinal,
          failure: buildRetryFailure(row, status === "running"),
          retry: {
            attempt: row.attempt,
            maxAttempts: row.maxAttempts,
            retryDelayMs: row.delayMs,
          },
          status,
          startedAt: row.startedAt,
          updatedAt: time,
        });
        yield* emit({ type: "turn_item.updated", driver, turnItem: item });
      });

      const settleRetries = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        status: "completed" | "failed" | "interrupted" | "cancelled",
      ) {
        for (const row of turn.retryRows) {
          if (!row.running) continue;
          row.running = false;
          yield* emitRetryRow(turn, row, status);
        }
      });

      const handleRetry = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        step: number,
        retry: WireRetry,
      ) {
        const time = yield* DateTime.now;
        const nativeItemId = `${turn.nativeTurnId}:step:${step}:retry`;
        const fields = providerFailureFields(retry.error);
        const baseMessage = redact(retry.error.detail);
        const delayMs = Math.max(0, Math.trunc(retry.delayMs));
        let row = turn.retriesByKey.get(nativeItemId);
        if (row === undefined) {
          const identity = allocateIdentity(turn, nativeItemId, time);
          row = {
            nativeItemId,
            itemId: identity.itemId,
            ordinal: identity.ordinal,
            startedAt: time,
            attempt: retry.attempt,
            maxAttempts: retry.maxAttempts,
            delayMs,
            baseMessage,
            failureClass: fields.class,
            code: fields.code,
            retryable: fields.retryable,
            running: true,
          };
          turn.retriesByKey.set(nativeItemId, row);
          turn.retryRows.push(row);
        } else {
          row.attempt = retry.attempt;
          row.maxAttempts = retry.maxAttempts;
          row.delayMs = delayMs;
          row.baseMessage = baseMessage;
          row.failureClass = fields.class;
          row.code = fields.code;
          row.retryable = fields.retryable;
          row.running = true;
        }
        yield* emitRetryRow(turn, row, "running");
      });

      const emitTextSnapshot = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        state: StepStreamState,
        meta: StreamItemMeta,
        text: string,
        streaming: boolean,
        status: OrchestrationV2TurnItemStatus,
        now: DateTime.Utc,
        emitNode: boolean,
      ) {
        const messageId = meta.messageId!;
        const redactedText = redact(text);
        const message: OrchestrationV2ConversationMessage = {
          id: messageId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: meta.nodeId,
          role: "assistant",
          text: redactedText,
          attachments: [],
          streaming,
          createdBy: "agent",
          creationSource: "provider",
          createdAt: meta.startedAt,
          updatedAt: now,
        };
        yield* emit({ type: "message.updated", driver, message });
        const turnItem: OrchestrationV2TurnItem = {
          id: meta.itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: meta.nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: meta.nativeItemRef,
          parentItemId: null,
          ordinal: meta.ordinal,
          status,
          title: null,
          startedAt: meta.startedAt,
          completedAt: streaming ? null : now,
          updatedAt: now,
          type: "assistant_message",
          messageId,
          text: redactedText,
          streaming,
        };
        yield* emit({ type: "turn_item.updated", driver, turnItem });
        if (emitNode) {
          yield* emit({
            type: "node.updated",
            driver,
            node: nodeFor({
              turn,
              nodeId: meta.nodeId,
              nativeItemRef: meta.nativeItemRef,
              kind: "assistant_message",
              status,
              startedAt: meta.startedAt,
              completedAt: streaming ? null : now,
            }),
          });
        }
        state.lastText = text;
      });

      const emitReasoningSnapshot = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        state: StepStreamState,
        meta: StreamItemMeta,
        text: string,
        streaming: boolean,
        status: OrchestrationV2TurnItemStatus,
        now: DateTime.Utc,
        emitNode: boolean,
      ) {
        const redactedText = redact(text);
        const turnItem: OrchestrationV2TurnItem = {
          id: meta.itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: meta.nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: meta.nativeItemRef,
          parentItemId: null,
          ordinal: meta.ordinal,
          status,
          title: null,
          startedAt: meta.startedAt,
          completedAt: streaming ? null : now,
          updatedAt: now,
          type: "reasoning",
          text: redactedText,
          streaming,
        };
        yield* emit({ type: "turn_item.updated", driver, turnItem });
        if (emitNode) {
          yield* emit({
            type: "node.updated",
            driver,
            node: nodeFor({
              turn,
              nodeId: meta.nodeId,
              nativeItemRef: meta.nativeItemRef,
              kind: "reasoning",
              status,
              startedAt: meta.startedAt,
              completedAt: streaming ? null : now,
            }),
          });
        }
        state.lastReasoning = text;
      });

      const ensureStreamItem = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        state: StepStreamState,
        kind: "text" | "reasoning",
      ) {
        const now = yield* DateTime.now;
        const nativeItemId = `${turn.nativeTurnId}:step:${state.step}:${kind}`;
        const identity = allocateIdentity(turn, nativeItemId, now);
        const meta: StreamItemMeta = {
          ...identity,
          ...(kind === "text"
            ? {
                messageId: idAllocator.derive.messageFromProviderItem({
                  driver,
                  nativeItemId,
                }),
              }
            : {}),
        };
        if (kind === "text") state.textItem = meta;
        else state.reasoningItem = meta;
        return meta;
      });

      const scheduleTextFlush = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        state: StepStreamState,
      ) {
        if (state.textScheduled || state.finalized) return;
        state.textScheduled = true;
        state.textFlush = yield* Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(50));
          state.textScheduled = false;
          if (state.finalized || turn.stepStream !== state) return;
          const meta = state.textItem;
          if (meta === undefined || state.text === state.lastText) return;
          const now = yield* DateTime.now;
          yield* emitTextSnapshot(turn, state, meta, state.text, true, "running", now, false);
        }).pipe(Effect.forkIn(turnScope));
      });

      const scheduleReasoningFlush = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        state: StepStreamState,
      ) {
        if (state.reasoningScheduled || state.finalized) return;
        state.reasoningScheduled = true;
        state.reasoningFlush = yield* Effect.gen(function* () {
          yield* Effect.sleep(Duration.millis(50));
          state.reasoningScheduled = false;
          if (state.finalized || turn.stepStream !== state) return;
          const meta = state.reasoningItem;
          if (meta === undefined || state.reasoning === state.lastReasoning) return;
          const now = yield* DateTime.now;
          yield* emitReasoningSnapshot(
            turn,
            state,
            meta,
            state.reasoning,
            true,
            "running",
            now,
            false,
          );
        }).pipe(Effect.forkIn(turnScope));
      });

      const cancelFlush = (fiber: Fiber.Fiber<void> | undefined): Effect.Effect<void> =>
        fiber === undefined ? Effect.void : Fiber.interrupt(fiber).pipe(Effect.ignore);

      const finalizeStepStream = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        finalStatus: "completed" | "failed" | "interrupted",
        finalText: string | undefined,
        finalReasoningText: string | undefined,
      ) {
        const state = turn.stepStream;
        if (state === undefined) return;
        if (state.finalized) return;
        state.finalized = true;
        yield* cancelFlush(state.textFlush);
        yield* cancelFlush(state.reasoningFlush);
        const now = yield* DateTime.now;
        const text = finalText ?? state.text;
        if (state.textItem === undefined && text.length > 0) {
          const meta = yield* ensureStreamItem(turn, state, "text");
          state.textItem = meta;
          state.text = text;
          yield* emitTextSnapshot(turn, state, meta, text, false, finalStatus, now, true);
        } else if (state.textItem !== undefined) {
          yield* emitTextSnapshot(turn, state, state.textItem, text, false, finalStatus, now, true);
        }
        const reasoningText = finalReasoningText ?? state.reasoning;
        if (state.reasoningItem === undefined && reasoningText.length > 0) {
          const meta = yield* ensureStreamItem(turn, state, "reasoning");
          state.reasoningItem = meta;
          state.reasoning = reasoningText;
          yield* emitReasoningSnapshot(
            turn,
            state,
            meta,
            reasoningText,
            false,
            finalStatus,
            now,
            true,
          );
        } else if (state.reasoningItem !== undefined) {
          yield* emitReasoningSnapshot(
            turn,
            state,
            state.reasoningItem,
            reasoningText,
            false,
            finalStatus,
            now,
            true,
          );
        }
        turn.stepStream = undefined;
      });

      const cancelApproval = Effect.fnUntraced(function* (requestId: RuntimeRequestId) {
        const pending = pendingApprovals.get(requestId);
        if (pending === undefined) return;
        pendingApprovals.delete(requestId);
        const now = yield* DateTime.now;
        const request: OrchestrationV2RuntimeRequest = {
          ...pending.request,
          status: "cancelled",
          resolvedAt: now,
          responseCapability: {
            type: "not_resumable",
            reason: "This request has ended.",
          },
        };
        const node: OrchestrationV2ExecutionNode = {
          ...pending.node,
          status: "cancelled",
          completedAt: now,
        };
        const item: OrchestrationV2TurnItem = {
          ...pending.item,
          status: "cancelled",
          completedAt: now,
          updatedAt: now,
        } as OrchestrationV2TurnItem;
        yield* emit({
          type: "runtime_request.updated",
          driver,
          threadId: pending.turn.input.threadId,
          runtimeRequest: request,
        });
        yield* emit({ type: "node.updated", driver, node });
        yield* emit({ type: "turn_item.updated", driver, turnItem: item });
      });

      const cancelPendingApprovals = Effect.fnUntraced(function* (turn: ActiveTurn) {
        for (const [requestId, pending] of pendingApprovals) {
          if (pending.turn === turn) yield* cancelApproval(requestId);
        }
      });

      const requestApprovalWith = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        inputForApproval: {
          readonly kind: LoopApprovalRequest["kind"];
          readonly prompt: string;
          readonly appName?: string;
          readonly pushHooks?: ProviderApprovalPushHooks;
          readonly options: ReadonlyArray<ProviderApprovalOption>;
          readonly title: string | null;
          readonly nativeKey: string;
        },
      ): Effect.fn.Return<LoopApprovalResult, never> {
        const now = yield* DateTime.now;
        const sequence = turn.approvalSequence;
        turn.approvalSequence += 1;
        const nativeRequestId = `${turn.nativeTurnId}:approval:${inputForApproval.nativeKey}:${sequence}`;
        const requestId = yield* idAllocator.allocate
          .runtimeRequest({
            driver,
            providerTurnId: turn.providerTurn.id,
            nativeRequestId,
          })
          .pipe(Effect.orDie);
        const nodeId = idAllocator.derive.approvalNode({ requestId });
        const itemId = idAllocator.derive.approvalTurnItem({ requestId });
        const nativeItemRef = providerRef(nativeRequestId);
        const ordinal = turn.nextItemOrdinal;
        turn.nextItemOrdinal += 1;
        const kind = inputForApproval.kind;
        const runtimeRequest: OrchestrationV2RuntimeRequest = {
          id: requestId,
          nodeId,
          providerTurnId: turn.providerTurn.id,
          nativeRequestRef: nativeItemRef,
          kind,
          status: "pending",
          responseCapability: {
            type: "live",
            providerSessionId: input.providerSessionId,
            supportsFeedback: true,
          },
          createdAt: now,
          resolvedAt: null,
        };
        const node: OrchestrationV2ExecutionNode = {
          id: nodeId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          parentNodeId: turn.input.rootNodeId,
          rootNodeId: turn.input.rootNodeId,
          kind: "approval_request",
          status: "waiting",
          countsForRun: false,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef,
          runtimeRequestId: requestId,
          checkpointScopeId: null,
          startedAt: now,
          completedAt: null,
        };
        const item: OrchestrationV2TurnItem = {
          id: itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef,
          parentItemId: null,
          ordinal,
          status: "waiting",
          title: inputForApproval.title,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "approval_request",
          requestId,
          requestKind: kind,
          prompt: redact(inputForApproval.prompt),
          ...(inputForApproval.appName === undefined
            ? {}
            : { appName: redact(inputForApproval.appName) }),
          ...(inputForApproval.pushHooks === undefined
            ? {}
            : { pushHooks: redactPushHooks(inputForApproval.pushHooks, redact) }),
          options: inputForApproval.options,
        };
        const deferred = yield* Deferred.make<LoopApprovalResult>();
        pendingApprovals.set(requestId, { turn, request: runtimeRequest, node, item, deferred });
        yield* emit({
          type: "runtime_request.updated",
          driver,
          threadId: turn.input.threadId,
          runtimeRequest,
        });
        yield* emit({ type: "node.updated", driver, node });
        yield* emit({ type: "turn_item.updated", driver, turnItem: item });
        yield* updateSession("waiting");
        return yield* Deferred.await(deferred).pipe(Effect.ensuring(cancelApproval(requestId)));
      });

      const requestApproval = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        request: LoopApprovalRequest,
      ): Effect.fn.Return<LoopApprovalResult, never> {
        return yield* requestApprovalWith(turn, {
          kind: request.kind,
          prompt: request.prompt,
          ...(request.appName === undefined ? {} : { appName: request.appName }),
          options: APPROVAL_OPTIONS,
          title: request.tool.call.name.length > 0 ? request.tool.call.name : null,
          nativeKey: request.tool.key,
        });
      });

      const elicit = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        request: ToolElicitation,
      ): Effect.fn.Return<ToolElicitationAnswer, never> {
        const ownRequest =
          request.serverName === KCODE_MCP_SERVER_NAME
            ? yield* mcpSessions.findApprovalRequest(turn.input.threadId, request.message)
            : undefined;
        const outcome = yield* requestApprovalWith(turn, {
          kind: "mcp-elicitation",
          prompt: request.message,
          ...(ownRequest === undefined ? { appName: request.serverName } : {}),
          ...(ownRequest?.pushHooks === undefined ? {} : { pushHooks: ownRequest.pushHooks }),
          options: ELICITATION_OPTIONS,
          title: ownRequest === undefined ? request.serverName : null,
          nativeKey: "elicitation",
        }).pipe(
          Effect.onInterrupt(() =>
            ownRequest === undefined
              ? Effect.void
              : mcpSessions.answerApprovalRequests(turn.input.threadId, request.message, false),
          ),
        );
        if (ownRequest !== undefined) {
          yield* mcpSessions.answerApprovalRequests(
            turn.input.threadId,
            request.message,
            outcome.decision === "accept",
          );
        }
        return outcome.decision === "cancel"
          ? "cancel"
          : outcome.decision === "decline"
            ? "decline"
            : "accept";
      });

      const toolStatus = (
        status: LoopToolStatus,
      ): Extract<
        OrchestrationV2TurnItemStatus,
        "completed" | "failed" | "cancelled" | "interrupted"
      > => (status === "denied" ? "failed" : status);

      const buildInitialToolItem = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        info: LoopToolInfo,
        status: "waiting" | "running",
        now: DateTime.Utc,
      ) {
        const identity = allocateIdentity(
          turn,
          `${turn.nativeTurnId}:tool:${info.step}:${info.index}:${info.call.id}`,
          now,
        );
        const args = parseArguments(info.call.arguments) ?? {};
        const base = {
          id: identity.itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: identity.nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: identity.nativeItemRef,
          parentItemId: null,
          ordinal: identity.ordinal,
          status,
          title: info.call.name.length > 0 ? info.call.name : null,
          startedAt: identity.startedAt,
          completedAt: null,
          updatedAt: now,
        } as const;
        let planId: PlanId | undefined;
        let item: OrchestrationV2TurnItem;
        let nodeKind: OrchestrationV2ExecutionNode["kind"] = "tool_call";
        if (
          info.call.name === "propose_plan" &&
          info.decision.type !== "deny" &&
          info.display.kind === "plan"
        ) {
          planId = yield* idAllocator.allocate
            .plan({
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              driver,
            })
            .pipe(Effect.orDie);
          nodeKind = "plan";
          item = {
            ...base,
            title: null,
            type: "proposed_plan",
            planId,
            markdown: "",
            streaming: true,
          };
        } else if (info.call.name === "shell") {
          const description =
            typeof args.description === "string" ? redact(args.description) : undefined;
          item = {
            ...base,
            type: "command_execution",
            input: info.display.subject,
            ...(description === undefined ? {} : { description }),
          };
        } else if (info.call.name === "edit_file" || info.call.name === "write_file") {
          item = {
            ...base,
            type: "file_change",
            fileName: info.display.subject,
          };
        } else if (info.call.name === "list_files" || info.call.name === "search_files") {
          const pattern =
            info.call.name === "search_files" && typeof args.pattern === "string"
              ? redact(args.pattern)
              : info.display.subject;
          item = {
            ...base,
            type: "file_search",
            pattern,
          };
        } else if (info.display.kind === "web") {
          item = {
            ...base,
            title: info.call.name === "web_fetch" ? "Web fetch" : null,
            type: "web_search",
            patterns: [info.display.subject],
          };
        } else if (info.display.kind === "mcp" && info.display.mcp !== undefined) {
          const mcpDisplay = info.display.mcp;
          const presentation = mcpToolPresentation({
            serverName: mcpDisplay.serverName,
            toolName: mcpDisplay.toolName,
            ...(mcpDisplay.title === undefined ? {} : { title: mcpDisplay.title }),
          });
          item = {
            ...base,
            ...presentation,
            type: "dynamic_tool",
            toolName: `mcp__${mcpDisplay.serverName}__${mcpDisplay.toolName}`,
            input: redactJsonValue(args, redact),
          };
        } else if (info.call.name === "read_file") {
          item = {
            ...base,
            type: "dynamic_tool",
            toolName: "read_file",
            input: redactJsonValue(args, redact),
          };
        } else {
          item = {
            ...base,
            type: "dynamic_tool",
            toolName: info.call.name.length > 0 ? info.call.name : null,
            input: redactJsonValue(args, redact),
          };
        }
        const node = nodeFor({
          turn,
          nodeId: identity.nodeId,
          nativeItemRef: identity.nativeItemRef,
          kind: nodeKind,
          status,
          startedAt: identity.startedAt,
          completedAt: null,
        });
        return { info, identity, item, node, planId };
      });

      const buildFinalToolItem = (
        turn: ActiveTurn,
        state: ToolItemState,
        result: ToolResult,
        status: LoopToolStatus,
        now: DateTime.Utc,
        outputOverride?: unknown,
      ): {
        readonly item: OrchestrationV2TurnItem;
        readonly node: OrchestrationV2ExecutionNode;
      } => {
        const finalStatus = toolStatus(status);
        const current = state.item;
        const base = {
          id: state.identity.itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: state.identity.nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: state.identity.nativeItemRef,
          parentItemId: null,
          ordinal: state.identity.ordinal,
          status: finalStatus,
          title: current.type === "proposed_plan" ? null : current.title,
          startedAt: state.identity.startedAt,
          completedAt: now,
          updatedAt: now,
        } as const;
        let item: OrchestrationV2TurnItem;
        if (current.type === "proposed_plan") {
          item = {
            ...base,
            type: "proposed_plan",
            planId: current.planId,
            markdown: result.planMarkdown ?? current.markdown,
            streaming: false,
          };
        } else if (current.type === "command_execution") {
          item = {
            ...base,
            type: "command_execution",
            input: current.input,
            ...(current.description === undefined ? {} : { description: current.description }),
            output: result.output,
            ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
          };
        } else if (current.type === "file_change") {
          const change = result.fileChange;
          item = {
            ...base,
            type: "file_change",
            fileName: change?.path ?? current.fileName,
            ...(change === undefined
              ? {}
              : {
                  additions: change.additions,
                  deletions: change.deletions,
                  diffStr: change.diff,
                  operation:
                    change.operation === "create" ? ("create" as const) : ("edit" as const),
                }),
          };
        } else if (current.type === "file_search") {
          item = {
            ...base,
            type: "file_search",
            ...(current.pattern === undefined ? {} : { pattern: current.pattern }),
            ...(result.matches === undefined
              ? {}
              : {
                  results: result.matches.flatMap((match) =>
                    match.path.length === 0
                      ? []
                      : [
                          {
                            fileName: match.path,
                            ...(match.line === undefined || match.line <= 0
                              ? {}
                              : { line: match.line }),
                            ...(match.preview === undefined ? {} : { preview: match.preview }),
                          },
                        ],
                  ),
                }),
          };
        } else if (current.type === "web_search") {
          const results =
            result.webResults !== undefined
              ? result.webResults.map((entry) => ({
                  ...(entry.title === undefined ? {} : { title: entry.title }),
                  ...(entry.url === undefined ? {} : { url: entry.url }),
                  ...(entry.snippet === undefined ? {} : { snippet: entry.snippet }),
                }))
              : [{ snippet: result.output }];
          item = {
            ...base,
            type: "web_search",
            ...(current.patterns === undefined ? {} : { patterns: current.patterns }),
            results,
          };
        } else if (current.type === "dynamic_tool") {
          item = {
            ...base,
            type: "dynamic_tool",
            toolName: current.toolName,
            input: current.input,
            output: outputOverride === undefined ? result.output : outputOverride,
            ...(current.toolIcon === undefined ? {} : { toolIcon: current.toolIcon }),
            ...(current.toolSource === undefined ? {} : { toolSource: current.toolSource }),
          };
        } else {
          item = {
            ...base,
            type: "dynamic_tool",
            toolName: state.info.call.name.length > 0 ? state.info.call.name : null,
            input: {},
            output: result.output,
          };
        }
        const node: OrchestrationV2ExecutionNode = {
          ...state.node,
          status: finalStatus,
          completedAt: now,
        };
        return { item, node };
      };

      const mcpItemOutput = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        info: LoopToolInfo,
        result: ToolResult,
        status: LoopToolStatus,
      ): Effect.fn.Return<unknown> {
        const mcpDisplay = info.display.kind === "mcp" ? info.display.mcp : undefined;
        if (mcpDisplay === undefined || status === "denied" || status === "interrupted") {
          return result.output;
        }
        if (mcpDisplay.serverName === KCODE_MCP_SERVER_NAME) {
          const args = parseArguments(info.call.arguments) ?? {};
          const resolvedTool = resolveKCodeMcpToolId(
            `mcp__${mcpDisplay.serverName}__${mcpDisplay.toolName}`,
          );
          if (resolvedTool === HTML_RENDER_TOOL_NAME) {
            const page = yield* mcpSessions.takeHtmlRender(turn.input.threadId, args);
            if (page !== undefined) return redactJsonValue({ htmlRender: page }, redact);
          } else {
            const recovered = yield* mcpSessions.takeToolResult(
              turn.input.threadId,
              resolvedTool ?? mcpDisplay.toolName,
              args,
            );
            if (recovered !== undefined) {
              return redactRecoveredJsonValue(withinRecoveredImageBudget(turn, recovered), redact);
            }
          }
          const compact = compactKCodeMcpToolOutput(
            resolvedTool ?? mcpDisplay.toolName,
            result.output,
          );
          if (compact !== undefined) return redactJsonValue(compact, redact);
        }
        return result.output;
      });

      const emitToolFinished = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        info: LoopToolInfo,
        result: ToolResult,
        status: LoopToolStatus,
        now: DateTime.Utc,
      ) {
        const state = turn.toolItems.get(info.key);
        if (state === undefined) return;
        const output = yield* mcpItemOutput(turn, info, result, status);
        const { item, node } = buildFinalToolItem(turn, state, result, status, now, output);
        state.item = item;
        state.node = node;
        yield* emit({ type: "node.updated", driver, node });
        if (item.type === "proposed_plan" && result.planMarkdown !== undefined) {
          const plan: OrchestrationV2PlanArtifact = {
            id: item.planId,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: node.id,
            kind: "proposed_plan",
            status: "active",
            markdown: item.markdown,
          };
          yield* emit({ type: "plan.updated", driver, plan });
        }
        yield* emit({ type: "turn_item.updated", driver, turnItem: item });
        turn.toolItems.delete(info.key);
      });

      const emitCompaction = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        state: CompactionItemState,
        status: "running" | "completed" | "failed" | "interrupted",
        details: {
          readonly summary?: string;
          readonly beforeTokenCount?: number;
          readonly afterTokenCount?: number;
        },
      ) {
        const now = yield* DateTime.now;
        const completedAt = status === "running" ? null : now;
        const node = nodeFor({
          turn,
          nodeId: state.identity.nodeId,
          nativeItemRef: state.identity.nativeItemRef,
          kind: "system",
          status,
          startedAt: state.identity.startedAt,
          completedAt,
        });
        yield* emit({ type: "node.updated", driver, node });
        const item: OrchestrationV2TurnItem = {
          id: state.identity.itemId,
          threadId: turn.input.threadId,
          runId: turn.input.runId,
          nodeId: state.identity.nodeId,
          providerThreadId: turn.input.providerThread.id,
          providerTurnId: turn.providerTurn.id,
          nativeItemRef: state.identity.nativeItemRef,
          parentItemId: null,
          ordinal: state.identity.ordinal,
          status,
          title: compactionTitle(status),
          startedAt: state.identity.startedAt,
          completedAt,
          updatedAt: now,
          type: "compaction",
          driver,
          ...(details.summary === undefined ? {} : { summary: redact(details.summary) }),
          ...(details.beforeTokenCount === undefined
            ? {}
            : { beforeTokenCount: details.beforeTokenCount }),
          ...(details.afterTokenCount === undefined
            ? {}
            : { afterTokenCount: details.afterTokenCount }),
        };
        yield* emit({ type: "turn_item.updated", driver, turnItem: item });
      });

      const handleLoopEvent = Effect.fnUntraced(function* (turn: ActiveTurn, event: LoopEvent) {
        switch (event.type) {
          case "compaction_started": {
            const now = yield* DateTime.now;
            const identity = allocateIdentity(
              turn,
              `${turn.nativeTurnId}:compaction:${event.id}`,
              now,
            );
            const state: CompactionItemState = {
              identity,
              beforeTokenCount: event.beforeTokens,
            };
            turn.compactions.set(event.id, state);
            yield* emitCompaction(turn, state, "running", {
              beforeTokenCount: event.beforeTokens,
            });
            break;
          }
          case "compaction_finished": {
            const now = yield* DateTime.now;
            const state = turn.compactions.get(event.id) ?? {
              identity: allocateIdentity(turn, `${turn.nativeTurnId}:compaction:${event.id}`, now),
              beforeTokenCount: event.beforeTokens,
            };
            turn.compactions.delete(event.id);
            yield* emitCompaction(turn, state, event.status, {
              ...(event.summary === undefined ? {} : { summary: event.summary }),
              beforeTokenCount: event.beforeTokens,
              ...(event.afterTokens === undefined ? {} : { afterTokenCount: event.afterTokens }),
            });
            yield* applyCompactionUsage(
              turn,
              event.usage,
              event.status === "completed" ? event.afterTokens : undefined,
            );
            break;
          }
          case "step_started": {
            turn.stepStream = {
              step: event.step,
              text: "",
              reasoning: "",
              textItem: undefined,
              reasoningItem: undefined,
              textScheduled: false,
              reasoningScheduled: false,
              textFlush: undefined,
              reasoningFlush: undefined,
              lastText: "",
              lastReasoning: "",
              finalized: false,
            };
            break;
          }
          case "model": {
            if (turn.servedModel !== event.model) {
              turn.servedModel = event.model;
              if (turn.providerTurn.model !== event.model) {
                turn.providerTurn = { ...turn.providerTurn, model: event.model };
                yield* emit({
                  type: "provider_turn.updated",
                  driver,
                  threadId: turn.input.threadId,
                  providerTurn: turn.providerTurn,
                });
              }
            }
            break;
          }
          case "text": {
            const state = turn.stepStream;
            if (state === undefined || state.finalized) break;
            state.text = event.text;
            if (event.text.length === 0) {
              if (state.textItem !== undefined) {
                const now = yield* DateTime.now;
                yield* emitTextSnapshot(
                  turn,
                  state,
                  state.textItem,
                  "",
                  true,
                  "running",
                  now,
                  false,
                );
              }
              break;
            }
            yield* settleRetries(turn, "completed");
            if (state.textItem === undefined) {
              const meta = yield* ensureStreamItem(turn, state, "text");
              const now = yield* DateTime.now;
              yield* emitTextSnapshot(turn, state, meta, event.text, true, "running", now, true);
            }
            yield* scheduleTextFlush(turn, state);
            break;
          }
          case "reasoning": {
            const state = turn.stepStream;
            if (state === undefined || state.finalized) break;
            state.reasoning = event.text;
            if (event.text.length === 0) {
              if (state.reasoningItem !== undefined) {
                const now = yield* DateTime.now;
                yield* emitReasoningSnapshot(
                  turn,
                  state,
                  state.reasoningItem,
                  "",
                  true,
                  "running",
                  now,
                  false,
                );
              }
              break;
            }
            yield* settleRetries(turn, "completed");
            if (state.reasoningItem === undefined) {
              const meta = yield* ensureStreamItem(turn, state, "reasoning");
              const now = yield* DateTime.now;
              yield* emitReasoningSnapshot(
                turn,
                state,
                meta,
                event.text,
                true,
                "running",
                now,
                true,
              );
            }
            yield* scheduleReasoningFlush(turn, state);
            break;
          }
          case "retry": {
            yield* handleRetry(turn, event.step, event.retry);
            break;
          }
          case "step_completed": {
            const reasoningText = thinkingTextOf(event.reasoning);
            yield* finalizeStepStream(turn, event.status, event.text, reasoningText);
            yield* settleRetries(
              turn,
              event.status === "completed"
                ? "completed"
                : event.status === "interrupted"
                  ? "interrupted"
                  : "failed",
            );
            yield* updateUsage(turn, event.usage, event.model);
            break;
          }
          case "tool_started": {
            const now = yield* DateTime.now;
            const status = event.awaitingApproval ? "waiting" : "running";
            const built = yield* buildInitialToolItem(turn, event.tool, status, now);
            const state: ToolItemState = {
              info: built.info,
              identity: built.identity,
              item: built.item,
              node: built.node,
              ...(built.planId === undefined ? {} : { planId: built.planId }),
            };
            turn.toolItems.set(event.tool.key, state);
            yield* emit({ type: "node.updated", driver, node: state.node });
            yield* emit({ type: "turn_item.updated", driver, turnItem: state.item });
            break;
          }
          case "tool_running": {
            const state = turn.toolItems.get(event.tool.key);
            if (state === undefined) break;
            const now = yield* DateTime.now;
            state.item = { ...state.item, status: "running", completedAt: null, updatedAt: now };
            state.node = { ...state.node, status: "running", completedAt: null };
            yield* emit({ type: "node.updated", driver, node: state.node });
            yield* emit({ type: "turn_item.updated", driver, turnItem: state.item });
            break;
          }
          case "tool_output": {
            const state = turn.toolItems.get(event.tool.key);
            if (state === undefined) break;
            yield* emit({
              type: "command_output.delta",
              driver,
              threadId: turn.input.threadId,
              itemId: state.identity.itemId,
              chunk: redact(event.chunk),
            });
            break;
          }
          case "tool_finished": {
            const now = yield* DateTime.now;
            yield* emitToolFinished(turn, event.tool, event.result, event.status, now);
            break;
          }
          case "steer_consumed": {
            yield* emit({
              type: "steer.updated",
              driver,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              messageId: MessageId.make(event.id),
              status: "completed",
            });
            break;
          }
          case "steer_cancelled": {
            yield* emit({
              type: "steer.updated",
              driver,
              threadId: turn.input.threadId,
              runId: turn.input.runId,
              messageId: MessageId.make(event.id),
              status: "cancelled",
            });
            break;
          }
        }
      });

      const finishTurn = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        outcome: {
          readonly status: "completed" | "interrupted" | "failed";
          readonly error?: DirectApiError;
        },
      ): Effect.fn.Return<void> {
        if (turn.finished) return;
        turn.finished = true;
        const now = yield* DateTime.now;
        const status = outcome.status;
        const finalStepStatus =
          status === "completed"
            ? "completed"
            : status === "interrupted"
              ? "interrupted"
              : "failed";
        if (turn.stepStream !== undefined) {
          yield* finalizeStepStream(
            turn,
            finalStepStatus,
            turn.stepStream.text,
            turn.stepStream.reasoning,
          );
        }
        for (const [key, state] of turn.toolItems) {
          const openStatus: LoopToolStatus = status === "interrupted" ? "interrupted" : "failed";
          const result: ToolResult = {
            isError: true,
            output: redact(
              openStatus === "interrupted"
                ? INTERRUPTED_TOOL_OUTPUT
                : "The tool call did not finish before the turn ended.",
            ),
          };
          const { item, node } = buildFinalToolItem(turn, state, result, openStatus, now);
          yield* emit({ type: "node.updated", driver, node });
          yield* emit({ type: "turn_item.updated", driver, turnItem: item });
          turn.toolItems.delete(key);
        }
        for (const [id, state] of turn.compactions) {
          yield* emitCompaction(
            turn,
            state,
            status === "interrupted" ? "interrupted" : "failed",
            state.beforeTokenCount === undefined
              ? {}
              : { beforeTokenCount: state.beforeTokenCount },
          );
          turn.compactions.delete(id);
        }
        yield* cancelPendingApprovals(turn);
        yield* settleRetries(
          turn,
          status === "completed"
            ? "completed"
            : status === "interrupted"
              ? "interrupted"
              : "failed",
        );
        const usageStatus =
          status === "completed" &&
          turn.usageSteps > 0 &&
          turn.usageStepsWithData === turn.usageSteps
            ? "complete"
            : turn.usageStepsWithData > 0
              ? "partial"
              : "unavailable";
        turn.providerTurn = {
          ...turn.providerTurn,
          status,
          completedAt: now,
          turnTokenUsage: buildTurnTokenUsage(turn, usageStatus),
        };
        yield* emit({
          type: "provider_turn.updated",
          driver,
          threadId: turn.input.threadId,
          providerTurn: turn.providerTurn,
        });
        yield* updateThread({
          status: "idle",
          ...(status === "completed"
            ? { nativeConversationHeadRef: providerRef(turn.nativeTurnId) }
            : {}),
        });
        let failureItem: Extract<OrchestrationV2TurnItem, { readonly type: "error" }> | undefined;
        if (status === "failed" && outcome.error !== undefined) {
          const fields = providerFailureFields(outcome.error);
          const resetAt =
            fields.class === "usage_limit" && outcome.error.retryAfterMs !== null
              ? DateTime.formatIso(
                  DateTime.add(now, { milliseconds: Math.max(0, outcome.error.retryAfterMs) }),
                )
              : undefined;
          const failure = makeProviderFailure({
            message: redact(outcome.error.detail),
            class: fields.class,
            code: fields.code,
            retryable: fields.retryable,
            ...(resetAt === undefined ? {} : { resetAt }),
          });
          failureItem = makeProviderFailureTurnItem({
            driver,
            threadId: turn.input.threadId,
            runId: turn.input.runId,
            nodeId: turn.input.rootNodeId,
            providerThreadId: turn.input.providerThread.id,
            providerTurnId: turn.providerTurn.id,
            itemOrdinal: turn.nextItemOrdinal,
            failure,
            occurredAt: now,
          });
          turn.nextItemOrdinal += 1;
          yield* emit({ type: "turn_item.updated", driver, turnItem: failureItem });
        }
        yield* updateSession("ready", failureItem?.failure.message ?? null);
        if (active === turn) active = undefined;
        if (status === "failed" && failureItem !== undefined) {
          yield* emit({
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            failureItemOrdinal: failureItem.ordinal,
            status: "failed",
            failure: failureItem.failure,
            threadDisposition: "reusable",
          });
        } else {
          yield* emit({
            type: "turn.terminal",
            driver,
            providerThreadId: turn.providerTurn.providerThreadId,
            providerTurnId: turn.providerTurn.id,
            runOrdinal: turn.input.runOrdinal,
            status: status === "interrupted" ? "interrupted" : "completed",
            failure: null,
            threadDisposition: "reusable",
          });
        }
      });

      const loadThread = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
        threadId: ThreadId,
      ): Effect.fn.Return<ThreadState, string> {
        const nativeThreadId = providerThread.nativeThreadRef?.nativeId;
        if (
          nativeThreadId === undefined ||
          nativeThreadId === null ||
          nativeThreadId.length === 0
        ) {
          return yield* Effect.fail("The provider thread has no native thread id.");
        }
        const key = transcriptKey(nativeThreadId, threadId);
        const rows = yield* providerHost.transcripts
          .load(key)
          .pipe(Effect.mapError(() => "Could not load the provider transcript."));
        if (rows === null) {
          return yield* Effect.fail("No provider transcript was found for this native thread.");
        }
        const decoded = Result.try(() => repairHistory(entriesFromTranscriptRows(rows)));
        if (Result.isFailure(decoded)) {
          return yield* Effect.fail("The provider transcript could not be read.");
        }
        const entries = decoded.success;
        const time = yield* DateTime.now;
        const loaded: OrchestrationV2ProviderThread = {
          ...providerThread,
          providerSessionId: input.providerSessionId,
          status: "idle",
          updatedAt: time,
        };
        return { providerThread: loaded, threadId, nativeThreadId, key, entries };
      });

      const buildSnapshot = Effect.fnUntraced(function* (
        state: ThreadState,
      ): Effect.fn.Return<ProviderAdapter.ProviderAdapterThreadSnapshot, never> {
        const time = yield* DateTime.now;
        const messages: Array<OrchestrationV2ConversationMessage> = [];
        for (const [index, entry] of state.entries.entries()) {
          if (entry.role === "user") {
            messages.push({
              id: idAllocator.derive.messageFromProviderItem({
                driver,
                nativeItemId: `${state.nativeThreadId}:snapshot:${index}`,
              }),
              threadId: state.threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: entry.text,
              attachments: [],
              streaming: false,
              createdBy: "user",
              creationSource: "provider",
              createdAt: time,
              updatedAt: time,
            });
          } else if (entry.role === "assistant" && entry.text.trim().length > 0) {
            messages.push({
              id: idAllocator.derive.messageFromProviderItem({
                driver,
                nativeItemId: `${state.nativeThreadId}:snapshot:${index}`,
              }),
              threadId: state.threadId,
              runId: null,
              nodeId: null,
              role: "assistant",
              text: entry.text,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: time,
              updatedAt: time,
            });
          }
        }
        return {
          providerThread: state.providerThread,
          messages,
          runtimeRequests: [...pendingApprovals.values()].map((pending) => pending.request),
        };
      });

      const turnText = Effect.fnUntraced(function* (
        turn: ActiveTurn,
        inputForTurn: ProviderAdapter.ProviderAdapterTurnInput,
        readablePaths: Set<string>,
        cwd: string,
        status: McpToolStatus,
      ) {
        const extraRoots = yield* Effect.forEach(
          inputForTurn.runtimePolicy.workspace?.extraRoots ?? [],
          (root) => canonicalPath(root),
        );
        const policy = buildPolicy(inputForTurn.runtimePolicy);
        const definitions = mcp.runtime.definitions(policy);
        const mcpConfig = yield* mcpSessions.read(inputForTurn.threadId);
        const environment = buildEnvironment(
          inputForTurn.runtimePolicy,
          inputForTurn.threadId,
          redact,
          mcpConfig,
        );
        const effort = directApiEffort(inputForTurn.modelSelection);
        const toolContext: ToolContext = {
          cwd,
          extraRoots,
          readablePaths,
          environment,
          redact,
          elicit: (request) => elicit(turn, request),
          saveImage: imageStore.save,
        };
        const user = yield* buildUserText(inputForTurn.message, readablePaths, imageStore, redact);
        const system = yield* buildDirectApiInstructions({
          cwd,
          runtimePolicy: inputForTurn.runtimePolicy,
          providerLabel: options.providerLabel,
          model: inputForTurn.modelSelection.model,
          tools: definitions.map((definition) => definition.name),
          mcp: status,
          ...(effort === undefined ? {} : { effort }),
          ...(status.kcode ? { agentFeedback: inputForTurn.agentFeedback ?? "off" } : {}),
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        );
        return {
          cwd,
          policy,
          definitions,
          toolContext,
          userText: user.text,
          userImages: user.images,
          system,
          effort,
        };
      });

      const start = Effect.fnUntraced(function* (
        turnInput: ProviderAdapter.ProviderAdapterTurnInput,
        mode: "turn" | "compact",
      ) {
        if (closed) return yield* protocolError("Provider session is closed.");
        if (threadState === undefined) {
          return yield* protocolError("No provider thread is attached to this session.");
        }
        if (active !== undefined || startReserved) {
          return yield* new ProviderAdapter.ProviderAdapterProtocolError({
            driver,
            detail: "This provider already has an active turn; queue through the orchestrator.",
            reason: "previous_turn_active",
          });
        }
        const mismatch = adoptAttachedProviderThread(turnInput.providerThread, turnInput.threadId);
        if (mismatch !== undefined) return yield* protocolError(mismatch);
        const thread = threadState!;

        startReserved = true;
        const ready = yield* Effect.gen(function* () {
          const startedAt = yield* DateTime.now;
          const nativeTurnId = yield* randomUuidV4;
          const providerTurn: OrchestrationV2ProviderTurn = {
            id: idAllocator.derive.providerTurn({ driver, nativeTurnId }),
            providerThreadId: turnInput.providerThread.id,
            nodeId: turnInput.rootNodeId,
            runAttemptId: turnInput.attemptId,
            nativeTurnRef: providerRef(nativeTurnId),
            nativeThreadRef: providerRef(thread.nativeThreadId),
            ordinal: turnInput.providerTurnOrdinal,
            status: "running",
            startedAt,
            completedAt: null,
            model: turnInput.modelSelection.model,
          };
          const readablePaths = new Set<string>();
          const steering = makeTurnSteering();
          const interrupt = yield* Deferred.make<void>();
          const done = yield* Deferred.make<void>();
          const created: ActiveTurn = {
            input: turnInput,
            compact: mode === "compact",
            providerTurn,
            nativeTurnId,
            steering,
            interrupt,
            done,
            readablePaths,
            toolItems: new Map(),
            retryRows: [],
            retriesByKey: new Map(),
            compactions: new Map(),
            stepStream: undefined,
            nextItemOrdinal: turnInput.providerTurnOrdinal * 100 + 1,
            approvalSequence: 0,
            servedModel: undefined,
            usageSteps: 0,
            usageStepsWithData: 0,
            inputTokens: 0,
            outputTokens: 0,
            cachedInputTokens: 0,
            reasoningTokens: 0,
            recoveredImageChars: 0,
            finished: false,
          };
          active = created;
          startReserved = false;
          return { turn: created, startedAt };
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              startReserved = false;
            }),
          ),
        );
        const turn = ready.turn;
        const providerTurn = turn.providerTurn;
        yield* Effect.uninterruptible(
          Effect.gen(function* () {
            threadState = {
              ...thread,
              providerThread: turnInput.providerThread,
            };
            session = {
              ...session,
              model: turnInput.modelSelection.model,
              updatedAt: ready.startedAt,
            };
            yield* emit({
              type: "provider_turn.updated",
              driver,
              threadId: turnInput.threadId,
              providerTurn,
            });
            yield* updateThread({
              status: "active",
              firstRunOrdinal: thread.providerThread.firstRunOrdinal ?? turnInput.runOrdinal,
              lastRunOrdinal: turnInput.runOrdinal,
            });
            yield* updateSession("running");

            const requestLog = (method: string, payload: unknown): Effect.Effect<void> =>
              options.nativeEventLogger === undefined
                ? Effect.void
                : options.nativeEventLogger.write(
                    { tag: method, payload: summarizeNativeProtocolPayload(payload) },
                    turnInput.threadId,
                  );

            const persistEntries = (
              entries: ReadonlyArray<TranscriptEntry>,
            ): Effect.Effect<void, DirectApiError> =>
              providerHost.transcripts
                .append({ ...thread.key }, transcriptRowsForEntries(turn.nativeTurnId, entries))
                .pipe(
                  Effect.mapError(() =>
                    makeProtocolFailure("Could not save the provider transcript."),
                  ),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (threadState?.nativeThreadId === thread.nativeThreadId) {
                        threadState = {
                          ...threadState,
                          entries: [...threadState.entries, ...entries],
                        };
                      }
                    }),
                  ),
                );

            const work = Effect.gen(function* () {
              const turnCwd = yield* canonicalPath(
                turn.input.runtimePolicy.cwd ?? providerHost.paths.cwd,
              );
              const initialConfig = yield* mcpSessions.read(turn.input.threadId);
              const refreshEnvironment = buildEnvironment(
                turn.input.runtimePolicy,
                turn.input.threadId,
                redact,
                initialConfig,
              );
              const refreshed = yield* Effect.raceFirst(
                mcp
                  .refresh({
                    threadId: turn.input.threadId,
                    cwd: turnCwd,
                    environment: refreshEnvironment,
                    providerThreadId: turn.input.providerThread.id,
                  })
                  .pipe(Effect.map((status) => ({ _tag: "done" as const, status }))),
                Deferred.await(turn.interrupt).pipe(Effect.as({ _tag: "interrupted" as const })),
              );
              const mcpStatus: McpToolStatus =
                refreshed._tag === "interrupted"
                  ? { kcode: false, browser: false, device: false, failedServers: [] }
                  : refreshed.status;
              const prepared = yield* turnText(
                turn,
                turnInput,
                turn.readablePaths,
                turnCwd,
                mcpStatus,
              );
              const beforeStep = () =>
                mcp.needsRefresh.pipe(
                  Effect.flatMap((needs) =>
                    needs
                      ? mcp
                          .refresh({
                            threadId: turn.input.threadId,
                            cwd: prepared.cwd,
                            environment: prepared.toolContext.environment,
                            providerThreadId: turn.input.providerThread.id,
                          })
                          .pipe(Effect.asVoid)
                      : Effect.void,
                  ),
                );
              const contextWindow = (servedModel: string | undefined) =>
                resolvedContextWindow(
                  servedModel ?? turn.providerTurn.model ?? turnInput.modelSelection.model,
                );
              const common = {
                model: turnInput.modelSelection.model,
                system: prepared.system,
                entries: thread.entries,
                policy: prepared.policy,
                toolContext: prepared.toolContext,
                toolRuntime: mcp.runtime,
                client,
                redact,
                maxSteps: Math.max(1, options.maxSteps),
                maxOutputTokens: options.maxOutputTokens,
                sessionGrants,
                steering: turn.steering,
                interrupt: turn.interrupt,
                resolveImages: imageStore.resolve,
                contextWindow,
                persist: persistEntries,
                onEvent: (event: LoopEvent) => handleLoopEvent(turn, event),
                requestApproval: (request: LoopApprovalRequest) => requestApproval(turn, request),
                logNative: requestLog,
                beforeStep,
              };
              const outcome = turn.compact
                ? yield* runCompaction(common)
                : yield* runTurn({
                    ...common,
                    userText: prepared.userText,
                    ...(prepared.userImages.length === 0
                      ? {}
                      : { userImages: prepared.userImages }),
                    ...(prepared.effort === undefined ? {} : { effort: prepared.effort }),
                  });
              if (threadState?.nativeThreadId === thread.nativeThreadId) {
                threadState = { ...threadState, entries: outcome.entries };
              }
              yield* finishTurn(turn, outcome);
            }).pipe(
              Effect.catchDefect(() =>
                Effect.gen(function* () {
                  if (!turn.finished) {
                    yield* finishTurn(turn, {
                      status: "failed",
                      error: makeProtocolFailure("The provider turn failed unexpectedly."),
                    });
                  }
                }),
              ),
              Effect.ensuring(
                Effect.gen(function* () {
                  if (active === turn) active = undefined;
                  yield* Deferred.succeed(turn.done, undefined).pipe(Effect.asVoid);
                }),
              ),
            );

            yield* work.pipe(Effect.forkIn(turnScope, { startImmediately: true }));
          }).pipe(
            Effect.onError(() =>
              Effect.gen(function* () {
                if (active === turn) active = undefined;
                yield* Deferred.succeed(turn.done, undefined).pipe(Effect.asVoid);
              }),
            ),
          ),
        );
      });

      const mintThreadState = Effect.fnUntraced(function* (
        args: ProviderAdapter.ProviderAdapterEnsureThreadInput,
        existing: OrchestrationV2ProviderThread | undefined,
      ): Effect.fn.Return<ThreadState, string> {
        const nativeThreadId = yield* randomUuidV4;
        const key = transcriptKey(nativeThreadId, args.threadId);
        yield* providerHost.transcripts
          .create(key)
          .pipe(Effect.mapError(() => "Could not create the provider transcript."));
        const time = yield* DateTime.now;
        const providerThread: OrchestrationV2ProviderThread =
          existing === undefined
            ? {
                id: idAllocator.derive.providerThread({
                  driver,
                  providerInstanceId: options.instanceId,
                  nativeThreadId,
                }),
                driver,
                providerInstanceId: options.instanceId,
                providerSessionId: args.providerSessionId ?? input.providerSessionId,
                appThreadId: args.threadId,
                ownerNodeId: null,
                nativeThreadRef: providerRef(nativeThreadId),
                nativeConversationHeadRef: null,
                status: "idle",
                firstRunOrdinal: null,
                lastRunOrdinal: null,
                handoffIds: [],
                forkedFrom: null,
                createdAt: time,
                updatedAt: time,
              }
            : {
                ...existing,
                providerSessionId: args.providerSessionId ?? input.providerSessionId,
                nativeThreadRef: providerRef(nativeThreadId),
                nativeConversationHeadRef: null,
                status: "idle",
                updatedAt: time,
              };
        const state: ThreadState = {
          providerThread,
          threadId: args.threadId,
          nativeThreadId,
          key,
          entries: [],
        };
        threadState = state;
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread,
        });
        return state;
      });

      const ensureThreadImpl = Effect.fn("DirectApiAdapter.ensureThread")(function* (
        args: ProviderAdapter.ProviderAdapterEnsureThreadInput,
      ) {
        if (closed) return yield* Effect.fail("Provider session is closed.");
        const existing = args.existingProviderThread;
        const forceNewNativeThread = args.forceNewNativeThread === true;
        const turnActive = active !== undefined || startReserved;
        if (existing !== undefined) {
          const identity = providerThreadIdentityError(existing);
          if (identity !== undefined) return yield* Effect.fail(identity);
          if (existing.appThreadId !== null && existing.appThreadId !== args.threadId) {
            return yield* Effect.fail("Provider thread belongs to another app thread.");
          }
          const existingNativeId = existing.nativeThreadRef?.nativeId;
          const hasNativeId = typeof existingNativeId === "string" && existingNativeId.length > 0;
          if (threadState !== undefined) {
            const attached = threadState;
            if (attached.threadId !== args.threadId) {
              return yield* Effect.fail("This provider session already hosts another thread.");
            }
            const match = matchAttachedProviderThread(existing, args.threadId);
            if (match.kind === "error") return yield* Effect.fail(match.detail);
            if (match.kind === "matched") {
              if (forceNewNativeThread) {
                if (turnActive) {
                  return yield* Effect.fail(
                    "Cannot replace the provider thread while a turn is active.",
                  );
                }
                const created = yield* mintThreadState(args, existing);
                return created.providerThread;
              }
              if (attached.providerThread !== existing) {
                threadState = { ...attached, providerThread: existing };
              }
              return existing;
            }
            if (existing.id !== attached.providerThread.id) {
              return yield* Effect.fail("This provider session already hosts another thread.");
            }
            if (match.kind === "no-native" && !forceNewNativeThread) {
              return attached.providerThread;
            }
            if (forceNewNativeThread) {
              if (turnActive) {
                return yield* Effect.fail(
                  "Cannot replace the provider thread while a turn is active.",
                );
              }
              const created = yield* mintThreadState(args, existing);
              return created.providerThread;
            }
            if (turnActive) {
              return yield* Effect.fail(
                "Cannot replace the provider thread while a turn is active.",
              );
            }
            const loaded = yield* loadThread(existing, args.threadId);
            threadState = loaded;
            yield* emit({
              type: "provider_thread.updated",
              driver,
              providerThread: loaded.providerThread,
            });
            return loaded.providerThread;
          }
          if (forceNewNativeThread) {
            if (turnActive) {
              return yield* Effect.fail(
                "Cannot replace the provider thread while a turn is active.",
              );
            }
            const created = yield* mintThreadState(args, existing);
            return created.providerThread;
          }
          if (!hasNativeId) {
            if (turnActive) {
              return yield* Effect.fail(
                "Cannot replace the provider thread while a turn is active.",
              );
            }
            const created = yield* mintThreadState(args, existing);
            return created.providerThread;
          }
          if (turnActive) {
            return yield* Effect.fail("Cannot replace the provider thread while a turn is active.");
          }
          const loaded = yield* loadThread(existing, args.threadId);
          threadState = loaded;
          yield* emit({
            type: "provider_thread.updated",
            driver,
            providerThread: loaded.providerThread,
          });
          return loaded.providerThread;
        }
        if (threadState !== undefined) {
          if (threadState.threadId !== args.threadId) {
            return yield* Effect.fail("This provider session already hosts another thread.");
          }
          if (!forceNewNativeThread) return threadState.providerThread;
          if (turnActive) {
            return yield* Effect.fail("Cannot replace the provider thread while a turn is active.");
          }
          const created = yield* mintThreadState(args, threadState.providerThread);
          return created.providerThread;
        }
        if (turnActive) {
          return yield* Effect.fail("Cannot replace the provider thread while a turn is active.");
        }
        const created = yield* mintThreadState(args, undefined);
        return created.providerThread;
      });

      const attachThread = Effect.fnUntraced(function* (
        providerThread: OrchestrationV2ProviderThread,
        threadId: ThreadId,
      ): Effect.fn.Return<OrchestrationV2ProviderThread, string> {
        if (threadState !== undefined) {
          const mismatch = adoptAttachedProviderThread(providerThread, threadId);
          if (mismatch !== undefined) return yield* Effect.fail(mismatch);
          return threadState.providerThread;
        }
        const identity = providerThreadIdentityError(providerThread);
        if (identity !== undefined) return yield* Effect.fail(identity);
        if (providerThread.appThreadId !== null && providerThread.appThreadId !== threadId) {
          return yield* Effect.fail("Provider thread belongs to another app thread.");
        }
        if (active !== undefined || startReserved) {
          return yield* Effect.fail("Cannot replace the provider thread while a turn is active.");
        }
        const loaded = yield* loadThread(providerThread, threadId);
        threadState = loaded;
        yield* emit({
          type: "provider_thread.updated",
          driver,
          providerThread: loaded.providerThread,
        });
        return loaded.providerThread;
      });

      const resumeThreadImpl = Effect.fn("DirectApiAdapter.resumeThread")(function* (
        args: Parameters<ProviderAdapter.ProviderAdapterSessionRuntime["resumeThread"]>[0],
      ) {
        const threadId = args.threadId ?? args.providerThread.appThreadId ?? input.threadId;
        return yield* attachThread(args.providerThread, threadId);
      });

      const runtime: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId: options.instanceId,
        driver,
        providerSessionId: input.providerSessionId,
        providerSession: session,
        canResumeAfterRestart: true,
        backgroundTasksEndWithProcess: true,
        events: Stream.fromQueue(events),
        hasPendingBackgroundWork: Effect.succeed(false),
        getModelContextWindow: (modelSelection) => options.contextWindow(modelSelection.model),
        ensureThread: (args) =>
          ensureThreadImpl(args).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterEnsureThreadError({
                  driver,
                  threadId: args.threadId,
                  cause,
                }),
            ),
          ),
        resumeThread: (args) =>
          resumeThreadImpl(args).pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterResumeThreadError({
                  driver,
                  providerSessionId: input.providerSessionId,
                  providerThreadId: args.providerThread.id,
                  cause,
                }),
            ),
          ),
        startTurn: (args) =>
          start(args, "turn").pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        compactThread: (args) =>
          start(args, "compact").pipe(
            Effect.mapError(
              (cause) =>
                new ProviderAdapter.ProviderAdapterTurnStartError({
                  driver,
                  threadId: args.threadId,
                  providerThreadId: args.providerThread.id,
                  runId: args.runId,
                  cause,
                }),
            ),
          ),
        steerTurn: Effect.fn("DirectApiAdapter.steerTurn")(
          function* (args: ProviderAdapter.ProviderAdapterSteerInput) {
            const turn = active;
            if (threadState === undefined) {
              return yield* protocolError("No provider thread is attached to this session.");
            }
            const mismatch = adoptAttachedProviderThread(args.providerThread, args.threadId);
            if (mismatch !== undefined) return yield* protocolError(mismatch);
            if (
              turn === undefined ||
              turn.compact ||
              turn.providerTurn.id !== args.providerTurnId
            ) {
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: args.providerThread.id,
                providerTurnId: args.providerTurnId,
              });
            }
            const user = yield* buildUserText(args.message, turn.readablePaths, imageStore, redact);
            const steer = {
              id: args.message.messageId,
              text: user.text,
              ...(user.images.length === 0 ? {} : { images: user.images }),
            };
            const accepted = yield* Effect.sync(() => {
              if (!turn.steering.accept(steer)) return false;
              Queue.offerUnsafe(events, {
                type: "steer.updated",
                driver,
                threadId: args.threadId,
                runId: args.runId,
                messageId: args.message.messageId,
                status: "pending",
              });
              return true;
            });
            if (!accepted) {
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId: args.providerThread.id,
                providerTurnId: args.providerTurnId,
              });
            }
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterSteerDeclinedError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterSteerRunError({
                      driver,
                      providerThreadId: args.providerThread.id,
                      providerTurnId: args.providerTurnId,
                      cause,
                    }),
              ),
            ),
        ),
        interruptTurn: Effect.fn("DirectApiAdapter.interruptTurn")(
          function* (args: ProviderAdapter.ProviderAdapterInterruptInput) {
            const turn = active;
            if (
              turn === undefined ||
              turn.providerTurn.id !== args.providerTurnId ||
              turn.input.providerThread.id !== args.providerThread.id
            ) {
              return yield* protocolError("This provider turn is no longer active.");
            }
            yield* Deferred.succeed(turn.interrupt, undefined).pipe(Effect.asVoid);
            yield* Deferred.await(turn.done);
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterInterruptError({
                    driver,
                    providerThreadId: args.providerThread.id,
                    providerTurnId: args.providerTurnId,
                    cause,
                  }),
              ),
            ),
        ),
        respondToRuntimeRequest: Effect.fn("DirectApiAdapter.respondToRuntimeRequest")(
          function* (response: ProviderAdapter.ProviderAdapterRuntimeRequestResponseInput) {
            const pending = pendingApprovals.get(response.requestId);
            if (pending === undefined) {
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver,
                requestId: response.requestId,
                cause: "This approval request is no longer pending.",
              });
            }
            const decision = response.decision;
            if (
              !isApprovalDecision(decision) ||
              (pending.item.type === "approval_request" &&
                pending.item.options !== undefined &&
                !pending.item.options.some((option) => option.decision === decision))
            ) {
              return yield* new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                driver,
                requestId: response.requestId,
                cause: "This decision is not offered for this request.",
              });
            }
            const feedback =
              response.feedback === undefined || response.feedback.length === 0
                ? undefined
                : redact(response.feedback);
            pendingApprovals.delete(response.requestId);
            const now = yield* DateTime.now;
            const request: OrchestrationV2RuntimeRequest = {
              ...pending.request,
              status: "resolved",
              resolvedAt: now,
              decision,
              ...(feedback === undefined ? {} : { feedback }),
            };
            const settledStatus = decision === "cancel" ? "cancelled" : "completed";
            const node: OrchestrationV2ExecutionNode = {
              ...pending.node,
              status: settledStatus,
              completedAt: now,
            };
            const item: OrchestrationV2TurnItem = {
              ...pending.item,
              status: settledStatus,
              completedAt: now,
              updatedAt: now,
            } as OrchestrationV2TurnItem;
            yield* emit({
              type: "runtime_request.updated",
              driver,
              threadId: pending.turn.input.threadId,
              runtimeRequest: request,
            });
            yield* emit({ type: "node.updated", driver, node });
            yield* emit({ type: "turn_item.updated", driver, turnItem: item });
            if (active === pending.turn && !closed) yield* updateSession("running");
            yield* Deferred.succeed(pending.deferred, {
              decision,
              ...(feedback === undefined ? {} : { feedback }),
            });
          },
          (effect, response) =>
            effect.pipe(
              Effect.mapError((cause) =>
                cause._tag === "ProviderAdapterRuntimeRequestResponseError"
                  ? cause
                  : new ProviderAdapter.ProviderAdapterRuntimeRequestResponseError({
                      driver,
                      requestId: response.requestId,
                      cause,
                    }),
              ),
            ),
        ),
        readThreadSnapshot: Effect.fn("DirectApiAdapter.readThreadSnapshot")(
          function* (args) {
            const threadId = args.providerThread.appThreadId ?? input.threadId;
            if (threadState === undefined) {
              yield* attachThread(args.providerThread, threadId);
            } else {
              const mismatch = adoptAttachedProviderThread(args.providerThread, threadId);
              if (mismatch !== undefined) return yield* protocolError(mismatch);
            }
            return yield* buildSnapshot(threadState!);
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterReadThreadSnapshotError({
                    driver,
                    providerThreadId: args.providerThread.id,
                    cause,
                  }),
              ),
            ),
        ),
        rollbackThread: Effect.fn("DirectApiAdapter.rollbackThread")(
          function* (args) {
            if (active !== undefined) {
              return yield* protocolError("Cannot roll back while a turn is active.");
            }
            const threadId = args.providerThread.appThreadId ?? input.threadId;
            if (threadState === undefined) {
              yield* attachThread(args.providerThread, threadId);
            } else {
              const mismatch = adoptAttachedProviderThread(args.providerThread, threadId);
              if (mismatch !== undefined) return yield* protocolError(mismatch);
            }
            const state = threadState!;
            if (args.target.type === "thread_start") {
              yield* providerHost.transcripts
                .truncateAfterTurn(state.key, null)
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("Could not roll back transcript.", cause),
                  ),
                );
              threadState = { ...state, entries: [] };
              yield* updateThread({
                status: "idle",
                nativeConversationHeadRef: null,
              });
            } else {
              const nativeTurnId = args.target.providerTurn.nativeTurnRef?.nativeId;
              if (nativeTurnId === undefined || nativeTurnId === null) {
                return yield* protocolError("Provider turn has no native turn id.");
              }
              yield* providerHost.transcripts
                .truncateAfterTurn(state.key, nativeTurnId)
                .pipe(
                  Effect.mapError((cause) =>
                    protocolError("Could not roll back transcript.", cause),
                  ),
                );
              const rows = yield* providerHost.transcripts
                .load(state.key)
                .pipe(
                  Effect.mapError((cause) => protocolError("Could not load transcript.", cause)),
                );
              if (rows === null) return yield* protocolError("Provider transcript is missing.");
              const decoded = Result.try(() => repairHistory(entriesFromTranscriptRows(rows)));
              if (Result.isFailure(decoded)) {
                return yield* protocolError(
                  "Provider transcript could not be read.",
                  decoded.failure,
                );
              }
              threadState = { ...state, entries: decoded.success };
              yield* updateThread({
                status: "idle",
                nativeConversationHeadRef:
                  args.target.providerTurn.nativeTurnRef ?? providerRef(nativeTurnId),
              });
            }
            return yield* buildSnapshot(threadState!);
          },
          (effect, args) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterRollbackThreadError({
                    driver,
                    providerThreadId: args.providerThread.id,
                    checkpointId: args.target.checkpointId,
                    cause,
                  }),
              ),
            ),
        ),
        forkThread: Effect.fn("DirectApiAdapter.forkThread")(
          function* (forkInput) {
            const source = forkInput.sourceProviderThread;
            const sourceNativeId = source.nativeThreadRef?.nativeId;
            if (typeof sourceNativeId !== "string" || sourceNativeId.length === 0) {
              return yield* protocolError("Fork source has no native thread id.");
            }
            const sourceThreadId = source.appThreadId;
            if (sourceThreadId === null) {
              return yield* protocolError("Fork source has no app thread id.");
            }
            const sourceKey = transcriptKey(sourceNativeId, sourceThreadId);
            const rows = yield* providerHost.transcripts
              .load(sourceKey)
              .pipe(Effect.mapError((cause) => protocolError("Could not load transcript.", cause)));
            if (rows === null) {
              return yield* protocolError("Provider transcript is missing.");
            }
            const sourceTurns = [...(forkInput.sourceProviderTurns ?? [])]
              .filter((turn) => turn.providerThreadId === source.id)
              .sort((left, right) => left.ordinal - right.ordinal);
            let targetIndex = -1;
            if (forkInput.providerTurnId !== undefined) {
              targetIndex = sourceTurns.findIndex((turn) => turn.id === forkInput.providerTurnId);
              if (targetIndex === -1) {
                return yield* protocolError("Fork target turn was not found.");
              }
            }
            let keptRows = rows;
            if (targetIndex !== -1) {
              let cutIndex = -1;
              const findLastRow = (nativeTurnId: string | null | undefined): number => {
                if (typeof nativeTurnId !== "string" || nativeTurnId.length === 0) return -1;
                for (let index = rows.length - 1; index >= 0; index -= 1) {
                  if (rows[index]!.nativeTurnId === nativeTurnId) return index;
                }
                return -1;
              };
              cutIndex = findLastRow(sourceTurns[targetIndex]!.nativeTurnRef?.nativeId);
              if (cutIndex === -1) {
                for (let index = targetIndex - 1; index >= 0; index -= 1) {
                  cutIndex = findLastRow(sourceTurns[index]!.nativeTurnRef?.nativeId);
                  if (cutIndex !== -1) break;
                }
              }
              keptRows = cutIndex === -1 ? [] : rows.slice(0, cutIndex + 1);
            }
            const nativeThreadId = yield* randomUuidV4;
            const targetKey = transcriptKey(nativeThreadId, forkInput.targetThreadId);
            yield* providerHost.transcripts
              .create(targetKey)
              .pipe(
                Effect.mapError((cause) => protocolError("Could not create transcript.", cause)),
              );
            if (keptRows.length > 0) {
              yield* providerHost.transcripts
                .append(targetKey, keptRows)
                .pipe(
                  Effect.mapError((cause) => protocolError("Could not save transcript.", cause)),
                );
            }
            const time = yield* DateTime.now;
            const providerThread: OrchestrationV2ProviderThread = {
              id: idAllocator.derive.providerThread({
                driver,
                providerInstanceId: options.instanceId,
                nativeThreadId,
              }),
              driver,
              providerInstanceId: options.instanceId,
              providerSessionId: input.providerSessionId,
              appThreadId: forkInput.targetThreadId,
              ownerNodeId: forkInput.ownerNodeId ?? null,
              nativeThreadRef: providerRef(nativeThreadId),
              nativeConversationHeadRef: null,
              status: "idle",
              firstRunOrdinal: null,
              lastRunOrdinal: null,
              handoffIds: [],
              forkedFrom: {
                providerThreadId: source.id,
                ...(forkInput.providerTurnId === undefined
                  ? {}
                  : { providerTurnId: forkInput.providerTurnId }),
              },
              createdAt: time,
              updatedAt: time,
            };
            if (threadState === undefined) {
              const decoded = Result.try(() => repairHistory(entriesFromTranscriptRows(keptRows)));
              if (Result.isFailure(decoded)) {
                return yield* protocolError(
                  "Provider transcript could not be read.",
                  decoded.failure,
                );
              }
              threadState = {
                providerThread,
                threadId: forkInput.targetThreadId,
                nativeThreadId,
                key: targetKey,
                entries: decoded.success,
              };
            }
            return providerThread;
          },
          (effect, forkInput) =>
            effect.pipe(
              Effect.mapError(
                (cause) =>
                  new ProviderAdapter.ProviderAdapterForkThreadError({
                    driver,
                    providerThreadId: forkInput.sourceProviderThread.id,
                    cause,
                  }),
              ),
            ),
        ),
      };

      yield* Scope.addFinalizer(
        scope,
        Effect.gen(function* () {
          closed = true;
          const turn = active;
          if (turn !== undefined) {
            yield* Deferred.succeed(turn.interrupt, undefined).pipe(Effect.asVoid);
            yield* Deferred.await(turn.done).pipe(Effect.ignore);
          }
          yield* Queue.shutdown(events);
        }),
      );

      return runtime;
    }),
  });
});
