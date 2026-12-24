import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import { endpointUrl, requestHeaders } from "./http.ts";
import { makeRedactor } from "./redact.ts";
import type { DirectApiConnection } from "../types.ts";

const KEY = "fw_TESTKEY000000000000000000";

const connectionOf = (overrides: Partial<DirectApiConnection> = {}): DirectApiConnection => ({
  protocol: "openai",
  baseUrl: "https://api.test/v1",
  apiKey: Redacted.make(KEY),
  authHeader: "bearer",
  label: "Test Provider",
  ...overrides,
});

describe("endpointUrl", () => {
  it.effect("normalises OpenAI endpoints", () =>
    Effect.gen(function* () {
      const conn = connectionOf({ protocol: "openai", baseUrl: "https://api.test/v1/" });
      assert.equal(yield* endpointUrl(conn, "generate"), "https://api.test/v1/chat/completions");
      assert.equal(yield* endpointUrl(conn, "models"), "https://api.test/v1/models");

      const pasted = connectionOf({
        protocol: "openai",
        baseUrl: "https://api.test/v1/chat/completions?x=1#frag",
      });
      assert.equal(yield* endpointUrl(pasted, "generate"), "https://api.test/v1/chat/completions");
      assert.equal(yield* endpointUrl(pasted, "models"), "https://api.test/v1/models");
    }),
  );

  it.effect("normalises Anthropic endpoints", () =>
    Effect.gen(function* () {
      const base = connectionOf({
        protocol: "anthropic",
        baseUrl: "https://api.test/inference/",
      });
      assert.equal(yield* endpointUrl(base, "generate"), "https://api.test/inference/v1/messages");
      assert.equal(yield* endpointUrl(base, "models"), "https://api.test/inference/v1/models");

      const pastedMessages = connectionOf({
        protocol: "anthropic",
        baseUrl: "https://api.test/inference/v1/messages",
      });
      assert.equal(
        yield* endpointUrl(pastedMessages, "generate"),
        "https://api.test/inference/v1/messages",
      );

      const pastedV1 = connectionOf({
        protocol: "anthropic",
        baseUrl: "https://api.test/inference/v1",
      });
      assert.equal(
        yield* endpointUrl(pastedV1, "generate"),
        "https://api.test/inference/v1/messages",
      );
      assert.equal(yield* endpointUrl(pastedV1, "models"), "https://api.test/inference/v1/models");
    }),
  );

  it.effect("normalises Responses endpoints", () =>
    Effect.gen(function* () {
      const base = connectionOf({
        protocol: "openai-responses",
        baseUrl: "https://api.test/v1/",
      });
      assert.equal(yield* endpointUrl(base, "generate"), "https://api.test/v1/responses");
      assert.equal(yield* endpointUrl(base, "models"), "https://api.test/v1/models");

      const pastedResponses = connectionOf({
        protocol: "openai-responses",
        baseUrl: "https://api.test/v1/responses?x=1#frag",
      });
      assert.equal(
        yield* endpointUrl(pastedResponses, "generate"),
        "https://api.test/v1/responses",
      );
      assert.equal(yield* endpointUrl(pastedResponses, "models"), "https://api.test/v1/models");

      const pastedChat = connectionOf({
        protocol: "openai-responses",
        baseUrl: "https://api.test/v1/chat/completions",
      });
      assert.equal(yield* endpointUrl(pastedChat, "generate"), "https://api.test/v1/responses");
      assert.equal(yield* endpointUrl(pastedChat, "models"), "https://api.test/v1/models");
    }),
  );

  it.effect("rejects invalid and non-http base URLs", () =>
    Effect.gen(function* () {
      for (const baseUrl of ["not a url", "ftp://api.test/v1", ""]) {
        const error = yield* Effect.flip(endpointUrl(connectionOf({ baseUrl }), "generate"));
        assert.equal(error.kind, "invalid_request");
        assert.isFalse(error.retryable);
        assert.include(error.detail, "Set the Base URL in Settings → Providers.");
      }
    }),
  );

  it.effect("redacts the label in a base URL error", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        endpointUrl(
          connectionOf({ baseUrl: "not a url", label: `Provider ${KEY}` }),
          "generate",
          makeRedactor([KEY]),
        ),
      );
      assert.equal(error.kind, "invalid_request");
      assert.notInclude(error.detail, KEY);
      assert.include(error.detail, "[REDACTED]");
    }),
  );
});

describe("requestHeaders", () => {
  it("sends one auth header per setting", () => {
    const openai = requestHeaders(connectionOf({ protocol: "openai" }), "text/event-stream");
    assert.deepEqual(openai, {
      accept: "text/event-stream",
      authorization: `Bearer ${KEY}`,
    });

    const openaiEmpty = requestHeaders(
      connectionOf({ protocol: "openai", apiKey: Redacted.make("") }),
      "application/json",
    );
    assert.deepEqual(openaiEmpty, { accept: "application/json" });

    const responses = requestHeaders(
      connectionOf({ protocol: "openai-responses" }),
      "text/event-stream",
    );
    assert.deepEqual(responses, {
      accept: "text/event-stream",
      authorization: `Bearer ${KEY}`,
    });

    const anthropicKey = requestHeaders(
      connectionOf({ protocol: "anthropic", authHeader: "x-api-key" }),
      "text/event-stream",
    );
    assert.deepEqual(anthropicKey, {
      accept: "text/event-stream",
      "anthropic-version": "2023-06-01",
      "x-api-key": KEY,
    });
    assert.isUndefined(anthropicKey.authorization);

    const anthropicBearer = requestHeaders(
      connectionOf({ protocol: "anthropic", authHeader: "bearer" }),
      "text/event-stream",
    );
    assert.deepEqual(anthropicBearer, {
      accept: "text/event-stream",
      "anthropic-version": "2023-06-01",
      authorization: `Bearer ${KEY}`,
    });
    assert.isUndefined(anthropicBearer["x-api-key"]);

    const anthropicEmpty = requestHeaders(
      connectionOf({ protocol: "anthropic", apiKey: Redacted.make("") }),
      "application/json",
    );
    assert.deepEqual(anthropicEmpty, {
      accept: "application/json",
      "anthropic-version": "2023-06-01",
    });
  });
});
