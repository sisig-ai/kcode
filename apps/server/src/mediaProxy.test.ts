import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthEnvironmentScope,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpRouter } from "effect/http";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as MediaProxy from "./mediaProxy.ts";
import * as SqlitePersistence from "./persistence/Sqlite.ts";
import * as ManagedPolicy from "./policy/ManagedPolicy.ts";

const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
const PUBLIC_ADDRESS: MediaProxy.ResolvedAddress = { address: "93.184.216.34", family: 4 };

const makeAuthLayer = (prefix: string) => {
  const layerSqlite = SqlitePersistence.layerMemory;
  const layerBase = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  return EnvironmentAuth.layer.pipe(
    Layer.provideMerge(layerSqlite),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provide(layerBase),
  );
};

interface FakeResponseOptions {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: Uint8Array;
  readonly chunks?: ReadonlyArray<Uint8Array>;
}

const fakeResponse = (options?: FakeResponseOptions) => {
  let aborted = false;
  const chunks =
    options?.chunks ??
    (options?.body === undefined
      ? [PNG_BYTES]
      : options.body.byteLength === 0
        ? []
        : [options.body]);
  const response: MediaProxy.MediaProxyUpstreamResponse = {
    status: options?.status ?? 200,
    headers: options?.headers ?? { "content-type": "image/png" },
    chunks: {
      async *[Symbol.asyncIterator]() {
        for (const chunk of chunks) yield chunk;
      },
    },
    abort: () => {
      aborted = true;
    },
  };
  return { response, aborted: () => aborted };
};

const makeFixture = (options?: {
  readonly resolve?: MediaProxy.MediaProxyDeps["resolve"];
  readonly request?: MediaProxy.MediaProxyDeps["request"];
}) =>
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const clock = yield* Clock.Clock;
    const resolves: string[] = [];
    const requests: Array<Parameters<MediaProxy.MediaProxyDeps["request"]>[0]> = [];
    const resolve = options?.resolve ?? (async () => [PUBLIC_ADDRESS]);
    const request = options?.request ?? (async () => fakeResponse().response);
    const deps: MediaProxy.MediaProxyDeps = {
      resolve: async (hostname) => {
        resolves.push(hostname);
        return resolve(hostname);
      },
      request: async (input) => {
        requests.push(input);
        return request(input);
      },
    };
    const { handler } = yield* Effect.acquireRelease(
      Effect.sync(() =>
        HttpRouter.toWebHandler(
          MediaProxy.makeRoute(deps).pipe(
            Layer.provideMerge(Layer.succeed(Clock.Clock, clock)),
            Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
          ),
          { disableLogger: true },
        ),
      ),
      ({ dispose }) => Effect.promise(dispose),
    );

    const ticketFor = (
      scopes: ReadonlyArray<AuthEnvironmentScope> = [AuthOrchestrationReadScope],
    ) =>
      Effect.gen(function* () {
        const session = yield* auth.issueSession({ scopes });
        const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
        return Redacted.value(ticket);
      });

    const requestProxy = (
      params: URLSearchParams,
      ticket?: string,
      headers?: Readonly<Record<string, string>>,
    ) => {
      const query = new URLSearchParams(params);
      if (ticket !== undefined) query.set("wsTicket", ticket);
      return Effect.promise(() =>
        handler(
          new Request(
            `http://kcode.test${MediaProxy.MEDIA_PROXY_ROUTE}?${query.toString()}`,
            headers === undefined ? undefined : { headers },
          ),
        ),
      );
    };

    const get = (target: string, ticket?: string, headers?: Readonly<Record<string, string>>) =>
      requestProxy(new URLSearchParams({ url: target }), ticket, headers);

    return { get, requestProxy, ticketFor, resolves, requests };
  });

const layerAuth = makeAuthLayer("kcode-media-proxy-test-");

it.layer(layerAuth)("media proxy", (it) => {
  it.effect("translates missing authentication to 401 and a missing scope to 403", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const unauth = yield* fixture.get("https://cdn.example.com/a.png");
      expect(unauth.status).toBe(401);
      expect(unauth.headers.get("cache-control")).toBe("private, no-store");
      expect(unauth.headers.get("x-content-type-options")).toBe("nosniff");

      const ticket = yield* fixture.ticketFor([AuthOrchestrationOperateScope]);
      const forbidden = yield* fixture.get("https://cdn.example.com/a.png", ticket);
      expect(forbidden.status).toBe(403);
      expect(forbidden.headers.get("cache-control")).toBe("private, no-store");
      expect(forbidden.headers.get("x-content-type-options")).toBe("nosniff");

      expect(fixture.resolves).toEqual([]);
      expect(fixture.requests).toEqual([]);
    }),
  );

  it.effect("rejects missing, malformed, credentialed, non-http and oversized URLs", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const ticket = yield* fixture.ticketFor();
      const notFound = yield* fixture.requestProxy(new URLSearchParams(), ticket);
      expect(notFound.status).toBe(400);

      for (const target of [
        "",
        "not a url",
        "ftp://cdn.example.com/a.png",
        "file:///etc/passwd",
        "http://user:pass@cdn.example.com/a.png",
        "http://@cdn.example.com/a.png",
        `https://cdn.example.com/${"a".repeat(MediaProxy.MEDIA_PROXY_MAX_URL_LENGTH)}`,
      ]) {
        const response = yield* fixture.get(target, ticket);
        expect(response.status, target).toBe(400);
      }
      expect(fixture.resolves).toEqual([]);
      expect(fixture.requests).toEqual([]);
    }),
  );

  it.effect("blocks local/internal hostnames and non-public IP literals before resolving", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const ticket = yield* fixture.ticketFor();
      for (const target of [
        "http://localhost/a.png",
        "http://sub.localhost/a.png",
        "http://printer.local/a.png",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://127.0.0.1/a.png",
        "http://10.0.0.1/a.png",
        "http://192.168.1.10/a.png",
        "http://172.16.0.1/a.png",
        "http://169.254.169.254/latest/meta-data/",
        "http://0.0.0.0/a.png",
        "http://100.64.0.1/a.png",
        "http://224.0.0.1/a.png",
        "http://[::1]/a.png",
        "http://[::ffff:127.0.0.1]/a.png",
        "http://[fc00::1]/a.png",
        "http://[fe80::1]/a.png",
        "http://[2001:db8::1]/a.png",
        "http://2130706433/a.png",
      ]) {
        const response = yield* fixture.get(target, ticket);
        expect(response.status, target).toBe(403);
      }
      expect(fixture.resolves).toEqual([]);
      expect(fixture.requests).toEqual([]);
    }),
  );

  it.effect("rejects hostnames that resolve to any non-public or invalid address", () =>
    Effect.gen(function* () {
      for (const addresses of [
        [{ address: "127.0.0.1", family: 4 }],
        [
          { address: "93.184.216.34", family: 4 },
          { address: "10.0.0.5", family: 4 },
        ],
        [{ address: "::ffff:127.0.0.1", family: 6 }],
        [{ address: "fe80::1%eth0", family: 6 }],
        [{ address: "not-an-ip", family: 4 }],
      ] as ReadonlyArray<ReadonlyArray<MediaProxy.ResolvedAddress>>) {
        const fixture = yield* makeFixture({ resolve: async () => addresses });
        const ticket = yield* fixture.ticketFor();
        const response = yield* fixture.get("https://cdn.example.com/a.png", ticket);
        expect(response.status).toBe(403);
        expect(fixture.resolves).toEqual(["cdn.example.com"]);
        expect(fixture.requests).toEqual([]);
      }
    }),
  );

  it.effect("reports DNS/upstream failures as 502", () =>
    Effect.gen(function* () {
      const rejecting = yield* makeFixture({
        resolve: async () => {
          throw new Error("DNS failed");
        },
      });
      const ticket = yield* rejecting.ticketFor();
      expect((yield* rejecting.get("https://cdn.example.com/a.png", ticket)).status).toBe(502);

      const empty = yield* makeFixture({ resolve: async () => [] });
      const ticket2 = yield* empty.ticketFor();
      expect((yield* empty.get("https://cdn.example.com/a.png", ticket2)).status).toBe(502);

      const failing = yield* makeFixture({
        request: async () => {
          throw new Error("connection refused");
        },
      });
      const ticket3 = yield* failing.ticketFor();
      expect((yield* failing.get("https://cdn.example.com/a.png", ticket3)).status).toBe(502);
    }),
  );

  it.effect("aborts the pending upstream request when the fetch is interrupted", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let aborted = false;
      const fiber = yield* MediaProxy.fetchMediaProxy("https://cdn.example.com/a.png", {
        resolve: async () => [PUBLIC_ADDRESS],
        request: (input) => {
          const pending = new Promise<MediaProxy.MediaProxyUpstreamResponse>((_resolve, reject) => {
            input.signal.addEventListener("abort", () => {
              aborted = true;
              reject(new Error("aborted"));
            });
          });
          Deferred.doneUnsafe(started, Effect.void);
          return pending;
        },
      }).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(fiber);
      expect(aborted).toBe(true);
    }),
  );

  it.effect("streams an allowed public image without forwarding caller or upstream headers", () =>
    Effect.gen(function* () {
      const upstream = fakeResponse({
        headers: {
          "content-type": "image/png; charset=binary",
          "content-length": String(PNG_BYTES.byteLength),
          "set-cookie": "upstream=1; Path=/",
          "x-upstream-secret": "leak",
        },
      });
      const fixture = yield* makeFixture({ request: async () => upstream.response });
      const ticket = yield* fixture.ticketFor();
      const response = yield* fixture.get("https://cdn.example.com/image.png?size=large", ticket, {
        cookie: "kcode_session=secret",
        authorization: "Bearer secret",
        "proxy-authorization": "Basic secret",
        referer: "https://kcode.test/",
        origin: "https://kcode.test",
      });

      expect(response.status).toBe(200);
      expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
        PNG_BYTES,
      );
      expect(response.headers.get("content-type")).toBe("image/png");
      expect(response.headers.get("content-length")).toBe(String(PNG_BYTES.byteLength));
      expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
      expect(response.headers.get("x-content-type-options")).toBe("nosniff");
      expect(response.headers.get("content-disposition")).toBe("inline");
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(response.headers.get("x-upstream-secret")).toBeNull();
      expect(upstream.aborted()).toBe(true);

      expect(fixture.resolves).toEqual(["cdn.example.com"]);
      expect(fixture.requests).toHaveLength(1);
      expect(fixture.requests[0]!.addresses).toEqual([PUBLIC_ADDRESS]);
      expect(fixture.requests[0]!.url.toString()).toBe(
        "https://cdn.example.com/image.png?size=large",
      );
      expect(Object.keys(fixture.requests[0]!.headers).sort()).toEqual(["accept", "user-agent"]);
      expect(fixture.requests[0]!.headers).not.toHaveProperty("cookie");
      expect(fixture.requests[0]!.headers).not.toHaveProperty("authorization");
      expect(fixture.requests[0]!.headers).not.toHaveProperty("proxy-authorization");
      expect(fixture.requests[0]!.headers).not.toHaveProperty("referer");
      expect(fixture.requests[0]!.headers).not.toHaveProperty("origin");
    }),
  );

  it.effect("allows the media content-type allowlist and adds CSP only for SVG", () =>
    Effect.gen(function* () {
      for (const [contentType, body] of [
        ["image/png", PNG_BYTES],
        ["video/mp4", new Uint8Array([1, 2, 3])],
        ["audio/mpeg", new Uint8Array([4, 5, 6])],
        ["application/pdf", new Uint8Array([0x25, 0x50, 0x44, 0x46])],
        ["application/octet-stream", new Uint8Array([7, 8, 9])],
      ] as const) {
        const fixture = yield* makeFixture({
          request: async () =>
            fakeResponse({ headers: { "content-type": contentType }, body }).response,
        });
        const ticket = yield* fixture.ticketFor();
        const response = yield* fixture.get("https://cdn.example.com/file", ticket);
        expect(response.status, contentType).toBe(200);
        expect(response.headers.get("content-type"), contentType).toBe(contentType);
      }

      const svgFixture = yield* makeFixture({
        request: async () =>
          fakeResponse({
            headers: { "content-type": "image/svg+xml" },
            body: new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
          }).response,
      });
      const svgTicket = yield* svgFixture.ticketFor();
      const svg = yield* svgFixture.get("https://cdn.example.com/image.svg", svgTicket);
      expect(svg.status).toBe(200);
      expect(svg.headers.get("content-security-policy")).toBe(
        "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      );
    }),
  );

  it.effect("rejects disallowed content types and HTML disguised as media", () =>
    Effect.gen(function* () {
      for (const headers of [
        { "content-type": "text/html" },
        { "content-type": "text/plain" },
        { "content-type": "application/json" },
        {},
      ]) {
        const fixture = yield* makeFixture({
          request: async () =>
            fakeResponse({ headers, body: new TextEncoder().encode("<html></html>") }).response,
        });
        const ticket = yield* fixture.ticketFor();
        const response = yield* fixture.get("https://cdn.example.com/page", ticket);
        expect(response.status).toBe(415);
      }

      const sniffed = yield* makeFixture({
        request: async () =>
          fakeResponse({
            headers: { "content-type": "application/octet-stream" },
            body: new TextEncoder().encode("  <!doctype html><html><body>secret</body></html>"),
          }).response,
      });
      const ticket = yield* sniffed.ticketFor();
      expect((yield* sniffed.get("https://cdn.example.com/secret", ticket)).status).toBe(415);
    }),
  );

  it.effect("enforces the response body size limit", () =>
    Effect.gen(function* () {
      const declared = yield* makeFixture({
        request: async () =>
          fakeResponse({
            headers: {
              "content-type": "image/png",
              "content-length": String(MediaProxy.MEDIA_PROXY_MAX_BODY_BYTES + 1),
            },
            body: new Uint8Array(0),
          }).response,
      });
      const ticket = yield* declared.ticketFor();
      expect((yield* declared.get("https://cdn.example.com/huge.png", ticket)).status).toBe(413);

      const chunk = new Uint8Array(1024 * 1024);
      const streaming = yield* makeFixture({
        request: async () =>
          fakeResponse({
            headers: { "content-type": "image/png" },
            chunks: Array.from(
              { length: Math.ceil(MediaProxy.MEDIA_PROXY_MAX_BODY_BYTES / chunk.byteLength) + 1 },
              () => chunk,
            ),
          }).response,
      });
      const ticket2 = yield* streaming.ticketFor();
      expect((yield* streaming.get("https://cdn.example.com/huge.png", ticket2)).status).toBe(413);
    }),
  );

  it.effect("validates redirect targets and caps redirect hops", () =>
    Effect.gen(function* () {
      const toPrivate = yield* makeFixture({
        request: async () =>
          fakeResponse({
            status: 302,
            headers: { location: "http://127.0.0.1/private.png" },
            body: new Uint8Array(0),
          }).response,
      });
      const ticket = yield* toPrivate.ticketFor();
      expect((yield* toPrivate.get("https://cdn.example.com/a.png", ticket)).status).toBe(403);
      expect(toPrivate.requests).toHaveLength(1);

      const toPrivateDns = yield* makeFixture({
        resolve: async (hostname) =>
          hostname === "cdn.example.com" ? [PUBLIC_ADDRESS] : [{ address: "10.0.0.7", family: 4 }],
        request: async () =>
          fakeResponse({
            status: 301,
            headers: { location: "http://private.example.com/a.png" },
            body: new Uint8Array(0),
          }).response,
      });
      const ticket2 = yield* toPrivateDns.ticketFor();
      expect((yield* toPrivateDns.get("https://cdn.example.com/a.png", ticket2)).status).toBe(403);
      expect(toPrivateDns.resolves).toEqual(["cdn.example.com", "private.example.com"]);
      expect(toPrivateDns.requests).toHaveLength(1);

      const toFile = yield* makeFixture({
        request: async () =>
          fakeResponse({
            status: 307,
            headers: { location: "file:///etc/passwd" },
            body: new Uint8Array(0),
          }).response,
      });
      const ticket3 = yield* toFile.ticketFor();
      expect((yield* toFile.get("https://cdn.example.com/a.png", ticket3)).status).toBe(400);
      expect(toFile.requests).toHaveLength(1);

      const loop = yield* makeFixture({
        request: async (input) =>
          fakeResponse({
            status: 302,
            headers: { location: input.url.toString() },
            body: new Uint8Array(0),
          }).response,
      });
      const ticket4 = yield* loop.ticketFor();
      expect((yield* loop.get("https://cdn.example.com/loop.png", ticket4)).status).toBe(502);
      expect(loop.requests).toHaveLength(4);
    }),
  );

  it.effect("follows validated redirects to the media", () =>
    Effect.gen(function* () {
      let call = 0;
      const fixture = yield* makeFixture({
        request: async (input) => {
          call++;
          if (call === 1) {
            expect(input.url.hostname).toBe("cdn.example.com");
            return fakeResponse({
              status: 302,
              headers: { location: "/final.png" },
              body: new Uint8Array(0),
            }).response;
          }
          expect(input.url.pathname).toBe("/final.png");
          return fakeResponse().response;
        },
      });
      const ticket = yield* fixture.ticketFor();
      const response = yield* fixture.get("https://cdn.example.com/start.png", ticket);
      expect(response.status).toBe(200);
      expect(new Uint8Array(yield* Effect.promise(() => response.arrayBuffer()))).toEqual(
        PNG_BYTES,
      );
      expect(fixture.requests).toHaveLength(2);
      expect(fixture.resolves).toEqual(["cdn.example.com", "cdn.example.com"]);
    }),
  );
});
