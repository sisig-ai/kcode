import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import { makeDirectApiClient } from "./client.ts";
import { executeForResponse } from "./http.ts";
import { makeRedactor } from "./redact.ts";
import type { DirectApiConnection, ModelRequest, WireEvent, WireRetry } from "../types.ts";

const KEY = "fw_TESTKEY000000000000000000";
const encoder = new TextEncoder();

const connectionOf = (overrides: Partial<DirectApiConnection> = {}): DirectApiConnection => ({
  protocol: "openai",
  baseUrl: "https://api.test/v1",
  apiKey: Redacted.make(KEY),
  authHeader: "x-api-key",
  label: "Test Provider",
  ...overrides,
});

const requestOf = (overrides: Partial<ModelRequest> = {}): ModelRequest => ({
  model: "auto",
  system: "You are helpful.",
  entries: [{ role: "user", text: "hi" }],
  currentTurnStart: 0,
  tools: [],
  maxOutputTokens: undefined,
  ...overrides,
});

const sseResponse = (
  request: HttpClientRequest.HttpClientRequest,
  chunks: ReadonlyArray<Uint8Array>,
  init: {
    readonly status?: number;
    readonly contentType?: string;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk.slice());
          controller.close();
        },
      }),
      {
        status: init.status ?? 200,
        headers: {
          "content-type": init.contentType ?? "text/event-stream",
          ...init.headers,
        },
      },
    ),
  );

const hangingSseResponse = (
  request: HttpClientRequest.HttpClientRequest,
  chunks: ReadonlyArray<Uint8Array>,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk.slice());
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ),
  );

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string>> = {},
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    }),
  );

const byteChunks = (text: string): ReadonlyArray<Uint8Array> => [encoder.encode(text)];

const sseEvent = (data: unknown): string =>
  `data: ${typeof data === "string" ? data : JSON.stringify(data)}\n\n`;

const OPENAI_FIXTURE = [
  sseEvent({
    id: "c1",
    model: "glm-5p3",
    choices: [{ index: 0, delta: { reasoning_content: "Think " } }],
  }),
  sseEvent({
    id: "c1",
    model: "glm-5p3",
    choices: [{ index: 0, delta: { reasoning_content: "more" } }],
  }),
  sseEvent({
    id: "c1",
    model: "glm-5p3",
    choices: [{ index: 0, delta: { content: "Hé" } }],
  }),
  sseEvent({
    id: "c1",
    model: "glm-5p3",
    choices: [{ index: 0, delta: { content: "llo 👋" } }],
  }),
  sseEvent({
    model: "glm-5p3",
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              id: "call_a",
              function: { arguments: "", name: "read_file" },
              type: "function",
              index: 0,
            },
          ],
        },
      },
    ],
  }),
  sseEvent({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              id: "call_b",
              function: { arguments: "", name: "list_files" },
              type: "function",
              index: 1,
            },
          ],
        },
      },
    ],
  }),
  sseEvent({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              function: { arguments: '{"path": "a.txt"}' },
              type: "function",
              index: 0,
            },
          ],
        },
      },
    ],
  }),
  sseEvent({
    choices: [
      {
        index: 0,
        delta: {
          tool_calls: [
            {
              function: { arguments: '{"path": "b"}' },
              type: "function",
              index: 1,
            },
          ],
        },
      },
    ],
  }),
  sseEvent({ choices: [{ finish_reason: "tool_calls", index: 0, delta: {} }] }),
  sseEvent({
    error: null,
    choices: [],
    usage: {
      completion_tokens: 24,
      prompt_tokens: 165,
      total_tokens: 189,
      completion_tokens_details: { reasoning_tokens: 7 },
      prompt_tokens_details: { cached_tokens: 164 },
    },
  }),
  sseEvent("[DONE]"),
].join("");

const ANTHROPIC_FIXTURE = [
  sseEvent({
    type: "message_start",
    message: {
      model: "served-model",
      usage: {
        input_tokens: 10,
        cache_read_input_tokens: 3,
        cache_creation_input_tokens: 2,
        output_tokens: 0,
      },
    },
  }),
  sseEvent({
    type: "content_block_start",
    index: 0,
    content_block: { type: "thinking", thinking: "", signature: "" },
  }),
  sseEvent({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "Plan " },
  }),
  sseEvent({
    type: "content_block_delta",
    index: 0,
    delta: { type: "thinking_delta", thinking: "it" },
  }),
  sseEvent({
    type: "content_block_delta",
    index: 0,
    delta: { type: "signature_delta", signature: "sig" },
  }),
  sseEvent({ type: "content_block_stop", index: 0 }),
  sseEvent({
    type: "content_block_start",
    index: 1,
    content_block: { type: "text", text: "" },
  }),
  sseEvent({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "Hé" },
  }),
  sseEvent({
    type: "content_block_delta",
    index: 1,
    delta: { type: "text_delta", text: "llo 👋" },
  }),
  sseEvent({ type: "content_block_stop", index: 1 }),
  sseEvent({
    type: "content_block_start",
    index: 2,
    content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} },
  }),
  sseEvent({
    type: "content_block_delta",
    index: 2,
    delta: { type: "input_json_delta", partial_json: '{"path": "a.txt"}' },
  }),
  sseEvent({ type: "content_block_stop", index: 2 }),
  sseEvent({
    type: "message_delta",
    delta: { stop_reason: "tool_use" },
    usage: {
      input_tokens: 10,
      output_tokens: 24,
      cache_read_input_tokens: 3,
      cache_creation_input_tokens: 2,
    },
  }),
  sseEvent({ type: "message_stop" }),
].join("");

const doneOf = (events: ReadonlyArray<WireEvent>) => {
  const done = events.find(
    (event): event is Extract<WireEvent, { readonly type: "done" }> => event.type === "done",
  );
  assert.isDefined(done, "expected a done event");
  return done;
};

const fakeLayer = (
  handler: (
    request: HttpClientRequest.HttpClientRequest,
    signal: AbortSignal,
  ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request, _url, signal) => handler(request, signal)),
  );

describe("direct API clients", () => {
  it.effect("streams an OpenAI fixture and sends auth and request headers", () =>
    Effect.gen(function* () {
      const captured: {
        url?: string;
        headers?: Readonly<Record<string, string | undefined>>;
        body?: unknown;
      } = {};
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          captured.url = request.url;
          captured.headers = request.headers;
          if (request.body._tag === "Uint8Array") {
            captured.body = JSON.parse(new TextDecoder().decode(request.body.body));
          }
          return sseResponse(request, byteChunks(OPENAI_FIXTURE));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const events = yield* Stream.runCollect(client.stream(requestOf()));
      assert.equal(captured.url, "https://api.test/v1/chat/completions");
      assert.equal(captured.headers?.authorization, `Bearer ${KEY}`);
      assert.isUndefined(captured.headers?.["x-api-key"]);
      assert.isUndefined(captured.headers?.["anthropic-version"]);
      assert.equal(captured.headers?.accept, "text/event-stream");
      assert.deepInclude(captured.body as Record<string, unknown>, {
        model: "auto",
        stream: true,
      });
      const done = doneOf(events);
      assert.equal(done.text, "Héllo 👋");
      assert.deepEqual(done.reasoning, [{ type: "thinking", text: "Think more" }]);
      assert.deepEqual(done.toolCalls, [
        { id: "call_a", name: "read_file", arguments: '{"path": "a.txt"}' },
        { id: "call_b", name: "list_files", arguments: '{"path": "b"}' },
      ]);
      assert.equal(done.stopReason, "tool_calls");
      assert.deepEqual(done.usage, {
        inputTokens: 165,
        outputTokens: 24,
        cachedInputTokens: 164,
        reasoningTokens: 7,
      });
      assert.deepInclude(events[0], { type: "model", model: "glm-5p3" });
    }),
  );

  it.effect("streams an Anthropic fixture and sends exactly one auth header", () =>
    Effect.gen(function* () {
      let headers: Readonly<Record<string, string | undefined>> | undefined;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          headers = request.headers;
          return sseResponse(request, byteChunks(ANTHROPIC_FIXTURE));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const events = yield* Stream.runCollect(client.stream(requestOf()));
      assert.equal(headers?.["x-api-key"], KEY);
      assert.isUndefined(headers?.authorization);
      assert.equal(headers?.["anthropic-version"], "2023-06-01");
      const done = doneOf(events);
      assert.equal(done.text, "Héllo 👋");
      assert.deepEqual(done.reasoning, [{ type: "thinking", text: "Plan it", signature: "sig" }]);
      assert.deepEqual(done.toolCalls, [
        { id: "toolu_1", name: "read_file", arguments: '{"path": "a.txt"}' },
      ]);
      assert.equal(done.stopReason, "tool_calls");
      assert.deepEqual(done.usage, {
        inputTokens: 15,
        outputTokens: 24,
        cachedInputTokens: 3,
        reasoningTokens: 0,
      });
    }),
  );

  it.effect.each([
    {
      name: "OpenAI",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      fixture: OPENAI_FIXTURE,
      expectedText: "Héllo 👋",
      expectedStop: "tool_calls" as const,
    },
    {
      name: "Anthropic",
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      fixture: ANTHROPIC_FIXTURE,
      expectedText: "Héllo 👋",
      expectedStop: "tool_calls" as const,
    },
  ])(
    "decodes $name SSE split at every byte boundary",
    ({ protocol, baseUrl, fixture, expectedText, expectedStop }) =>
      Effect.gen(function* () {
        const bytes = encoder.encode(fixture);
        let chunks: ReadonlyArray<Uint8Array> = [bytes];
        const layer = fakeLayer((request) => Effect.sync(() => sseResponse(request, chunks)));
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        for (let split = 0; split < bytes.length; split += 1) {
          chunks = split === 0 ? [bytes] : [bytes.slice(0, split), bytes.slice(split)];
          const events = yield* Stream.runCollect(client.stream(requestOf()));
          const done = doneOf(events);
          assert.equal(done.text, expectedText, `split ${split}`);
          assert.equal(done.stopReason, expectedStop, `split ${split}`);
          assert.isAbove(done.toolCalls.length, 0, `split ${split}`);
        }
      }),
  );

  it.effect.each([
    {
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      body: {
        error: {
          message: "The API key you provided is invalid.",
          param: null,
          code: "UNAUTHORIZED",
          type: "error",
        },
        request_id: "r1",
      },
    },
    {
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      body: {
        type: "error",
        error: { type: "authentication_error", message: "invalid x-api-key" },
      },
    },
  ])("maps a 401 from $protocol to auth", ({ protocol, baseUrl, body }) =>
    Effect.gen(function* () {
      const layer = fakeLayer((request) => Effect.sync(() => jsonResponse(request, 401, body)));
      const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(Stream.runCollect(client.stream(requestOf())));
      assert.equal(error.kind, "auth");
      assert.isFalse(error.retryable);
      assert.include(error.detail, "rejected the API key (HTTP 401)");
    }),
  );
});

describe("direct API retries", () => {
  it.effect("retries a 429 with Retry-After under TestClock", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const retries: Array<WireRetry> = [];
      const retried = yield* Deferred.make<void>();
      const layer = fakeLayer((request) => {
        attempts += 1;
        if (attempts === 1) {
          return Effect.sync(() =>
            jsonResponse(request, 429, { error: { message: "slow down" } }, { "retry-after": "2" }),
          );
        }
        return Effect.sync(() => sseResponse(request, byteChunks(OPENAI_FIXTURE)));
      });
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client
        .stream(requestOf(), (retry) =>
          Effect.gen(function* () {
            retries.push(retry);
            yield* Deferred.succeed(retried, undefined);
          }),
        )
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(retried);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 seconds");
      const events = yield* Fiber.join(fiber);
      assert.equal(attempts, 2);
      assert.equal(retries.length, 1);
      assert.equal(retries[0]?.attempt, 1);
      assert.equal(retries[0]?.maxAttempts, 5);
      assert.equal(retries[0]?.delayMs, 2_000);
      assert.equal(retries[0]?.error.kind, "rate_limit");
      assert.equal(doneOf(events).stopReason, "tool_calls");
    }),
  );

  it.effect("retries a 503 with exponential jittered delay", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const retries: Array<WireRetry> = [];
      const retried = yield* Deferred.make<void>();
      const layer = fakeLayer((request) => {
        attempts += 1;
        if (attempts === 1) {
          return Effect.sync(() =>
            jsonResponse(request, 503, { error: { message: "unavailable" } }),
          );
        }
        return Effect.sync(() => sseResponse(request, byteChunks(OPENAI_FIXTURE)));
      });
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client
        .stream(requestOf(), (retry) =>
          Effect.gen(function* () {
            retries.push(retry);
            yield* Deferred.succeed(retried, undefined);
          }),
        )
        .pipe(Stream.runCollect, Effect.forkChild);
      yield* Deferred.await(retried);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(fiber);
      assert.equal(attempts, 2);
      assert.equal(retries.length, 1);
      assert.equal(retries[0]?.error.kind, "server");
      assert.isAtLeast(retries[0]?.delayMs ?? 0, 1_000);
      assert.isAtMost(retries[0]?.delayMs ?? 0, 1_250);
    }),
  );

  it.effect("does not retry after the first wire event", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const retries: Array<WireRetry> = [];
      const partial = [
        sseEvent({
          model: "glm-5p3",
          choices: [{ index: 0, delta: { content: "partial" } }],
        }),
      ].join("");
      const layer = fakeLayer((request) => {
        attempts += 1;
        return Effect.sync(() =>
          attempts === 1
            ? sseResponse(request, byteChunks(partial))
            : sseResponse(request, byteChunks(OPENAI_FIXTURE)),
        );
      });
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const collected: Array<WireEvent> = [];
      const error = yield* Effect.flip(
        client
          .stream(requestOf(), (retry) =>
            Effect.sync(() => {
              retries.push(retry);
            }),
          )
          .pipe(
            Stream.runForEach((event) =>
              Effect.sync(() => {
                collected.push(event);
              }),
            ),
          ),
      );
      assert.equal(attempts, 1);
      assert.isEmpty(retries);
      assert.equal(error.kind, "network");
      assert.isTrue(error.retryable);
      assert.equal(error.detail, "The connection closed before the reply finished.");
      assert.isTrue(collected.some((event) => event.type === "text"));
    }),
  );

  it.effect("stops after five retries", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const retries = yield* Queue.unbounded<WireRetry>();
      const layer = fakeLayer((request) => {
        attempts += 1;
        return Effect.sync(() => jsonResponse(request, 503, { error: { message: "unavailable" } }));
      });
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client
        .stream(requestOf(), (retry) => Queue.offer(retries, retry).pipe(Effect.asVoid))
        .pipe(Stream.runCollect, Effect.flip, Effect.forkChild);
      for (let index = 0; index < 5; index += 1) {
        const retry = yield* Queue.take(retries);
        assert.equal(retry.attempt, index + 1);
        yield* Effect.yieldNow;
        yield* TestClock.adjust(Duration.millis(retry.delayMs));
      }
      const error = yield* Fiber.join(fiber);
      assert.equal(attempts, 6);
      assert.equal(error.kind, "server");
    }),
  );
});

describe("direct API models and transport limits", () => {
  it.effect("lists OpenAI models, filtering unsupported flags", () =>
    Effect.gen(function* () {
      let url: string | undefined;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          url = request.url;
          return jsonResponse(request, 200, {
            data: [
              { id: "auto", context_length: 128_000, supports_chat: true, supports_tools: true },
              { id: "no-chat", supports_chat: false },
              { id: "no-tools", supports_tools: false },
              { id: `leak-${KEY}` },
              { id: "bare" },
            ],
          });
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const models = yield* client.listModels;
      assert.equal(url, "https://api.test/v1/models");
      assert.deepEqual(models, [{ id: "auto", contextWindow: 128_000 }, { id: "bare" }]);
    }),
  );

  it.effect("lists Anthropic models with x-api-key", () =>
    Effect.gen(function* () {
      let headers: Readonly<Record<string, string | undefined>> | undefined;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          headers = request.headers;
          return jsonResponse(request, 200, {
            data: [{ id: "model-a", context_window: 200_000 }],
          });
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const models = yield* client.listModels;
      assert.deepEqual(models, [{ id: "model-a", contextWindow: 200_000 }]);
      assert.equal(headers?.["x-api-key"], KEY);
      assert.isUndefined(headers?.authorization);
      assert.equal(headers?.["anthropic-version"], "2023-06-01");
    }),
  );

  it.effect("ignores max_tokens as an Anthropic context window", () =>
    Effect.gen(function* () {
      const layer = fakeLayer((request) =>
        Effect.sync(() =>
          jsonResponse(request, 200, {
            data: [
              { id: "model-a", max_tokens: 8192 },
              { id: "model-b", max_tokens: 8192, max_input_tokens: 100_000 },
            ],
          }),
        ),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const models = yield* client.listModels;
      assert.deepEqual(models, [{ id: "model-a" }, { id: "model-b", contextWindow: 100_000 }]);
    }),
  );

  it.effect("times out listModels after 15 seconds without retrying", () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = fakeLayer(() => {
        calls += 1;
        return Effect.never;
      });
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client.listModels.pipe(Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("15 seconds");
      const error = yield* Fiber.join(fiber);
      assert.equal(calls, 1);
      assert.equal(error.kind, "timeout");
      assert.isTrue(error.retryable);
    }),
  );

  it.effect("does not retry listModels on a server error", () =>
    Effect.gen(function* () {
      let calls = 0;
      const layer = fakeLayer((request) => {
        calls += 1;
        return Effect.sync(() => jsonResponse(request, 500, { error: { message: "broken" } }));
      });
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(client.listModels);
      assert.equal(calls, 1);
      assert.equal(error.kind, "server");
    }),
  );

  it.effect("times out waiting five minutes for response headers", () =>
    Effect.gen(function* () {
      const fakeClient = HttpClient.make(() => Effect.never);
      const request = HttpClientRequest.get("https://api.test/v1/models");
      const fiber = yield* executeForResponse(
        fakeClient,
        request,
        connectionOf(),
        makeRedactor([KEY]),
      ).pipe(Effect.scoped, Effect.flip, Effect.forkChild);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 minutes");
      const error = yield* Fiber.join(fiber);
      assert.equal(error.kind, "timeout");
      assert.isTrue(error.retryable);
    }),
  );

  it.effect("times out a quiet stream after five minutes without bytes", () =>
    Effect.gen(function* () {
      const first = sseEvent({
        model: "glm-5p3",
        choices: [{ index: 0, delta: { content: "first" } }],
      });
      const seen = yield* Deferred.make<void>();
      const layer = fakeLayer((request) =>
        Effect.sync(() => hangingSseResponse(request, byteChunks(first))),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client.stream(requestOf()).pipe(
        Stream.tap((event) =>
          event.type === "text"
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Stream.runCollect,
        Effect.flip,
        Effect.forkChild,
      );
      yield* Deferred.await(seen);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 minutes");
      const error = yield* Fiber.join(fiber);
      assert.equal(error.kind, "timeout");
      assert.isTrue(error.retryable);
    }),
  );

  it.effect("aborts the request when the consumer interrupts", () =>
    Effect.gen(function* () {
      const signals: Array<AbortSignal> = [];
      const seen = yield* Deferred.make<void>();
      const first = sseEvent({
        model: "glm-5p3",
        choices: [{ index: 0, delta: { content: "first" } }],
      });
      const layer = fakeLayer((request, signal) =>
        Effect.sync(() => {
          signals.push(signal);
          return hangingSseResponse(request, byteChunks(first));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client.stream(requestOf()).pipe(
        Stream.tap((event) =>
          event.type === "text"
            ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(seen);
      yield* Fiber.interrupt(fiber);
      assert.isTrue(signals[0]?.aborted);
    }),
  );

  it.effect("aborts the request when the stream scope closes early", () =>
    Effect.gen(function* () {
      const signals: Array<AbortSignal> = [];
      const first = sseEvent({
        model: "glm-5p3",
        choices: [{ index: 0, delta: { content: "first" } }],
      });
      const layer = fakeLayer((request, signal) =>
        Effect.sync(() => {
          signals.push(signal);
          return hangingSseResponse(request, byteChunks(first));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const firstEvent = yield* Stream.runHead(client.stream(requestOf()));
      assert.isTrue(Option.isSome(firstEvent));
      assert.isTrue(signals[0]?.aborted);
    }),
  );
});
