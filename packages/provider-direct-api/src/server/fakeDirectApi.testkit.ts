import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import {
  DirectApiError,
  type DirectApiClient,
  type ModelRequest,
  type ReasoningBlock,
  type StopReason,
  type TokenUsage,
  type ToolCall,
  type WireEvent,
  type WireRetry,
} from "./types.ts";

export type FakeStreamFactory = (
  request: ModelRequest,
  index: number,
  onRetry: ((retry: WireRetry) => Effect.Effect<void>) | undefined,
) => Stream.Stream<WireEvent, DirectApiError>;

export type FakeResponse =
  | { readonly type: "events"; readonly events: ReadonlyArray<WireEvent> }
  | { readonly type: "error"; readonly error: DirectApiError }
  | { readonly type: "stream"; readonly make: FakeStreamFactory };

export type FakeScript = FakeResponse | FakeStreamFactory;

export interface FakeDirectApiOptions {
  readonly fallback?: FakeScript;
  readonly scripts?: ReadonlyArray<FakeScript>;
  readonly models?: ReadonlyArray<{
    readonly id: string;
    readonly contextWindow?: number;
    readonly maxOutputTokens?: number;
  }>;
}

export interface FakeDirectApi {
  readonly client: DirectApiClient;
  readonly requests: Array<ModelRequest>;
  readonly requestQueue: Queue.Queue<ModelRequest>;
  enqueue: (script: FakeScript) => void;
  setFallback: (script: FakeScript | undefined) => void;
  waitForRequest: () => Effect.Effect<ModelRequest>;
}

export const fakeError = (input: {
  readonly kind?: DirectApiError["kind"];
  readonly detail: string;
  readonly status?: number | null;
  readonly retryable?: boolean;
  readonly retryAfterMs?: number | null;
  readonly contextLimit?: DirectApiError["contextLimit"];
}): DirectApiError =>
  new DirectApiError({
    kind: input.kind ?? "server",
    detail: input.detail,
    status: input.status === undefined ? 500 : input.status,
    retryable: input.retryable ?? false,
    retryAfterMs: input.retryAfterMs ?? null,
    ...(input.contextLimit === undefined ? {} : { contextLimit: input.contextLimit }),
  });

export const makeFakeDirectApi = Effect.fn("FakeDirectApi.make")(function* (
  options: FakeDirectApiOptions = {},
) {
  const scripts = [...(options.scripts ?? [])];
  let fallback = options.fallback;
  const requests: Array<ModelRequest> = [];
  const requestQueue = yield* Queue.unbounded<ModelRequest>();

  const evaluate = (
    script: FakeScript,
    request: ModelRequest,
    index: number,
    onRetry: ((retry: WireRetry) => Effect.Effect<void>) | undefined,
  ): Stream.Stream<WireEvent, DirectApiError> => {
    if (typeof script === "function") return script(request, index, onRetry);
    switch (script.type) {
      case "events":
        return Stream.fromIterable(script.events);
      case "error":
        return Stream.fail(script.error);
      case "stream":
        return script.make(request, index, onRetry);
    }
  };

  const stream: DirectApiClient["stream"] = (request, onRetry) =>
    Stream.suspend(() => {
      requests.push(request);
      Queue.offerUnsafe(requestQueue, request);
      const index = requests.length;
      const script = scripts.shift() ?? fallback;
      if (script === undefined) {
        return Stream.fail(fakeError({ kind: "protocol", detail: "No fake response queued." }));
      }
      return evaluate(script, request, index, onRetry);
    });

  const client: DirectApiClient = {
    stream,
    listModels: Effect.succeed(options.models ?? []),
  };

  return {
    client,
    requests,
    requestQueue,
    enqueue: (script) => {
      scripts.push(script);
    },
    setFallback: (script) => {
      fallback = script;
    },
    waitForRequest: () => Queue.take(requestQueue),
  } satisfies FakeDirectApi;
});

export const usage = (
  inputTokens = 100,
  outputTokens = 20,
  cachedInputTokens = 0,
  reasoningTokens = 0,
): TokenUsage => ({ inputTokens, outputTokens, cachedInputTokens, reasoningTokens });

export interface DoneFields {
  readonly text?: string;
  readonly reasoning?: ReadonlyArray<ReasoningBlock>;
  readonly toolCalls?: ReadonlyArray<ToolCall>;
  readonly stopReason?: StopReason;
  readonly usage?: TokenUsage | undefined;
  readonly outputCap?: number;
}

export const doneEvent = (fields: DoneFields = {}): WireEvent => ({
  type: "done",
  stopReason: fields.stopReason ?? "stop",
  text: fields.text ?? "",
  reasoning: fields.reasoning ?? [],
  toolCalls: fields.toolCalls ?? [],
  usage: fields.usage,
  ...(fields.outputCap === undefined ? {} : { outputCap: fields.outputCap }),
});

const eventsResponse = (events: ReadonlyArray<WireEvent>): FakeResponse => ({
  type: "events",
  events,
});

export const errorResponse = (error: DirectApiError): FakeResponse => ({
  type: "error",
  error,
});

export const textTurn = (input: {
  readonly model?: string;
  readonly text: string;
  readonly reasoning?: ReadonlyArray<ReasoningBlock>;
  readonly toolCalls?: ReadonlyArray<ToolCall>;
  readonly stopReason?: StopReason;
  readonly usage?: TokenUsage | undefined;
  readonly outputCap?: number;
}): FakeResponse => {
  const events: Array<WireEvent> = [];
  if (input.model !== undefined) events.push({ type: "model", model: input.model });
  const thinking = input.reasoning ?? [];
  for (const block of thinking) {
    if (block.type === "thinking" && block.text.length > 0) {
      events.push({ type: "reasoning", delta: block.text });
    }
  }
  if (input.text.length > 0) events.push({ type: "text", delta: input.text });
  events.push(
    doneEvent({
      text: input.text,
      reasoning: thinking,
      toolCalls: input.toolCalls ?? [],
      stopReason: input.stopReason ?? ((input.toolCalls ?? []).length > 0 ? "tool_calls" : "stop"),
      usage: input.usage,
      ...(input.outputCap === undefined ? {} : { outputCap: input.outputCap }),
    }),
  );
  return eventsResponse(events);
};

export const toolCall = (id: string, name: string, args: unknown): ToolCall => ({
  id,
  name,
  arguments: typeof args === "string" ? args : JSON.stringify(args),
});

export const reply = (
  text: string,
  options: { readonly model?: string; readonly usage?: TokenUsage } = {},
): FakeResponse =>
  textTurn({
    text,
    ...(options.model === undefined ? {} : { model: options.model }),
    ...(options.usage === undefined ? {} : { usage: options.usage }),
  });

export const dynamicReply =
  (makeText: (request: ModelRequest) => string): FakeStreamFactory =>
  (request) => {
    const text = makeText(request);
    return Stream.fromIterable([
      { type: "model", model: "served-model" } as const,
      { type: "text", delta: text } as const,
      doneEvent({ text, usage: usage() }),
    ]);
  };

export const blockedResponse = (input: {
  readonly initial?: ReadonlyArray<WireEvent>;
  readonly started?: Deferred.Deferred<void>;
  readonly finish: Effect.Effect<ReadonlyArray<WireEvent>, DirectApiError>;
  readonly onInterrupt?: Deferred.Deferred<void>;
}): FakeResponse => ({
  type: "stream",
  make: () =>
    Stream.concat(
      Stream.fromIterable(input.initial ?? []),
      Stream.unwrap(
        Effect.gen(function* () {
          if (input.started !== undefined) yield* Deferred.succeed(input.started, undefined);
          const events = yield* input.finish;
          return Stream.fromIterable(events);
        }).pipe(
          Effect.onInterrupt(() =>
            input.onInterrupt === undefined
              ? Effect.void
              : Deferred.succeed(input.onInterrupt, undefined).pipe(Effect.asVoid),
          ),
        ),
      ),
    ),
});
