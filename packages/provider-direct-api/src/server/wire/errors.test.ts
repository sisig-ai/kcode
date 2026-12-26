import { assert, describe, it } from "@effect/vitest";
import { errorFromResponse, isErrorBody, providerFailureFields } from "./errors.ts";
import { makeRedactor } from "./redact.ts";
import { DirectApiError } from "../types.ts";

const identity = (text: string) => text;

const makeError = (
  status: number,
  body: unknown,
  overrides: Partial<Parameters<typeof errorFromResponse>[0]> = {},
) =>
  errorFromResponse({
    status,
    body,
    retryAfter: null,
    label: "Test Provider",
    redact: identity,
    ...overrides,
  });

describe("errorFromResponse", () => {
  it("maps 401 from the OpenAI, Fireworks and Anthropic shapes", () => {
    const openai = makeError(401, {
      error: { message: "bad key", code: "UNAUTHORIZED", type: "error" },
      request_id: "r1",
    });
    assert.equal(openai.kind, "auth");
    assert.equal(openai.status, 401);
    assert.isFalse(openai.retryable);
    assert.equal(
      openai.detail,
      "Test Provider rejected the API key (HTTP 401). Check the key in Settings → Providers. bad key",
    );

    const anthropic = makeError(401, {
      type: "error",
      error: { type: "authentication_error", message: "bad key" },
    });
    assert.equal(anthropic.kind, "auth");
    assert.include(anthropic.detail, "bad key");
    assert.include(anthropic.detail, "rejected the API key (HTTP 401)");
  });

  it("maps permission, quota, not_found and invalid_request", () => {
    assert.equal(makeError(403, { error: { message: "no" } }).kind, "permission");
    const payment = makeError(402, { error: { message: "pay up" } });
    assert.equal(payment.kind, "quota");
    assert.isFalse(payment.retryable);
    assert.equal(
      makeError(400, { error: { message: "x", code: "insufficient_quota" } }).kind,
      "quota",
    );
    assert.equal(
      makeError(400, { error: { message: "x", type: "billing_hard_limit_reached" } }).kind,
      "quota",
    );
    const notFound = makeError(404, { error: { message: "missing model" } });
    assert.equal(notFound.kind, "not_found");
    assert.include(notFound.detail, "model or endpoint");
    const invalid = makeError(400, { error: { message: "bad field" } });
    assert.equal(invalid.kind, "invalid_request");
    assert.isFalse(invalid.retryable);
    assert.include(invalid.detail, "bad field");
  });

  it("maps 413 and context wording to context_overflow", () => {
    const expected =
      "This conversation no longer fits the model's context window, even after compacting it. Start a new thread, or pick a model with a larger window.";
    for (const [status, body] of [
      [413, { error: { message: "too large" } }],
      [400, { error: { message: "x", code: "context_length_exceeded" } }],
      [400, { error: { message: "prompt is too long: 210000 tokens" } }],
      [400, { error: { message: "This model's maximum context length is 8192" } }],
      [400, { error: { message: "too many tokens" } }],
      [400, { error: { message: "exceeds the context window" } }],
    ] as const) {
      const error = makeError(status, body);
      assert.equal(error.kind, "context_overflow", `${status} ${JSON.stringify(body)}`);
      assert.equal(error.detail, expected);
      assert.isFalse(error.retryable);
    }
  });

  it("parses contextLimit from common context messages before replacing the detail", () => {
    const cases = [
      {
        name: "OpenAI",
        message:
          "This model's maximum context length is 4,096 tokens. However, you requested 5,000 tokens (4,500 in the messages, 500 in the completion).",
        limit: 4096,
        inputTokens: 4500,
        kind: "context_overflow",
      },
      {
        name: "OpenRouter",
        message:
          "This endpoint's maximum context length is 32768 tokens. However, you requested 33000 tokens (32700 in the messages, 300 in the completion).",
        limit: 32768,
        inputTokens: 32700,
        kind: "context_overflow",
      },
      {
        name: "OpenRouter text input",
        message:
          "This model's maximum context length is 8192 tokens. However, you requested about 9000 tokens (8500 of text input, 500 in the output).",
        limit: 8192,
        inputTokens: 8500,
        kind: "context_overflow",
      },
      {
        name: "vLLM",
        message:
          "This model's maximum context length is 8192 tokens and your request has 8000 input tokens",
        limit: 8192,
        inputTokens: 8000,
        kind: "context_overflow",
      },
      {
        name: "parenthesized",
        message: "The request exceeds the available context size (300 > 8192 - 8000).",
        limit: 8192,
        inputTokens: 8000,
        kind: "invalid_request",
      },
      {
        name: "Anthropic",
        message: "input length and `max_tokens` exceed context limit: 100000 + 32000 > 128000",
        limit: 128000,
        inputTokens: 100000,
        kind: "context_overflow",
      },
      {
        name: "Anthropic prompt too long",
        message: "prompt is too long: 210000 tokens > 200000 maximum",
        limit: 200000,
        inputTokens: 210000,
        kind: "context_overflow",
      },
      {
        name: "input token count",
        message:
          "The input token count (12345) exceeds the maximum number of tokens allowed (8192).",
        limit: 8192,
        inputTokens: 12345,
        kind: "context_overflow",
      },
    ] as const;
    for (const entry of cases) {
      const error = makeError(400, { error: { message: entry.message } });
      assert.equal(error.kind, entry.kind, entry.name);
      assert.deepEqual(
        error.contextLimit,
        { limit: entry.limit, inputTokens: entry.inputTokens },
        entry.name,
      );
    }
  });

  it("does not treat a rate limit message about tokens per minute as a context error", () => {
    const limited = makeError(429, {
      error: { message: "You sent too many tokens per minute. Slow down." },
    });
    assert.equal(limited.kind, "rate_limit");
    assert.isUndefined(limited.contextLimit);
    const streamLimited = makeError(200, {
      type: "error",
      error: { type: "rate_limit_error", message: "too many tokens per minute" },
    });
    assert.equal(streamLimited.kind, "rate_limit");
  });

  it("ignores a null error and stream-like top-level messages", () => {
    assert.isFalse(isErrorBody({ error: null, choices: [{ index: 0, delta: {} }] }));
    assert.isFalse(isErrorBody({ error: null }));
    assert.isFalse(isErrorBody({ error: "" }));
    assert.isFalse(isErrorBody({ error: {} }));
    assert.isFalse(isErrorBody({ message: "chunk", choices: [] }));
    assert.isFalse(isErrorBody({ message: "chunk", delta: {} }));
    assert.isFalse(isErrorBody({ message: "chunk", content: "x" }));
    assert.isFalse(isErrorBody({ message: "chunk", data: "x" }));
    assert.isTrue(isErrorBody({ message: "plain error" }));
    assert.isTrue(isErrorBody({ error: { message: "bad" } }));
    assert.isTrue(isErrorBody({ error: "bad" }));
  });

  it("maps 429 and 408/5xx to retryable errors with Retry-After", () => {
    const limited = makeError(429, { error: { message: "slow down" } }, { retryAfter: "2" });
    assert.equal(limited.kind, "rate_limit");
    assert.isTrue(limited.retryable);
    assert.equal(limited.retryAfterMs, 2_000);
    assert.include(limited.detail, "slow down");

    assert.equal(
      makeError(429, { error: { message: "slow" } }, { retryAfter: "120" }).retryAfterMs,
      60_000,
    );
    assert.isNull(
      makeError(429, { error: { message: "slow" } }, { retryAfter: "later" }).retryAfterMs,
    );
    assert.equal(
      makeError(
        429,
        { error: { message: "slow" } },
        { retryAfter: "Wed, 01 Jan 2200 00:00:00 GMT" },
      ).retryAfterMs,
      60_000,
    );
    assert.isNull(
      makeError(
        429,
        { error: { message: "slow" } },
        { retryAfter: "Thu, 01 Jan 1970 00:00:01 GMT" },
      ).retryAfterMs,
    );

    for (const status of [408, 500, 502, 503, 529]) {
      const error = makeError(status, { error: { message: "server" } }, { retryAfter: "3" });
      assert.equal(error.kind, "server", String(status));
      assert.isTrue(error.retryable);
      assert.equal(error.retryAfterMs, 3_000);
    }
  });

  it("reads string and nested error bodies and bounds the server message", () => {
    assert.include(makeError(400, "plain text problem").detail, "plain text problem");
    assert.include(makeError(400, { error: "string problem" }).detail, "string problem");
    const long = "x".repeat(400);
    const error = makeError(400, { error: { message: long } });
    assert.isFalse(error.detail.includes("x".repeat(301)));
    assert.isTrue(error.detail.endsWith("x".repeat(300)));
  });

  it("handles a very long digit run in an error message", () => {
    const error = makeError(400, { error: { message: "1".repeat(200_000) } });
    assert.equal(error.kind, "invalid_request");
    assert.isUndefined(error.contextLimit);
  });

  it("redacts the label and server message", () => {
    const key = "fw_TESTKEY000000000000000000";
    const error = makeError(
      401,
      { error: { message: `bad ${key}` } },
      { label: `Provider ${key}`, redact: makeRedactor([key]) },
    );
    assert.notInclude(error.detail, key);
    assert.include(error.detail, "[REDACTED]");
  });

  it("maps a 429 with token wording to rate_limit before context wording", () => {
    const limited = makeError(429, { error: { message: "too many tokens" } });
    assert.equal(limited.kind, "rate_limit");
    assert.isTrue(limited.retryable);

    const quota = makeError(429, {
      error: { message: "no quota", code: "insufficient_quota" },
    });
    assert.equal(quota.kind, "quota");
    assert.isFalse(quota.retryable);
  });

  it("recognizes a failed Responses event and maps its error code", () => {
    const failed = {
      type: "response.failed",
      response: {
        status: "failed",
        error: { code: "invalid_request_error", message: "bad field" },
      },
    };
    assert.isTrue(isErrorBody(failed));
    const invalid = makeError(200, failed);
    assert.equal(invalid.kind, "invalid_request");
    assert.include(invalid.detail, "bad field");

    const limited = makeError(200, {
      type: "response.failed",
      response: { error: { code: "rate_limit_exceeded", message: "slow down" } },
    });
    assert.equal(limited.kind, "rate_limit");
    assert.isTrue(limited.retryable);

    const overflow = makeError(200, {
      type: "response.failed",
      response: { error: { code: "context_length_exceeded", message: "too long" } },
    });
    assert.equal(overflow.kind, "context_overflow");

    const key = "fw_TESTKEY000000000000000000";
    const redacted = makeError(
      200,
      {
        type: "response.failed",
        response: { error: { code: "invalid_request_error", message: `bad ${key}` } },
      },
      { redact: makeRedactor([key]) },
    );
    assert.notInclude(redacted.detail, key);
    assert.isFalse(isErrorBody({ type: "response.completed", response: { error: null } }));
  });

  it("maps 2xx error objects by their code or type", () => {
    const overloaded = makeError(200, {
      type: "error",
      error: { type: "overloaded_error", message: "busy" },
    });
    assert.equal(overloaded.kind, "server");
    assert.isTrue(overloaded.retryable);
    assert.include(overloaded.detail, "busy");

    const invalid = makeError(200, {
      type: "error",
      error: { type: "invalid_request_error", message: "bad" },
    });
    assert.equal(invalid.kind, "invalid_request");

    const limited = makeError(200, {
      type: "error",
      error: { type: "rate_limit_error", message: "wait" },
    });
    assert.equal(limited.kind, "rate_limit");
    assert.isTrue(limited.retryable);

    for (const type of ["api_error", "timeout_error"]) {
      const error = makeError(200, {
        type: "error",
        error: { type, message: "server fault" },
      });
      assert.equal(error.kind, "server", type);
      assert.isTrue(error.retryable, type);
    }

    const numericCode = makeError(200, { error: { code: 502, message: "bad gateway" } });
    assert.equal(numericCode.kind, "server");
    assert.equal(numericCode.status, 502);
    assert.isTrue(numericCode.retryable);

    const numericStatus = makeError(200, {
      type: "error",
      error: { status: 429, message: "too many tokens" },
    });
    assert.equal(numericStatus.kind, "rate_limit");
    assert.equal(numericStatus.status, 429);
    assert.isTrue(numericStatus.retryable);
  });
});

describe("providerFailureFields", () => {
  const errorOf = (kind: DirectApiError["kind"]) =>
    new DirectApiError({
      kind,
      detail: "detail",
      status: null,
      retryable: true,
      retryAfterMs: null,
    });

  it("maps kinds to orchestration failure classes", () => {
    assert.deepEqual(providerFailureFields(errorOf("rate_limit")), {
      class: "usage_limit",
      retryable: true,
      code: "rate_limit",
    });
    assert.equal(providerFailureFields(errorOf("quota")).class, "usage_limit");
    assert.equal(providerFailureFields(errorOf("auth")).class, "permission_error");
    assert.equal(providerFailureFields(errorOf("permission")).class, "permission_error");
    assert.equal(providerFailureFields(errorOf("network")).class, "transport_error");
    assert.equal(providerFailureFields(errorOf("timeout")).class, "transport_error");
    assert.equal(providerFailureFields(errorOf("context_overflow")).class, "validation_error");
    assert.equal(providerFailureFields(errorOf("invalid_request")).class, "validation_error");
    for (const kind of ["not_found", "server", "protocol", "content_filter"] as const) {
      const fields = providerFailureFields(errorOf(kind));
      assert.equal(fields.class, "provider_error", kind);
      assert.equal(fields.code, kind);
    }
  });
});
