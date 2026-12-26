import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";

import {
  buildSummaryText,
  compactionThreshold,
  estimateEntriesTokens,
  estimateViewTokens,
  summarize,
} from "./compaction.ts";
import { replyCut } from "./cut.ts";
import { INTERRUPTED_TOOL_OUTPUT, modelView, repairHistory } from "./history.ts";
import { entriesWithNotice, makeTurnPacing } from "./pacing.ts";
import {
  DirectApiError,
  type DirectApiClient,
  type ImageData,
  type ImageRef,
  type ModelRequest,
  type PreparedToolCall,
  type ReasoningBlock,
  type ReasoningLimit,
  type Redact,
  type ReplyCut,
  type StopReason,
  type TokenUsage,
  type ToolCall,
  type ToolContext,
  type ToolDecision,
  type ToolDefinition,
  type ToolDisplay,
  type ToolPolicyInput,
  type ToolResult,
  type ToolRuntime,
  type TranscriptEntry,
  type WireEvent,
  type WireRetry,
} from "./types.ts";

export type LoopToolStatus = "completed" | "failed" | "denied" | "interrupted" | "cancelled";

export interface LoopToolInfo {
  readonly key: string;
  readonly step: number;
  readonly index: number;
  readonly call: ToolCall;
  readonly display: ToolDisplay;
  readonly decision: ToolDecision;
  readonly parallelSafe: boolean;
}

export interface LoopApprovalRequest {
  readonly tool: LoopToolInfo;
  readonly kind: "command" | "file-change" | "mcp-elicitation" | "permission";
  readonly prompt: string;
  readonly appName?: string;
}

export type LoopApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export interface LoopApprovalResult {
  readonly decision: LoopApprovalDecision;
  readonly feedback?: string;
}

export interface LoopSteer {
  readonly id: string;
  readonly text: string;
  readonly images?: ReadonlyArray<ImageRef>;
}

export interface TurnSteering {
  readonly accept: (steer: LoopSteer) => boolean;
  readonly take: (closeIfEmpty: boolean) => ReadonlyArray<LoopSteer>;
  readonly close: () => ReadonlyArray<LoopSteer>;
}

export const makeTurnSteering = (): TurnSteering => {
  let queue: Array<LoopSteer> = [];
  let open = true;
  return {
    accept: (steer) => {
      if (!open) return false;
      queue.push(steer);
      return true;
    },
    take: (closeIfEmpty) => {
      const items = queue;
      queue = [];
      if (closeIfEmpty && items.length === 0) open = false;
      return items;
    },
    close: () => {
      open = false;
      const items = queue;
      queue = [];
      return items;
    },
  };
};

export type LoopStepStatus = "completed" | "failed" | "interrupted";

export type LoopCompactionTrigger = "auto" | "overflow" | "manual";

export type LoopEvent =
  | { readonly type: "step_started"; readonly step: number }
  | { readonly type: "model"; readonly model: string }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
  | {
      readonly type: "compaction_started";
      readonly id: string;
      readonly trigger: LoopCompactionTrigger;
      readonly beforeTokens: number;
    }
  | {
      readonly type: "compaction_finished";
      readonly id: string;
      readonly status: "completed" | "failed" | "interrupted";
      readonly summary?: string;
      readonly beforeTokens: number;
      readonly afterTokens?: number;
      readonly usage?: TokenUsage;
    }
  | {
      readonly type: "step_completed";
      readonly step: number;
      readonly text: string;
      readonly reasoning: ReadonlyArray<ReasoningBlock>;
      readonly stopReason: StopReason;
      readonly usage: TokenUsage | undefined;
      readonly model: string | undefined;
      readonly status: LoopStepStatus;
    }
  | { readonly type: "retry"; readonly step: number; readonly retry: WireRetry }
  | {
      readonly type: "tool_started";
      readonly step: number;
      readonly index: number;
      readonly tool: LoopToolInfo;
      readonly awaitingApproval: boolean;
    }
  | { readonly type: "tool_running"; readonly tool: LoopToolInfo }
  | { readonly type: "tool_output"; readonly tool: LoopToolInfo; readonly chunk: string }
  | {
      readonly type: "tool_finished";
      readonly tool: LoopToolInfo;
      readonly result: ToolResult;
      readonly status: LoopToolStatus;
    }
  | { readonly type: "steer_consumed"; readonly id: string }
  | { readonly type: "steer_cancelled"; readonly id: string };

export interface RunTurnInput {
  readonly model: string;
  readonly system: string;
  readonly entries: ReadonlyArray<TranscriptEntry>;
  readonly userText: string;
  readonly userImages?: ReadonlyArray<ImageRef>;
  readonly effort?: string;
  readonly policy: ToolPolicyInput;
  readonly toolContext: ToolContext;
  readonly toolRuntime: ToolRuntime;
  readonly client: DirectApiClient;
  readonly redact: Redact;
  readonly maxSteps: number;
  readonly maxOutputTokens: number | undefined;
  readonly sessionGrants: Set<string>;
  readonly steering: TurnSteering;
  readonly interrupt: Deferred.Deferred<void>;
  readonly resolveImages: (
    entries: ReadonlyArray<TranscriptEntry>,
  ) => Effect.Effect<ReadonlyMap<string, ImageData>>;
  readonly contextWindow: (servedModel: string | undefined) => number;
  readonly persist: (
    entries: ReadonlyArray<TranscriptEntry>,
  ) => Effect.Effect<void, DirectApiError>;
  readonly onEvent: (event: LoopEvent) => Effect.Effect<void>;
  readonly requestApproval: (request: LoopApprovalRequest) => Effect.Effect<LoopApprovalResult>;
  readonly logNative?: (method: string, payload: unknown) => Effect.Effect<void>;
  readonly beforeStep?: () => Effect.Effect<void>;
}

export interface TurnOutcome {
  readonly status: "completed" | "interrupted" | "failed";
  readonly entries: ReadonlyArray<TranscriptEntry>;
  readonly error?: DirectApiError;
}

const USER_DECLINED_OUTPUT =
  "The user declined this action. Do not retry it; continue without it or ask how to proceed.";

const failure = (kind: DirectApiError["kind"], detail: string): DirectApiError =>
  new DirectApiError({
    kind,
    detail,
    status: null,
    retryable: false,
    retryAfterMs: null,
  });

const stepLimitFailure = (maxSteps: number) =>
  failure(
    "protocol",
    `This turn reached its limit of ${maxSteps} steps. Send a message to continue.`,
  );

const stuckFailure = () =>
  failure(
    "protocol",
    "KCode stopped the turn because the same call kept giving the same result. Send a message to continue.",
  );

const sessionGrantStorageKey = (
  decision: Extract<ToolDecision, { readonly type: "ask" }>,
  key: string,
): string => `${decision.kind}\u0000${key}`;

const formatTokenCount = (value: number): string =>
  String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

const retriedWithoutSuccess = (count: number): string =>
  `KCode continued it ${count === 1 ? "once" : `${count} times`} without success.`;

const outputLimitFailure = (input: {
  readonly cap: number | undefined;
  readonly usage: TokenUsage | undefined;
  readonly cut: ReplyCut;
  readonly hasText: boolean;
  readonly retries: number;
}): DirectApiError => {
  const { cap, usage, cut, hasText, retries } = input;
  const sentences: Array<string> = [];
  if (cap !== undefined) {
    const capSentence = `The reply reached the output limit of ${formatTokenCount(cap)} tokens.`;
    sentences.push(
      usage !== undefined && usage.outputTokens !== cap
        ? `${capSentence} It used ${formatTokenCount(usage.outputTokens)}.`
        : capSentence,
    );
  } else if (usage !== undefined) {
    sentences.push(
      `The reply reached the endpoint's output limit after ${formatTokenCount(usage.outputTokens)} tokens.`,
    );
  } else {
    sentences.push("The reply reached the endpoint's output limit.");
  }
  if (cut.droppedTools.length === 1) {
    sentences.push(`The call to ${cut.droppedTools[0]} was cut off and did not run.`);
  } else if (cut.droppedTools.length > 1) {
    sentences.push(`The calls to ${cut.droppedTools.join(", ")} were cut off and did not run.`);
  } else if (cut.reasoningHeavy && !hasText) {
    sentences.push("The model used the whole reply for reasoning.");
  }
  if (retries > 0) sentences.push(retriedWithoutSuccess(retries));
  sentences.push(
    cut.reasoningHeavy
      ? 'Send "Continue" to go on with less reasoning, or lower Reasoning for this model.'
      : 'Send "Continue" to go on in smaller steps, or raise Max output tokens in this provider\'s settings.',
  );
  return failure("protocol", sentences.join(" "));
};

const emptyReplyFailure = (retries: number): DirectApiError =>
  failure(
    "protocol",
    retries > 0
      ? `The model returned an empty reply ${retries + 1} times in a row. Send "Continue" to try again.`
      : 'The model returned an empty reply. Send "Continue" to try again.',
  );

const contentFilterFailure = () =>
  failure("content_filter", "The model stopped this reply because of a content filter.");

const MAX_RECOVERIES_IN_A_ROW = 3;
const MAX_RECOVERIES_PER_TURN = 8;

const cutRetryError = (cut: ReplyCut): DirectApiError => {
  const base =
    cut.stoppedEarly === true
      ? "KCode stopped your previous reply because it was reasoning for too long"
      : cut.reason === "output_limit"
        ? "The reply reached the output limit"
        : "The model returned an empty reply";
  const dropped =
    cut.droppedTools.length === 0
      ? ""
      : cut.droppedTools.length === 1
        ? `: the call to ${cut.droppedTools[0]} did not run`
        : `: the calls to ${cut.droppedTools.join(", ")} did not run`;
  return new DirectApiError({
    kind: "protocol",
    detail: `${base}${dropped}`,
    status: null,
    retryable: true,
    retryAfterMs: null,
  });
};

const nextReasoningLimit = (
  current: ReasoningLimit | undefined,
  effort: string | undefined,
): ReasoningLimit | undefined => {
  if (effort === "none") return current;
  if (effort === "low") return "off";
  if (current === undefined) return "low";
  return "off";
};

const lastAssistantEntry = (
  entries: ReadonlyArray<TranscriptEntry>,
): Extract<TranscriptEntry, { readonly role: "assistant" }> | undefined => {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.role === "assistant") return entry;
  }
  return undefined;
};

const redactReasoningBlocks = (
  blocks: ReadonlyArray<ReasoningBlock>,
  redact: Redact,
): ReadonlyArray<ReasoningBlock> => {
  const result: Array<ReasoningBlock> = [];
  for (const block of blocks) {
    if (block.type === "thinking") {
      if (block.signature !== undefined && redact(block.signature) !== block.signature) continue;
      result.push({
        type: "thinking",
        text: redact(block.text),
        ...(block.signature === undefined ? {} : { signature: block.signature }),
      });
    } else if (block.type === "redacted") {
      if (redact(block.data) !== block.data) continue;
      result.push({ type: "redacted", data: block.data });
    } else {
      if (redact(block.data) !== block.data) continue;
      result.push({
        type: "encrypted",
        id: block.id,
        data: block.data,
        text: redact(block.text),
      });
    }
  }
  return result;
};

const partialReasoningBlocks = (text: string): ReadonlyArray<ReasoningBlock> =>
  text.length > 0 ? [{ type: "thinking", text }] : [];

const thinkingTextOf = (blocks: ReadonlyArray<ReasoningBlock> | undefined): string =>
  (blocks ?? [])
    .map((block) => {
      if (block.type === "thinking" || block.type === "encrypted") return block.text;
      return "";
    })
    .join("");

const redactImageRef = (ref: ImageRef, redact: Redact): ImageRef => ({
  key: ref.key,
  name: redact(ref.name),
  mimeType: ref.mimeType,
  sizeBytes: ref.sizeBytes,
});

const redactImages = (images: ReadonlyArray<ImageRef>, redact: Redact): ReadonlyArray<ImageRef> =>
  images.map((image) => redactImageRef(image, redact));

const redactToolResult = (result: ToolResult, redact: Redact): ToolResult => ({
  output: redact(result.output),
  isError: result.isError,
  ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
  ...(result.fileChange === undefined
    ? {}
    : {
        fileChange: {
          path: redact(result.fileChange.path),
          operation: result.fileChange.operation,
          additions: result.fileChange.additions,
          deletions: result.fileChange.deletions,
          diff: redact(result.fileChange.diff),
        },
      }),
  ...(result.matches === undefined
    ? {}
    : {
        matches: result.matches.map((match) => ({
          path: redact(match.path),
          ...(match.line === undefined ? {} : { line: match.line }),
          ...(match.preview === undefined ? {} : { preview: redact(match.preview) }),
        })),
      }),
  ...(result.planMarkdown === undefined ? {} : { planMarkdown: redact(result.planMarkdown) }),
  ...(result.images === undefined ? {} : { images: redactImages(result.images, redact) }),
  ...(result.webResults === undefined
    ? {}
    : {
        webResults: result.webResults.map((item) => ({
          ...(item.title === undefined ? {} : { title: redact(item.title) }),
          ...(item.url === undefined ? {} : { url: redact(item.url) }),
          ...(item.snippet === undefined ? {} : { snippet: redact(item.snippet) }),
        })),
      }),
});

const interruptedToolResult = (): ToolResult => ({
  isError: true,
  output: INTERRUPTED_TOOL_OUTPUT,
});

const sanitizeToolInfo = (
  step: number,
  index: number,
  prepared: PreparedToolCall,
  redact: Redact,
): LoopToolInfo => ({
  key: `${step}:${index}`,
  step,
  index,
  call: {
    id: prepared.call.id,
    name: redact(prepared.call.name),
    arguments: redact(prepared.call.arguments),
  },
  display: {
    kind: prepared.display.kind,
    subject: redact(prepared.display.subject),
    ...(prepared.display.mcp === undefined
      ? {}
      : {
          mcp: {
            serverName: redact(prepared.display.mcp.serverName),
            toolName: redact(prepared.display.mcp.toolName),
            ...(prepared.display.mcp.title === undefined
              ? {}
              : { title: redact(prepared.display.mcp.title) }),
          },
        }),
  },
  decision:
    prepared.decision.type === "deny"
      ? {
          type: "deny",
          reason: redact(prepared.decision.reason),
          ...(prepared.decision.invalidArguments === undefined
            ? {}
            : { invalidArguments: prepared.decision.invalidArguments }),
        }
      : prepared.decision.type === "ask"
        ? {
            type: "ask",
            kind: prepared.decision.kind,
            prompt: redact(prepared.decision.prompt),
            ...(prepared.decision.appName === undefined
              ? {}
              : { appName: redact(prepared.decision.appName) }),
          }
        : { type: "run" },
  parallelSafe: prepared.parallelSafe,
});

const collectUsedCallIds = (entries: ReadonlyArray<TranscriptEntry>): Set<string> => {
  const used = new Set<string>();
  for (const entry of entries) {
    if (entry.role !== "assistant") continue;
    for (const call of entry.toolCalls) used.add(call.id);
  }
  return used;
};

const freshCallId = Effect.gen(function* () {
  const bytes = yield* Effect.all(
    Array.from({ length: 12 }, () => Random.nextIntBetween(0, 256, { halfOpen: true })),
  );
  return `call_${bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
});

const freshCompactionId = Effect.gen(function* () {
  const bytes = yield* Effect.all(
    Array.from({ length: 8 }, () => Random.nextIntBetween(0, 256, { halfOpen: true })),
  );
  return `compaction_${bytes.map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
});

const normalizeToolCalls = Effect.fnUntraced(function* (
  calls: ReadonlyArray<ToolCall>,
  used: Set<string>,
  redact: Redact,
) {
  const normalized: Array<ToolCall> = [];
  for (const call of calls) {
    let id = call.id;
    if (id.length === 0 || used.has(id) || redact(call.id) !== call.id) {
      do {
        id = yield* freshCallId;
      } while (used.has(id));
    }
    used.add(id);
    normalized.push({ id, name: call.name, arguments: call.arguments });
  }
  return normalized;
});

type RaceResult<A, E> =
  | { readonly _tag: "done"; readonly value: A }
  | { readonly _tag: "error"; readonly error: E }
  | { readonly _tag: "interrupted" };

const raceInterrupt = Effect.fnUntraced(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  interrupt: Deferred.Deferred<void>,
): Effect.fn.Return<RaceResult<A, E>, never, R> {
  if (yield* Deferred.isDone(interrupt)) return { _tag: "interrupted" as const };
  return yield* Effect.raceFirst(
    effect.pipe(
      Effect.match({
        onFailure: (error: E): RaceResult<A, E> => ({ _tag: "error", error }),
        onSuccess: (value: A): RaceResult<A, E> => ({ _tag: "done", value }),
      }),
    ),
    Deferred.await(interrupt).pipe(Effect.as({ _tag: "interrupted" as const })),
  );
});

type DoneEvent = Extract<WireEvent, { readonly type: "done" }>;

type CompactionInput = Pick<
  RunTurnInput,
  "model" | "system" | "client" | "redact" | "interrupt" | "persist" | "onEvent"
>;

type CompactionResult =
  | { readonly _tag: "completed"; readonly usage: TokenUsage | undefined }
  | { readonly _tag: "failed"; readonly error: DirectApiError }
  | { readonly _tag: "interrupted" };

const performCompaction = Effect.fnUntraced(function* (params: {
  readonly input: CompactionInput;
  readonly history: Array<TranscriptEntry>;
  readonly viewEntries: ReadonlyArray<TranscriptEntry>;
  readonly tools: ReadonlyArray<ToolDefinition>;
  readonly contextWindow: number;
  readonly trigger: LoopCompactionTrigger;
  readonly beforeTokens: number;
}): Effect.fn.Return<CompactionResult, never> {
  const { input, history, viewEntries, tools, contextWindow, trigger, beforeTokens } = params;
  const id = yield* freshCompactionId;
  yield* input.onEvent({ type: "compaction_started", id, trigger, beforeTokens });
  const summarized = yield* raceInterrupt(
    summarize({
      client: input.client,
      model: input.model,
      entries: viewEntries,
      contextWindow,
      redact: input.redact,
    }),
    input.interrupt,
  );
  if (summarized._tag === "interrupted") {
    yield* input.onEvent({ type: "compaction_finished", id, status: "interrupted", beforeTokens });
    return { _tag: "interrupted" as const };
  }
  if (summarized._tag === "error") {
    yield* input.onEvent({ type: "compaction_finished", id, status: "failed", beforeTokens });
    return { _tag: "failed" as const, error: summarized.error };
  }
  const { text: modelSummary, usage } = summarized.value;
  const summaryText = buildSummaryText({
    modelSummary,
    entries: viewEntries,
    contextWindow,
    redact: input.redact,
  });
  const afterTokens = estimateViewTokens({
    system: input.system,
    tools,
    entries: [{ role: "summary", text: summaryText }],
  });
  const entry: TranscriptEntry = {
    role: "summary",
    text: summaryText,
    beforeTokens,
    afterTokens,
  };
  const persisted = yield* Effect.result(input.persist([entry]));
  if (Result.isFailure(persisted)) {
    yield* input.onEvent({
      type: "compaction_finished",
      id,
      status: "failed",
      beforeTokens,
      ...(usage === undefined ? {} : { usage }),
    });
    return { _tag: "failed" as const, error: persisted.failure };
  }
  history.push(entry);
  yield* input.onEvent({
    type: "compaction_finished",
    id,
    status: "completed",
    summary: modelSummary,
    beforeTokens,
    afterTokens,
    ...(usage === undefined ? {} : { usage }),
  });
  return { _tag: "completed" as const, usage };
});

export const runTurn = Effect.fn("DirectApiLoop.runTurn")(function* (
  input: RunTurnInput,
): Effect.fn.Return<TurnOutcome, never> {
  const history: Array<TranscriptEntry> = [...input.entries];
  let usedCallIds = collectUsedCallIds(history);
  const pacing = input.maxSteps > 1 ? makeTurnPacing({ maxSteps: input.maxSteps }) : undefined;

  const logNative = (method: string, payload: unknown): Effect.Effect<void> =>
    input.logNative === undefined ? Effect.void : input.logNative(method, payload);

  const cancelSteers = Effect.fnUntraced(function* () {
    const pending = input.steering.close();
    for (const steer of pending) {
      yield* input.onEvent({ type: "steer_cancelled", id: steer.id });
    }
  });

  const appendEntries = Effect.fnUntraced(function* (
    entries: ReadonlyArray<TranscriptEntry>,
  ): Effect.fn.Return<void, DirectApiError> {
    if (entries.length === 0) return;
    yield* input.persist(entries);
    history.push(...entries);
  });

  const appendInterruptedPartial = Effect.fnUntraced(function* (
    text: string,
    reasoning: ReadonlyArray<ReasoningBlock>,
    model: string | undefined,
  ) {
    if (text.length === 0 && reasoning.length === 0) return;
    yield* appendEntries([
      {
        role: "assistant",
        text,
        ...(reasoning.length > 0 ? { reasoning } : {}),
        toolCalls: [],
        model: model ?? input.model,
      },
    ]);
  });

  const appendSteers = Effect.fnUntraced(function* (steers: ReadonlyArray<LoopSteer>) {
    if (steers.length === 0) return;
    pacing?.reset();
    const steerEntries: Array<TranscriptEntry> = steers.map((steer) => ({
      role: "user",
      text: input.redact(steer.text),
      ...(steer.images === undefined || steer.images.length === 0
        ? {}
        : { images: redactImages(steer.images, input.redact) }),
    }));
    for (const steer of steers) {
      yield* input.onEvent({ type: "steer_consumed", id: steer.id });
    }
    yield* appendEntries(steerEntries);
  });

  const persistConnectionPartial = Effect.fnUntraced(function* (
    rawText: string,
    model: string | undefined,
    receivedEvent: boolean,
  ) {
    if (!receivedEvent) return;
    yield* appendEntries([
      {
        role: "assistant",
        text: input.redact(rawText),
        toolCalls: [],
        model: model ?? input.model,
        cut: { reason: "connection", droppedTools: [], reasoningHeavy: false },
      },
    ]);
  });

  const finishFailure = Effect.fnUntraced(function* (
    error: DirectApiError,
  ): Effect.fn.Return<TurnOutcome, never> {
    yield* cancelSteers();
    return { status: "failed" as const, error, entries: repairHistory(history) };
  });

  const finishInterrupted = Effect.fnUntraced(function* (): Effect.fn.Return<TurnOutcome, never> {
    yield* cancelSteers();
    return { status: "interrupted" as const, entries: repairHistory(history) };
  });

  const run = Effect.gen(function* () {
    const currentTurnStart = history.length;
    yield* appendEntries([
      {
        role: "user",
        text: input.redact(input.userText),
        ...(input.userImages === undefined || input.userImages.length === 0
          ? {}
          : { images: redactImages(input.userImages, input.redact) }),
      },
    ]);
    let step = 1;
    let servedModel: string | undefined;
    let reportedTokens: number | undefined;
    let reportedIndex = 0;
    let autoCompactionBlocked = false;
    let recoveriesInARow = 0;
    let recoveriesTotal = 0;
    const previousAssistant = lastAssistantEntry(input.entries);
    let reasoningLimit: ReasoningLimit | undefined =
      previousAssistant?.cut?.reason === "output_limit" && previousAssistant.cut.reasoningHeavy
        ? "low"
        : undefined;

    const estimate = (
      tools: ReadonlyArray<ToolDefinition>,
      entries: ReadonlyArray<TranscriptEntry>,
    ): number =>
      reportedTokens === undefined
        ? estimateViewTokens({ system: input.system, tools, entries })
        : reportedTokens + estimateEntriesTokens(history.slice(reportedIndex));

    turns: while (true) {
      if (yield* Deferred.isDone(input.interrupt)) {
        return yield* finishInterrupted();
      }
      if (step > input.maxSteps) {
        return yield* finishFailure(stepLimitFailure(input.maxSteps));
      }
      if (input.beforeStep !== undefined) {
        const before = yield* raceInterrupt(input.beforeStep(), input.interrupt);
        if (before._tag === "interrupted") return yield* finishInterrupted();
      }

      const tools = input.toolRuntime.definitions(input.policy);
      const contextWindow = input.contextWindow(servedModel);
      if (!autoCompactionBlocked) {
        const view = modelView(history);
        const beforeTokens = estimate(tools, view.entries);
        const viewHasSummary = view.entries.length > 0 && view.entries[0]!.role === "summary";
        const entriesAfterSummary = viewHasSummary ? view.entries.slice(1) : view.entries;
        if (
          beforeTokens >= compactionThreshold(contextWindow) &&
          estimateEntriesTokens(entriesAfterSummary) > (contextWindow * 10) / 100
        ) {
          const compacted = yield* performCompaction({
            input,
            history,
            viewEntries: view.entries,
            tools,
            contextWindow,
            trigger: "auto",
            beforeTokens,
          });
          if (compacted._tag === "interrupted") return yield* finishInterrupted();
          if (compacted._tag === "completed") {
            reportedTokens = undefined;
          } else {
            autoCompactionBlocked = true;
          }
        }
      }

      const closing = pacing?.closing(step);
      yield* input.onEvent({ type: "step_started", step });
      let retriedOverflow = false;
      let planProduced = false;

      attempts: while (true) {
        const view = modelView(history);
        const images = yield* input.resolveImages(view.entries);
        const canRecover =
          closing === undefined &&
          recoveriesInARow < MAX_RECOVERIES_IN_A_ROW &&
          recoveriesTotal < MAX_RECOVERIES_PER_TURN &&
          step < input.maxSteps;
        const requestReasoningLimit =
          closing === undefined ? reasoningLimit : (reasoningLimit ?? "low");
        const notice = pacing?.notice(step);
        const requestEntries =
          notice === undefined ? view.entries : entriesWithNotice(view.entries, notice);
        const request: ModelRequest = {
          model: input.model,
          system: input.system,
          entries: requestEntries,
          currentTurnStart: Math.max(0, currentTurnStart - view.start),
          tools,
          maxOutputTokens: input.maxOutputTokens,
          ...(input.effort === undefined ? {} : { effort: input.effort }),
          ...(requestReasoningLimit === undefined ? {} : { reasoningLimit: requestReasoningLimit }),
          ...(closing === undefined ? {} : { toolChoice: "none" as const }),
          images,
        };
        yield* logNative("direct_api.request", request);

        const guardEnabled =
          canRecover &&
          requestReasoningLimit !== "off" &&
          input.effort !== "none" &&
          input.effort !== "high" &&
          input.effort !== "xhigh" &&
          input.effort !== "max";
        const guardLimit = Math.max(
          12_000,
          Math.floor((input.maxOutputTokens ?? 32_000) * 0.5 * 3.3),
        );
        let rawText = "";
        let rawReasoning = "";
        let receivedEvent = false;
        let doneEvent: DoneEvent | undefined;
        let guardTripped = false;

        const consume = input.client
          .stream(request, (retry) =>
            Effect.gen(function* () {
              yield* logNative("direct_api.retry", retry);
              yield* input.onEvent({ type: "retry", step, retry });
            }),
          )
          .pipe(
            Stream.tap((event) =>
              Effect.gen(function* () {
                yield* logNative(`direct_api.event.${event.type}`, event);
                if (event.type !== "restart") receivedEvent = true;
                switch (event.type) {
                  case "model":
                    servedModel = input.redact(event.model);
                    yield* input.onEvent({ type: "model", model: servedModel });
                    break;
                  case "text":
                    rawText += event.delta;
                    yield* input.onEvent({ type: "text", text: rawText });
                    break;
                  case "reasoning":
                    rawReasoning += event.delta;
                    yield* input.onEvent({ type: "reasoning", text: rawReasoning });
                    if (guardEnabled && rawText.length === 0 && rawReasoning.length > guardLimit) {
                      guardTripped = true;
                    }
                    break;
                  case "restart": {
                    const resetText = rawText.length > 0;
                    const resetReasoning = rawReasoning.length > 0;
                    rawText = "";
                    rawReasoning = "";
                    doneEvent = undefined;
                    if (resetText) yield* input.onEvent({ type: "text", text: "" });
                    if (resetReasoning) yield* input.onEvent({ type: "reasoning", text: "" });
                    break;
                  }
                  case "done":
                    doneEvent = event;
                    break;
                }
              }),
            ),
            Stream.takeUntil(() => guardTripped),
            Stream.runDrain,
          );

        const raced = yield* raceInterrupt(consume, input.interrupt);

        if (raced._tag === "error") {
          const error = raced.error;
          const errorWindow = input.contextWindow(servedModel);
          const errorEstimate = estimate(tools, view.entries);
          const recoverable =
            !retriedOverflow &&
            (error.kind === "context_overflow" ||
              (error.kind === "invalid_request" && errorEstimate > (errorWindow * 60) / 100));
          if (recoverable) {
            retriedOverflow = true;
            const compacted = yield* performCompaction({
              input,
              history,
              viewEntries: view.entries,
              tools,
              contextWindow: errorWindow,
              trigger: "overflow",
              beforeTokens: errorEstimate,
            });
            if (compacted._tag === "completed") {
              reportedTokens = undefined;
              continue attempts;
            }
            const text = input.redact(rawText);
            const reasoningText = input.redact(rawReasoning);
            yield* input.onEvent({
              type: "step_completed",
              step,
              text,
              reasoning: partialReasoningBlocks(reasoningText),
              stopReason: "unknown",
              usage: undefined,
              model: servedModel,
              status: compacted._tag === "interrupted" ? "interrupted" : "failed",
            });
            if (compacted._tag === "interrupted") {
              yield* appendInterruptedPartial(
                text,
                partialReasoningBlocks(reasoningText),
                servedModel,
              );
              return yield* finishInterrupted();
            }
            yield* persistConnectionPartial(rawText, servedModel, receivedEvent);
            return yield* finishFailure(error);
          }
          const text = input.redact(rawText);
          const reasoningText = input.redact(rawReasoning);
          yield* input.onEvent({
            type: "step_completed",
            step,
            text,
            reasoning: partialReasoningBlocks(reasoningText),
            stopReason: "unknown",
            usage: undefined,
            model: servedModel,
            status: "failed",
          });
          yield* persistConnectionPartial(rawText, servedModel, receivedEvent);
          return yield* finishFailure(error);
        }

        if (raced._tag === "interrupted") {
          const text = input.redact(rawText.length > 0 ? rawText : (doneEvent?.text ?? ""));
          const reasoningRaw =
            rawReasoning.length > 0 ? rawReasoning : thinkingTextOf(doneEvent?.reasoning);
          const reasoning = partialReasoningBlocks(input.redact(reasoningRaw));
          yield* input.onEvent({
            type: "step_completed",
            step,
            text,
            reasoning,
            stopReason: "unknown",
            usage: undefined,
            model: servedModel,
            status: "interrupted",
          });
          yield* appendInterruptedPartial(text, reasoning, servedModel);
          return yield* finishInterrupted();
        }

        if (guardTripped) {
          doneEvent = {
            type: "done",
            stopReason: "length",
            text: "",
            reasoning: partialReasoningBlocks(rawReasoning),
            toolCalls: [],
            usage: undefined,
          };
        }

        if (doneEvent === undefined) {
          const text = input.redact(rawText);
          const reasoningText = input.redact(rawReasoning);
          yield* input.onEvent({
            type: "step_completed",
            step,
            text,
            reasoning: partialReasoningBlocks(reasoningText),
            stopReason: "unknown",
            usage: undefined,
            model: servedModel,
            status: "failed",
          });
          yield* persistConnectionPartial(rawText, servedModel, receivedEvent);
          return yield* finishFailure(
            failure("protocol", "The model stream ended before the reply finished."),
          );
        }

        const done = doneEvent;
        const finalText = input.redact(done.text);
        const finalReasoning = redactReasoningBlocks(done.reasoning, input.redact);
        const modelForEntry = servedModel ?? input.model;
        const dropCalls = done.stopReason === "length" || done.stopReason === "content_filter";
        const normalizedCalls =
          closing !== undefined || dropCalls
            ? []
            : yield* normalizeToolCalls(done.toolCalls, usedCallIds, input.redact);
        const emptyReply =
          closing === undefined &&
          normalizedCalls.length === 0 &&
          finalText.trim().length === 0 &&
          !dropCalls;
        const cut = guardTripped
          ? replyCut({
              reason: "output_limit",
              text: finalText,
              reasoning: finalReasoning,
              toolCalls: [],
              usage: undefined,
              redact: input.redact,
              stoppedEarly: true,
            })
          : done.stopReason === "length"
            ? replyCut({
                reason: "output_limit",
                text: finalText,
                reasoning: finalReasoning,
                toolCalls: done.toolCalls,
                usage: done.usage,
                redact: input.redact,
              })
            : emptyReply
              ? replyCut({
                  reason: "empty_reply",
                  text: finalText,
                  reasoning: finalReasoning,
                  toolCalls: done.toolCalls,
                  usage: done.usage,
                  redact: input.redact,
                })
              : undefined;

        if (cut !== undefined) {
          yield* appendEntries([
            {
              role: "assistant",
              text: cut.reason === "empty_reply" ? "" : finalText,
              toolCalls: [],
              model: modelForEntry,
              cut,
            },
          ]);
          if (done.usage !== undefined) {
            reportedTokens = done.usage.inputTokens;
            reportedIndex = history.length - 1;
          }
        }

        const interrupted = yield* Deferred.isDone(input.interrupt);
        const capExhausted =
          request.reasoningLimit === "off" &&
          cut?.reason === "output_limit" &&
          cut.reasoningHeavy &&
          finalText.trim().length === 0 &&
          cut.droppedTools.length === 0;
        const recoverable = cut !== undefined && canRecover && !interrupted && !capExhausted;

        const closingHasText = closing !== undefined && finalText.trim().length > 0;
        yield* input.onEvent({
          type: "step_completed",
          step,
          text: finalText,
          reasoning: finalReasoning,
          stopReason: done.stopReason,
          usage: done.usage,
          model: servedModel,
          status:
            done.stopReason === "content_filter"
              ? "failed"
              : cut !== undefined
                ? interrupted
                  ? "interrupted"
                  : recoverable
                    ? "completed"
                    : "failed"
                : closing !== undefined
                  ? closingHasText
                    ? "completed"
                    : "failed"
                  : dropCalls || emptyReply
                    ? "failed"
                    : "completed",
        });

        if (cut !== undefined) {
          if (cut.reason === "output_limit" && cut.reasoningHeavy) {
            reasoningLimit = nextReasoningLimit(reasoningLimit, input.effort);
          }
          if (interrupted || (yield* Deferred.isDone(input.interrupt))) {
            return yield* finishInterrupted();
          }
          if (!recoverable) {
            return yield* finishFailure(
              cut.reason === "output_limit"
                ? outputLimitFailure({
                    cap: done.outputCap ?? input.maxOutputTokens,
                    usage: done.usage,
                    cut,
                    hasText: finalText.trim().length > 0,
                    retries: recoveriesInARow,
                  })
                : emptyReplyFailure(recoveriesInARow),
            );
          }
          recoveriesInARow += 1;
          recoveriesTotal += 1;
          yield* input.onEvent({
            type: "retry",
            step,
            retry: {
              attempt: recoveriesInARow,
              maxAttempts: MAX_RECOVERIES_IN_A_ROW,
              delayMs: 0,
              error: cutRetryError(cut),
            },
          });
          yield* appendSteers(input.steering.take(false));
          step += 1;
          continue turns;
        }
        recoveriesInARow = 0;

        const persistAssistant =
          closing !== undefined
            ? finalText.trim().length > 0
            : finalText.length > 0 || finalReasoning.length > 0 || normalizedCalls.length > 0;

        if (persistAssistant) {
          yield* appendEntries([
            {
              role: "assistant",
              text: finalText,
              ...(finalReasoning.length > 0 ? { reasoning: finalReasoning } : {}),
              toolCalls: normalizedCalls.map((call) => ({
                id: call.id,
                name: input.redact(call.name),
                arguments: input.redact(call.arguments),
              })),
              model: modelForEntry,
            },
          ]);
          if (done.usage !== undefined) {
            reportedTokens = done.usage.inputTokens + done.usage.outputTokens;
            reportedIndex = history.length;
          }
        }

        if (done.stopReason === "content_filter")
          return yield* finishFailure(contentFilterFailure());

        if (closing !== undefined) {
          const steers = input.steering.take(true);
          if (closing === "stuck" && steers.length > 0) {
            yield* appendSteers(steers);
            step += 1;
            continue turns;
          }
          if (closing === "step_limit" && steers.length > 0) {
            for (const steer of steers) {
              yield* input.onEvent({ type: "steer_cancelled", id: steer.id });
            }
            return yield* finishFailure(stepLimitFailure(input.maxSteps));
          }
          if (finalText.trim().length === 0) {
            return yield* finishFailure(
              closing === "stuck" ? stuckFailure() : stepLimitFailure(input.maxSteps),
            );
          }
          return { status: "completed" as const, entries: repairHistory(history) };
        }

        if (normalizedCalls.length === 0) {
          const steers = input.steering.take(true);
          if (steers.length === 0) {
            return {
              status: "completed" as const,
              entries: repairHistory(history),
            };
          }
          if (step >= input.maxSteps) {
            for (const steer of steers) {
              yield* input.onEvent({ type: "steer_cancelled", id: steer.id });
            }
            return yield* finishFailure(stepLimitFailure(input.maxSteps));
          }
          yield* appendSteers(steers);
          step += 1;
          continue turns;
        }

        const preparedList: Array<PreparedToolCall> = yield* Effect.forEach(
          normalizedCalls,
          (call) => input.toolRuntime.prepare(call, input.policy, input.toolContext),
        );
        const infos = normalizedCalls.map((_, index) =>
          sanitizeToolInfo(step, index, preparedList[index]!, input.redact),
        );
        const results = new Array<ToolResult | undefined>(normalizedCalls.length).fill(undefined);
        const toolStatuses = new Array<LoopToolStatus | undefined>(normalizedCalls.length).fill(
          undefined,
        );
        const toolEntryFor = (index: number, result: ToolResult): TranscriptEntry => ({
          role: "tool",
          toolCallId: normalizedCalls[index]!.id,
          toolName: input.redact(normalizedCalls[index]!.name),
          output: result.output,
          isError: result.isError,
          ...(result.images === undefined ? {} : { images: result.images }),
        });

        let index = 0;
        while (index < normalizedCalls.length) {
          const canParallel = (candidate: number): boolean => {
            const prepared = preparedList[candidate]!;
            return prepared.parallelSafe && prepared.decision.type === "run";
          };

          if (canParallel(index)) {
            const group: Array<number> = [];
            while (index < normalizedCalls.length && canParallel(index)) {
              group.push(index);
              index += 1;
            }
            for (const groupIndex of group) {
              yield* input.onEvent({
                type: "tool_started",
                step,
                index: groupIndex,
                tool: infos[groupIndex]!,
                awaitingApproval: false,
              });
            }
            const runnable = new Array<PreparedToolCall | undefined>(normalizedCalls.length).fill(
              undefined,
            );
            for (const groupIndex of group) {
              const recheck = yield* input.toolRuntime.prepare(
                normalizedCalls[groupIndex]!,
                input.policy,
                input.toolContext,
              );
              if (recheck.decision.type === "run") {
                runnable[groupIndex] = recheck;
              } else {
                const deny = recheck.decision.type === "deny" ? recheck.decision : undefined;
                const reason = deny?.reason ?? "This tool now needs approval.";
                const invalid = deny?.invalidArguments === true;
                const result = redactToolResult(
                  {
                    isError: true,
                    output: invalid ? input.redact(reason) : `Denied: ${input.redact(reason)}`,
                  },
                  input.redact,
                );
                results[groupIndex] = result;
                toolStatuses[groupIndex] = invalid ? "failed" : "denied";
              }
            }
            const runnableIndices = group.filter(
              (groupIndex) => runnable[groupIndex] !== undefined,
            );
            let groupInterrupted = false;
            if (runnableIndices.length > 0) {
              const runAll = Effect.forEach(
                runnableIndices,
                (groupIndex) =>
                  Effect.gen(function* () {
                    const prepared = runnable[groupIndex]!;
                    const result = yield* prepared
                      .run((chunk) =>
                        input.onEvent({
                          type: "tool_output",
                          tool: infos[groupIndex]!,
                          chunk: input.redact(chunk),
                        }),
                      )
                      .pipe(
                        Effect.catchDefect(() =>
                          Effect.succeed({ isError: true, output: "The tool failed to run." }),
                        ),
                      );
                    results[groupIndex] = redactToolResult(result, input.redact);
                  }),
                { concurrency: 6, discard: true },
              );
              const racedGroup = yield* raceInterrupt(runAll, input.interrupt);
              groupInterrupted = racedGroup._tag === "interrupted";
            }
            for (const groupIndex of group) {
              const result = results[groupIndex];
              if (result !== undefined) {
                const status =
                  toolStatuses[groupIndex] ?? (result.isError ? "failed" : "completed");
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: infos[groupIndex]!,
                  result,
                  status,
                });
                yield* appendEntries([toolEntryFor(groupIndex, result)]);
                if (result.planMarkdown !== undefined) planProduced = true;
              } else if (groupInterrupted) {
                const synthetic = redactToolResult(interruptedToolResult(), input.redact);
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: infos[groupIndex]!,
                  result: synthetic,
                  status: "interrupted",
                });
                yield* appendEntries([toolEntryFor(groupIndex, synthetic)]);
              } else {
                const synthetic = redactToolResult(
                  { isError: true, output: "The tool failed to run." },
                  input.redact,
                );
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: infos[groupIndex]!,
                  result: synthetic,
                  status: "failed",
                });
                yield* appendEntries([toolEntryFor(groupIndex, synthetic)]);
              }
            }
            if (groupInterrupted) {
              const remaining: Array<TranscriptEntry> = [];
              const synthetic = redactToolResult(interruptedToolResult(), input.redact);
              for (let rest = index; rest < normalizedCalls.length; rest += 1) {
                remaining.push(toolEntryFor(rest, synthetic));
              }
              yield* appendEntries(remaining);
              return yield* finishInterrupted();
            }
            continue;
          }

          const toolIndex = index;
          index += 1;
          const prepared = preparedList[toolIndex]!;
          const info = infos[toolIndex]!;
          const decision = prepared.decision;

          if (decision.type === "deny") {
            yield* input.onEvent({
              type: "tool_started",
              step,
              index: toolIndex,
              tool: info,
              awaitingApproval: false,
            });
            const invalid = decision.invalidArguments === true;
            const result = redactToolResult(
              {
                isError: true,
                output: invalid
                  ? input.redact(decision.reason)
                  : `Denied: ${input.redact(decision.reason)}`,
              },
              input.redact,
            );
            const status: LoopToolStatus = invalid ? "failed" : "denied";
            results[toolIndex] = result;
            toolStatuses[toolIndex] = status;
            yield* input.onEvent({ type: "tool_finished", tool: info, result, status });
            yield* appendEntries([toolEntryFor(toolIndex, result)]);
            continue;
          }

          if (decision.type === "ask") {
            const grantKey = sessionGrantStorageKey(decision, prepared.sessionGrantKey);
            const granted = input.sessionGrants.has(grantKey);
            if (granted) {
              yield* input.onEvent({
                type: "tool_started",
                step,
                index: toolIndex,
                tool: info,
                awaitingApproval: false,
              });
            } else {
              yield* input.onEvent({
                type: "tool_started",
                step,
                index: toolIndex,
                tool: info,
                awaitingApproval: true,
              });
              const approval = yield* raceInterrupt(
                input.requestApproval({
                  tool: info,
                  kind: decision.kind,
                  prompt: input.redact(decision.prompt),
                  ...(decision.appName === undefined
                    ? {}
                    : { appName: input.redact(decision.appName) }),
                }),
                input.interrupt,
              );
              if (approval._tag === "interrupted") {
                const synthetic = redactToolResult(interruptedToolResult(), input.redact);
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: info,
                  result: synthetic,
                  status: "interrupted",
                });
                const entries: Array<TranscriptEntry> = [toolEntryFor(toolIndex, synthetic)];
                for (let rest = toolIndex + 1; rest < normalizedCalls.length; rest += 1) {
                  entries.push(toolEntryFor(rest, synthetic));
                }
                yield* appendEntries(entries);
                return yield* finishInterrupted();
              }
              if (approval._tag === "error") {
                const synthetic = redactToolResult(interruptedToolResult(), input.redact);
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: info,
                  result: synthetic,
                  status: "failed",
                });
                const entries: Array<TranscriptEntry> = [toolEntryFor(toolIndex, synthetic)];
                for (let rest = toolIndex + 1; rest < normalizedCalls.length; rest += 1) {
                  entries.push(toolEntryFor(rest, synthetic));
                }
                yield* appendEntries(entries);
                return yield* finishFailure(
                  failure("protocol", "The approval request could not be completed."),
                );
              }
              const outcome = approval.value;
              if (outcome.decision === "decline") {
                const feedback = outcome.feedback?.trim();
                const output = `${USER_DECLINED_OUTPUT}${feedback === undefined || feedback.length === 0 ? "" : `\n\n${input.redact(feedback)}`}`;
                const result = redactToolResult({ isError: true, output }, input.redact);
                results[toolIndex] = result;
                toolStatuses[toolIndex] = "denied";
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: info,
                  result,
                  status: "denied",
                });
                yield* appendEntries([toolEntryFor(toolIndex, result)]);
                continue;
              }
              if (outcome.decision === "cancel") {
                const synthetic = redactToolResult(interruptedToolResult(), input.redact);
                yield* input.onEvent({
                  type: "tool_finished",
                  tool: info,
                  result: synthetic,
                  status: "interrupted",
                });
                const entries: Array<TranscriptEntry> = [toolEntryFor(toolIndex, synthetic)];
                for (let rest = toolIndex + 1; rest < normalizedCalls.length; rest += 1) {
                  entries.push(toolEntryFor(rest, synthetic));
                }
                yield* appendEntries(entries);
                return yield* finishInterrupted();
              }
              if (outcome.decision === "acceptForSession") {
                input.sessionGrants.add(grantKey);
              }
              yield* input.onEvent({ type: "tool_running", tool: info });
            }
          } else {
            yield* input.onEvent({
              type: "tool_started",
              step,
              index: toolIndex,
              tool: info,
              awaitingApproval: false,
            });
          }

          const recheck = yield* input.toolRuntime.prepare(
            normalizedCalls[toolIndex]!,
            input.policy,
            input.toolContext,
          );
          const recheckDenyMatched =
            prepared.decision.type === "ask" &&
            recheck.decision.type === "ask" &&
            recheck.sessionGrantKey === prepared.sessionGrantKey &&
            recheck.decision.kind === prepared.decision.kind &&
            recheck.decision.appName === prepared.decision.appName;
          const recheckDeny =
            recheck.decision.type === "deny"
              ? recheck.decision.reason
              : recheck.decision.type === "ask" && !recheckDenyMatched
                ? "This tool now needs approval."
                : undefined;
          if (recheckDeny !== undefined) {
            const invalid =
              recheck.decision.type === "deny" && recheck.decision.invalidArguments === true;
            const result = redactToolResult(
              {
                isError: true,
                output: invalid
                  ? input.redact(recheckDeny)
                  : `Denied: ${input.redact(recheckDeny)}`,
              },
              input.redact,
            );
            const status: LoopToolStatus = invalid ? "failed" : "denied";
            results[toolIndex] = result;
            toolStatuses[toolIndex] = status;
            yield* input.onEvent({ type: "tool_finished", tool: info, result, status });
            yield* appendEntries([toolEntryFor(toolIndex, result)]);
            continue;
          }

          const ran = yield* raceInterrupt(
            recheck
              .run((chunk) =>
                input.onEvent({
                  type: "tool_output",
                  tool: info,
                  chunk: input.redact(chunk),
                }),
              )
              .pipe(
                Effect.catchDefect(() =>
                  Effect.succeed({ isError: true, output: "The tool failed to run." }),
                ),
              ),
            input.interrupt,
          );
          if (ran._tag === "interrupted") {
            const synthetic = redactToolResult(interruptedToolResult(), input.redact);
            yield* input.onEvent({
              type: "tool_finished",
              tool: info,
              result: synthetic,
              status: "interrupted",
            });
            const entries: Array<TranscriptEntry> = [toolEntryFor(toolIndex, synthetic)];
            for (let rest = toolIndex + 1; rest < normalizedCalls.length; rest += 1) {
              entries.push(toolEntryFor(rest, synthetic));
            }
            yield* appendEntries(entries);
            return yield* finishInterrupted();
          }
          if (ran._tag === "error") {
            const result = redactToolResult(
              { isError: true, output: "The tool failed to run." },
              input.redact,
            );
            results[toolIndex] = result;
            toolStatuses[toolIndex] = "failed";
            yield* input.onEvent({ type: "tool_finished", tool: info, result, status: "failed" });
            yield* appendEntries([toolEntryFor(toolIndex, result)]);
            continue;
          }
          const result = redactToolResult(ran.value, input.redact);
          const status: LoopToolStatus = result.isError ? "failed" : "completed";
          results[toolIndex] = result;
          toolStatuses[toolIndex] = status;
          yield* input.onEvent({ type: "tool_finished", tool: info, result, status });
          yield* appendEntries([toolEntryFor(toolIndex, result)]);
          if (result.planMarkdown !== undefined) planProduced = true;
        }

        if (pacing !== undefined) {
          pacing.observe({
            step,
            calls: normalizedCalls.map((_, callIndex) => {
              const info = infos[callIndex]!;
              const result = results[callIndex]!;
              const status = toolStatuses[callIndex] ?? (result.isError ? "failed" : "completed");
              return {
                name: info.call.name,
                kind: info.display.kind,
                arguments: info.call.arguments,
                output: result.output,
                isError: result.isError,
                status,
              };
            }),
          });
        }
        break attempts;
      }

      if (planProduced) {
        yield* cancelSteers();
        return { status: "completed" as const, entries: repairHistory(history) };
      }
      if (step >= input.maxSteps) {
        return yield* finishFailure(stepLimitFailure(input.maxSteps));
      }
      yield* appendSteers(input.steering.take(false));
      step += 1;
    }
  });

  return yield* run.pipe(
    Effect.catch((error: DirectApiError) =>
      Effect.gen(function* () {
        yield* cancelSteers();
        return { status: "failed" as const, error, entries: repairHistory(history) };
      }),
    ),
  );
});

export const runCompaction = Effect.fn("DirectApiLoop.runCompaction")(function* (
  input: Omit<RunTurnInput, "userText" | "userImages">,
): Effect.fn.Return<TurnOutcome, never> {
  const history: Array<TranscriptEntry> = [...input.entries];
  const cancelSteers = Effect.fnUntraced(function* () {
    const pending = input.steering.close();
    for (const steer of pending) {
      yield* input.onEvent({ type: "steer_cancelled", id: steer.id });
    }
  });
  const run = Effect.gen(function* () {
    const tools = input.toolRuntime.definitions(input.policy);
    const view = modelView(history);
    const contextWindow = input.contextWindow(undefined);
    const beforeTokens = estimateViewTokens({
      system: input.system,
      tools,
      entries: view.entries,
    });
    const onlySummary = view.entries.length === 1 && view.entries[0]!.role === "summary";
    if (view.entries.length === 0 || onlySummary) {
      const id = yield* freshCompactionId;
      yield* input.onEvent({ type: "compaction_started", id, trigger: "manual", beforeTokens });
      if (yield* Deferred.isDone(input.interrupt)) {
        yield* input.onEvent({
          type: "compaction_finished",
          id,
          status: "interrupted",
          beforeTokens,
        });
        return { status: "interrupted" as const, entries: repairHistory(history) };
      }
      yield* input.onEvent({
        type: "compaction_finished",
        id,
        status: "completed",
        summary: "Nothing to compact yet.",
        beforeTokens,
        afterTokens: beforeTokens,
      });
      return { status: "completed" as const, entries: repairHistory(history) };
    }
    const compacted = yield* performCompaction({
      input,
      history,
      viewEntries: view.entries,
      tools,
      contextWindow,
      trigger: "manual",
      beforeTokens,
    });
    if (compacted._tag === "completed") {
      return { status: "completed" as const, entries: repairHistory(history) };
    }
    if (compacted._tag === "failed") {
      return {
        status: "failed" as const,
        error: compacted.error,
        entries: repairHistory(history),
      };
    }
    return { status: "interrupted" as const, entries: repairHistory(history) };
  });
  const outcome = yield* run;
  yield* cancelSteers();
  return outcome;
});
