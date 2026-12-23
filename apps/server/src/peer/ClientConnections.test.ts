// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch-in-effect -- raw request paths and streaming responses need the real HTTP boundary.
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import * as NodeHttp from "node:http";
import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  peerLinkProxyPath,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import {
  FetchHttpClient,
  HttpRouter,
  HttpServer,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import { Toolkit } from "effect/ai";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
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
  type ServedPeer,
} from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box", {
  linkClientPairing: true,
  linkPairingForLink: true,
});
const NoTools = Toolkit.make();
const AUTH_METADATA = {
  deviceType: "desktop" as const,
  os: "Linux",
  browser: "Chrome",
  ipAddress: "127.0.0.1",
};
const STORED_SECRET = "client-connections";
const StoredTokens = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Array(Schema.Struct({ token: Schema.String }))),
);

const wsRoute = HttpRouter.add(
  "GET",
  "/ws",
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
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
);

const makeB = (descriptor: ExecutionEnvironmentDescriptor = box) =>
  servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
    wsRoute,
  );

const makeA = () =>
  Effect.gen(function* () {
    const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
    const authContext = yield* Layer.build(layerEnvironmentAuth("kcode-client-connections-a-"));
    const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
    const sessions = Context.get(authContext, SessionStore.SessionStore);
    const links = Context.get(linking, PeerLinks.PeerLinks);
    const secrets = Context.get(linking, ServerSecretStore.ServerSecretStore);
    const environment = Context.get(linking, ServerEnvironment.ServerEnvironment);
    const connectionsContext = yield* ClientConnections.layer.pipe(
      Layer.provideMerge(PeerClientPairing.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provide(FetchHttpClient.layer),
      Layer.build,
    );
    const connections = Context.get(connectionsContext, ClientConnections.ClientConnections);
    const servedContext = yield* HttpRouter.serve(PeerLinkProxy.layer, {
      disableListenLog: true,
    }).pipe(
      Layer.provideMerge(
        NodeHttpServer.layer(NodeHttp.createServer, { host: "127.0.0.1", port: 0 }),
      ),
      Layer.provideMerge(Layer.succeed(PeerLinks.PeerLinks, links)),
      Layer.provideMerge(Layer.succeed(ClientConnections.ClientConnections, connections)),
      Layer.provideMerge(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
      Layer.provideMerge(Layer.succeed(SessionStore.SessionStore, sessions)),
      Layer.provideMerge(Layer.succeed(ServerEnvironment.ServerEnvironment, environment)),
      Layer.provideMerge(FetchHttpClient.layer),
      Layer.build,
    );
    const server = Context.get(servedContext, HttpServer.HttpServer);
    const address = HttpServer.formatAddress(server.address);
    const url = address.startsWith("http") ? address : `http://${address}`;
    const browser = () =>
      Effect.gen(function* () {
        const pairing = yield* auth.issuePairingCredential();
        const created = yield* auth.createBrowserSession(pairing.credential, AUTH_METADATA);
        const verified = yield* sessions.verify(created.sessionToken);
        return {
          cookie: `${sessions.cookieName}=${created.sessionToken}`,
          sessionId: verified.sessionId,
          scopes: verified.scopes,
        };
      });
    return {
      auth,
      sessions,
      links,
      secrets,
      connections,
      url,
      origin: new URL(url).origin,
      browser,
    };
  });

const shareBox = (a: Effect.Success<ReturnType<typeof makeA>>, b: ServedPeer) =>
  b.auth.issuePairingCredential().pipe(
    Effect.flatMap((pairing) =>
      a.connections.share({
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        credential: pairing.credential,
      }),
    ),
  );

const sharedSessions = (b: ServedPeer) =>
  b.auth
    .listSessions()
    .pipe(
      Effect.map((sessions) =>
        sessions.filter((session) => session.client.label === "Web app · via Laptop"),
      ),
    );

const storedTokens = (a: Effect.Success<ReturnType<typeof makeA>>) =>
  a.secrets.get(STORED_SECRET).pipe(
    Effect.map(Option.getOrThrow),
    Effect.map((bytes) =>
      StoredTokens(new TextDecoder().decode(bytes)).map((entry) => entry.token),
    ),
  );

const proxyUrl = (a: Effect.Success<ReturnType<typeof makeA>>, path: string) =>
  `${a.url}${peerLinkProxyPath(box.environmentId)}${path}`;

const request = (url: string, init?: RequestInit) => Effect.promise(() => fetch(url, init));

const readText = (response: Response) => Effect.promise(() => response.text());

const readJson = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>);

const openSocket = (
  url: string,
  options: { readonly origin?: string; readonly headers?: Record<string, string> },
) =>
  Effect.acquireRelease(
    Effect.sync(
      () =>
        new NodeWS.WebSocket(url, [], {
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

it.effect(
  "shares a machine, lists it, pairs a client and proxies the browser's own bearer without a peer link",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* makeB();
        const a = yield* makeA();
        yield* shareBox(a, b);

        expect((yield* sharedSessions(b)).map((session) => session.client.label)).toEqual([
          "Web app · via Laptop",
        ]);
        expect(yield* a.connections.list).toMatchObject([
          { environmentId: box.environmentId, label: "Box", source: "shared" },
        ]);
        const tokens = yield* storedTokens(a);
        expect(tokens).toHaveLength(1);
        const storedToken = tokens[0]!;

        const browser = yield* a.browser();
        const paired = yield* a.connections.pair(
          { environmentId: box.environmentId },
          { sessionId: browser.sessionId, scopes: browser.scopes },
        );
        if (paired.type !== "credential") return yield* Effect.die(paired);
        expect(paired).toMatchObject({
          environmentId: box.environmentId,
          label: "Box",
          urls: [b.url],
        });
        expect((yield* b.auth.listPairingLinks()).map((link) => link.label)).toEqual([
          "Chrome on Linux · via Laptop",
        ]);
        const bAccess = yield* b.auth.exchangeBootstrapCredentialForAccessToken(
          paired.credential,
          undefined,
          { deviceType: "desktop" },
        );

        yield* Ref.set(b.bearers, []);
        const proxied = yield* request(proxyUrl(a, "/api/auth/session"), {
          headers: {
            cookie: browser.cookie,
            authorization: `Bearer ${bAccess.access_token}`,
          },
        });
        expect(proxied.status).toBe(200);
        expect(yield* readJson<{ authenticated: boolean }>(proxied)).toMatchObject({
          authenticated: true,
        });
        expect(yield* Ref.get(b.bearers)).toEqual([`Bearer ${bAccess.access_token}`]);
        expect(bAccess.access_token).not.toBe(storedToken);

        const listed = yield* a.connections.list;
        expect(JSON.stringify(listed)).not.toContain(storedToken);
        const unknown = yield* a.connections
          .pair(
            { environmentId: EnvironmentId.make("environment-unknown") },
            { sessionId: browser.sessionId, scopes: browser.scopes },
          )
          .pipe(Effect.flip);
        expect(JSON.stringify(unknown)).not.toContain(storedToken);

        // Sharing again replaces the stored session and ends the old one at B.
        const oldSession = (yield* sharedSessions(b))[0]!;
        yield* shareBox(a, b);
        const after = yield* sharedSessions(b);
        expect(after.map((session) => session.sessionId)).not.toContain(oldSession.sessionId);
        expect(after).toHaveLength(1);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("stores nothing when the address answers as another environment or cannot be used", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeB();
      const a = yield* makeA();
      const wrong = yield* b.auth.issuePairingCredential();
      const error = yield* a.connections
        .share({
          environmentId: EnvironmentId.make("environment-other"),
          label: "Other",
          urls: [b.url],
          credential: wrong.credential,
        })
        .pipe(Effect.flip);
      expect(error.reason).toBe("unreachable");
      expect(yield* a.connections.list).toEqual([]);
      expect(yield* b.auth.listSessions()).toEqual([]);

      const unreachable = yield* b.auth.issuePairingCredential();
      const refused = yield* a.connections
        .share({
          environmentId: box.environmentId,
          label: "Box",
          urls: ["ftp://192.168.1.20:3773"],
          credential: unreachable.credential,
        })
        .pipe(Effect.flip);
      expect(refused.reason).toBe("unreachable");
      expect(yield* a.connections.list).toEqual([]);
      expect(yield* b.auth.listSessions()).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("shares a machine at a plain http address off loopback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeB();
      const a = yield* makeA();
      const lan = b.url.replace("127.0.0.1", "[::ffff:127.0.0.1]");
      const origin = new URL(lan).origin;
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.connections.share({
        environmentId: box.environmentId,
        label: "Box",
        urls: [lan],
        credential: pairing.credential,
      });
      expect(yield* a.connections.list).toMatchObject([
        { environmentId: box.environmentId, label: "Box", source: "shared" },
      ]);
      const browser = yield* a.browser();
      const paired = yield* a.connections.pair(
        { environmentId: box.environmentId },
        { sessionId: browser.sessionId, scopes: browser.scopes },
      );
      if (paired.type !== "credential") return yield* Effect.die(paired);
      expect(paired.urls).toEqual([origin]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps only safe addresses when a plain http LAN address also answers", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeB();
      const a = yield* makeA();
      const lan = b.url.replace("127.0.0.1", "[::ffff:127.0.0.1]");
      const pairing = yield* b.auth.issuePairingCredential();
      yield* a.connections.share({
        environmentId: box.environmentId,
        label: "Box",
        urls: [lan, b.url],
        credential: pairing.credential,
      });
      const origin = new URL(b.url).origin;
      expect(yield* a.connections.list).toMatchObject([
        { environmentId: box.environmentId, label: "Box", source: "shared", urls: [origin] },
      ]);
      const browser = yield* a.browser();
      const paired = yield* a.connections.pair(
        { environmentId: box.environmentId },
        { sessionId: browser.sessionId, scopes: browser.scopes },
      );
      if (paired.type !== "credential") return yield* Effect.die(paired);
      expect(paired.urls).toEqual([origin]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("unshare removes the entry, ends the session and closes the proxied socket", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeB();
      const a = yield* makeA();
      yield* shareBox(a, b);
      const browser = yield* a.browser();
      const wsUrl = proxyUrl(a, "/ws?wsTicket=unused").replace(/^http/, "ws");
      const socket = yield* openSocket(wsUrl, {
        origin: a.origin,
        headers: { cookie: browser.cookie },
      });
      yield* waitForOpen(socket);
      const reply = nextMessage(socket);
      socket.send("ping");
      expect(yield* reply).toBe("ping");
      const closed = yield* Effect.forkScoped(waitForClose(socket));

      expect(yield* a.connections.unshare({ environmentId: box.environmentId })).toEqual({
        removed: true,
      });
      yield* Fiber.join(closed);
      expect(yield* sharedSessions(b)).toEqual([]);
      expect(yield* a.connections.list).toEqual([]);
      const after = yield* request(proxyUrl(a, "/.well-known/kcode/environment"), {
        headers: { cookie: browser.cookie },
      });
      expect(after.status).toBe(404);
      yield* readText(after);
      expect(yield* a.connections.unshare({ environmentId: box.environmentId })).toEqual({
        removed: false,
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a full-access link wins over a shared entry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeB();
      const a = yield* makeA();
      yield* shareBox(a, b);
      const shared = (yield* sharedSessions(b))[0]!;
      yield* b.auth.revokeSession(shared.sessionId);
      yield* linkTo(a.links, b, "full-access");

      expect(yield* a.connections.list).toMatchObject([
        { environmentId: box.environmentId, label: "Box", source: "link" },
      ]);
      const browser = yield* a.browser();
      const paired = yield* a.connections.pair(
        { environmentId: box.environmentId },
        { sessionId: browser.sessionId, scopes: browser.scopes },
      );
      expect(paired.type).toBe("credential");
      expect((yield* b.auth.listPairingLinks()).map((link) => link.label)).toContain(
        "Chrome on Linux · via Laptop",
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a 401 from the shared machine drops the entry", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeB();
      const a = yield* makeA();
      yield* shareBox(a, b);
      const token = (yield* storedTokens(a))[0]!;
      const shared = (yield* sharedSessions(b))[0]!;
      yield* b.auth.revokeSession(shared.sessionId);
      const browser = yield* a.browser();
      const result = yield* a.connections.pair(
        { environmentId: box.environmentId },
        { sessionId: browser.sessionId, scopes: browser.scopes },
      );
      expect(result).toEqual({
        type: "unsupported",
        environmentId: box.environmentId,
        label: "Box",
        urls: [b.url],
        reason: "refused",
      });
      expect(JSON.stringify(result)).not.toContain(token);
      expect(yield* a.connections.list).toEqual([]);
      const after = yield* request(proxyUrl(a, "/.well-known/kcode/environment"), {
        headers: { cookie: browser.cookie },
      });
      expect(after.status).toBe(404);
      yield* readText(after);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
