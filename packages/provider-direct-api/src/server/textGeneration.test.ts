import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@kcode/contracts";
import { createModelSelection } from "@kcode/shared/model";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { makeDirectApiClient } from "./wire/client.ts";
import { makeRedactor } from "./wire/redact.ts";
import {
  errorResponse,
  fakeError,
  makeFakeDirectApi,
  reply,
  textTurn,
  type FakeScript,
} from "./fakeDirectApi.testkit.ts";
import type { DirectApiConnection } from "./types.ts";
import { makeDirectApiTextGeneration } from "./textGeneration.ts";

const KEY = "fw_TESTKEY000000000000000000";
const PROVIDER_LABEL = "OpenAI Compatible";

const connection: DirectApiConnection = {
  protocol: "openai",
  baseUrl: "https://api.test/v1",
  apiKey: Redacted.make(KEY),
  authHeader: "bearer",
  label: "Test endpoint",
};

const modelSelection = createModelSelection(ProviderInstanceId.make("direct_api_test"), "auto", []);

type Handler = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse>;

const fakeLayer = (handler: Handler) =>
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => handler(request)),
  );

const jsonResponse = (
  request: HttpClientRequest.HttpClientRequest,
  status: number,
  body: unknown,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    }),
  );

const sseResponse = (
  request: HttpClientRequest.HttpClientRequest,
  text: string,
): HttpClientResponse.HttpClientResponse =>
  HttpClientResponse.fromWeb(
    request,
    new Response(text, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    }),
  );

const makeService = (handler: Handler) =>
  Effect.gen(function* () {
    const client = yield* makeDirectApiClient(connection, {
      redact: makeRedactor([KEY]),
    }).pipe(Effect.provide(fakeLayer(handler)));
    return makeDirectApiTextGeneration({ client, providerLabel: PROVIDER_LABEL });
  });

describe("direct API text generation", () => {
  it.effect("streams a reply with the fixed system prompt and no tools", () =>
    Effect.gen(function* () {
      let body: Record<string, unknown> | undefined;
      const service = yield* makeService((request) =>
        Effect.sync(() => {
          if (request.body._tag === "Uint8Array") {
            body = JSON.parse(new TextDecoder().decode(request.body.body)) as Record<
              string,
              unknown
            >;
          }
          return sseResponse(
            request,
            [
              'data: {"id":"c1","model":"served","choices":[{"index":0,"delta":{"content":"{\\"title\\":\\"Fix login form\\"}"}}]}',
              'data: {"id":"c1","model":"served","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}',
              "data: [DONE]",
              "",
            ].join("\n\n"),
          );
        }),
      );
      const result = yield* service.generateThreadTitle({
        cwd: "/repo",
        message: "Fix the login form",
        modelSelection,
      });
      expect(result).toEqual({ title: "Fix login form" });
      expect(body?.model).toBe("auto");
      expect(body?.tools).toBeUndefined();
      expect(body?.reasoning_effort).toBeUndefined();
      const messages = body?.messages as ReadonlyArray<{
        readonly role: string;
        readonly content: string;
      }>;
      expect(messages[0]).toEqual({ role: "system", content: "Reply only with what is asked." });
      expect(messages[1]?.role).toBe("user");
      expect(messages[1]?.content).toContain("Fix the login form");
    }),
  );

  it.effect("maps a 401 to a text generation error without the key or a cause", () =>
    Effect.gen(function* () {
      const service = yield* makeService((request) =>
        Effect.succeed(
          jsonResponse(request, 401, {
            error: {
              message: `The API key ${KEY} is invalid.`,
              code: "UNAUTHORIZED",
              type: "error",
            },
          }),
        ),
      );
      const error = yield* Effect.flip(
        service.generateThreadTitle({
          cwd: "/repo",
          message: "Fix the login form",
          modelSelection,
        }),
      );
      expect(error._tag).toBe("TextGenerationError");
      expect(error.detail).toContain("rejected the API key (HTTP 401)");
      expect(error.detail).not.toContain(KEY);
      expect(error.cause).toBeUndefined();
    }),
  );

  it.effect("retries a blank, cut, unreadable or unfinished reply with less reasoning", () =>
    Effect.gen(function* () {
      const failures: ReadonlyArray<FakeScript> = [
        textTurn({ text: "" }),
        textTurn({ text: '{"title":"Cut', stopReason: "length" }),
        textTurn({ text: "not json" }),
        { type: "events", events: [{ type: "text", delta: "partial" }] },
      ];
      for (const failure of failures) {
        const fake = yield* makeFakeDirectApi({
          scripts: [failure, reply('{"title":"Fix login form"}')],
        });
        const service = makeDirectApiTextGeneration({
          client: fake.client,
          providerLabel: PROVIDER_LABEL,
        });
        const result = yield* service.generateThreadTitle({
          cwd: "/repo",
          message: "Fix the login form",
          modelSelection,
        });
        expect(result).toEqual({ title: "Fix login form" });
        expect(fake.requests).toHaveLength(2);
        expect(fake.requests[0]!.system).toBe("Reply only with what is asked.");
        expect(fake.requests[0]!.reasoningLimit).toBeUndefined();
        expect(fake.requests[1]!.system).toContain("Your last reply was empty or cut off.");
        expect(fake.requests[1]!.reasoningLimit).toBe("low");
      }
    }),
  );

  it.effect("accepts a complete reply even when the output limit stopped it", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({
        scripts: [textTurn({ text: '{"title":"Fix login form"}', stopReason: "length" })],
      });
      const result = yield* makeDirectApiTextGeneration({
        client: fake.client,
        providerLabel: PROVIDER_LABEL,
      }).generateThreadTitle({
        cwd: "/repo",
        message: "Fix the login form",
        modelSelection,
      });
      expect(result).toEqual({ title: "Fix login form" });
      expect(fake.requests).toHaveLength(1);
    }),
  );

  it.effect("keeps the output limit detail when a cut-off reply cannot be decoded", () =>
    Effect.gen(function* () {
      const fake = yield* makeFakeDirectApi({
        scripts: [
          textTurn({ text: '{"title":', stopReason: "length" }),
          textTurn({ text: '{"title":', stopReason: "length" }),
          textTurn({ text: '{"title":', stopReason: "length" }),
        ],
      });
      const error = yield* Effect.flip(
        makeDirectApiTextGeneration({
          client: fake.client,
          providerLabel: PROVIDER_LABEL,
        }).generateThreadTitle({
          cwd: "/repo",
          message: "Fix the login form",
          modelSelection,
        }),
      );
      expect(fake.requests).toHaveLength(3);
      expect(error.detail).toBe("OpenAI Compatible cut off the reply at the output limit.");
    }),
  );

  it.effect("turns reasoning off on the third attempt and fails after three tries", () =>
    Effect.gen(function* () {
      const retries = yield* makeFakeDirectApi({
        scripts: [
          textTurn({ text: "" }),
          textTurn({ text: '{"title":"Cut', stopReason: "length" }),
          reply('{"title":"Fix login form"}'),
        ],
      });
      const service = makeDirectApiTextGeneration({
        client: retries.client,
        providerLabel: PROVIDER_LABEL,
      });
      yield* service.generateThreadTitle({
        cwd: "/repo",
        message: "Fix the login form",
        modelSelection,
      });
      expect(retries.requests.map((request) => request.reasoningLimit)).toEqual([
        undefined,
        "low",
        "off",
      ]);

      const failing = yield* makeFakeDirectApi({
        scripts: [
          textTurn({ text: "not json" }),
          textTurn({ text: "" }),
          textTurn({ text: "   " }),
        ],
      });
      const error = yield* Effect.flip(
        makeDirectApiTextGeneration({
          client: failing.client,
          providerLabel: PROVIDER_LABEL,
        }).generateThreadTitle({
          cwd: "/repo",
          message: "Fix the login form",
          modelSelection,
        }),
      );
      expect(failing.requests).toHaveLength(3);
      expect(error.detail).toBe("OpenAI Compatible returned no reply.");
    }),
  );

  it.effect("does not retry wire errors or a content filter", () =>
    Effect.gen(function* () {
      const wire = yield* makeFakeDirectApi({
        scripts: [
          errorResponse(
            fakeError({ detail: "Endpoint failed (HTTP 500).", status: 500, retryable: false }),
          ),
        ],
      });
      const wireError = yield* Effect.flip(
        makeDirectApiTextGeneration({
          client: wire.client,
          providerLabel: PROVIDER_LABEL,
        }).generateThreadTitle({
          cwd: "/repo",
          message: "Fix the login form",
          modelSelection,
        }),
      );
      expect(wire.requests).toHaveLength(1);
      expect(wireError.detail).toBe("Endpoint failed (HTTP 500).");

      const filtered = yield* makeFakeDirectApi({
        scripts: [textTurn({ text: '{"title":"Fix"}', stopReason: "content_filter" })],
      });
      const filterError = yield* Effect.flip(
        makeDirectApiTextGeneration({
          client: filtered.client,
          providerLabel: PROVIDER_LABEL,
        }).generateThreadTitle({
          cwd: "/repo",
          message: "Fix the login form",
          modelSelection,
        }),
      );
      expect(filtered.requests).toHaveLength(1);
      expect(filterError.detail).toContain("content filter");
    }),
  );
});
