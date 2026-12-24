import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import { makeRedactor, makeStreamRedactor } from "./redact.ts";
import { streamAttempt } from "./http.ts";
import { createOpenAIDecoder } from "./openai.ts";

const TEST_KEY = "fw_TESTKEY000000000000000000";

const keyPieces = (key: string): ReadonlyArray<string> => {
  const pieces = new Set<string>([key]);
  for (let index = 0; index + 8 <= key.length; index += 1) {
    pieces.add(key.slice(index, index + 8));
  }
  return [...pieces];
};

describe("makeRedactor", () => {
  it("redacts configured secrets and their escaped forms", () => {
    const secret = 'secret"value/123';
    const redact = makeRedactor([secret]);
    const jsonEscaped = JSON.stringify(secret).slice(1, -1);
    const urlEncoded = encodeURIComponent(secret);
    assert.equal(redact(`key ${secret} here`), "key [REDACTED] here");
    assert.equal(redact(`json ${jsonEscaped} here`), "json [REDACTED] here");
    assert.equal(redact(`url ${urlEncoded} here`), "url [REDACTED] here");
    assert.equal(makeRedactor(["short"])(`a short b`), "a short b");
  });

  it("redacts header pairs in colon, JSON and equals forms", () => {
    const redact = makeRedactor([]);
    assert.equal(redact("Authorization: secret12345"), "Authorization: [REDACTED]");
    assert.equal(redact('{"x-api-key":"tok_value_12345"}'), '{"x-api-key":"[REDACTED]"}');
    assert.equal(redact("x-anthropic-api-key=abc1234567"), "x-anthropic-api-key=[REDACTED]");
    assert.equal(redact("X-OPENAI-API-KEY: another123"), "X-OPENAI-API-KEY: [REDACTED]");
    assert.equal(
      redact('x-fireworks-api-key: "some long value"'),
      "x-fireworks-api-key: [REDACTED]",
    );
    assert.equal(redact("x-api-key: 'quoted value'"), "x-api-key: [REDACTED]");
  });

  it("redacts auth schemes and token shapes", () => {
    const redact = makeRedactor([]);
    assert.equal(redact("authorization: Bearer abcdefgh1234"), "authorization: Bearer [REDACTED]");
    assert.equal(redact("Basic dXNlcjpwYXNz123"), "Basic [REDACTED]");
    assert.equal(redact("Bearer short"), "Bearer short");
    assert.equal(redact("token fw_ABCDEFGH1234 done"), "token [REDACTED] done");
    assert.equal(redact("token sk-ABCDEFGH_IJKLMNOP1234 done"), "token [REDACTED] done");
  });

  it("leaves prose after auth scheme words alone", () => {
    const redact = makeRedactor([]);
    for (const prose of ["Basic authentication", "bearer credentials", "Basic understanding"]) {
      assert.equal(redact(prose), prose);
    }
    assert.equal(redact("Basic dXNlcjpwYXNzMTIz"), "Basic [REDACTED]");
    assert.equal(redact("Bearer aBcdefgh"), "Bearer [REDACTED]");
    assert.equal(redact("Bearer aaaaaaaaaaaaaaaaaaaaaaaa"), "Bearer [REDACTED]");
    assert.equal(redact("Bearer aaaaaaaaaaaaaaaaaaaaaaa"), "Bearer aaaaaaaaaaaaaaaaaaaaaaa");
  });

  it("leaves ordinary type code alone", () => {
    const redact = makeRedactor([]);
    const source = [
      "type Headers = {",
      "  authorization: string;",
      "  x-api-key: string;",
      "  authorizationOther: stringValue;",
      "};",
    ].join("\n");
    assert.equal(redact(source), source);
  });

  it("is idempotent", () => {
    const redact = makeRedactor([TEST_KEY]);
    const input = `Authorization: Bearer ${TEST_KEY} fw_ABCDEFGH1234 ${TEST_KEY}`;
    const once = redact(input);
    assert.equal(redact(once), once);
    assert.notInclude(once, TEST_KEY);
    assert.include(once, "[REDACTED]");
  });

  it("handles a long non-digit candidate in linear time", () => {
    const redact = makeRedactor([]);
    const value = "a".repeat(20_000);
    assert.equal(redact(`authorization: ${value}`), `authorization: ${value}`);
  });
});

describe("makeStreamRedactor", () => {
  it("holds the current line until it ends or flushes", () => {
    const redactor = makeStreamRedactor(makeRedactor([TEST_KEY]));
    assert.equal(redactor.push("out fw_TEST"), "");
    assert.equal(redactor.push("KEY000000000000000000 next"), "");
    assert.equal(redactor.flush(), "out [REDACTED] next");

    const lined = makeStreamRedactor(makeRedactor([TEST_KEY]));
    assert.equal(lined.push("out fw_TEST"), "");
    assert.equal(lined.push("KEY000000000000000000 next\n"), "out [REDACTED] next\n");
    assert.equal(lined.flush(), "");
  });

  it("redacts a token split after release points", () => {
    const redactor = makeStreamRedactor(makeRedactor([]));
    let output = redactor.push("ok ");
    output += redactor.push("sk-ABCDEFGH");
    output += redactor.push("_IJKLMNOP1234 end");
    output += redactor.flush();
    assert.equal(output, "ok [REDACTED] end");
  });

  it("caps the held run at 4096 characters", () => {
    const redactor = makeStreamRedactor((text) => text);
    const released = redactor.push("a".repeat(5000));
    assert.equal(released.length, 904);
    assert.equal(redactor.flush().length, 4096);
  });

  it("redacts a key at every offset around the 4096 cut", () => {
    const keyLength = TEST_KEY.length;
    for (let suffixLength = 4096 - keyLength - 4; suffixLength <= 4096 + 4; suffixLength += 1) {
      const redactor = makeStreamRedactor(makeRedactor([TEST_KEY]));
      const line = `${"x".repeat(16)}${TEST_KEY}${"y".repeat(suffixLength)}`;
      const output = redactor.push(line) + redactor.flush();
      for (const piece of keyPieces(TEST_KEY)) {
        assert.notInclude(output, piece, `suffix ${suffixLength} leaked ${piece}`);
      }
    }
  });

  it("redacts a key split inside a long unbroken line at every key position", () => {
    const prefix = "x".repeat(4500);
    const suffix = "y".repeat(200);
    const line = `${prefix}${TEST_KEY}${suffix}`;
    assert.isAtLeast(line.length, 4000);
    assert.isAtMost(line.length, 5000);
    assert.notInclude(line, " ");
    for (let cut = prefix.length + 1; cut < prefix.length + TEST_KEY.length; cut += 1) {
      const redactor = makeStreamRedactor(makeRedactor([TEST_KEY]));
      const output =
        redactor.push(line.slice(0, cut)) + redactor.push(line.slice(cut)) + redactor.flush();
      for (const piece of keyPieces(TEST_KEY)) {
        assert.notInclude(output, piece, `cut ${cut} leaked ${piece}`);
      }
    }
  });

  it("redacts an x-api-key header line split at every character", () => {
    const line = `x-api-key: ${TEST_KEY}\n`;
    for (let split = 0; split <= line.length; split += 1) {
      const redactor = makeStreamRedactor(makeRedactor([TEST_KEY]));
      const output =
        redactor.push(line.slice(0, split)) + redactor.push(line.slice(split)) + redactor.flush();
      for (const piece of keyPieces(TEST_KEY)) {
        assert.notInclude(output, piece, `split ${split} leaked ${piece}`);
      }
      assert.include(output, "[REDACTED]");
    }
  });

  it("redacts a multi-line secret through every split with LF and CRLF output", () => {
    const secret = "PRIVATE-KEY-LINE-1\nPRIVATE-KEY-LINE-2";
    const secretLines = ["PRIVATE-KEY-LINE-1", "PRIVATE-KEY-LINE-2"];
    for (const lineBreak of ["\n", "\r\n"]) {
      const line = `before ${secret.replaceAll("\n", lineBreak)} after`;
      for (let split = 0; split <= line.length; split += 1) {
        const redactor = makeStreamRedactor(makeRedactor([secret]));
        const output =
          redactor.push(line.slice(0, split)) + redactor.push(line.slice(split)) + redactor.flush();
        for (const secretLine of secretLines) {
          assert.notInclude(output, secretLine, `split ${split} leaked ${secretLine}`);
        }
      }
    }
  });

  it("redacts PEM-like body lines while keeping header and footer readable", () => {
    const header = "-----BEGIN MADE UP KEY-----";
    const body = ["MADEUPBODYLINE001", "MADEUPBODYLINE002"];
    const footer = "-----END MADE UP KEY-----";
    const secret = [header, ...body, footer].join("\n");

    const redactor = makeStreamRedactor(makeRedactor([secret]));
    const output =
      [header, ...body, footer].map((line) => redactor.push(`${line}\n`)).join("") +
      redactor.flush();
    assert.include(output, header);
    assert.include(output, footer);
    for (const bodyLine of body) {
      assert.notInclude(output, bodyLine);
    }

    const alone = makeStreamRedactor(makeRedactor([secret]));
    assert.equal(alone.push(`${body[0]}\n`) + alone.flush(), "[REDACTED]\n");
  });
});

const assertRedactionSafe = (error: unknown, label: string) => {
  const surfaces = [
    error instanceof Error ? error.message : String(error),
    String(error),
    JSON.stringify(error) ?? "",
    Cause.pretty(Cause.isCause(error) ? error : Cause.fail(error)),
  ];
  for (const piece of keyPieces(TEST_KEY)) {
    for (const surface of surfaces) {
      assert.isFalse(
        surface.includes(piece),
        `${label} leaked an 8-character key piece into output`,
      );
    }
  }
};

const makeConnection = () => ({
  protocol: "openai" as const,
  baseUrl: "https://api.test/v1",
  apiKey: Redacted.make(TEST_KEY),
  authHeader: "bearer" as const,
  label: "Test Provider",
});

const request = {
  model: "auto",
  system: "You are helpful.",
  entries: [{ role: "user" as const, text: "hi" }],
  currentTurnStart: 0,
  tools: [],
  maxOutputTokens: undefined,
};

describe("wire redaction proof", () => {
  it.effect("redacts a key echoed in an HTTP error body", () =>
    Effect.gen(function* () {
      const fetchFake: typeof globalThis.fetch = () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              error: { message: `The API key ${TEST_KEY} is invalid.`, type: "error" },
            }),
            { status: 401, headers: { "content-type": "application/json" } },
          ),
        );
      const program = Effect.gen(function* () {
        const httpClient = yield* HttpClient.HttpClient;
        const started = makeConnection();
        const requestHttp = HttpClientRequest.post("https://api.test/v1/chat/completions").pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${TEST_KEY}`,
            accept: "text/event-stream",
          }),
          HttpClientRequest.bodyJsonUnsafe({ ...request }),
        );
        return yield* Effect.flip(
          Stream.runCollect(
            streamAttempt({
              client: httpClient,
              request: requestHttp,
              connection: started,
              redact: makeRedactor([TEST_KEY]),
              decoder: createOpenAIDecoder(),
            }),
          ),
        );
      }).pipe(
        Effect.provide(FetchHttpClient.layer),
        Effect.provideService(FetchHttpClient.Fetch, fetchFake),
      );
      const error = yield* program;
      assert.equal(error._tag, "DirectApiError");
      assert.equal(error.kind, "auth");
      assert.include(error.message, "rejected the API key");
      assertRedactionSafe(error, "error body");
    }),
  );

  it.effect("drops a key carried by a thrown fetch error and logs nothing", () =>
    Effect.gen(function* () {
      const logged: Array<string> = [];
      const logger = Logger.make(({ logLevel, message, fiber }) => {
        logged.push(`${logLevel} ${String(message)}`);
        for (const [key, value] of Object.entries(fiber.getRef(References.CurrentLogAnnotations))) {
          logged.push(`${key}=${String(value)}`);
        }
      });
      const fetchFake: typeof globalThis.fetch = () =>
        Promise.reject(new Error(`fetch failed with ${TEST_KEY}`));
      const program = Effect.gen(function* () {
        const httpClient = yield* HttpClient.HttpClient;
        const started = makeConnection();
        const requestHttp = HttpClientRequest.post("https://api.test/v1/chat/completions").pipe(
          HttpClientRequest.setHeaders({
            authorization: `Bearer ${TEST_KEY}`,
            accept: "text/event-stream",
          }),
          HttpClientRequest.bodyJsonUnsafe({ ...request }),
        );
        return yield* Effect.flip(
          Stream.runCollect(
            streamAttempt({
              client: httpClient,
              request: requestHttp,
              connection: started,
              redact: makeRedactor([TEST_KEY]),
              decoder: createOpenAIDecoder(),
            }),
          ),
        );
      }).pipe(
        Effect.provide(Layer.mergeAll(Logger.layer([logger]), FetchHttpClient.layer)),
        Effect.provideService(FetchHttpClient.Fetch, fetchFake),
      );
      const error = yield* program;
      assert.equal(error._tag, "DirectApiError");
      assert.equal(error.kind, "network");
      assert.isTrue(error.retryable);
      assertRedactionSafe(error, "thrown fetch");
      for (const piece of keyPieces(TEST_KEY)) {
        assert.isFalse(
          logged.some((line) => line.includes(piece)),
          "logger leaked key piece",
        );
      }
    }),
  );
});
