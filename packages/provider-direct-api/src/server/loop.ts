import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Stream from "effect/Stream";

import { INTERRUPTED_TOOL_OUTPUT, repairHistory } from "./history.ts";
import {
  DirectApiError,
  type DirectApiClient,
  type ModelRequest,
  type PreparedToolCall,
  type ReasoningBlock,
  type Redact,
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
  readonly kind: "command" | "file-change" | "mcp-elicitation";
  readonly prompt: string;
}

export type LoopApprovalDecision = "accept" | "acceptForSession" | "decline" | "cancel";

export interface LoopApprovalResult {
  readonly decision: LoopApprovalDecision;
  readonly feedback?: string;
}

export interface LoopSteer {
  readonly id: string;
  readonly text: string;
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

export type LoopEvent =
  | { readonly type: "step_started"; readonly step: number }
  | { readonly type: "model"; readonly model: string }
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "reasoning"; readonly text: string }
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
  readonly tools: ReadonlyArray<ToolDefinition>;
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
  readonly persist: (
    entries: ReadonlyArray<TranscriptEntry>,
  ) => Effect.Effect<void, DirectApiError>;
  readonly onEvent: (event: LoopEvent) => Effect.Effect<void>;
  readonly requestApproval: (request: LoopApprovalRequest) => Effect.Effect<LoopApprovalResult>;
  readonly logNative?: (method: string, payload: unknown) => Effect.Effect<void>;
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

const outputLimitFailure = () =>
  failure(
    "protocol",
    "The reply reached the output limit. Raise Max output tokens in this provider's settings, or ask it to continue.",
  );

const contentFilterFailure = () =>
  failure("content_filter", "The model stopped this reply because of a content filter.");

const emptyReplyFailure = () => failure("protocol", "The model returned an empty reply.");

const redactReasoningBlocks = (
  blocks: ReadonlyArray<ReasoningBlock>,
  redact: Redact,
): ReadonlyArray<ReasoningBlock> =>
  blocks.map((block) =>
    block.type === "thinking"
      ? {
          type: "thinking" as const,
          text: redact(block.text),
          ...(block.signature === undefined ? {} : { signature: redact(block.signature) }),
        }
      : { type: "redacted" as const, data: redact(block.data) },
  );

const partialReasoningBlocks = (text: string): ReadonlyArray<ReasoningBlock> =>
  text.length > 0 ? [{ type: "thinking", text }] : [];

const thinkingTextOf = (blocks: ReadonlyArray<ReasoningBlock> | undefined): string =>
  (blocks ?? [])
    .filter(
      (block): block is Extract<ReasoningBlock, { readonly type: "thinking" }> =>
        block.type === "thinking",
    )
    .map((block) => block.text)
    .join("");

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
  display: { kind: prepared.display.kind, subject: redact(prepared.display.subject) },
  decision:
    prepared.decision.type === "deny"
      ? { type: "deny", reason: redact(prepared.decision.reason) }
      : prepared.decision.type === "ask"
        ? {
            type: "ask",
            kind: prepared.decision.kind,
            prompt: redact(prepared.decision.prompt),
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

export const runTurn = Effect.fn("DirectApiLoop.runTurn")(function* (
  input: RunTurnInput,
): Effect.fn.Return<TurnOutcome, never> {
  const history: Array<TranscriptEntry> = [...input.entries];
  let usedCallIds = collectUsedCallIds(history);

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
    yield* appendEntries([{ role: "user", text: input.redact(input.userText) }]);
    let step = 1;
    let servedModel: string | undefined;

    while (true) {
      if (yield* Deferred.isDone(input.interrupt)) {
        return yield* finishInterrupted();
      }
      if (step > input.maxSteps) {
        return yield* finishFailure(stepLimitFailure(input.maxSteps));
      }

      yield* input.onEvent({ type: "step_started", step });
      const request: ModelRequest = {
        model: input.model,
        system: input.system,
        entries: [...history],
        currentTurnStart,
        tools: input.tools,
        maxOutputTokens: input.maxOutputTokens,
      };
      yield* logNative("direct_api.request", request);

      let rawText = "";
      let rawReasoning = "";
      let doneEvent: DoneEvent | undefined;

      const consume = input.client
        .stream(request, (retry) =>
          Effect.gen(function* () {
            yield* logNative("direct_api.retry", retry);
            yield* input.onEvent({ type: "retry", step, retry });
          }),
        )
        .pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              yield* logNative(`direct_api.event.${event.type}`, event);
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
                  break;
                case "done":
                  doneEvent = event;
                  break;
              }
            }),
          ),
        );

      const raced = yield* raceInterrupt(consume, input.interrupt);

      if (raced._tag === "error") {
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
        return yield* finishFailure(raced.error);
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
        if (text.length > 0 || reasoning.length > 0) {
          yield* appendEntries([
            {
              role: "assistant",
              text,
              ...(reasoning.length > 0 ? { reasoning } : {}),
              toolCalls: [],
              model: servedModel ?? input.model,
            },
          ]);
        }
        return yield* finishInterrupted();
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
        return yield* finishFailure(
          failure("protocol", "The model stream ended before the reply finished."),
        );
      }

      const done = doneEvent;
      const finalText = input.redact(done.text);
      const finalReasoning = redactReasoningBlocks(done.reasoning, input.redact);
      const modelForEntry = servedModel ?? input.model;
      const dropCalls = done.stopReason === "length" || done.stopReason === "content_filter";
      const normalizedCalls = dropCalls
        ? []
        : yield* normalizeToolCalls(done.toolCalls, usedCallIds, input.redact);
      const emptyReply =
        normalizedCalls.length === 0 && finalText.trim().length === 0 && !dropCalls;
      const persistAssistant =
        !emptyReply &&
        (finalText.length > 0 || finalReasoning.length > 0 || normalizedCalls.length > 0);

      yield* input.onEvent({
        type: "step_completed",
        step,
        text: finalText,
        reasoning: finalReasoning,
        stopReason: done.stopReason,
        usage: done.usage,
        model: servedModel,
        status: dropCalls || emptyReply ? "failed" : "completed",
      });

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
      }

      if (done.stopReason === "length") return yield* finishFailure(outputLimitFailure());
      if (done.stopReason === "content_filter") return yield* finishFailure(contentFilterFailure());
      if (emptyReply) return yield* finishFailure(emptyReplyFailure());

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
        const steerEntries: Array<TranscriptEntry> = steers.map((steer) => ({
          role: "user",
          text: input.redact(steer.text),
        }));
        for (const steer of steers) {
          yield* input.onEvent({ type: "steer_consumed", id: steer.id });
        }
        yield* appendEntries(steerEntries);
        step += 1;
        continue;
      }

      const preparedList: Array<PreparedToolCall> = yield* Effect.forEach(normalizedCalls, (call) =>
        input.toolRuntime.prepare(call, input.policy, input.toolContext),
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
      });

      let planProduced = false;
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
              const reason =
                recheck.decision.type === "deny"
                  ? recheck.decision.reason
                  : "This tool now needs approval.";
              const result = redactToolResult(
                { isError: true, output: `Denied: ${input.redact(reason)}` },
                input.redact,
              );
              results[groupIndex] = result;
              toolStatuses[groupIndex] = "denied";
            }
          }
          const runnableIndices = group.filter((groupIndex) => runnable[groupIndex] !== undefined);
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
              const status = toolStatuses[groupIndex] ?? (result.isError ? "failed" : "completed");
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
          const result = redactToolResult(
            { isError: true, output: `Denied: ${input.redact(decision.reason)}` },
            input.redact,
          );
          results[toolIndex] = result;
          toolStatuses[toolIndex] = "denied";
          yield* input.onEvent({ type: "tool_finished", tool: info, result, status: "denied" });
          yield* appendEntries([toolEntryFor(toolIndex, result)]);
          continue;
        }

        if (decision.type === "ask") {
          const granted = input.sessionGrants.has(prepared.sessionGrantKey);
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
              input.sessionGrants.add(prepared.sessionGrantKey);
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
        const recheckDeny =
          recheck.decision.type === "deny"
            ? recheck.decision.reason
            : recheck.decision.type === "ask" &&
                !(
                  prepared.decision.type === "ask" &&
                  recheck.sessionGrantKey === prepared.sessionGrantKey
                )
              ? "This tool now needs approval."
              : undefined;
        if (recheckDeny !== undefined) {
          const result = redactToolResult(
            { isError: true, output: `Denied: ${input.redact(recheckDeny)}` },
            input.redact,
          );
          results[toolIndex] = result;
          toolStatuses[toolIndex] = "denied";
          yield* input.onEvent({ type: "tool_finished", tool: info, result, status: "denied" });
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

      if (planProduced) {
        yield* cancelSteers();
        return { status: "completed" as const, entries: repairHistory(history) };
      }
      if (step >= input.maxSteps) {
        return yield* finishFailure(stepLimitFailure(input.maxSteps));
      }
      const steers = input.steering.take(false);
      if (steers.length > 0) {
        const steerEntries: Array<TranscriptEntry> = steers.map((steer) => ({
          role: "user",
          text: input.redact(steer.text),
        }));
        for (const steer of steers) {
          yield* input.onEvent({ type: "steer_consumed", id: steer.id });
        }
        yield* appendEntries(steerEntries);
      }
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
