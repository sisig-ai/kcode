// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- raw request paths and streaming responses need the real HTTP boundary.
import { expect, it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessWriteScope,
  AuthOrchestrationReadScope,
  type AuthGrantScope,
  type AuthMcpClientAccess,
  EnvironmentId,
  peerLinkProxyPath,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { Toolkit } from "effect/ai";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as ClientConnections from "./ClientConnections.ts";
import * as PeerClientPairing from "./PeerClientPairing.ts";
import * as PeerLinkProxy from "./PeerLinkProxy.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const NoTools = Toolkit.make();
const SANDBOX_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const AUTH_METADATA = {
  deviceType: "desktop" as const,
  os: "Linux",
  browser: "Chrome",
  ipAddress: "127.0.0.1",
};

interface RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

const makeRig = (options?: { readonly access?: AuthMcpClientAccess }) =>
  Effect.gen(function* () {
    const lastRequest = yield* Ref.make<RecordedRequest | undefined>(undefined);
    const bToken = yield* Ref.make<string | undefined>(undefined);
    const bWsTicket = yield* Ref.make<string | undefined>(undefined);
    const bWsProtocol = yield* Ref.make<string | null>(null);
    const streamChunks = yield* Queue.unbounded<Uint8Array>();

    const boxRoutes = Layer.mergeAll(
      HttpRouter.add(
        "*",
        "/api/proxy-echo",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const expected = yield* Ref.get(bToken);
          if (expected === undefined || request.headers.authorization !== `Bearer ${expected}`) {
            return HttpServerResponse.text("Unauthorized", { status: 401 });
          }
          yield* Ref.set(lastRequest, {
            method: request.method,
            url: request.url,
            headers: { ...request.headers },
          });
          return HttpServerResponse.text(`hello ${request.method}`, {
            contentType: "text/plain",
            headers: {
              "set-cookie": "leaked=1; Path=/",
              "clear-site-data": '"*"',
              "service-worker-allowed": "/sw.js",
              "access-control-allow-origin": "*",
              "access-control-expose-headers": "etag",
              etag: '"etag-1"',
              "cache-control": "private, max-age=60",
              "content-disposition": 'attachment; filename="report.txt"',
              "content-security-policy": "default-src 'self'; script-src *",
              "x-peer-custom": "kept",
            },
          });
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/proxy-range",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (request.headers.range !== "bytes=0-1") {
            return HttpServerResponse.text("abcd", { headers: { "accept-ranges": "bytes" } });
          }
          return HttpServerResponse.text("ab", {
            status: 206,
            headers: {
              "content-range": "bytes 0-1/4",
              "accept-ranges": "bytes",
            },
          });
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/proxy-redirect-away",
        HttpServerResponse.empty({
          status: 302,
          headers: { location: "https://evil.example/leak", "cache-control": "no-store" },
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/proxy-redirect-local",
        HttpServerResponse.empty({ status: 302, headers: { location: "/api/proxy-echo" } }),
      ),
      HttpRouter.add(
        "GET",
        "/api/proxy-redirect-local-query",
        HttpServerResponse.empty({
          status: 302,
          headers: { location: "/api/proxy-echo?x=1&y=two" },
        }),
      ),
      HttpRouter.add(
        "GET",
        "/api/proxy-stream",
        HttpServerResponse.stream(Stream.fromQueue(streamChunks), {
          headers: { "content-type": "text/plain" },
        }),
      ),
      HttpRouter.add(
        "GET",
        "/ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const query = new URLSearchParams(request.url.split("?", 2)[1] ?? "");
          const expected = yield* Ref.get(bWsTicket);
          if (expected === undefined || query.get("wsTicket") !== expected) {
            return HttpServerResponse.text("Unauthorized", { status: 401 });
          }
          yield* Ref.set(bWsProtocol, request.headers["sec-websocket-protocol"] ?? null);
          const socket = yield* request.upgrade;
          yield* Effect.scoped(
            Effect.gen(function* () {
              const reader = yield* socket.reader;
              const writer = yield* socket.writer;
              while (true) {
                yield* writer.writeAll(yield* reader.pull);
              }
            }),
          ).pipe(Effect.ignoreCause);
          return HttpServerResponse.empty();
        }),
      ),
    );

    const tools = McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {}));
    const b = yield* servePeer(box, tools, boxRoutes);
    const bSession = yield* b.auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
    yield* Ref.set(bToken, bSession.token);
    const ticket = yield* b.auth.issueWebSocketTicket(bSession, { use: "rpc" });
    yield* Ref.set(bWsTicket, Redacted.value(ticket.ticket));

    const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
    const links = Context.get(linking, PeerLinks.PeerLinks);
    yield* linkTo(links, b, options?.access ?? "full-access");

    const authContext = yield* Layer.build(layerEnvironmentAuth("kcode-peer-link-proxy-a-"));
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const sessions = Context.get(authContext, SessionStore.SessionStore);
    const connectionsContext = yield* ClientConnections.layer.pipe(
      Layer.provideMerge(PeerClientPairing.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provide(FetchHttpClient.layer),
      Layer.build,
    );
    const connections = Context.get(connectionsContext, ClientConnections.ClientConnections);

    const makeBrowserSession = (scopes?: ReadonlyArray<AuthGrantScope>) =>
      Effect.gen(function* () {
        const pairing = yield* auth.issuePairingCredential(
          scopes === undefined ? undefined : { scopes: [...scopes] },
        );
        const browser = yield* auth.createBrowserSession(pairing.credential, AUTH_METADATA);
        const verified = yield* sessions.verify(browser.sessionToken);
        return {
          cookie: `${sessions.cookieName}=${browser.sessionToken}`,
          sessionId: verified.sessionId,
        };
      });

    const defaultSession = yield* makeBrowserSession();
    const layerEnvironment = Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(laptop.environmentId),
        getDescriptor: Effect.succeed(laptop),
      }),
    );
    const servedContext = yield* Layer.build(
      HttpRouter.serve(PeerLinkProxy.layer, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
        ),
        Layer.provideMerge(Layer.succeed(PeerLinks.PeerLinks, links)),
        Layer.provideMerge(Layer.succeed(ClientConnections.ClientConnections, connections)),
        Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
        Layer.provideMerge(Layer.succeed(SessionStore.SessionStore, sessions)),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(FetchHttpClient.layer),
      ),
    );
    const server = Context.get(servedContext, HttpServer.HttpServer);
    const address = HttpServer.formatAddress(server.address);
    const url = address.startsWith("http") ? address : `http://${address}`;

    return {
      url,
      origin: new URL(url).origin,
      cookie: defaultSession.cookie,
      sessionId: defaultSession.sessionId,
      makeBrowserSession,
      issueBearer: auth.issueSession({ scopes: [AuthAccessWriteScope] }),
      links,
      sessions,
      b,
      bToken: bSession.token,
      bWsTicket: Redacted.value(ticket.ticket),
      lastRequest,
      bWsProtocol,
      streamChunks,
    };
  });

const request = (url: string, init?: RequestInit) => Effect.promise(() => fetch(url, init));

const readText = (response: Response) => Effect.promise(() => response.text());

const rawStatus = (origin: string, path: string, cookie: string) =>
  Effect.promise<number>(
    () =>
      new Promise((resolve, reject) => {
        const target = new URL(origin);
        const request = NodeHttp.request(
          {
            hostname: target.hostname,
            port: target.port,
            method: "GET",
            path,
            headers: { cookie },
          },
          (response) => {
            response.resume();
            response.on("end", () => resolve(response.statusCode ?? 0));
          },
        );
        request.on("error", reject);
        request.end();
      }),
  );

const openSocket = (
  url: string,
  protocols: ReadonlyArray<string>,
  options: { readonly origin?: string; readonly headers?: Record<string, string> },
) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new NodeWS.WebSocket(url, [...protocols], {
          ...(options.origin === undefined ? {} : { origin: options.origin }),
          ...(options.headers === undefined ? {} : { headers: options.headers }),
        }),
    ),
    (socket) => Effect.sync(() => socket.terminate()),
  );

const waitForOpen = (socket: NodeWS.WebSocket) =>
  Effect.promise<void>(
    () =>
      new Promise((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      }),
  );

const nextMessage = (socket: NodeWS.WebSocket) =>
  Effect.promise<string>(
    () =>
      new Promise((resolve, reject) => {
        socket.once("message", (data) => resolve(data.toString()));
        socket.once("error", reject);
      }),
  );

const waitForClose = (socket: NodeWS.WebSocket) =>
  Effect.callback<void>((resume) => {
    socket.once("close", () => resume(Effect.void));
  });

const upgradeRefusal = (
  url: string,
  options: { readonly origin?: string; readonly headers?: Record<string, string> },
) =>
  Effect.promise<number>(
    () =>
      new Promise((resolve, reject) => {
        const socket = new NodeWS.WebSocket(url, [], {
          ...(options.origin === undefined ? {} : { origin: options.origin }),
          ...(options.headers === undefined ? {} : { headers: options.headers }),
        });
        socket.once("unexpected-response", (_request, response) => {
          response.resume();
          socket.terminate();
          resolve(response.statusCode ?? 0);
        });
        socket.once("open", () => {
          socket.terminate();
          reject(new Error("expected the upgrade to be refused"));
        });
        socket.once("error", () => undefined);
      }),
  );

it.effect(
  "forwards browser requests to a linked peer without exposing the browser or peer origin",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const rig = yield* makeRig();
        const proxy = (path: string) => `${rig.url}${peerLinkProxyPath(box.environmentId)}${path}`;

        const probesBefore = yield* Ref.get(rig.b.probes);
        const echo = yield* request(proxy("/api/proxy-echo"), {
          method: "POST",
          headers: {
            cookie: rig.cookie,
            origin: rig.origin,
            authorization: `Bearer ${rig.bToken}`,
            "content-type": "text/plain",
            "if-none-match": '"cached"',
            range: "bytes=0-1",
            "x-custom": "kept",
            referer: "https://app.example/",
            forwarded: "for=1.2.3.4",
            "x-forwarded-for": "1.2.3.4",
            "x-forwarded-proto": "https",
            "x-real-ip": "1.2.3.4",
            "tailscale-user-login": "alice",
            "accept-encoding": "br",
          },
          body: "hello",
        });
        expect(echo.status).toBe(200);
        expect(yield* readText(echo)).toBe("hello POST");
        expect(echo.headers.get("set-cookie")).toBeNull();
        expect(echo.headers.get("clear-site-data")).toBeNull();
        expect(echo.headers.get("service-worker-allowed")).toBeNull();
        expect(echo.headers.get("access-control-allow-origin")).toBeNull();
        expect(echo.headers.get("access-control-expose-headers")).toBeNull();
        expect(echo.headers.get("x-content-type-options")).toBe("nosniff");
        expect(echo.headers.get("content-security-policy")).toBe(
          `default-src 'self'; script-src *, ${SANDBOX_POLICY}`,
        );
        expect(echo.headers.get("etag")).toBe('"etag-1"');
        expect(echo.headers.get("cache-control")).toBe("private, max-age=60");
        expect(echo.headers.get("content-disposition")).toBe('attachment; filename="report.txt"');
        expect(echo.headers.get("x-peer-custom")).toBe("kept");

        const recorded = yield* Ref.get(rig.lastRequest);
        expect(recorded?.method).toBe("POST");
        expect(recorded?.headers.authorization).toBe(`Bearer ${rig.bToken}`);
        expect(recorded?.headers["content-type"]).toBe("text/plain");
        expect(recorded?.headers["if-none-match"]).toBe('"cached"');
        expect(recorded?.headers.range).toBe("bytes=0-1");
        expect(recorded?.headers["x-custom"]).toBe("kept");
        expect(recorded?.headers.cookie).toBeUndefined();
        expect(recorded?.headers.origin).toBeUndefined();
        expect(recorded?.headers.referer).toBeUndefined();
        expect(recorded?.headers.forwarded).toBeUndefined();
        expect(recorded?.headers["x-forwarded-for"]).toBeUndefined();
        expect(recorded?.headers["x-forwarded-proto"]).toBeUndefined();
        expect(recorded?.headers["x-real-ip"]).toBeUndefined();
        expect(recorded?.headers["tailscale-user-login"]).toBeUndefined();
        expect(recorded?.headers["accept-encoding"]).not.toBe("br");

        const probesAfterFirst = yield* Ref.get(rig.b.probes);
        expect(probesAfterFirst).toBe(probesBefore + 1);
        yield* request(proxy("/api/proxy-echo"), {
          method: "POST",
          headers: {
            cookie: rig.cookie,
            origin: rig.origin,
            authorization: `Bearer ${rig.bToken}`,
          },
        });
        expect(yield* Ref.get(rig.b.probes)).toBe(probesAfterFirst);

        const descriptor = yield* request(proxy("/.well-known/kcode/environment?wsTicket=bad"), {
          headers: {
            cookie: rig.cookie,
            authorization: "Bearer bad-bearer",
            dpop: "bad-dpop",
          },
        });
        expect(descriptor.status).toBe(200);
        expect(yield* readText(descriptor)).toContain(box.environmentId);

        const range = yield* request(proxy("/api/proxy-range"), {
          headers: { cookie: rig.cookie, range: "bytes=0-1" },
        });
        expect(range.status).toBe(206);
        expect(range.headers.get("content-range")).toBe("bytes 0-1/4");
        expect(range.headers.get("accept-ranges")).toBe("bytes");
        expect(yield* readText(range)).toBe("ab");

        const away = yield* request(proxy("/api/proxy-redirect-away"), {
          headers: { cookie: rig.cookie },
          redirect: "manual",
        });
        expect(away.status).toBe(302);
        expect(away.headers.get("location")).toBeNull();
        const local = yield* request(proxy("/api/proxy-redirect-local"), {
          headers: { cookie: rig.cookie },
          redirect: "manual",
        });
        expect(local.status).toBe(302);
        expect(local.headers.get("location")).toBe(
          `${peerLinkProxyPath(box.environmentId)}/api/proxy-echo`,
        );
        const localQuery = yield* request(proxy("/api/proxy-redirect-local-query"), {
          headers: { cookie: rig.cookie },
          redirect: "manual",
        });
        expect(localQuery.status).toBe(302);
        expect(localQuery.headers.get("location")).toBe(
          `${peerLinkProxyPath(box.environmentId)}/api/proxy-echo?x=1&y=two`,
        );
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("authenticates only A's browser cookie and requires access:write", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const rig = yield* makeRig();
      const path = `${rig.url}${peerLinkProxyPath(box.environmentId)}/.well-known/kcode/environment`;
      const bearer = yield* rig.issueBearer;

      const noCookie = yield* request(path);
      expect(noCookie.status).toBe(401);
      yield* readText(noCookie);

      const bearerOnly = yield* request(path, {
        headers: { authorization: `Bearer ${bearer.token}` },
      });
      expect(bearerOnly.status).toBe(401);
      yield* readText(bearerOnly);

      const readOnly = yield* rig.makeBrowserSession([AuthOrchestrationReadScope]);
      const forbidden = yield* request(path, { headers: { cookie: readOnly.cookie } });
      expect(forbidden.status).toBe(403);
      yield* readText(forbidden);

      const allowed = yield* request(path, {
        headers: {
          cookie: rig.cookie,
          authorization: "Bearer bad-bearer",
          dpop: "bad-dpop",
        },
      });
      expect(allowed.status).toBe(200);
      expect(yield* readText(allowed)).toContain(box.environmentId);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses unsafe origins and paths, unlinked targets and lower-access links", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const rig = yield* makeRig();
      const proxy = (path: string) => `${rig.url}${peerLinkProxyPath(box.environmentId)}${path}`;
      const authHeaders = {
        cookie: rig.cookie,
        authorization: `Bearer ${rig.bToken}`,
      };

      const crossSitePost = yield* request(proxy("/api/proxy-echo"), {
        method: "POST",
        headers: { ...authHeaders, origin: "https://evil.example" },
        body: "hello",
      });
      expect(crossSitePost.status).toBe(403);
      yield* readText(crossSitePost);

      const noOriginPost = yield* request(proxy("/api/proxy-echo"), {
        method: "POST",
        headers: authHeaders,
        body: "hello",
      });
      expect(noOriginPost.status).toBe(403);
      yield* readText(noOriginPost);

      const crossSiteGet = yield* request(proxy("/.well-known/kcode/environment"), {
        headers: { cookie: rig.cookie, origin: "https://evil.example" },
      });
      expect(crossSiteGet.status).toBe(403);
      yield* readText(crossSiteGet);

      const wsPath = `${rig.url.replace(/^http/, "ws")}${peerLinkProxyPath(box.environmentId)}/ws?wsTicket=${encodeURIComponent(rig.bWsTicket)}`;
      expect(
        yield* upgradeRefusal(wsPath, {
          origin: "https://evil.example",
          headers: { cookie: rig.cookie },
        }),
      ).toBe(403);
      expect(yield* upgradeRefusal(wsPath, { headers: { cookie: rig.cookie } })).toBe(403);

      const prefix = `/api/links/proxy/${box.environmentId}`;
      const cases: ReadonlyArray<readonly [string, number]> = [
        [`${prefix}/api/../secret`, 400],
        [`${prefix}/api/./secret`, 400],
        [`${prefix}/api//secret`, 400],
        [`${prefix}/api\\secret`, 400],
        [`${prefix}/api/%2e%2e/secret`, 400],
        [`${prefix}/api/%2fsecret`, 400],
        [`${prefix}/api/%5csecret`, 400],
        [`${prefix}/api/links/thread/stream`, 404],
        [`${prefix}/mcp`, 404],
        [`${prefix}/ws`, 404],
      ];
      for (const [path, status] of cases) {
        expect(yield* rawStatus(rig.origin, path, rig.cookie), path).toBe(status);
      }

      const own = yield* request(
        `${rig.url}${peerLinkProxyPath(laptop.environmentId)}/.well-known/kcode/environment`,
        { headers: { cookie: rig.cookie } },
      );
      expect(own.status).toBe(404);
      yield* readText(own);
      const unknown = yield* request(
        `${rig.url}${peerLinkProxyPath(EnvironmentId.make("environment-unknown"))}/.well-known/kcode/environment`,
        { headers: { cookie: rig.cookie } },
      );
      expect(unknown.status).toBe(404);
      yield* readText(unknown);

      yield* rig.links.unlink(box.environmentId);
      yield* linkTo(rig.links, rig.b, "read-only");
      const lowerAccess = yield* request(proxy("/.well-known/kcode/environment"), {
        headers: { cookie: rig.cookie },
      });
      expect(lowerAccess.status).toBe(403);
      yield* readText(lowerAccess);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "relays a WebSocket with the peer's ticket and closes it on unlink and session revocation",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const rig = yield* makeRig();
        const wsPath = `${rig.url.replace(/^http/, "ws")}${peerLinkProxyPath(box.environmentId)}/ws?wsTicket=${encodeURIComponent(rig.bWsTicket)}`;

        const first = yield* openSocket(wsPath, ["kode-test"], {
          origin: rig.origin,
          headers: { cookie: rig.cookie },
        });
        yield* waitForOpen(first);
        const reply = nextMessage(first);
        first.send("ping");
        expect(yield* reply).toBe("ping");
        expect(first.protocol).toBe("kode-test");
        expect(yield* Ref.get(rig.bWsProtocol)).toBe("kode-test");

        const firstClosed = yield* Effect.forkScoped(waitForClose(first));
        yield* rig.links.unlink(box.environmentId);
        yield* Fiber.join(firstClosed);

        yield* linkTo(rig.links, rig.b, "full-access");
        const secondSession = yield* rig.makeBrowserSession();
        const second = yield* openSocket(wsPath, ["kode-test"], {
          origin: rig.origin,
          headers: { cookie: secondSession.cookie },
        });
        yield* waitForOpen(second);
        const secondClosed = yield* Effect.forkScoped(waitForClose(second));
        yield* rig.sessions.revoke(secondSession.sessionId);
        yield* Fiber.join(secondClosed);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("ends a streaming HTTP response when A's session is revoked", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const rig = yield* makeRig();
      yield* Queue.offer(rig.streamChunks, new TextEncoder().encode("one"));
      const response = yield* request(
        `${rig.url}${peerLinkProxyPath(box.environmentId)}/api/proxy-stream`,
        { headers: { cookie: rig.cookie } },
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = yield* Effect.promise(() => reader.read());
      expect(first.done).toBe(false);
      expect(new TextDecoder().decode(first.value)).toBe("one");
      yield* rig.sessions.revoke(rig.sessionId);
      expect((yield* Effect.promise(() => reader.read())).done).toBe(true);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
