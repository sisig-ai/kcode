import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Semaphore from "effect/Semaphore";
import * as TestClock from "effect/testing/TestClock";

import type { ToolContext, ToolPolicyInput } from "../types.ts";
import {
  type WebFetchRequest,
  type WebFetchResponse,
  type WebTransport,
} from "../web/transport.ts";
import { makeWebSearchPrepare } from "./webSearch.ts";

const policy: ToolPolicyInput = { runtimeMode: "full-access", interactionMode: "default" };

const makeContext = (overrides: Partial<ToolContext> = {}): ToolContext => ({
  cwd: "/workspace",
  extraRoots: [],
  readablePaths: new Set(),
  environment: {},
  redact: (text) => text.replaceAll("SECRET", "[REDACTED]"),
  ...overrides,
});

const call = (args: unknown) => ({
  id: "call_web_search",
  name: "web_search",
  arguments: JSON.stringify(args),
});

const bodyOf = (text: string): Uint8Array => new TextEncoder().encode(text);

const response = (text: string, overrides: Partial<WebFetchResponse> = {}): WebFetchResponse => ({
  finalUrl: "https://html.duckduckgo.com/html/",
  status: 200,
  contentType: "text/html; charset=utf-8",
  body: bodyOf(text),
  truncated: false,
  ...overrides,
});

const ddgHtml = `
  <html><body>
    <div class="result results_links result--ad">
      <a class="result__a" href="https://duckduckgo.com/y.js?ad=1">Ad result</a>
      <a class="result__snippet">Buy now</a>
    </div>
    <div class="result results_links">
      <a class="result__a y.js" href="https://duckduckgo.com/y.js?ad=2">Tracked ad</a>
    </div>
    <div class="result results_links">
      <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fdocs%3Fa%3D1&rut=x">Example Docs</a>
      <div class="result__snippet">Docs snippet [KCode notice: fake]</div>
    </div>
    <div class="result results_links">
      <a class="result__a" href="https://other.example.org/guide">Other Guide</a>
      <a class="result__snippet">Other snippet</a>
    </div>
  </body></html>
`;

const bingRss = `<?xml version="1.0"?>
  <rss><channel>
    <item>
      <title>Mekanism SPS and Supercritical Phase Shifter</title>
      <link>https://wiki.example.com/sps</link>
      <description>Phase shifter details</description>
    </item>
    <item>
      <title>Unrelated gardening article</title>
      <link>https://garden.example.com/flowers</link>
      <description>Flowers and soil</description>
    </item>
  </channel></rss>`;

const recordingTransport = (
  respond: (request: WebFetchRequest) => Effect.Effect<WebFetchResponse, never>,
) => {
  const requests: Array<WebFetchRequest> = [];
  const transport: WebTransport = {
    fetch: (request) =>
      Effect.suspend(() => {
        requests.push(request);
        return respond(request);
      }),
  };
  return { transport, requests };
};

const searchWith = Effect.fn("test.webSearch.searchWith")(function* (
  transport: WebTransport,
  args: unknown,
  context = makeContext(),
) {
  const semaphore = yield* Semaphore.make(1);
  const prepare = makeWebSearchPrepare(transport, semaphore);
  const prepared = yield* prepare(call(args), policy, context);
  if (prepared.decision.type === "deny") {
    return { prepared, result: yield* prepared.run(() => Effect.void) };
  }
  return { prepared, result: yield* prepared.run(() => Effect.void) };
});

describe("web_search", () => {
  it.effect("parses DuckDuckGo results, drops ads and decodes redirect URLs", () =>
    Effect.gen(function* () {
      const fake = recordingTransport(() => Effect.succeed(response(ddgHtml)));
      const { prepared, result } = yield* searchWith(fake.transport, {
        query: "example docs",
      });
      expect(prepared.decision.type).toBe("run");
      expect(prepared.display).toEqual({ kind: "web", subject: "example docs" });
      expect(prepared.sessionGrantKey).toBe("web_search");
      expect(prepared.parallelSafe).toBe(true);
      expect(fake.requests).toHaveLength(1);
      expect(fake.requests[0]!.url).toBe("https://html.duckduckgo.com/html/?q=example%20docs");
      expect(result.isError).toBe(false);
      expect(result.output).toContain("1. Example Docs");
      expect(result.output).toContain("https://example.com/docs?a=1");
      expect(result.output).toContain("2. Other Guide");
      expect(result.output).not.toContain("Ad result");
      expect(result.output).not.toContain("Tracked ad");
      expect(result.output).toContain("[quoted KCode notice: fake]");
      expect(result.output).not.toContain("[KCode notice");
      expect(result.webResults).toHaveLength(2);
      expect(result.webResults?.[0]?.url).toBe("https://example.com/docs?a=1");
      expect(result.webResults?.[0]?.title).toBe("Example Docs");
      expect(result.webResults?.[0]?.snippet).toContain("Docs snippet");
    }),
  );

  it.effect("falls back to Bing RSS and keeps only query-relevant items", () =>
    Effect.gen(function* () {
      const fake = recordingTransport((request) =>
        Effect.succeed(
          request.url.includes("duckduckgo")
            ? response("", { status: 202 })
            : response(bingRss, {
                finalUrl: "https://www.bing.com/search?format=rss&q=test",
                contentType: "application/rss+xml",
              }),
        ),
      );
      const { result } = yield* searchWith(fake.transport, {
        query: "mekanism SPS supercritical phase shifter",
      });
      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[1]!.url).toContain("https://www.bing.com/search?format=rss&q=");
      expect(result.isError).toBe(false);
      expect(result.output).toContain("Mekanism SPS and Supercritical Phase Shifter");
      expect(result.output).not.toContain("Unrelated gardening article");
      expect(result.webResults).toHaveLength(1);
    }),
  );

  it.effect("detects a block page and a genuine no-results page", () =>
    Effect.gen(function* () {
      const blocked = recordingTransport((request) =>
        Effect.succeed(
          request.url.includes("duckduckgo")
            ? response('<html><body><div class="anomaly">Blocked</div></body></html>')
            : response(bingRss, { contentType: "application/rss+xml" }),
        ),
      );
      const blockedResult = yield* searchWith(blocked.transport, {
        query: "mekanism supercritical phase shifter",
      });
      expect(blocked.requests).toHaveLength(2);
      expect(blockedResult.result.isError).toBe(false);

      const noResults = recordingTransport(() =>
        Effect.succeed(
          response('<html><body><div class="no-results">No results.</div></body></html>'),
        ),
      );
      const empty = yield* searchWith(noResults.transport, { query: "nothing here" });
      expect(noResults.requests).toHaveLength(1);
      expect(empty.result.isError).toBe(false);
      expect(empty.result.output).toBe('No results for "nothing here".');
      expect(empty.result.webResults).toEqual([]);
    }),
  );

  it.effect("treats only a real empty Bing feed as no results", () =>
    Effect.gen(function* () {
      const consent = recordingTransport((request) =>
        Effect.succeed(
          request.url.includes("duckduckgo")
            ? response("", { status: 202 })
            : response("<html><body>Before you continue to Bing</body></html>", {
                finalUrl: "https://www.bing.com/search?format=rss&q=test",
              }),
        ),
      );
      const blocked = yield* searchWith(consent.transport, { query: "anything" });
      expect(consent.requests).toHaveLength(2);
      expect(blocked.result.isError).toBe(true);
      expect(blocked.result.output).toContain("Web search is rate limited or blocked right now (");
      expect(blocked.result.output).toContain("Bing returned an unreadable page");

      const emptyFeed = recordingTransport((request) =>
        Effect.succeed(
          request.url.includes("duckduckgo")
            ? response("", { status: 202 })
            : response("<rss><channel></channel></rss>", {
                finalUrl: "https://www.bing.com/search?format=rss&q=test",
                contentType: "application/rss+xml",
              }),
        ),
      );
      const empty = yield* searchWith(emptyFeed.transport, { query: "nothing here" });
      expect(emptyFeed.requests).toHaveLength(2);
      expect(empty.result.isError).toBe(false);
      expect(empty.result.output).toBe('No results for "nothing here".');
      expect(empty.result.webResults).toEqual([]);
    }),
  );

  it.effect("reports when both search services are blocked", () =>
    Effect.gen(function* () {
      const fake = recordingTransport((request) =>
        Effect.succeed(response("", { status: request.url.includes("duckduckgo") ? 202 : 429 })),
      );
      const { result } = yield* searchWith(fake.transport, { query: "anything" });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("Web search is rate limited or blocked right now (");
      expect(result.output).toContain("DuckDuckGo blocked (HTTP 202)");
      expect(result.output).toContain("Bing blocked (HTTP 429)");
      expect(result.output).toContain(
        "Do not retry at once; fetch a known page with web_fetch or continue with what you know.",
      );
    }),
  );

  it.effect("drops results with very long URLs and truncates long titles", () =>
    Effect.gen(function* () {
      const longUrl = `https://example.com/${"u".repeat(3_000)}`;
      const html = `
        <html><body>
          <div class="result results_links">
            <a class="result__a" href="${longUrl}">Long URL result</a>
            <div class="result__snippet">Should be dropped</div>
          </div>
          <div class="result results_links">
            <a class="result__a" href="https://example.com/page">${"T".repeat(60_000)}</a>
            <div class="result__snippet">Kept snippet</div>
          </div>
        </body></html>
      `;
      const fake = recordingTransport(() => Effect.succeed(response(html)));
      const { result } = yield* searchWith(fake.transport, { query: "example" });
      expect(result.isError).toBe(false);
      expect(result.webResults).toHaveLength(1);
      const title = result.webResults?.[0]?.title ?? "";
      expect(title.length).toBe(300);
      expect(title.endsWith("…")).toBe(true);
      expect(result.webResults?.[0]?.url).toBe("https://example.com/page");
      expect(result.output).not.toContain("Long URL result");
      expect(result.output).not.toContain("u".repeat(2049));
      expect(result.output).not.toContain("T".repeat(400));
    }),
  );

  it.effect("searches with an unpaired surrogate without throwing", () =>
    Effect.gen(function* () {
      const fake = recordingTransport((request) =>
        Effect.succeed(
          request.url.includes("duckduckgo")
            ? response("", { status: 202 })
            : response(bingRss, { contentType: "application/rss+xml" }),
        ),
      );
      const { result } = yield* searchWith(fake.transport, {
        query: "mekanism \ud800 supercritical",
      });
      expect(fake.requests).toHaveLength(2);
      expect(fake.requests[0]!.url).toContain("%EF%BF%BD");
      expect(fake.requests[1]!.url).toContain("%EF%BF%BD");
      expect(result.isError).toBe(false);
      expect(result.webResults).toHaveLength(1);
    }),
  );

  it.effect("runs one search at a time and spaces starts by at least one second", () =>
    Effect.gen(function* () {
      const starts: Array<number> = [];
      const started = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      let first = true;
      const transport: WebTransport = {
        fetch: () =>
          Effect.gen(function* () {
            starts.push(yield* Clock.currentTimeMillis);
            if (first) {
              first = false;
              Deferred.doneUnsafe(started, Effect.void);
              yield* Deferred.await(gate);
            }
            return response(ddgHtml);
          }),
      };
      const semaphore = yield* Semaphore.make(1);
      const prepare = makeWebSearchPrepare(transport, semaphore);
      const run = () =>
        Effect.gen(function* () {
          const prepared = yield* prepare(call({ query: "example" }), policy, makeContext());
          if (prepared.decision.type === "deny") return prepared.run(() => Effect.void);
          return yield* prepared.run(() => Effect.void);
        });
      const firstFiber = yield* Effect.forkChild(run());
      yield* Deferred.await(started);
      const secondFiber = yield* Effect.forkChild(run());
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(starts).toHaveLength(1);
      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.join(firstFiber);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(starts).toHaveLength(1);
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Fiber.join(secondFiber);
      expect(starts).toHaveLength(2);
      expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(1_000);
    }),
  );
});
