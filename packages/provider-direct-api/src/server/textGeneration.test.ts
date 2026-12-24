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
});
