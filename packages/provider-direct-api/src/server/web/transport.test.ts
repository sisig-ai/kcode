// oxlint-disable effecttsgo/node-builtin-import -- local node:http and node:zlib fixtures test the real web transport.
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeZlib from "node:zlib";

import { makeNodeWebTransport, type WebLookup } from "./transport.ts";

const PUBLIC_IPV4 = { address: "93.184.216.34", family: 4 };
const PRIVATE_IPV4 = { address: "10.0.0.17", family: 4 };
const LOOPBACK = { address: "127.0.0.1", family: 4 };

const fakeLookup = (
  addresses: ReadonlyArray<NodeDns.LookupAddress>,
  onLookup?: () => void,
): WebLookup => {
  return (_hostname, callback) => {
    onLookup?.();
    queueMicrotask(() => callback(null, addresses));
  };
};

const withServer = <A, E>(
  handler: NodeHttp.RequestListener,
  run: (port: number) => Effect.Effect<A, E>,
): Effect.Effect<A, E> =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer(handler);
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) =>
          Effect.callback<void>((resume) => {
            listening.closeAllConnections();
            listening.close(() => resume(Effect.void));
          }),
      );
      const address = server.address();
      if (address === null || typeof address === "string") {
        return yield* Effect.die(new Error("Expected a TCP server address."));
      }
      return yield* run(address.port);
    }),
  );

const localTransport = () =>
  makeNodeWebTransport({
    allowLoopback: true,
    lookup: fakeLookup([LOOPBACK]),
  });

describe("web transport security", () => {
  it.effect("blocks a private DNS answer for a public hostname", () =>
    Effect.gen(function* () {
      let lookups = 0;
      const transport = makeNodeWebTransport({
        lookup: fakeLookup([PRIVATE_IPV4], () => {
          lookups += 1;
        }),
      });
      const result = yield* Effect.result(
        transport.fetch({
          url: "https://public.example.com/",
          maxBytes: 1024,
          timeoutMs: 20_000,
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.kind).toBe("blocked-address");
      }
      expect(lookups).toBe(1);
    }),
  );

  it.effect("blocks a mix of public and private DNS answers", () =>
    Effect.gen(function* () {
      const transport = makeNodeWebTransport({
        lookup: fakeLookup([PUBLIC_IPV4, PRIVATE_IPV4]),
      });
      const result = yield* Effect.result(
        transport.fetch({
          url: "https://public.example.com/",
          maxBytes: 1024,
          timeoutMs: 20_000,
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure.kind).toBe("blocked-address");
      }
    }),
  );

  it.effect("tries all validated DNS addresses so a broken IPv6 route does not fail", () =>
    Effect.gen(function* () {
      const ipv6Loopback = { address: "::1", family: 6 };
      yield* withServer(
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("reached");
        },
        (port) =>
          Effect.gen(function* () {
            const transport = makeNodeWebTransport({
              allowLoopback: true,
              lookup: fakeLookup([ipv6Loopback, LOOPBACK]),
            });
            const fetched = yield* transport.fetch({
              url: `http://public.example.com:${port}/`,
              maxBytes: 1024,
              timeoutMs: 20_000,
            });
            expect(fetched.status).toBe(200);
            expect(new TextDecoder().decode(fetched.body)).toBe("reached");
          }),
      );
    }),
  );

  it.effect("checks IP literals before connecting, including legacy numeric forms", () =>
    Effect.gen(function* () {
      let lookups = 0;
      const transport = makeNodeWebTransport({
        lookup: fakeLookup([LOOPBACK], () => {
          lookups += 1;
        }),
      });
      const blocked = [
        "http://127.0.0.1/",
        "http://0.0.0.0/",
        "http://169.254.169.254/",
        "http://10.1.2.3/",
        "http://100.64.1.1/",
        "http://198.18.0.1/",
        "http://[::1]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[fd00::1]/",
        "http://[fe80::1]/",
        "http://[64:ff9b::7f00:1]/",
        "http://2130706433/",
        "http://0x7f000001/",
        "http://0177.0.0.1/",
      ];
      for (const url of blocked) {
        const result = yield* Effect.result(
          transport.fetch({ url, maxBytes: 1024, timeoutMs: 20_000 }),
        );
        expect(Result.isFailure(result), url).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.kind, url).toBe("blocked-address");
        }
      }
      expect(lookups).toBe(0);
    }),
  );

  it.effect("follows redirects and refuses a redirect to a private address or a loop", () =>
    Effect.gen(function* () {
      const server = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
        if (request.url === "/redirect") {
          response.writeHead(302, { location: "/target" });
          response.end();
          return;
        }
        if (request.url === "/target") {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("reached target");
          return;
        }
        if (request.url === "/private") {
          response.writeHead(302, { location: "http://10.0.0.1/secret" });
          response.end();
          return;
        }
        if (request.url === "/loop") {
          response.writeHead(302, { location: "/loop" });
          response.end();
          return;
        }
        response.writeHead(404);
        response.end();
      };
      yield* withServer(server, (port) =>
        Effect.gen(function* () {
          const transport = localTransport();
          const base = `http://public.example.com:${port}`;
          const followed = yield* transport.fetch({
            url: `${base}/redirect`,
            maxBytes: 1024,
            timeoutMs: 20_000,
          });
          expect(followed.status).toBe(200);
          expect(followed.finalUrl).toBe(`${base}/target`);
          expect(new TextDecoder().decode(followed.body)).toBe("reached target");

          const privateRedirect = yield* Effect.result(
            transport.fetch({
              url: `${base}/private`,
              maxBytes: 1024,
              timeoutMs: 20_000,
            }),
          );
          expect(Result.isFailure(privateRedirect)).toBe(true);
          if (Result.isFailure(privateRedirect)) {
            expect(privateRedirect.failure.kind).toBe("blocked-address");
          }

          const loop = yield* Effect.result(
            transport.fetch({
              url: `${base}/loop`,
              maxBytes: 1024,
              timeoutMs: 20_000,
            }),
          );
          expect(Result.isFailure(loop)).toBe(true);
          if (Result.isFailure(loop)) {
            expect(loop.failure.kind).toBe("redirect");
            expect(loop.failure.detail).toContain("5");
          }
        }),
      );
    }),
  );

  it.effect("refuses cross-site redirects when asked but follows www and same-site redirects", () =>
    Effect.gen(function* () {
      const portOf = (request: NodeHttp.IncomingMessage): string => {
        const host = request.headers.host ?? "";
        const index = host.lastIndexOf(":");
        return index >= 0 ? host.slice(index) : "";
      };
      const server = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
        if (request.url === "/cross") {
          response.writeHead(302, {
            location: `http://other.example.com${portOf(request)}/target`,
          });
          response.end();
          return;
        }
        if (request.url === "/www") {
          response.writeHead(302, {
            location: `http://www.public.example.com${portOf(request)}/target`,
          });
          response.end();
          return;
        }
        if (request.url === "/target") {
          response.writeHead(200, { "content-type": "text/plain" });
          response.end("reached target");
          return;
        }
        response.writeHead(404);
        response.end();
      };
      yield* withServer(server, (port) =>
        Effect.gen(function* () {
          const transport = localTransport();
          const base = `http://public.example.com:${port}`;
          const refused = yield* Effect.result(
            transport.fetch({
              url: `${base}/cross`,
              maxBytes: 1024,
              timeoutMs: 20_000,
              sameSiteRedirectsOnly: true,
            }),
          );
          expect(Result.isFailure(refused)).toBe(true);
          if (Result.isFailure(refused)) {
            expect(refused.failure.kind).toBe("redirect");
            expect(refused.failure.detail).toBe(
              `The page redirects to another site: http://other.example.com:${port}/target. Call web_fetch with that URL if you need it.`,
            );
          }

          const www = yield* transport.fetch({
            url: `${base}/www`,
            maxBytes: 1024,
            timeoutMs: 20_000,
            sameSiteRedirectsOnly: true,
          });
          expect(www.status).toBe(200);
          expect(www.finalUrl).toBe(`http://www.public.example.com:${port}/target`);

          const crossSite = yield* transport.fetch({
            url: `${base}/cross`,
            maxBytes: 1024,
            timeoutMs: 20_000,
          });
          expect(crossSite.status).toBe(200);
          expect(crossSite.finalUrl).toBe(`http://other.example.com:${port}/target`);
        }),
      );
    }),
  );

  it.effect("applies the byte cap to decompressed gzip bytes", () =>
    Effect.gen(function* () {
      const compressed = NodeZlib.gzipSync(Buffer.alloc(2 * 1024 * 1024, "a"));
      yield* withServer(
        (_request, response) => {
          response.writeHead(200, {
            "content-type": "text/plain",
            "content-encoding": "gzip",
          });
          response.end(compressed);
        },
        (port) =>
          Effect.gen(function* () {
            const response = yield* localTransport().fetch({
              url: `http://public.example.com:${port}/bomb`,
              maxBytes: 1_000,
              timeoutMs: 20_000,
            });
            expect(response.truncated).toBe(true);
            expect(response.body.length).toBeLessThanOrEqual(1_000);
            expect(response.body.length).toBeGreaterThan(0);
            expect(new TextDecoder().decode(response.body)).toBe("a".repeat(response.body.length));
          }),
      );
    }),
  );

  it.effect("enforces one overall deadline even after body bytes arrived", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      yield* withServer(
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.write("first chunk");
          response.on("close", () => {
            Deferred.doneUnsafe(closed, Effect.void);
          });
          Deferred.doneUnsafe(started, Effect.void);
        },
        (port) =>
          Effect.gen(function* () {
            const transport = localTransport();
            const fiber = yield* Effect.forkChild(
              Effect.result(
                transport.fetch({
                  url: `http://public.example.com:${port}/stall`,
                  maxBytes: 1024,
                  timeoutMs: 20_000,
                }),
              ),
            );
            yield* Deferred.await(started);
            yield* TestClock.adjust(Duration.seconds(20));
            const result = yield* Fiber.join(fiber);
            expect(Result.isFailure(result)).toBe(true);
            if (Result.isFailure(result)) {
              expect(result.failure.kind).toBe("timeout");
            }
            yield* Deferred.await(closed);
          }),
      );
    }),
  );

  it.effect("interruption destroys the socket", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const closed = yield* Deferred.make<void>();
      yield* withServer(
        (_request, response) => {
          response.writeHead(200, { "content-type": "text/plain" });
          response.write("partial");
          response.on("close", () => {
            Deferred.doneUnsafe(closed, Effect.void);
          });
          Deferred.doneUnsafe(started, Effect.void);
        },
        (port) =>
          Effect.gen(function* () {
            const transport = localTransport();
            const fiber = yield* Effect.forkChild(
              transport.fetch({
                url: `http://public.example.com:${port}/stall`,
                maxBytes: 1024,
                timeoutMs: 20_000,
              }),
            );
            yield* Deferred.await(started);
            yield* Fiber.interrupt(fiber);
            const exit = yield* Fiber.await(fiber);
            expect(Exit.hasInterrupts(exit)).toBe(true);
            yield* Deferred.await(closed);
          }),
      );
    }),
  );
});
