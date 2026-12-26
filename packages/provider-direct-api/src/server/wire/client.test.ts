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
import type {
  DirectApiClient,
  DirectApiConnection,
  DirectApiError,
  ModelRequest,
  WireEvent,
  WireRetry,
} from "../types.ts";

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

const sseNamedEvent = (name: string, data: unknown): string =>
  `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const openaiSuccess = (model: string): string =>
  [
    sseEvent({ model, choices: [{ index: 0, delta: { content: "ok" } }] }),
    sseEvent({ model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    sseEvent("[DONE]"),
  ].join("");

const reasoningBody = (body: Record<string, unknown>): Record<string, unknown> => {
  const picked: Record<string, unknown> = {};
  for (const key of ["thinking", "output_config", "reasoning_effort", "reasoning"] as const) {
    if (body[key] !== undefined) picked[key] = body[key];
  }
  return picked;
};

const captureBody = (request: HttpClientRequest.HttpClientRequest): Record<string, unknown> => {
  if (request.body._tag !== "Uint8Array") return {};
  const parsed: unknown = JSON.parse(new TextDecoder().decode(request.body.body));
  return isRecord(parsed) ? parsed : {};
};

const anthropicSuccess = (model: string): string =>
  [
    sseEvent({
      type: "message_start",
      message: { model, usage: { input_tokens: 1, output_tokens: 0 } },
    }),
    sseEvent({
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    }),
    sseEvent({
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "ok" },
    }),
    sseEvent({ type: "content_block_stop", index: 0 }),
    sseEvent({
      type: "message_delta",
      delta: { stop_reason: "end_turn" },
      usage: { output_tokens: 1 },
    }),
    sseEvent({ type: "message_stop" }),
  ].join("");

const responsesSuccess = (model = "auto"): string =>
  [
    sseEvent({ type: "response.created", response: { id: "resp_1", model } }),
    sseEvent({
      type: "response.completed",
      response: { model, status: "completed", output: [] },
    }),
    sseEvent("[DONE]"),
  ].join("");

const successFixture = (protocol: DirectApiConnection["protocol"], model = "auto"): string =>
  protocol === "anthropic"
    ? anthropicSuccess(model)
    : protocol === "openai-responses"
      ? responsesSuccess(model)
      : openaiSuccess(model);

const READ_TOOL = {
  name: "read_file",
  description: "Read a file",
  parameters: { type: "object", properties: {} },
};

const PROTOCOL_CONNECTIONS = [
  { protocol: "openai" as const, baseUrl: "https://api.test/v1" },
  { protocol: "openai-responses" as const, baseUrl: "https://api.test/v1" },
  { protocol: "anthropic" as const, baseUrl: "https://api.test/inference" },
];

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

const RESPONSES_TWO_TOOL_FIXTURE = [
  sseEvent({
    type: "response.created",
    model: "served",
    response: { id: "resp_1", model: "served" },
  }),
  sseEvent({
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "reasoning", id: "rs_1" },
  }),
  sseEvent({
    type: "response.reasoning_text.delta",
    item_id: "rs_1",
    output_index: 0,
    delta: "Think",
  }),
  sseEvent({
    type: "response.output_item.done",
    output_index: 0,
    item: {
      type: "reasoning",
      id: "rs_1",
      content: [{ type: "reasoning_text", text: "Think" }],
      summary: [],
      encrypted_content: "enc",
    },
  }),
  sseEvent({
    type: "response.output_item.added",
    output_index: 1,
    item: { type: "message", id: "msg_1", role: "assistant" },
  }),
  sseEvent({
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 1,
    delta: "Hi",
  }),
  sseEvent({
    type: "response.output_item.added",
    output_index: 2,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_a",
      name: "read_file",
      arguments: "",
    },
  }),
  sseEvent({
    type: "response.function_call_arguments.delta",
    item_id: "fc_1",
    output_index: 2,
    delta: '{"path":"a"}',
  }),
  sseEvent({
    type: "response.output_item.added",
    output_index: 3,
    item: {
      type: "function_call",
      id: "fc_2",
      call_id: "call_b",
      name: "list_files",
      arguments: "",
    },
  }),
  sseEvent({
    type: "response.function_call_arguments.delta",
    item_id: "fc_2",
    output_index: 3,
    delta: '{"path":"b"}',
  }),
  sseEvent({
    type: "response.output_text.done",
    item_id: "msg_1",
    output_index: 1,
    text: "Hi",
  }),
  sseEvent({
    type: "response.output_item.done",
    output_index: 2,
    item: {
      type: "function_call",
      id: "fc_1",
      call_id: "call_a",
      name: "read_file",
      arguments: '{"path":"a"}',
    },
  }),
  sseEvent({
    type: "response.output_item.done",
    output_index: 3,
    item: {
      type: "function_call",
      id: "fc_2",
      call_id: "call_b",
      name: "list_files",
      arguments: '{"path":"b"}',
    },
  }),
  sseEvent({
    type: "response.completed",
    model: "served",
    response: {
      status: "completed",
      model: "served",
      output: [],
      usage: {
        input_tokens: 10,
        input_tokens_details: { cached_tokens: 2 },
        output_tokens: 5,
        output_tokens_details: { reasoning_tokens: 3 },
      },
    },
  }),
  sseEvent("[DONE]"),
].join("");

const RESPONSES_EVENT_FIXTURE = [
  sseNamedEvent("response.created", {
    type: "response.created",
    response: { id: "resp_1", model: "served" },
  }),
  sseNamedEvent("response.output_item.added", {
    type: "response.output_item.added",
    output_index: 0,
    item: { type: "message", id: "msg_1", role: "assistant" },
  }),
  sseNamedEvent("response.output_text.delta", {
    type: "response.output_text.delta",
    item_id: "msg_1",
    output_index: 0,
    delta: "Hello",
  }),
  sseNamedEvent("response.output_text.done", {
    type: "response.output_text.done",
    item_id: "msg_1",
    output_index: 0,
    text: "Hello",
  }),
  sseNamedEvent("response.completed", {
    type: "response.completed",
    response: {
      status: "completed",
      model: "served",
      output: [],
      usage: { input_tokens: 3, output_tokens: 2 },
    },
  }),
].join("");

const doneOf = (events: ReadonlyArray<WireEvent>) => {
  const done = events.find(
    (event): event is Extract<WireEvent, { readonly type: "done" }> => event.type === "done",
  );
  assert.isDefined(done, "expected a done event");
  return done;
};

const retryOnce = (
  client: DirectApiClient,
  request: ModelRequest,
): Effect.Effect<ReadonlyArray<WireEvent>, DirectApiError> =>
  Effect.gen(function* () {
    const retries = yield* Queue.unbounded<WireRetry>();
    const fiber = yield* client
      .stream(request, (retry) => Queue.offer(retries, retry).pipe(Effect.asVoid))
      .pipe(Stream.runCollect, Effect.forkChild);
    const retry = yield* Queue.take(retries);
    yield* Effect.yieldNow;
    yield* TestClock.adjust(Duration.millis(retry.delayMs));
    return yield* Fiber.join(fiber);
  });

const errorAfter = (
  request: HttpClientRequest.HttpClientRequest,
  chunks: ReadonlyArray<Uint8Array>,
): HttpClientResponse.HttpClientResponse => {
  const queue = [...chunks];
  return HttpClientResponse.fromWeb(
    request,
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          const chunk = queue.shift();
          if (chunk !== undefined) controller.enqueue(chunk);
          else controller.error(new TypeError("connection reset"));
        },
      }),
      { status: 200, headers: { "content-type": "text/event-stream" } },
    ),
  );
};

const PROTOCOL_CASES = [
  {
    name: "OpenAI",
    protocol: "openai" as const,
    baseUrl: "https://api.test/v1",
    partial: sseEvent({
      model: "served",
      choices: [{ index: 0, delta: { content: "partial" } }],
    }),
    full: OPENAI_FIXTURE,
    expectedText: "Héllo 👋",
  },
  {
    name: "Anthropic",
    protocol: "anthropic" as const,
    baseUrl: "https://api.test/inference",
    partial: [
      sseEvent({
        type: "message_start",
        message: { model: "served", usage: { input_tokens: 1, output_tokens: 0 } },
      }),
      sseEvent({
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      }),
      sseEvent({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "partial" },
      }),
    ].join(""),
    full: ANTHROPIC_FIXTURE,
    expectedText: "Héllo 👋",
  },
  {
    name: "Responses",
    protocol: "openai-responses" as const,
    baseUrl: "https://api.test/v1",
    partial: [
      sseEvent({ type: "response.created", response: { id: "resp_1", model: "served" } }),
      sseEvent({
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_1", role: "assistant" },
      }),
      sseEvent({
        type: "response.output_text.delta",
        item_id: "msg_1",
        output_index: 0,
        delta: "partial",
      }),
    ].join(""),
    full: RESPONSES_EVENT_FIXTURE,
    expectedText: "Hello",
  },
];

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

describe("direct API Responses client", () => {
  it.effect("streams a Responses fixture with the Responses endpoint and body", () =>
    Effect.gen(function* () {
      const captured: { url?: string; body?: Record<string, unknown> } = {};
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          captured.url = request.url;
          captured.body = captureBody(request);
          return sseResponse(request, byteChunks(RESPONSES_TWO_TOOL_FIXTURE));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "openai-responses", baseUrl: "https://api.test/v1" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const events = yield* Stream.runCollect(client.stream(requestOf()));
      assert.equal(captured.url, "https://api.test/v1/responses");
      assert.equal(captured.body?.store, false);
      assert.deepEqual(captured.body?.include, ["reasoning.encrypted_content"]);
      assert.deepEqual(captured.body?.input, [
        { type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] },
      ]);
      const done = doneOf(events);
      assert.equal(done.text, "Hi");
      assert.equal(done.stopReason, "tool_calls");
      assert.deepEqual(done.reasoning, [
        { type: "encrypted", id: "rs_1", data: "enc", text: "Think" },
      ]);
      assert.deepEqual(done.toolCalls, [
        { id: "call_a", name: "read_file", arguments: '{"path":"a"}' },
        { id: "call_b", name: "list_files", arguments: '{"path":"b"}' },
      ]);
      assert.deepEqual(done.usage, {
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 2,
        reasoningTokens: 3,
      });
    }),
  );

  it.effect("decodes a Responses SSE stream split at every byte boundary", () =>
    Effect.gen(function* () {
      const bytes = encoder.encode(RESPONSES_TWO_TOOL_FIXTURE);
      let chunks: ReadonlyArray<Uint8Array> = [bytes];
      const layer = fakeLayer((request) => Effect.sync(() => sseResponse(request, chunks)));
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "openai-responses", baseUrl: "https://api.test/v1" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      for (let split = 0; split < bytes.length; split += 1) {
        chunks = split === 0 ? [bytes] : [bytes.slice(0, split), bytes.slice(split)];
        const events = yield* Stream.runCollect(client.stream(requestOf()));
        const done = doneOf(events);
        assert.equal(done.text, "Hi", `split ${split}`);
        assert.equal(done.stopReason, "tool_calls", `split ${split}`);
        assert.equal(done.toolCalls.length, 2, `split ${split}`);
      }
    }),
  );

  it.effect("decodes OpenAI event framing with no [DONE]", () =>
    Effect.gen(function* () {
      const layer = fakeLayer((request) =>
        Effect.sync(() => sseResponse(request, byteChunks(RESPONSES_EVENT_FIXTURE))),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "openai-responses", baseUrl: "https://api.test/v1" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const events = yield* Stream.runCollect(client.stream(requestOf()));
      const done = doneOf(events);
      assert.equal(done.text, "Hello");
      assert.equal(done.stopReason, "stop");
      assert.deepEqual(done.usage, {
        inputTokens: 3,
        outputTokens: 2,
        cachedInputTokens: 0,
        reasoningTokens: 0,
      });
    }),
  );

  it.effect("maps a response.failed event to the errors.ts kind", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          return sseResponse(
            request,
            byteChunks(
              sseEvent({
                type: "response.failed",
                response: { error: { code: "permission_denied", message: "no access" } },
              }),
            ),
          );
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "openai-responses", baseUrl: "https://api.test/v1" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(Stream.runCollect(client.stream(requestOf())));
      assert.equal(attempts, 1);
      assert.equal(error.kind, "permission");
      assert.include(error.detail, "no access");
    }),
  );
});

describe("direct API request ladder", () => {
  it.effect("tries Anthropic effort, budget, plain and no-image rungs in order", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          bodies.push(captureBody(request));
          if (bodies.length < 4) {
            return jsonResponse(request, 400, {
              error: { message: `bad ${bodies.length}` },
            });
          }
          return sseResponse(request, byteChunks(anthropicSuccess("served")));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const request: ModelRequest = {
        ...requestOf(),
        model: "served",
        currentTurnStart: 1,
        effort: "high",
        images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]),
        entries: [
          {
            role: "user",
            text: "look",
            images: [{ key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 }],
          },
          {
            role: "assistant",
            text: "",
            reasoning: [{ type: "thinking", text: "think", signature: "sig" }],
            toolCalls: [{ id: "call_1", name: "read", arguments: "{}" }],
          },
        ],
      };
      const events = yield* Stream.runCollect(client.stream(request));
      assert.equal(doneOf(events).stopReason, "stop");
      assert.lengthOf(bodies, 4);
      assert.deepEqual(bodies[0]?.thinking, { type: "adaptive" });
      assert.deepEqual(bodies[0]?.output_config, { effort: "high" });
      assert.deepEqual(bodies[1]?.thinking, { type: "enabled", budget_tokens: 16000 });
      assert.isUndefined(bodies[1]?.output_config);
      assert.isUndefined(bodies[2]?.thinking);
      assert.isUndefined(bodies[2]?.output_config);
      assert.include(JSON.stringify(bodies[2]?.messages), '"type":"image"');
      assert.notInclude(JSON.stringify(bodies[2]?.messages), '"type":"thinking"');
      assert.notInclude(JSON.stringify(bodies[3]?.messages), '"type":"image"');
      assert.include(
        JSON.stringify(bodies[3]?.messages),
        "[Image a.png is not available to this model.]",
      );
    }),
  );

  it.effect("tries OpenAI effort, plain and no-image rungs in order", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const success = [
        sseEvent({ model: "served", choices: [{ index: 0, delta: { content: "ok" } }] }),
        sseEvent({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
        sseEvent("[DONE]"),
      ].join("");
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          bodies.push(captureBody(request));
          if (bodies.length < 3) {
            return jsonResponse(request, 400, { error: { message: `bad ${bodies.length}` } });
          }
          return sseResponse(request, byteChunks(success));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const request: ModelRequest = {
        ...requestOf(),
        effort: "low",
        images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]),
        entries: [
          {
            role: "user",
            text: "look",
            images: [{ key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 }],
          },
        ],
      };
      yield* Stream.runCollect(client.stream(request));
      assert.lengthOf(bodies, 3);
      assert.equal(bodies[0]?.reasoning_effort, "low");
      assert.include(JSON.stringify(bodies[0]?.messages), '"type":"image_url"');
      assert.isUndefined(bodies[1]?.reasoning_effort);
      assert.include(JSON.stringify(bodies[1]?.messages), '"type":"image_url"');
      assert.isUndefined(bodies[2]?.reasoning_effort);
      assert.notInclude(JSON.stringify(bodies[2]?.messages), '"type":"image_url"');
      assert.include(
        JSON.stringify(bodies[2]?.messages),
        "[Image a.png is not available to this model.]",
      );
    }),
  );

  it.effect("tries Responses include, plain and no-image rungs in order", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const success = [
        sseEvent({ type: "response.created", response: { model: "auto" } }),
        sseEvent({
          type: "response.completed",
          response: { model: "auto", status: "completed", output: [] },
        }),
        sseEvent("[DONE]"),
      ].join("");
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          bodies.push(captureBody(request));
          if (bodies.length < 3) {
            return jsonResponse(request, 400, { error: { message: `bad ${bodies.length}` } });
          }
          return sseResponse(request, byteChunks(success));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "openai-responses", baseUrl: "https://api.test/v1" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const request: ModelRequest = {
        ...requestOf(),
        images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]),
        entries: [
          {
            role: "user",
            text: "look",
            images: [{ key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 }],
          },
        ],
      };
      yield* Stream.runCollect(client.stream(request));
      assert.lengthOf(bodies, 3);
      assert.deepEqual(bodies[0]?.include, ["reasoning.encrypted_content"]);
      assert.include(JSON.stringify(bodies[0]?.input), '"type":"input_image"');
      assert.isUndefined(bodies[1]?.include);
      assert.include(JSON.stringify(bodies[1]?.input), '"type":"input_image"');
      assert.isUndefined(bodies[2]?.include);
      assert.notInclude(JSON.stringify(bodies[2]?.input), '"type":"input_image"');
      assert.include(
        JSON.stringify(bodies[2]?.input),
        "[Image a.png is not available to this model.]",
      );
    }),
  );

  it.effect("returns a later rung's other error and the first invalid_request when all fail", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          if (attempts === 1) {
            return jsonResponse(request, 400, { error: { message: "first bad" } });
          }
          return jsonResponse(request, 401, { error: { message: `bad key ${KEY}` } });
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const auth = yield* Effect.flip(
        Stream.runCollect(client.stream({ ...requestOf(), effort: "low" })),
      );
      assert.equal(attempts, 2);
      assert.equal(auth.kind, "auth");
      assert.notInclude(auth.detail, KEY);

      let allAttempts = 0;
      const allLayer = fakeLayer((request) =>
        Effect.sync(() => {
          allAttempts += 1;
          return jsonResponse(request, 400, { error: { message: `attempt ${allAttempts}` } });
        }),
      );
      const allClient = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(allLayer));
      const invalid = yield* Effect.flip(
        Stream.runCollect(allClient.stream({ ...requestOf(), effort: "low" })),
      );
      assert.equal(allAttempts, 2);
      assert.equal(invalid.kind, "invalid_request");
      assert.include(invalid.detail, "attempt 1");
    }),
  );

  it.effect("does not ladder on context_overflow", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          return jsonResponse(request, 400, {
            error: { code: "context_length_exceeded", message: "too long" },
          });
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(
        Stream.runCollect(
          client.stream({
            ...requestOf(),
            effort: "low",
            images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]),
          }),
        ),
      );
      assert.equal(attempts, 1);
      assert.equal(error.kind, "context_overflow");
      assert.equal(
        error.detail,
        "This conversation no longer fits the model's context window, even after compacting it. Start a new thread, or pick a model with a larger window.",
      );
    }),
  );

  it.effect("does not ladder after the first event", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const partial = sseEvent({
        model: "served",
        choices: [{ index: 0, delta: { content: "partial" } }],
      });
      const failure = sseEvent({
        type: "error",
        error: { type: "invalid_request_error", message: "bad" },
      });
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          return sseResponse(request, [encoder.encode(partial), encoder.encode(failure)]);
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(
        Stream.runCollect(client.stream({ ...requestOf(), effort: "low" })),
      );
      assert.equal(attempts, 1);
      assert.equal(error.kind, "invalid_request");
    }),
  );

  it.effect(
    "remembers the working rung only when the served model matches the requested model",
    () =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            const body = captureBody(request);
            bodies.push(body);
            const thinking = isRecord(body.thinking) ? body.thinking : undefined;
            if (thinking?.type === "adaptive") {
              return jsonResponse(request, 400, { error: { message: "adaptive rejected" } });
            }
            return sseResponse(request, byteChunks(anthropicSuccess("model-x")));
          }),
        );
        const client = yield* makeDirectApiClient(
          connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
          { redact: makeRedactor([KEY]) },
        ).pipe(Effect.provide(layer));
        const request: ModelRequest = { ...requestOf(), model: "model-x", effort: "high" };
        yield* Stream.runCollect(client.stream(request));
        assert.lengthOf(bodies, 2);
        bodies.length = 0;
        yield* Stream.runCollect(client.stream(request));
        assert.lengthOf(bodies, 1);
        assert.deepEqual(bodies[0]?.thinking, { type: "enabled", budget_tokens: 16000 });
      }),
  );

  it.effect.each([
    {
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      limit: "low" as const,
      fixture: anthropicSuccess("auto"),
      expected: [
        { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
        { thinking: { type: "enabled", budget_tokens: 2048 } },
        { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
      ],
    },
    {
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      limit: "off" as const,
      fixture: anthropicSuccess("auto"),
      expected: [
        { thinking: { type: "disabled" } },
        { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
        { thinking: { type: "enabled", budget_tokens: 2048 } },
        { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
      ],
    },
    {
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      limit: "low" as const,
      fixture: openaiSuccess("auto"),
      expected: [{ reasoning_effort: "low" }, { reasoning_effort: "high" }],
    },
    {
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      limit: "off" as const,
      fixture: openaiSuccess("auto"),
      expected: [
        { reasoning_effort: "none" },
        { reasoning_effort: "low" },
        { reasoning_effort: "high" },
      ],
    },
    {
      protocol: "openai-responses" as const,
      baseUrl: "https://api.test/v1",
      limit: "low" as const,
      fixture: sseEvent({
        type: "response.completed",
        response: { model: "auto", status: "completed", output: [] },
      }),
      expected: [
        { reasoning: { effort: "low", summary: "auto" } },
        { reasoning: { effort: "high", summary: "auto" } },
      ],
    },
    {
      protocol: "openai-responses" as const,
      baseUrl: "https://api.test/v1",
      limit: "off" as const,
      fixture: sseEvent({
        type: "response.completed",
        response: { model: "auto", status: "completed", output: [] },
      }),
      expected: [
        { reasoning: { effort: "none", summary: "auto" } },
        { reasoning: { effort: "low", summary: "auto" } },
        { reasoning: { effort: "high", summary: "auto" } },
      ],
    },
  ])(
    "tries $protocol $limit reasoning-limit rungs before the normal ladder",
    ({ protocol, baseUrl, limit, fixture, expected }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        let calls = 0;
        let rejectUntil = expected.length - 1;
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            bodies.push(captureBody(request));
            calls += 1;
            if (calls <= rejectUntil) {
              return jsonResponse(request, 400, { error: { message: `reject ${calls}` } });
            }
            return sseResponse(request, byteChunks(fixture));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        yield* Stream.runCollect(
          client.stream({ ...requestOf(), effort: "high", reasoningLimit: limit }),
        );
        assert.lengthOf(bodies, expected.length);
        for (let index = 0; index < expected.length; index += 1) {
          assert.deepEqual(reasoningBody(bodies[index]!), expected[index], `body ${index}`);
        }
        bodies.length = 0;
        calls = 0;
        rejectUntil = 0;
        yield* Stream.runCollect(client.stream(requestOf({ effort: "high" })));
        assert.lengthOf(bodies, 1);
        assert.deepEqual(reasoningBody(bodies[0]!), expected[expected.length - 1]);
      }),
  );

  it.effect.each([
    {
      name: "removes the low adaptive duplicate and keeps the budget fallback",
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      request: { effort: "low", reasoningLimit: "low" },
      expected: [
        { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
        { thinking: { type: "enabled", budget_tokens: 2048 } },
        {},
      ],
    },
    {
      name: "deduplicates equal low and high budgets",
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      request: { effort: "high", reasoningLimit: "low", maxOutputTokens: 4096 },
      expected: [
        { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
        { thinking: { type: "enabled", budget_tokens: 2048 } },
        { thinking: { type: "adaptive" }, output_config: { effort: "high" } },
        {},
      ],
    },
  ] as const)(
    "sends each distinct reasoning-limit rung once in order: $name",
    ({ protocol, baseUrl, request, expected }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((httpRequest) =>
          Effect.sync(() => {
            bodies.push(captureBody(httpRequest));
            return jsonResponse(httpRequest, 400, {
              error: { message: `reject ${bodies.length}` },
            });
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        const error = yield* Effect.flip(
          Stream.runCollect(client.stream({ ...requestOf(), ...request })),
        );
        assert.equal(error.kind, "invalid_request");
        assert.lengthOf(bodies, expected.length);
        for (let index = 0; index < expected.length; index += 1) {
          assert.deepEqual(reasoningBody(bodies[index]!), expected[index], `body ${index}`);
        }
      }),
  );

  it.effect("remembers the budget stage after a low-limit success", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          const thinking = isRecord(body.thinking) ? body.thinking : undefined;
          if (thinking?.type === "adaptive") {
            return jsonResponse(request, 400, { error: { message: "adaptive rejected" } });
          }
          return sseResponse(request, byteChunks(anthropicSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      yield* Stream.runCollect(
        client.stream({ ...requestOf(), effort: "low", reasoningLimit: "low" }),
      );
      assert.lengthOf(bodies, 2);
      assert.deepEqual(reasoningBody(bodies[0]!), {
        thinking: { type: "adaptive" },
        output_config: { effort: "low" },
      });
      assert.deepEqual(reasoningBody(bodies[1]!), {
        thinking: { type: "enabled", budget_tokens: 2048 },
      });

      bodies.length = 0;
      yield* Stream.runCollect(client.stream({ ...requestOf(), effort: "low" }));
      assert.lengthOf(bodies, 1);
      assert.deepEqual(reasoningBody(bodies[0]!), {
        thinking: { type: "enabled", budget_tokens: 2048 },
      });
    }),
  );

  it.effect("keeps a learned budget rung across effort-none ladders", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      let rejectDisabled = false;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          const thinking = isRecord(body.thinking) ? body.thinking : undefined;
          if (bodies.length === 1 && thinking?.type === "adaptive") {
            return jsonResponse(request, 400, { error: { message: "adaptive rejected" } });
          }
          if (rejectDisabled && thinking?.type === "disabled") {
            return jsonResponse(request, 400, { error: { message: "disabled rejected" } });
          }
          return sseResponse(request, byteChunks(anthropicSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      yield* Stream.runCollect(client.stream({ ...requestOf(), effort: "high" }));
      assert.lengthOf(bodies, 2);
      assert.deepEqual(reasoningBody(bodies[1]!), {
        thinking: { type: "enabled", budget_tokens: 16000 },
      });

      bodies.length = 0;
      yield* Stream.runCollect(client.stream({ ...requestOf(), effort: "none" }));
      assert.lengthOf(bodies, 1);
      assert.deepEqual(reasoningBody(bodies[0]!), { thinking: { type: "disabled" } });

      bodies.length = 0;
      yield* Stream.runCollect(client.stream({ ...requestOf(), effort: "high" }));
      assert.lengthOf(bodies, 1);
      assert.deepEqual(reasoningBody(bodies[0]!), {
        thinking: { type: "enabled", budget_tokens: 16000 },
      });

      bodies.length = 0;
      rejectDisabled = true;
      yield* Stream.runCollect(client.stream({ ...requestOf(), effort: "none" }));
      assert.lengthOf(bodies, 2);
      assert.deepEqual(reasoningBody(bodies[0]!), { thinking: { type: "disabled" } });
      assert.deepEqual(reasoningBody(bodies[1]!), {});

      bodies.length = 0;
      rejectDisabled = false;
      yield* Stream.runCollect(client.stream({ ...requestOf(), effort: "high" }));
      assert.lengthOf(bodies, 1);
      assert.deepEqual(reasoningBody(bodies[0]!), {
        thinking: { type: "enabled", budget_tokens: 16000 },
      });
    }),
  );

  it.effect("does not remember a reasoning-limit rung that succeeds", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      let calls = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          bodies.push(captureBody(request));
          calls += 1;
          if (calls === 1) {
            return jsonResponse(request, 400, { error: { message: "adaptive rejected" } });
          }
          return sseResponse(request, byteChunks(anthropicSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      yield* Stream.runCollect(
        client.stream({ ...requestOf(), effort: "high", reasoningLimit: "low" }),
      );
      assert.lengthOf(bodies, 2);
      assert.deepEqual(bodies[1]?.thinking, { type: "enabled", budget_tokens: 2048 });
      bodies.length = 0;
      calls = 1;
      yield* Stream.runCollect(client.stream(requestOf({ effort: "high" })));
      assert.lengthOf(bodies, 1);
      assert.deepEqual(bodies[0]?.thinking, { type: "adaptive" });
      assert.deepEqual(bodies[0]?.output_config, { effort: "high" });
    }),
  );

  it.effect.each([
    {
      name: "Anthropic corrects max_tokens after a cap error on the first rung",
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      request: { effort: "high", maxOutputTokens: 32_000 },
      errors: [
        "max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens for claude-3-5-haiku",
      ],
      expected: [
        {
          max_tokens: 32_000,
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
        },
        {
          max_tokens: 8192,
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
        },
      ],
    },
    {
      name: "OpenAI corrects max_tokens after a cap error on the first rung",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      request: { maxOutputTokens: 32_000 },
      errors: [
        "max_tokens is too large: 32000. This model supports at most 16384 completion tokens.",
      ],
      expected: [{ max_tokens: 32_000 }, { max_tokens: 16384 }],
    },
    {
      name: "corrects max_tokens when a cap error appears on a later rung",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      request: { effort: "high", reasoningLimit: "off", maxOutputTokens: 32_000 },
      errors: [
        "first rung rejected",
        "max_tokens is too large: 32000. This model supports at most 16384 completion tokens.",
      ],
      expected: [
        { max_tokens: 32_000, reasoning_effort: "none" },
        { max_tokens: 32_000, reasoning_effort: "low" },
        { max_tokens: 16384, reasoning_effort: "none" },
      ],
    },
    {
      name: "does not correct max_tokens for a thinking budget error",
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      request: { effort: "high", maxOutputTokens: 32_000 },
      errors: ["`max_tokens` must be greater than `thinking.budget_tokens`"],
      expected: [
        {
          max_tokens: 32_000,
          thinking: { type: "adaptive" },
          output_config: { effort: "high" },
        },
        {
          max_tokens: 32_000,
          thinking: { type: "enabled", budget_tokens: 16000 },
        },
      ],
    },
    {
      name: "ignores digits in model names when correcting max_tokens",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      request: { maxOutputTokens: 32_000 },
      errors: [
        "max_tokens is too large for models deepseek-v4p1-flash-1214-ultrafast, gpt-4.1-2025-04-14 and accounts/fireworks/models/llama-8192b",
      ],
      expected: [{ max_tokens: 32_000 }, {}],
    },
    {
      name: "corrects max_tokens when the error names a thinking model",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      request: { maxOutputTokens: 32_000 },
      errors: [
        "max_tokens is too large: 32000 for kimi-k2-thinking; this model supports at most 16384 completion tokens.",
      ],
      expected: [{ max_tokens: 32_000 }, { max_tokens: 16384 }],
    },
    {
      name: "corrects max_tokens from a number ending a sentence",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      request: { maxOutputTokens: 32_000 },
      errors: ["max_tokens is too large. This model supports at most 16384."],
      expected: [{ max_tokens: 32_000 }, { max_tokens: 16384 }],
    },
    {
      name: "ignores a provider label with a port when correcting max_tokens",
      protocol: "openai" as const,
      baseUrl: "http://localhost:11434/v1",
      label: "localhost:11434",
      request: { maxOutputTokens: 32_000 },
      errors: ["max_tokens: 32000 > 8192"],
      expected: [{ max_tokens: 32_000 }, { max_tokens: 8192 }],
    },
    {
      name: "ignores a provider label containing budget when correcting max_tokens",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      label: "budget-router",
      request: { maxOutputTokens: 32_000 },
      errors: ["max_tokens: 32000 > 8192"],
      expected: [{ max_tokens: 32_000 }, { max_tokens: 8192 }],
    },
  ] as const)("max_tokens fallback: $name", (entry) =>
    Effect.gen(function* () {
      const { protocol, baseUrl, request, errors, expected } = entry;
      const label = "label" in entry ? entry.label : undefined;
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((httpRequest) =>
        Effect.sync(() => {
          const body = captureBody(httpRequest);
          bodies.push(body);
          const error = errors[bodies.length - 1];
          if (error !== undefined) {
            return jsonResponse(httpRequest, 400, { error: { message: error } });
          }
          const fixture =
            protocol === "anthropic" ? anthropicSuccess("auto") : openaiSuccess("auto");
          return sseResponse(httpRequest, byteChunks(fixture));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol, baseUrl, ...(label === undefined ? {} : { label }) }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const events = yield* Stream.runCollect(client.stream({ ...requestOf(), ...request }));
      assert.equal(doneOf(events).stopReason, "stop");
      assert.lengthOf(bodies, expected.length);
      for (let index = 0; index < expected.length; index += 1) {
        const body = bodies[index]!;
        const picked = {
          ...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
          ...reasoningBody(body),
        };
        assert.deepEqual(picked, expected[index], `body ${index}`);
      }
    }),
  );

  it.effect("does not remember a rung when a router serves another model", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          const body = captureBody(request);
          const thinking = isRecord(body.thinking) ? body.thinking : undefined;
          if (thinking?.type === "adaptive") {
            return jsonResponse(request, 400, { error: { message: "adaptive rejected" } });
          }
          return sseResponse(request, byteChunks(anthropicSuccess("other-served")));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      const request: ModelRequest = { ...requestOf(), model: "model-z", effort: "high" };
      yield* Stream.runCollect(client.stream(request));
      assert.equal(attempts, 2);
      yield* Stream.runCollect(client.stream(request));
      assert.equal(attempts, 4);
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

  it.effect.each(PROTOCOL_CASES)(
    "recovers $name streams from drops, damage and late connection errors",
    ({ protocol, baseUrl, partial, full, expectedText }) =>
      Effect.gen(function* () {
        const connection = connectionOf({ protocol, baseUrl });
        const makeClient = (
          handler: (
            request: HttpClientRequest.HttpClientRequest,
            signal: AbortSignal,
          ) => Effect.Effect<HttpClientResponse.HttpClientResponse>,
        ) =>
          makeDirectApiClient(connection, { redact: makeRedactor([KEY]) }).pipe(
            Effect.provide(fakeLayer(handler)),
          );

        let dropAttempts = 0;
        const dropClient = yield* makeClient((request) =>
          Effect.sync(() => {
            dropAttempts += 1;
            return dropAttempts === 1
              ? sseResponse(request, byteChunks(partial))
              : sseResponse(request, byteChunks(full));
          }),
        );
        const events = yield* retryOnce(dropClient, requestOf());
        assert.equal(dropAttempts, 2);
        assert.equal(events.filter((event) => event.type === "restart").length, 1);
        assert.equal(events.filter((event) => event.type === "done").length, 1);
        assert.equal(doneOf(events).text, expectedText);
        assert.isAbove(
          events.findIndex((event) => event.type === "restart"),
          events.findIndex((event) => event.type === "text"),
        );
        assert.isBelow(
          events.findIndex((event) => event.type === "restart"),
          events.findIndex((event) => event.type === "done"),
        );

        let damagedAttempts = 0;
        const damagedClient = yield* makeClient((request) =>
          Effect.sync(() => {
            damagedAttempts += 1;
            return damagedAttempts === 1
              ? sseResponse(request, byteChunks("data: {not-json\n\n"))
              : sseResponse(request, byteChunks(full));
          }),
        );
        const damagedEvents = yield* retryOnce(damagedClient, requestOf());
        assert.equal(damagedAttempts, 2);
        assert.equal(doneOf(damagedEvents).text, expectedText);
        assert.isFalse(damagedEvents.some((event) => event.type === "restart"));

        let trailingDamageAttempts = 0;
        const trailingDamageClient = yield* makeClient((request) =>
          Effect.sync(() => {
            trailingDamageAttempts += 1;
            return sseResponse(request, byteChunks(`${full}data: {not-json\n\n`));
          }),
        );
        const trailingDamageEvents = yield* Stream.runCollect(
          trailingDamageClient.stream(requestOf()),
        );
        assert.equal(trailingDamageAttempts, 1);
        assert.equal(doneOf(trailingDamageEvents).text, expectedText);

        const errorClient = yield* makeClient((request) =>
          Effect.sync(() => errorAfter(request, byteChunks(full))),
        );
        const errorEvents = yield* Stream.runCollect(errorClient.stream(requestOf()));
        assert.equal(doneOf(errorEvents).text, expectedText);

        const hangingClient = yield* makeClient((request) =>
          Effect.sync(() => hangingSseResponse(request, byteChunks(full))),
        );
        const hangingEvents = yield* Stream.runCollect(hangingClient.stream(requestOf()));
        assert.equal(doneOf(hangingEvents).text, expectedText);

        let sixAttempts = 0;
        const sixClient = yield* makeClient((request) =>
          Effect.sync(() => {
            sixAttempts += 1;
            return sseResponse(request, byteChunks(partial));
          }),
        );
        const retries = yield* Queue.unbounded<WireRetry>();
        const fiber = yield* sixClient
          .stream(requestOf(), (retry) => Queue.offer(retries, retry).pipe(Effect.asVoid))
          .pipe(Stream.runCollect, Effect.flip, Effect.forkChild);
        for (let index = 0; index < 5; index += 1) {
          const retry = yield* Queue.take(retries);
          assert.equal(retry.attempt, index + 1);
          yield* Effect.yieldNow;
          yield* TestClock.adjust(Duration.millis(retry.delayMs));
        }
        const error = yield* Fiber.join(fiber);
        assert.equal(sixAttempts, 6);
        assert.equal(error.kind, "network");
        assert.isTrue(error.retryable);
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

  it.effect("reads max_tokens as an Anthropic output cap, not a context window", () =>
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
      assert.deepEqual(models, [
        { id: "model-a", maxOutputTokens: 8192 },
        { id: "model-b", contextWindow: 100_000, maxOutputTokens: 8192 },
      ]);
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

  it.effect("times out a quiet stream after five minutes without bytes and retries", () =>
    Effect.gen(function* () {
      const first = sseEvent({
        model: "glm-5p3",
        choices: [{ index: 0, delta: { content: "first" } }],
      });
      const seen = yield* Deferred.make<void>();
      const retries = yield* Queue.unbounded<WireRetry>();
      let attempts = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          return attempts === 1
            ? hangingSseResponse(request, byteChunks(first))
            : sseResponse(request, byteChunks(OPENAI_FIXTURE));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const fiber = yield* client
        .stream(requestOf(), (retry) => Queue.offer(retries, retry).pipe(Effect.asVoid))
        .pipe(
          Stream.tap((event) =>
            event.type === "text"
              ? Deferred.succeed(seen, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
          Stream.runCollect,
          Effect.forkChild,
        );
      yield* Deferred.await(seen);
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 minutes");
      const retry = yield* Queue.take(retries);
      assert.equal(retry.error.kind, "timeout");
      assert.isTrue(retry.error.retryable);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.millis(retry.delayMs));
      const events = yield* Fiber.join(fiber);
      assert.equal(attempts, 2);
      assert.equal(doneOf(events).stopReason, "tool_calls");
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

describe("direct API tool choice, token fields and model metadata", () => {
  it.effect.each(PROTOCOL_CONNECTIONS)(
    "sends tool_choice none for $protocol only when tools are listed",
    ({ protocol, baseUrl }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            bodies.push(captureBody(request));
            return sseResponse(request, byteChunks(successFixture(protocol)));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        yield* Stream.runCollect(
          client.stream({ ...requestOf(), tools: [READ_TOOL], toolChoice: "none" }),
        );
        yield* Stream.runCollect(client.stream({ ...requestOf(), toolChoice: "none" }));
        assert.deepEqual(
          bodies[0]?.tool_choice,
          protocol === "anthropic" ? { type: "none" } : "none",
        );
        assert.isUndefined(bodies[1]?.tool_choice);
      }),
  );

  it.effect.each([
    {
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      expectedReasoning: { reasoning_effort: "low" },
    },
    {
      protocol: "openai-responses" as const,
      baseUrl: "https://api.test/v1",
      expectedReasoning: { reasoning: { effort: "low", summary: "auto" } },
    },
    {
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      expectedReasoning: { thinking: { type: "adaptive" }, output_config: { effort: "low" } },
    },
  ])(
    "retries a 400 without tool_choice on the same rung for $protocol and remembers it",
    ({ protocol, baseUrl, expectedReasoning }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            bodies.push(captureBody(request));
            if (bodies.length === 1) {
              return jsonResponse(request, 400, {
                error: { message: "tool_choice is not supported" },
              });
            }
            return sseResponse(request, byteChunks(successFixture(protocol)));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        const request: ModelRequest = {
          ...requestOf(),
          tools: [READ_TOOL],
          toolChoice: "none",
          effort: "low",
        };
        yield* Stream.runCollect(client.stream(request));
        assert.lengthOf(bodies, 2);
        assert.deepEqual(
          bodies[0]?.tool_choice,
          protocol === "anthropic" ? { type: "none" } : "none",
        );
        assert.isUndefined(bodies[1]?.tool_choice);
        assert.deepEqual(reasoningBody(bodies[1]!), expectedReasoning);
        yield* Stream.runCollect(client.stream(request));
        assert.lengthOf(bodies, 3);
        assert.isUndefined(bodies[2]?.tool_choice);
        assert.deepEqual(reasoningBody(bodies[2]!), expectedReasoning);
      }),
  );

  it.effect.each(PROTOCOL_CONNECTIONS)(
    "drops tool_choice in a last resort after unspecific 400s for $protocol and remembers it",
    ({ protocol, baseUrl }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            const body = captureBody(request);
            bodies.push(body);
            if (body.tool_choice !== undefined) {
              return jsonResponse(request, 400, { error: { message: "invalid request body" } });
            }
            return sseResponse(request, byteChunks(successFixture(protocol)));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        const request: ModelRequest = {
          ...requestOf(),
          tools: [READ_TOOL],
          toolChoice: "none",
        };
        yield* Stream.runCollect(client.stream(request));
        const firstRun = bodies.length;
        assert.isAtLeast(firstRun, 2);
        assert.deepEqual(
          bodies[0]?.tool_choice,
          protocol === "anthropic" ? { type: "none" } : "none",
        );
        assert.isUndefined(bodies[firstRun - 1]?.tool_choice);
        yield* Stream.runCollect(client.stream(request));
        assert.lengthOf(bodies, firstRun + 1);
        assert.isUndefined(bodies[firstRun]?.tool_choice);
      }),
  );

  it.effect(
    "keeps tool_choice through the ladder when an endpoint rejects only reasoning_effort",
    () =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            const body = captureBody(request);
            bodies.push(body);
            if (body.reasoning_effort !== undefined) {
              return jsonResponse(request, 400, { error: { message: "bad reasoning field" } });
            }
            return sseResponse(request, byteChunks(openaiSuccess("auto")));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf(), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        const request: ModelRequest = {
          ...requestOf(),
          tools: [READ_TOOL],
          toolChoice: "none",
          effort: "low",
        };
        yield* Stream.runCollect(client.stream(request));
        assert.lengthOf(bodies, 2);
        assert.equal(bodies[0]?.reasoning_effort, "low");
        assert.equal(bodies[0]?.tool_choice, "none");
        assert.isUndefined(bodies[1]?.reasoning_effort);
        assert.equal(bodies[1]?.tool_choice, "none");
        yield* Stream.runCollect(
          client.stream({ ...requestOf(), tools: [READ_TOOL], toolChoice: "none" }),
        );
        assert.lengthOf(bodies, 3);
        assert.equal(bodies[2]?.tool_choice, "none");
      }),
  );

  it.effect("switches max_tokens to max_completion_tokens, remembers it and self-corrects", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      let rejectMaxTokens = true;
      let rejectMaxCompletionTokens = false;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          if (rejectMaxTokens && body.max_tokens !== undefined) {
            return jsonResponse(request, 400, {
              error: { message: "Unsupported parameter: max_tokens" },
            });
          }
          if (rejectMaxCompletionTokens && body.max_completion_tokens !== undefined) {
            return jsonResponse(request, 400, {
              error: {
                message:
                  "Unsupported parameter: 'max_completion_tokens' is not supported with this model. Use 'max_tokens' instead.",
              },
            });
          }
          return sseResponse(request, byteChunks(openaiSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const request = { ...requestOf(), maxOutputTokens: 4096 };
      yield* Stream.runCollect(client.stream(request));
      assert.lengthOf(bodies, 2);
      assert.equal(bodies[0]?.max_tokens, 4096);
      assert.isUndefined(bodies[0]?.max_completion_tokens);
      assert.equal(bodies[1]?.max_completion_tokens, 4096);
      assert.isUndefined(bodies[1]?.max_tokens);

      rejectMaxTokens = false;
      rejectMaxCompletionTokens = true;
      yield* Stream.runCollect(client.stream(request));
      assert.lengthOf(bodies, 4);
      assert.equal(bodies[2]?.max_completion_tokens, 4096);
      assert.equal(bodies[3]?.max_tokens, 4096);
      assert.isUndefined(bodies[3]?.max_completion_tokens);

      rejectMaxCompletionTokens = false;
      yield* Stream.runCollect(client.stream(request));
      assert.lengthOf(bodies, 5);
      assert.equal(bodies[4]?.max_tokens, 4096);
    }),
  );

  it.effect("sends no cap when both max tokens fields are rejected", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          if (body.max_tokens !== undefined) {
            return jsonResponse(request, 400, {
              error: { message: "Unsupported parameter: max_tokens" },
            });
          }
          if (body.max_completion_tokens !== undefined) {
            return jsonResponse(request, 400, {
              error: { message: "Unsupported parameter: max_completion_tokens" },
            });
          }
          return sseResponse(request, byteChunks(openaiSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const done = doneOf(
        yield* Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens: 4096 })),
      );
      assert.lengthOf(bodies, 3);
      assert.equal(bodies[0]?.max_tokens, 4096);
      assert.equal(bodies[1]?.max_completion_tokens, 4096);
      assert.isUndefined(bodies[2]?.max_tokens);
      assert.isUndefined(bodies[2]?.max_completion_tokens);
      assert.isUndefined(done.outputCap);
    }),
  );

  it.effect.each([
    {
      name: "corrects the cap after a field change",
      errors: [
        "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
        "max_tokens and max_completion_tokens are too large: 32000. This model supports at most 16384 completion tokens.",
      ],
      expected: [
        { max_tokens: 32000 },
        { max_completion_tokens: 32000 },
        { max_completion_tokens: 16384 },
      ],
    },
    {
      name: "treats a too-large message naming both fields as a cap error",
      errors: [
        "max_tokens and max_completion_tokens are too large: 32000. This model supports at most 16384 completion tokens.",
      ],
      expected: [{ max_tokens: 32000 }, { max_tokens: 16384 }],
    },
  ] as const)("max tokens field and cap: $name", ({ errors, expected }) =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          const error = errors[bodies.length - 1];
          if (error !== undefined) {
            return jsonResponse(request, 400, { error: { message: error } });
          }
          return sseResponse(request, byteChunks(openaiSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      yield* Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens: 32_000 }));
      assert.lengthOf(bodies, expected.length);
      for (let index = 0; index < expected.length; index += 1) {
        const body = bodies[index]!;
        const picked = {
          ...(body.max_tokens !== undefined ? { max_tokens: body.max_tokens } : {}),
          ...(body.max_completion_tokens !== undefined
            ? { max_completion_tokens: body.max_completion_tokens }
            : {}),
        };
        assert.deepEqual(picked, expected[index], `body ${index}`);
      }
    }),
  );

  it.effect("surfaces an unrelated persistent 400 after correcting max_tokens", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          if (body.max_tokens !== undefined) {
            return jsonResponse(request, 400, {
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            });
          }
          return jsonResponse(request, 400, { error: { message: "unrelated persistent failure" } });
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(
        Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens: 4096 })),
      );
      assert.lengthOf(bodies, 2);
      assert.equal(error.kind, "invalid_request");
      assert.include(error.detail, "unrelated persistent failure");
      assert.notInclude(error.detail, "max_tokens");
    }),
  );

  it.effect("reads output caps from OpenAI model metadata", () =>
    Effect.gen(function* () {
      const layer = fakeLayer((request) =>
        Effect.sync(() =>
          jsonResponse(request, 200, {
            data: [
              { id: "out", max_output_tokens: 8192 },
              { id: "comp", max_completion_tokens: 4096 },
              { id: "top-comp", top_provider: { max_completion_tokens: 2048 } },
              { id: "top-out", top_provider: { max_output_tokens: 1024 } },
              { id: "bare" },
            ],
          }),
        ),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const models = yield* client.listModels;
      assert.deepEqual(models, [
        { id: "out", maxOutputTokens: 8192 },
        { id: "comp", maxOutputTokens: 4096 },
        { id: "top-comp", maxOutputTokens: 2048 },
        { id: "top-out", maxOutputTokens: 1024 },
        { id: "bare" },
      ]);
    }),
  );

  it.effect.each([
    {
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      metadataKey: "max_output_tokens",
      capField: "max_tokens",
      defaultLowered: false,
    },
    {
      protocol: "openai-responses" as const,
      baseUrl: "https://api.test/v1",
      metadataKey: "max_output_tokens",
      capField: "max_output_tokens",
      defaultLowered: false,
    },
    {
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      metadataKey: "max_tokens",
      capField: "max_tokens",
      defaultLowered: true,
    },
  ])(
    "lowers the sent cap with model metadata for $protocol and sets outputCap",
    ({ protocol, baseUrl, metadataKey, capField, defaultLowered }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            if (request.url.endsWith("/models")) {
              return jsonResponse(request, 200, {
                data: [{ id: "meta-model", [metadataKey]: 8192 }],
              });
            }
            bodies.push(captureBody(request));
            return sseResponse(request, byteChunks(successFixture(protocol, "meta-model")));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        yield* client.listModels;

        const first = doneOf(
          yield* Stream.runCollect(
            client.stream({ ...requestOf(), model: "meta-model", maxOutputTokens: 16_000 }),
          ),
        );
        assert.equal(bodies[0]?.[capField], 8192);
        assert.equal(first.outputCap, 8192);

        const second = doneOf(
          yield* Stream.runCollect(client.stream({ ...requestOf(), model: "meta-model" })),
        );
        if (defaultLowered) {
          assert.equal(bodies[1]?.[capField], 8192);
          assert.equal(second.outputCap, 8192);
        } else {
          assert.isUndefined(bodies[1]?.[capField]);
          assert.isUndefined(second.outputCap);
        }

        const third = doneOf(
          yield* Stream.runCollect(
            client.stream({ ...requestOf(), model: "meta-model", maxOutputTokens: 4096 }),
          ),
        );
        assert.equal(bodies[2]?.[capField], 4096);
        assert.isUndefined(third.outputCap);
      }),
  );

  it.effect("lowers the Anthropic thinking budget with model metadata", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          if (request.url.endsWith("/models")) {
            return jsonResponse(request, 200, { data: [{ id: "claude", max_tokens: 8192 }] });
          }
          const body = captureBody(request);
          bodies.push(body);
          const thinking = isRecord(body.thinking) ? body.thinking : undefined;
          if (thinking?.type === "adaptive") {
            return jsonResponse(request, 400, { error: { message: "adaptive rejected" } });
          }
          return sseResponse(request, byteChunks(anthropicSuccess("claude")));
        }),
      );
      const client = yield* makeDirectApiClient(
        connectionOf({ protocol: "anthropic", baseUrl: "https://api.test/inference" }),
        { redact: makeRedactor([KEY]) },
      ).pipe(Effect.provide(layer));
      yield* client.listModels;
      const done = doneOf(
        yield* Stream.runCollect(
          client.stream({
            ...requestOf(),
            model: "claude",
            effort: "high",
            maxOutputTokens: 32_000,
          }),
        ),
      );
      assert.lengthOf(bodies, 2);
      assert.equal(bodies[0]?.max_tokens, 8192);
      assert.deepEqual(bodies[0]?.thinking, { type: "adaptive" });
      assert.deepEqual(bodies[0]?.output_config, { effort: "high" });
      assert.equal(bodies[1]?.max_tokens, 8192);
      assert.deepEqual(bodies[1]?.thinking, { type: "enabled", budget_tokens: 4096 });
      assert.equal(done.outputCap, 8192);
    }),
  );

  it.effect.each([
    {
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      error: "max_tokens is too large: 32000. This model supports at most 16384 completion tokens.",
      capField: "max_tokens",
      expected: 16_384,
    },
    {
      protocol: "openai-responses" as const,
      baseUrl: "https://api.test/v1",
      error:
        "max_output_tokens is too large: 32000. This model supports at most 16384 completion tokens.",
      capField: "max_output_tokens",
      expected: 16_384,
    },
    {
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      error: "max_tokens: 32000 > 8192, which is the maximum allowed number of output tokens",
      capField: "max_tokens",
      expected: 8192,
    },
  ])(
    "sets done.outputCap when a cap correction lowers the cap for $protocol",
    ({ protocol, baseUrl, error, capField, expected }) =>
      Effect.gen(function* () {
        const bodies: Array<Record<string, unknown>> = [];
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            const body = captureBody(request);
            bodies.push(body);
            if (bodies.length === 1) {
              return jsonResponse(request, 400, { error: { message: error } });
            }
            return sseResponse(request, byteChunks(successFixture(protocol)));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));
        const done = doneOf(
          yield* Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens: 32_000 })),
        );
        assert.equal(bodies[1]?.[capField], expected);
        assert.equal(done.outputCap, expected);
      }),
  );
});

describe("direct API context limit correction", () => {
  it.effect.each([
    {
      name: "OpenAI context_overflow",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      message:
        "This model's maximum context length is 16000 tokens. However, you requested 33000 tokens (10000 in the messages, 23000 in the completion).",
      capField: "max_tokens",
    },
    {
      name: "OpenAI invalid_request with contextLimit",
      protocol: "openai" as const,
      baseUrl: "https://api.test/v1",
      message: "The request has 10000 input tokens and 23000 output tokens (23000 > 16000 - 10000)",
      capField: "max_tokens",
    },
    {
      name: "Responses context_overflow",
      protocol: "openai-responses" as const,
      baseUrl: "https://api.test/v1",
      message:
        "maximum context length is 16000 tokens. However, you requested 33000 tokens (10000 in the messages, 23000 in the completion).",
      capField: "max_output_tokens",
    },
    {
      name: "Anthropic context_overflow",
      protocol: "anthropic" as const,
      baseUrl: "https://api.test/inference",
      message: "input length and `max_tokens` exceed context limit: 10000 + 23000 > 16000",
      capField: "max_tokens",
    },
  ])("lowers the cap to the available room for $name", ({ protocol, baseUrl, message, capField }) =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          if (bodies.length === 1) {
            return jsonResponse(request, 400, { error: { message } });
          }
          return sseResponse(request, byteChunks(successFixture(protocol)));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const done = doneOf(
        yield* Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens: 32_000 })),
      );
      assert.lengthOf(bodies, 2);
      assert.equal(bodies[0]?.[capField], 32_000);
      assert.equal(bodies[1]?.[capField], 5744);
      assert.equal(done.outputCap, 5744);
    }),
  );

  it.effect("does not remember a context cap correction", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          if (bodies.length === 1) {
            return jsonResponse(request, 400, {
              error: {
                message:
                  "This model's maximum context length is 16000 tokens. However, you requested 33000 tokens (10000 in the messages, 23000 in the completion).",
              },
            });
          }
          return sseResponse(request, byteChunks(openaiSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const request = { ...requestOf(), maxOutputTokens: 32_000 };
      yield* Stream.runCollect(client.stream(request));
      assert.equal(bodies[1]?.max_tokens, 5744);
      yield* Stream.runCollect(client.stream(request));
      assert.equal(bodies[2]?.max_tokens, 32_000);
    }),
  );

  it.effect("applies the context room correction at most once per request", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          bodies.push(captureBody(request));
          return jsonResponse(request, 400, {
            error: {
              message:
                "This model's maximum context length is 16000 tokens. However, you requested 33000 tokens (10000 in the messages, 23000 in the completion).",
            },
          });
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(
        Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens: 32_000 })),
      );
      assert.lengthOf(bodies, 2);
      assert.equal(bodies[1]?.max_tokens, 5744);
      assert.equal(error.kind, "context_overflow");
    }),
  );

  it.effect.each([
    {
      name: "the input alone is over the limit",
      message:
        "This model's maximum context length is 16000 tokens. However, you requested 50000 tokens (17000 in the messages, 33000 in the completion).",
      maxOutputTokens: 32_000,
    },
    {
      name: "the room is below 4096",
      message:
        "This model's maximum context length is 16000 tokens. However, you requested 40000 tokens (12200 in the messages, 27800 in the completion).",
      maxOutputTokens: 32_000,
    },
    {
      name: "the room is not smaller than the sent cap",
      message:
        "maximum context length is 100000 tokens. However, you requested 130000 tokens (10000 in the messages, 120000 in the completion).",
      maxOutputTokens: 32_000,
    },
    {
      name: "no cap was sent",
      message:
        "This model's maximum context length is 16000 tokens. However, you requested 33000 tokens (10000 in the messages, 23000 in the completion).",
      maxOutputTokens: undefined,
    },
    {
      name: "an invalid_request with too little room becomes context_overflow",
      message: "The request exceeds the limit (23000 > 16000 - 12000)",
      maxOutputTokens: 32_000,
    },
  ])("does not correct the cap when $name", ({ message, maxOutputTokens }) =>
    Effect.gen(function* () {
      let attempts = 0;
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          attempts += 1;
          return jsonResponse(request, 400, { error: { message } });
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const error = yield* Effect.flip(
        Stream.runCollect(client.stream({ ...requestOf(), maxOutputTokens, effort: "low" })),
      );
      assert.equal(attempts, 1);
      assert.equal(error.kind, "context_overflow");
    }),
  );

  it.effect("combines tool_choice, field, cap and context corrections in one request", () =>
    Effect.gen(function* () {
      const bodies: Array<Record<string, unknown>> = [];
      const layer = fakeLayer((request) =>
        Effect.sync(() => {
          const body = captureBody(request);
          bodies.push(body);
          if (body.tool_choice !== undefined) {
            return jsonResponse(request, 400, {
              error: { message: "tool_choice is not supported" },
            });
          }
          if (body.max_tokens !== undefined) {
            return jsonResponse(request, 400, {
              error: {
                message:
                  "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
              },
            });
          }
          const cap =
            typeof body.max_completion_tokens === "number" ? body.max_completion_tokens : undefined;
          if (cap !== undefined && cap > 16_384) {
            return jsonResponse(request, 400, {
              error: {
                message:
                  "max_completion_tokens is too large: 32000. This model supports at most 16384 completion tokens.",
              },
            });
          }
          if (cap !== undefined && cap > 5744) {
            return jsonResponse(request, 400, {
              error: {
                message:
                  "This model's maximum context length is 16000 tokens. However, you requested 33000 tokens (10000 in the messages, 23000 in the completion).",
              },
            });
          }
          return sseResponse(request, byteChunks(openaiSuccess("auto")));
        }),
      );
      const client = yield* makeDirectApiClient(connectionOf(), {
        redact: makeRedactor([KEY]),
      }).pipe(Effect.provide(layer));
      const done = doneOf(
        yield* Stream.runCollect(
          client.stream({
            ...requestOf(),
            tools: [READ_TOOL],
            toolChoice: "none",
            effort: "high",
            maxOutputTokens: 32_000,
          }),
        ),
      );
      assert.lengthOf(bodies, 5);
      const last = bodies[4]!;
      assert.isUndefined(last.tool_choice);
      assert.isUndefined(last.max_tokens);
      assert.equal(last.max_completion_tokens, 5744);
      assert.equal(last.reasoning_effort, "high");
      assert.equal(done.outputCap, 5744);
      const keys = bodies.map((body) => JSON.stringify(body));
      assert.equal(new Set(keys).size, keys.length);
    }),
  );
});

describe("direct API request ladder bounds", () => {
  const hasReasoningFeatures = (
    protocol: DirectApiConnection["protocol"],
    body: Record<string, unknown>,
  ): boolean => {
    if (protocol === "anthropic") {
      if (body.thinking !== undefined || body.output_config !== undefined) return true;
      const messages = JSON.stringify(body.messages);
      return (
        messages.includes('"type":"thinking"') || messages.includes('"type":"redacted_thinking"')
      );
    }
    if (protocol === "openai") {
      if (body.reasoning_effort !== undefined) return true;
      return JSON.stringify(body.messages).includes('"reasoning_content"');
    }
    if (body.include !== undefined || body.reasoning !== undefined) return true;
    const input = Array.isArray(body.input) ? body.input : [];
    return input.some((item) => isRecord(item) && item.type === "reasoning");
  };

  const hasImage = (body: Record<string, unknown>): boolean => {
    const text = JSON.stringify(body);
    return (
      text.includes('"image_url"') ||
      text.includes('"type":"image"') ||
      text.includes('"type":"input_image"')
    );
  };

  const isPlainBody = (
    protocol: DirectApiConnection["protocol"],
    body: Record<string, unknown>,
  ): boolean => body.tool_choice === undefined && !hasReasoningFeatures(protocol, body);

  const capOfBody = (
    protocol: DirectApiConnection["protocol"],
    body: Record<string, unknown>,
  ): number | undefined => {
    if (protocol === "anthropic") {
      return typeof body.max_tokens === "number" ? body.max_tokens : undefined;
    }
    if (protocol === "openai-responses") {
      return typeof body.max_output_tokens === "number" ? body.max_output_tokens : undefined;
    }
    if (typeof body.max_completion_tokens === "number") return body.max_completion_tokens;
    return typeof body.max_tokens === "number" ? body.max_tokens : undefined;
  };

  const capLimit = (protocol: DirectApiConnection["protocol"]): number =>
    protocol === "anthropic" ? 8192 : 16_384;

  const stagesFor = (protocol: DirectApiConnection["protocol"]): ReadonlyArray<string> =>
    protocol === "anthropic"
      ? ["full", "budget", "plain", "no-images"]
      : ["full", "plain", "no-images"];

  const efforts: ReadonlyArray<string | undefined> = [undefined, "high", "none"];
  const reasoningLimits: ReadonlyArray<"low" | "off" | undefined> = [undefined, "low", "off"];
  const toolChoices: ReadonlyArray<"none" | undefined> = [undefined, "none"];
  const cases = PROTOCOL_CONNECTIONS.flatMap(({ protocol, baseUrl }) =>
    stagesFor(protocol).flatMap((stage) =>
      efforts.flatMap((effort) =>
        reasoningLimits.flatMap((reasoningLimit) =>
          toolChoices.flatMap((toolChoice) =>
            (["none", "field-cap"] as const).map((failureMode) => ({
              protocol,
              baseUrl,
              stage,
              effort,
              reasoningLimit,
              toolChoice,
              failureMode,
            })),
          ),
        ),
      ),
    ),
  );

  it.effect("never repeats a body, stays bounded and reaches the plain fallback", () =>
    Effect.gen(function* () {
      for (const entry of cases) {
        const { protocol, baseUrl, stage, effort, reasoningLimit, toolChoice, failureMode } = entry;
        const label = `${protocol} effort=${String(effort)} limit=${String(reasoningLimit)} stage=${stage} tool=${String(toolChoice)} errors=${failureMode}`;
        const bodies: Array<Record<string, unknown>> = [];
        let phase: "prime" | "measured" = "prime";
        const layer = fakeLayer((request) =>
          Effect.sync(() => {
            const body = captureBody(request);
            if (phase === "prime") {
              if (
                (stage === "budget" &&
                  protocol === "anthropic" &&
                  isRecord(body.thinking) &&
                  body.thinking.type === "adaptive") ||
                (stage === "plain" && hasReasoningFeatures(protocol, body)) ||
                (stage === "no-images" && (hasReasoningFeatures(protocol, body) || hasImage(body)))
              ) {
                return jsonResponse(request, 400, { error: { message: "prime reject" } });
              }
              return sseResponse(request, byteChunks(successFixture(protocol, "m")));
            }
            bodies.push(body);
            if (toolChoice === "none" && body.tool_choice !== undefined) {
              return jsonResponse(request, 400, {
                error: { message: "tool_choice is not supported" },
              });
            }
            if (failureMode === "field-cap") {
              if (protocol === "openai" && body.max_tokens !== undefined) {
                return jsonResponse(request, 400, {
                  error: {
                    message:
                      "Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.",
                  },
                });
              }
              const cap = capOfBody(protocol, body);
              const limit = capLimit(protocol);
              if (cap !== undefined && cap > limit) {
                const message =
                  protocol === "anthropic"
                    ? `max_tokens: ${cap} > ${limit}, which is the maximum allowed number of output tokens for the model`
                    : protocol === "openai"
                      ? `max_completion_tokens is too large: ${cap}. This model supports at most ${limit} completion tokens.`
                      : `max_output_tokens is too large: ${cap}. This model supports at most ${limit} completion tokens.`;
                return jsonResponse(request, 400, { error: { message } });
              }
            }
            if (hasReasoningFeatures(protocol, body)) {
              return jsonResponse(request, 400, { error: { message: "feature rejected" } });
            }
            return sseResponse(request, byteChunks(successFixture(protocol, "m")));
          }),
        );
        const client = yield* makeDirectApiClient(connectionOf({ protocol, baseUrl }), {
          redact: makeRedactor([KEY]),
        }).pipe(Effect.provide(layer));

        phase = "prime";
        const withImage = stage === "no-images";
        const primeRequest: ModelRequest = {
          ...requestOf(),
          model: "m",
          effort: "high",
          ...(withImage
            ? { images: new Map([["attachment:a", { mimeType: "image/png", base64: "aGk=" }]]) }
            : {}),
          entries: withImage
            ? [
                {
                  role: "user",
                  text: "look",
                  images: [
                    { key: "attachment:a", name: "a.png", mimeType: "image/png", sizeBytes: 8 },
                  ],
                },
              ]
            : [{ role: "user", text: "hi" }],
        };
        yield* Stream.runCollect(client.stream(primeRequest));

        phase = "measured";
        bodies.length = 0;
        const events = yield* Stream.runCollect(
          client.stream({
            ...requestOf(),
            model: "m",
            entries: [{ role: "user", text: "hi" }],
            tools: toolChoice === "none" ? [READ_TOOL] : [],
            ...(toolChoice === undefined ? {} : { toolChoice }),
            ...(effort === undefined ? {} : { effort }),
            ...(reasoningLimit === undefined ? {} : { reasoningLimit }),
            maxOutputTokens: 32_000,
          }),
        );
        const done = doneOf(events);
        const keys = bodies.map((body) => JSON.stringify(body));
        assert.equal(
          new Set(keys).size,
          keys.length,
          `duplicate body for ${label}: ${keys.join(" | ")}`,
        );
        assert.isAtMost(bodies.length, 20, `too many requests for ${label}: ${bodies.length}`);
        const last = bodies[bodies.length - 1]!;
        assert.isTrue(
          isPlainBody(protocol, last),
          `plain fallback not reached for ${label}: ${keys.join(" | ")}`,
        );
        if (failureMode === "field-cap") {
          assert.equal(capOfBody(protocol, last), capLimit(protocol), label);
          if (protocol === "openai") assert.isUndefined(last.max_tokens, label);
          assert.equal(done.outputCap, capLimit(protocol), label);
        } else {
          assert.equal(capOfBody(protocol, last), 32_000, label);
          assert.isUndefined(done.outputCap, label);
        }
      }
    }),
  );
});
