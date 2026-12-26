// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- tests serve loopback HTTP upstreams and send raw request paths.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  type AuthEnvironmentScope,
  type ManagedPolicySummary,
} from "@kcode/contracts";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { HttpRouter, HttpServer } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as PreviewGateway from "./PreviewGateway.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

const SANDBOX_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

const serveGateway = (options?: {
  readonly enablePreviewTunnel?: boolean;
  readonly managedPolicy?: ManagedPolicySummary;
  readonly timeouts?: PreviewGateway.PreviewGatewayTimeouts;
  readonly wrapTunnel?: (
    tunnel: PreviewTunnel.PreviewTunnel["Service"],
  ) => PreviewTunnel.PreviewTunnel["Service"];
}) =>
  Effect.gen(function* () {
    const layerNode = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "kcode-preview-gateway-",
    }).pipe(Layer.provide(layerNode));
    const layerDatabase = SqlitePersistence.layerMemory;
    const layerSecretStore = ServerSecretStore.layer.pipe(
      Layer.provide(layerConfig),
      Layer.provide(layerNode),
    );
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(layerSecretStore),
      Layer.provide(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
      Layer.provideMerge(layerDatabase),
      Layer.provide(layerNode),
    );
    const settingsLayer = ServerSettings.layerTest(
      { enablePreviewTunnel: options?.enablePreviewTunnel ?? true },
      options?.managedPolicy,
    );
    const baseTunnelLayer = PreviewTunnel.layer.pipe(Layer.provideMerge(settingsLayer));
    const tunnelLayer =
      options?.wrapTunnel === undefined
        ? baseTunnelLayer
        : Layer.effect(
            PreviewTunnel.PreviewTunnel,
            Effect.map(PreviewTunnel.PreviewTunnel, options.wrapTunnel),
          ).pipe(Layer.provide(baseTunnelLayer));
    const gatewayLayer = HttpRouter.serve(PreviewGateway.routeLayer, {
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.provideMerge(tunnelLayer),
      Layer.provideMerge(layerAuth),
    );
    const services = yield* Layer.build(
      options?.timeouts === undefined
        ? gatewayLayer
        : gatewayLayer.pipe(
            Layer.provide(Layer.succeed(PreviewGateway.PreviewGatewayTimeouts, options.timeouts)),
          ),
    );
    const auth = Context.get(services, EnvironmentAuth.EnvironmentAuth);
    const sessions = Context.get(services, SessionStore.SessionStore);
    const address = new URL(
      HttpServer.formatAddress(Context.get(services, HttpServer.HttpServer).address),
    );
    const sessionFor = (
      scopes: ReadonlyArray<AuthEnvironmentScope> = [
        AuthOrchestrationReadScope,
        AuthTerminalOperateScope,
      ],
    ) =>
      Effect.gen(function* () {
        const session = yield* auth.issueSession({ scopes });
        const { ticket } = yield* auth.issueWebSocketTicket(session, { use: "media" });
        return {
          cookie: `${sessions.cookieName}=${session.token}`,
          sessionId: session.sessionId,
          ticket: Redacted.value(ticket),
        };
      });
    return {
      origin: address.origin,
      port: Number(address.port),
      auth,
      sessionFor,
    };
  });

const listenUpstream = (handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{ server: NodeHttp.Server; port: number }>((resolve) => {
          const server = NodeHttp.createServer(handler);
          server.listen(0, "127.0.0.1", () => {
            resolve({ server, port: (server.address() as NodeNet.AddressInfo).port });
          });
        }),
    ),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            server.closeAllConnections();
            server.close(() => resolve());
          }),
      ),
  );

const request = (url: string, init?: RequestInit) => Effect.promise(() => fetch(url, init));
const readText = (response: Response) => Effect.promise(() => response.text());

/** Locally generated gateway answers are authenticated responses, so caches must never replay them. */
const expectNoStoreError = (response: Response) => {
  expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
};

const rawRequest = (
  origin: string,
  path: string,
  headers: Readonly<Record<string, string>>,
  method = "GET",
) =>
  Effect.promise<{ status: number; body: string; headers: NodeHttp.IncomingHttpHeaders }>(
    () =>
      new Promise((resolve, reject) => {
        const target = new URL(origin);
        const req = NodeHttp.request(
          { hostname: target.hostname, port: target.port, method, path, headers },
          (response) => {
            const chunks: Buffer[] = [];
            response.on("data", (chunk: Buffer) => chunks.push(chunk));
            response.on("end", () => {
              const result = {
                status: response.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
                headers: response.headers,
              };
              req.destroy();
              resolve(result);
            });
          },
        );
        req.on("error", (error) => {
          if ((error as NodeJS.ErrnoException).code !== "ECONNRESET") reject(error);
        });
        req.end();
      }),
  );

it.effect("rejects unauthenticated, wrong-scope, disabled and own-port requests", () =>
  Effect.gen(function* () {
    const upstream = yield* listenUpstream((_req, res) => res.end("ok"));
    const gateway = yield* serveGateway();
    const readOnly = yield* gateway.sessionFor([AuthOrchestrationReadScope]);
    const allowed = yield* gateway.sessionFor();
    const forward = `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/`;

    const unauthenticated = yield* request(forward);
    expect(unauthenticated.status).toBe(401);
    expectNoStoreError(unauthenticated);
    yield* readText(unauthenticated);

    const wrongScope = yield* request(forward, { headers: { cookie: readOnly.cookie } });
    expect(wrongScope.status).toBe(403);
    expectNoStoreError(wrongScope);
    yield* readText(wrongScope);

    const ownPort = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${gateway.port}/`,
      { headers: { cookie: allowed.cookie } },
    );
    expect(ownPort.status).toBe(403);
    expect(ownPort.headers.get(PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER)).toBe("1");
    expectNoStoreError(ownPort);
    yield* readText(ownPort);

    for (const port of ["0", "65536", "abc", "-1", "1.5"]) {
      const invalid = yield* request(
        `http://127.0.0.1:${gateway.port}/api/preview/forward/${port}/`,
        { headers: { cookie: allowed.cookie } },
      );
      expect(invalid.status, port).toBe(400);
      expectNoStoreError(invalid);
      yield* readText(invalid);
    }

    const disabledGateway = yield* serveGateway({ enablePreviewTunnel: false });
    const disabledSession = yield* disabledGateway.sessionFor();
    const disabled = yield* request(
      `http://127.0.0.1:${disabledGateway.port}/api/preview/forward/${upstream.port}/`,
      { headers: { cookie: disabledSession.cookie } },
    );
    expect(disabled.status).toBe(403);
    expect(disabled.headers.get(PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER)).toBe("1");
    expectNoStoreError(disabled);
    yield* readText(disabled);

    const policyGateway = yield* serveGateway({
      enablePreviewTunnel: true,
      managedPolicy: {
        organization: "Example Corp",
        lockedSettings: [],
        limits: { previewTunnel: false },
      },
    });
    const policySession = yield* policyGateway.sessionFor();
    const policyDenied = yield* request(
      `http://127.0.0.1:${policyGateway.port}/api/preview/forward/${upstream.port}/`,
      { headers: { cookie: policySession.cookie } },
    );
    expect(policyDenied.status).toBe(403);
    expect(policyDenied.headers.get(PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER)).toBe("1");
    yield* readText(policyDenied);
  }),
);

it.effect("forwards HTTP requests with header, cookie and response hardening", () =>
  Effect.gen(function* () {
    const recorded: Array<{
      readonly method: string;
      readonly url: string;
      readonly headers: NodeHttp.IncomingHttpHeaders;
      readonly body: string;
    }> = [];
    const upstream = yield* listenUpstream((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        recorded.push({
          method: req.method ?? "",
          url: req.url ?? "",
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, {
          "content-type": "text/plain",
          "set-cookie": "leaked=1; Path=/",
          "clear-site-data": '"*"',
          "service-worker-allowed": "/sw.js",
          "access-control-allow-origin": "*",
          "content-security-policy": "default-src 'self'",
          "cache-control": "public, max-age=3600",
          "cdn-cache-control": "public, max-age=60",
          "surrogate-control": "max-age=60",
          etag: '"upstream-v1"',
          "last-modified": "Wed, 21 Oct 2015 07:28:00 GMT",
          expires: "0",
          pragma: "no-cache",
          age: "12",
          vary: "Accept-Encoding",
          "x-upstream": "kept",
        });
        res.end(`hello ${req.method}`);
      });
    });
    const gateway = yield* serveGateway();
    const session = yield* gateway.sessionFor();

    const response = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/echo?x=1`,
      {
        method: "POST",
        headers: {
          cookie: session.cookie,
          origin: gateway.origin,
          authorization: "Bearer secret",
          referer: "https://app.example/",
          forwarded: "for=1.2.3.4",
          "x-forwarded-for": "1.2.3.4",
          "x-forwarded-proto": "https",
          "x-real-ip": "1.2.3.4",
          "tailscale-user-login": "alice",
          "accept-encoding": "br",
          "x-custom": "kept",
          "content-type": "text/plain",
        },
        body: "hello",
      },
    );
    expect(response.status).toBe(200);
    expect(yield* readText(response)).toBe("hello POST");
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("clear-site-data")).toBeNull();
    expect(response.headers.get("service-worker-allowed")).toBeNull();
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
    expect(response.headers.get("content-security-policy")).toBe(
      `default-src 'self', ${SANDBOX_POLICY}`,
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("cache-control")).toBe("private, no-store, no-transform");
    expect(response.headers.get("cdn-cache-control")).toBeNull();
    expect(response.headers.get("surrogate-control")).toBeNull();
    expect(response.headers.get("etag")).toBeNull();
    expect(response.headers.get("last-modified")).toBeNull();
    expect(response.headers.get("expires")).toBeNull();
    expect(response.headers.get("pragma")).toBeNull();
    expect(response.headers.get("age")).toBeNull();
    expect(response.headers.get("vary")).toBeNull();
    expect(response.headers.get("x-upstream")).toBe("kept");

    const upstreamRequest = recorded.at(-1)!;
    expect(upstreamRequest.method).toBe("POST");
    expect(upstreamRequest.url).toBe("/echo?x=1");
    expect(upstreamRequest.body).toBe("hello");
    expect(upstreamRequest.headers.host).toBe(`127.0.0.1:${upstream.port}`);
    expect(upstreamRequest.headers.cookie).toBeUndefined();
    expect(upstreamRequest.headers.origin).toBeUndefined();
    expect(upstreamRequest.headers.authorization).toBeUndefined();
    expect(upstreamRequest.headers.referer).toBeUndefined();
    expect(upstreamRequest.headers.forwarded).toBeUndefined();
    expect(upstreamRequest.headers["x-forwarded-for"]).toBeUndefined();
    expect(upstreamRequest.headers["x-forwarded-proto"]).toBeUndefined();
    expect(upstreamRequest.headers["x-real-ip"]).toBeUndefined();
    expect(upstreamRequest.headers["tailscale-user-login"]).toBeUndefined();
    expect(upstreamRequest.headers["accept-encoding"]).toBeUndefined();
    expect(upstreamRequest.headers["x-custom"]).toBe("kept");
    expect(upstreamRequest.headers["content-type"]).toBe("text/plain");

    const ticketResponse = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/echo?wsTicket=${encodeURIComponent(session.ticket)}&keep=1`,
    );
    expect(ticketResponse.status).toBe(200);
    yield* readText(ticketResponse);
    expect(recorded.at(-1)?.url).toBe("/echo?keep=1");
  }),
);

it.effect("enforces browser origins and rejects WebSocket upgrade attempts", () =>
  Effect.gen(function* () {
    const recorded: string[] = [];
    const upstream = yield* listenUpstream((req, res) => {
      recorded.push(req.method ?? "");
      res.end("ok");
    });
    const gateway = yield* serveGateway();
    const session = yield* gateway.sessionFor();
    const forward = `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/`;

    const crossSitePost = yield* request(forward, {
      method: "POST",
      headers: { cookie: session.cookie, origin: "https://evil.example" },
      body: "hello",
    });
    expect(crossSitePost.status).toBe(403);
    yield* readText(crossSitePost);

    const noOriginPost = yield* request(forward, {
      method: "POST",
      headers: { cookie: session.cookie },
      body: "hello",
    });
    expect(noOriginPost.status).toBe(403);
    yield* readText(noOriginPost);

    const crossSiteGet = yield* request(forward, {
      headers: { cookie: session.cookie, origin: "https://evil.example" },
    });
    expect(crossSiteGet.status).toBe(403);
    yield* readText(crossSiteGet);
    expect(recorded).toEqual([]);

    const upgrade = yield* rawRequest(gateway.origin, `/api/preview/forward/${upstream.port}/`, {
      cookie: session.cookie,
      origin: gateway.origin,
      connection: "Upgrade",
      upgrade: "websocket",
    });
    expect(upgrade.status).toBe(501);
    expect(upgrade.headers["cache-control"]).toBe("private, no-store, no-transform");
    expect(upgrade.headers["x-content-type-options"]).toBe("nosniff");
    expect(recorded).toEqual([]);
  }),
);

it.effect("rewrites loopback redirects and rejects non-http redirect targets", () =>
  Effect.gen(function* () {
    let redirectPort = 0;
    const releaseSecondChunk = Promise.withResolvers<void>();
    const upstream = yield* listenUpstream((req, res) => {
      const path = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (path === "/redirect-other") {
        res.writeHead(302, { location: `http://localhost:${redirectPort}/next?a=1#h` });
        res.end();
        return;
      }
      if (path === "/redirect-local") {
        res.writeHead(302, { location: "/local?x=1" });
        res.end();
        return;
      }
      if (path === "/redirect-external") {
        res.writeHead(302, { location: "https://example.com/away" });
        res.end();
        return;
      }
      if (path === "/redirect-https-local") {
        res.writeHead(302, { location: "https://localhost:8443/x" });
        res.end();
        return;
      }
      if (path === "/redirect-file") {
        res.writeHead(302, { location: "file:///etc/passwd" });
        res.end();
        return;
      }
      if (path === "/stream") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first-");
        void releaseSecondChunk.promise.then(() => res.end("second"));
        return;
      }
      res.end(req.url ?? "");
    });
    redirectPort = upstream.port === 65_535 ? 65_534 : upstream.port + 1;
    const gateway = yield* serveGateway();
    const session = yield* gateway.sessionFor();
    const forward = (path: string) =>
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}${path}`;

    const other = yield* request(forward("/redirect-other"), {
      headers: { cookie: session.cookie },
      redirect: "manual",
    });
    expect(other.status).toBe(302);
    expect(other.headers.get("location")).toBe(`/api/preview/forward/${redirectPort}/next?a=1#h`);
    yield* readText(other);

    const local = yield* request(forward("/redirect-local"), {
      headers: { cookie: session.cookie },
      redirect: "manual",
    });
    expect(local.status).toBe(302);
    expect(local.headers.get("location")).toBe(`/api/preview/forward/${upstream.port}/local?x=1`);
    yield* readText(local);

    const external = yield* request(forward("/redirect-external"), {
      headers: { cookie: session.cookie },
      redirect: "manual",
    });
    expect(external.status).toBe(302);
    expect(external.headers.get("location")).toBe("https://example.com/away");
    yield* readText(external);

    const httpsLocal = yield* request(forward("/redirect-https-local"), {
      headers: { cookie: session.cookie },
      redirect: "manual",
    });
    expect(httpsLocal.status).toBe(502);
    expect(httpsLocal.headers.get("location")).toBeNull();
    expectNoStoreError(httpsLocal);
    yield* readText(httpsLocal);

    const file = yield* request(forward("/redirect-file"), {
      headers: { cookie: session.cookie },
      redirect: "manual",
    });
    expect(file.status).toBe(502);
    expect(file.headers.get("location")).toBeNull();
    expectNoStoreError(file);
    yield* readText(file);

    const stream = yield* request(forward("/stream"), {
      headers: { cookie: session.cookie },
    });
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-security-policy")).toBe(SANDBOX_POLICY);
    const reader = stream.body!.getReader();
    const firstChunk = yield* Effect.promise(() => reader.read());
    expect(firstChunk.done).toBe(false);
    expect(new TextDecoder().decode(firstChunk.value)).toBe("first-");
    releaseSecondChunk.resolve();
    const secondChunk = yield* Effect.promise(() => reader.read());
    expect(secondChunk.done).toBe(false);
    expect(new TextDecoder().decode(secondChunk.value)).toBe("second");
    expect((yield* Effect.promise(() => reader.read())).done).toBe(true);
  }),
);

it.effect("passes raw traversal-like paths through unchanged and only dials loopback ports", () =>
  Effect.gen(function* () {
    const connectCalls: Array<{ readonly port: number; readonly servedPort: number | undefined }> =
      [];
    const seenPaths: string[] = [];
    const upstream = yield* listenUpstream((req, res) => {
      seenPaths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(req.url ?? "");
    });
    const gateway = yield* serveGateway({
      wrapTunnel: (tunnel) =>
        PreviewTunnel.PreviewTunnel.of({
          connect: (input) => {
            connectCalls.push(input);
            return tunnel.connect(input);
          },
          watchTurnedOff: tunnel.watchTurnedOff,
        }),
    });
    const session = yield* gateway.sessionFor();
    const rawPath = `/api/preview/forward/${upstream.port}/a/../b/%2e%2e/c?x=%2e%2e`;
    const response = yield* rawRequest(gateway.origin, rawPath, { cookie: session.cookie });
    expect(response.status).toBe(200);
    expect(response.body).toBe("/a/../b/%2e%2e/c?x=%2e%2e");
    expect(seenPaths).toEqual(["/a/../b/%2e%2e/c?x=%2e%2e"]);
    expect(connectCalls).toEqual([{ port: upstream.port, servedPort: gateway.port }]);
    expect(Object.keys(connectCalls[0]!).sort()).toEqual(["port", "servedPort"]);

    const hostAttempt = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/evil.example:80/`,
      { headers: { cookie: session.cookie } },
    );
    expect(hostAttempt.status).toBe(400);
    yield* readText(hostAttempt);
    expect(connectCalls).toEqual([{ port: upstream.port, servedPort: gateway.port }]);
  }),
);

it.effect("ends a streaming response when the session is revoked", () =>
  Effect.gen(function* () {
    const upstream = yield* listenUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("one");
    });
    const gateway = yield* serveGateway();
    const session = yield* gateway.sessionFor();
    const response = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/stream`,
      { headers: { cookie: session.cookie } },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = yield* Effect.promise(() => reader.read());
    expect(first.done).toBe(false);
    expect(new TextDecoder().decode(first.value)).toBe("one");
    yield* gateway.auth.revokeSession(session.sessionId);
    expect((yield* Effect.promise(() => reader.read())).done).toBe(true);
  }),
);

it.effect("returns a close-delimited upstream response in full", () =>
  Effect.gen(function* () {
    const upstream = yield* listenUpstream((_req, res) => {
      res.useChunkedEncodingByDefault = false;
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("close-delimited body");
      res.end();
    });
    const gateway = yield* serveGateway();
    const session = yield* gateway.sessionFor();
    const response = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/`,
      { headers: { cookie: session.cookie } },
    );
    expect(response.status).toBe(200);
    expect(yield* readText(response)).toBe("close-delimited body");
  }),
);

it.live("answers 504 when an upstream response body stalls past the inactivity deadline", () =>
  Effect.gen(function* () {
    const upstream = yield* listenUpstream((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.flushHeaders();
    });
    const gateway = yield* serveGateway({
      timeouts: { headerMs: 30_000, bodyInactivityMs: 50 },
    });
    const session = yield* gateway.sessionFor();
    const response = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${upstream.port}/`,
      { headers: { cookie: session.cookie } },
    );
    expect(response.status).toBe(504);
    expectNoStoreError(response);
    expect(yield* readText(response)).toBe("Gateway Timeout");
  }),
);

it.effect("revoking the session interrupts a header wait or an upload", () =>
  Effect.gen(function* () {
    const headerRequested = Promise.withResolvers<void>();
    const headerClosed = Promise.withResolvers<void>();
    const headerUpstream = yield* listenUpstream((req, _res) => {
      headerRequested.resolve();
      req.once("close", () => headerClosed.resolve());
    });
    const uploadReceived = Promise.withResolvers<void>();
    const uploadClosed = Promise.withResolvers<void>();
    const uploadUpstream = yield* listenUpstream((req, _res) => {
      req.once("data", () => uploadReceived.resolve());
      req.once("close", () => uploadClosed.resolve());
    });
    const gateway = yield* serveGateway({
      timeouts: { headerMs: 2_000, bodyInactivityMs: 2_000 },
    });

    const headerSession = yield* gateway.sessionFor();
    const waiting = yield* request(
      `http://127.0.0.1:${gateway.port}/api/preview/forward/${headerUpstream.port}/hang`,
      { headers: { cookie: headerSession.cookie } },
    ).pipe(Effect.forkScoped);
    yield* Effect.promise(() => headerRequested.promise);
    yield* gateway.auth.revokeSession(headerSession.sessionId);
    const headerResponse = yield* Fiber.join(waiting);
    expect(headerResponse.status).toBe(502);
    expectNoStoreError(headerResponse);
    yield* readText(headerResponse);
    yield* Effect.promise(() => headerClosed.promise);

    const uploadSession = yield* gateway.sessionFor();
    const clientRequests: Array<NodeHttp.ClientRequest> = [];
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const clientRequest of clientRequests) clientRequest.destroy();
      }),
    );
    const uploading = yield* Effect.promise(
      () =>
        new Promise<{ readonly status: number }>((resolve, reject) => {
          const target = new URL(gateway.origin);
          const clientRequest = NodeHttp.request(
            {
              hostname: target.hostname,
              port: target.port,
              method: "POST",
              path: `/api/preview/forward/${uploadUpstream.port}/upload`,
              headers: { cookie: uploadSession.cookie, origin: gateway.origin },
            },
            (response) => {
              response.on("end", () => {
                clientRequest.destroy();
                resolve({ status: response.statusCode ?? 0 });
              });
              response.resume();
            },
          );
          clientRequests.push(clientRequest);
          clientRequest.on("error", (error) => reject(error));
          clientRequest.write("partial");
        }),
    ).pipe(Effect.forkScoped);
    yield* Effect.promise(() => uploadReceived.promise);
    yield* gateway.auth.revokeSession(uploadSession.sessionId);
    const uploadResponse = yield* Fiber.join(uploading);
    expect(uploadResponse.status).toBe(502);
    yield* Effect.promise(() => uploadClosed.promise);
  }),
);

it.effect("rejects an oversized request body before dialling", () =>
  Effect.gen(function* () {
    let dialled = 0;
    const upstream = yield* listenUpstream((_req, res) => {
      dialled++;
      res.end("ok");
    });
    const gateway = yield* serveGateway();
    const session = yield* gateway.sessionFor();
    const response = yield* rawRequest(
      gateway.origin,
      `/api/preview/forward/${upstream.port}/`,
      {
        cookie: session.cookie,
        origin: gateway.origin,
        "content-length": String(25 * 1024 * 1024 + 1),
      },
      "POST",
    );
    expect(response.status).toBe(413);
    expect(dialled).toBe(0);
  }),
);
