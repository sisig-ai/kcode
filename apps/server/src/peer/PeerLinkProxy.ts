import {
  AuthAccessWriteScope,
  EnvironmentId,
  PeerLinkError,
  PEER_LINK_PROXY_ROUTE_PREFIX,
  peerLinkProxyPath,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpMethod,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { proxyWebSocket } from "../httpProxyPipe.ts";
import * as ClientConnections from "./ClientConnections.ts";
import * as PeerLinks from "./PeerLinks.ts";

const TARGET_CACHE_TTL_MS = Duration.toMillis(Duration.seconds(30));
const SANDBOX_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";

const DROPPED_REQUEST_HEADERS = new Set([
  "accept-encoding",
  "connection",
  "content-length",
  "cookie",
  "forwarded",
  "host",
  "keep-alive",
  "origin",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "referer",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "x-real-ip",
]);

const DROPPED_WEBSOCKET_REQUEST_HEADERS = new Set([
  "sec-websocket-accept",
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
]);

const DROPPED_RESPONSE_HEADERS = new Set([
  "clear-site-data",
  "connection",
  "content-encoding",
  "keep-alive",
  "proxy-authenticate",
  "service-worker-allowed",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

interface CachedTarget {
  readonly url: string;
  readonly expiresAtMs: number;
}

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const linkErrorStatus = (error: PeerLinkError): number => {
  switch (error.reason) {
    case "unknown_link":
    case "expired":
    case "self":
      return 404;
    case "disabled":
      return 403;
    case "storage":
      return 500;
    default:
      return 502;
  }
};

const parseProxyPath = (rawUrl: string) => {
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : rawUrl.slice(queryIndex);
  const prefix = `${PEER_LINK_PROXY_ROUTE_PREFIX}/`;
  if (!rawPath.startsWith(prefix)) return { ok: false as const, status: 404 };
  const remainder = rawPath.slice(prefix.length);
  const slash = remainder.indexOf("/");
  const rawEnvironmentId = slash === -1 ? remainder : remainder.slice(0, slash);
  const rest = slash === -1 ? "" : remainder.slice(slash);
  if (rawEnvironmentId.length === 0) return { ok: false as const, status: 400 };
  let environmentId: string;
  try {
    environmentId = decodeURIComponent(rawEnvironmentId);
  } catch {
    return { ok: false as const, status: 400 };
  }
  if (environmentId.length === 0) return { ok: false as const, status: 400 };
  return { ok: true as const, environmentId: EnvironmentId.make(environmentId), rest, search };
};

const validateProxyPath = (rest: string, upgrade: boolean): number | undefined => {
  if (!rest.startsWith("/")) return 400;
  if (rest.includes("\\") || rest.includes("//")) return 400;
  if (rest.split("/").some((segment) => segment === "." || segment === "..")) return 400;
  if (/%2e|%2f|%5c/i.test(rest)) return 400;
  if (rest === "/ws") return upgrade ? undefined : 404;
  if (rest.startsWith("/.well-known/")) return undefined;
  if (rest.startsWith("/api/")) {
    if (rest === "/api/links" || rest.startsWith("/api/links/")) return 404;
    return undefined;
  }
  if (rest === "/oauth/token") return undefined;
  return 404;
};

const forwardRequestHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  websocket = false,
): Record<string, string> => {
  const connectionTokens = new Set(
    (request.headers.connection ?? "")
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .filter((token) => token.length > 0),
  );
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(request.headers)) {
    if (value === undefined) continue;
    const header = name.toLowerCase();
    if (
      DROPPED_REQUEST_HEADERS.has(header) ||
      connectionTokens.has(header) ||
      header.startsWith("x-forwarded-") ||
      header.startsWith("tailscale-") ||
      (websocket && DROPPED_WEBSOCKET_REQUEST_HEADERS.has(header))
    ) {
      continue;
    }
    headers[header] = value;
  }
  return headers;
};

const forwardResponseHeaders = (
  upstreamUrl: string,
  baseUrl: string,
  environmentId: EnvironmentId,
  responseHeaders: Readonly<Record<string, string | undefined>>,
): Record<string, string> => {
  const baseOrigin = new URL(baseUrl).origin;
  const encoded = responseHeaders["content-encoding"] !== undefined;
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(responseHeaders)) {
    if (value === undefined) continue;
    const header = name.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(header) || header.startsWith("access-control-")) continue;
    if (encoded && header === "content-length") continue;
    if (header === "location") {
      let resolved: URL | undefined;
      try {
        const candidate = new URL(value, upstreamUrl);
        if (candidate.origin === baseOrigin) resolved = candidate;
      } catch {
        resolved = undefined;
      }
      if (resolved === undefined) continue;
      headers[header] = `${peerLinkProxyPath(environmentId)}${resolved.pathname}${resolved.search}`;
      continue;
    }
    headers[header] = value;
  }
  const policy = headers["content-security-policy"];
  headers["content-security-policy"] =
    policy === undefined || policy.trim().length === 0
      ? SANDBOX_CONTENT_SECURITY_POLICY
      : `${policy}, ${SANDBOX_CONTENT_SECURITY_POLICY}`;
  headers["x-content-type-options"] = "nosniff";
  return headers;
};

const websocketProtocols = (request: HttpServerRequest.HttpServerRequest) =>
  (request.headers["sec-websocket-protocol"] ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol.length > 0);

export const make = Effect.gen(function* () {
  const links = yield* PeerLinks.PeerLinks;
  const connectionsService = yield* ClientConnections.ClientConnections;
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const baseHttpClient = yield* HttpClient.HttpClient;
  const cache = yield* Ref.make(new Map<EnvironmentId, CachedTarget>());

  const rememberTarget = (environmentId: EnvironmentId, url: string, expiresAtMs: number) =>
    Ref.update(cache, (current) => {
      const next = new Map(current);
      next.set(environmentId, { url, expiresAtMs });
      return next;
    });

  const forgetTarget = (environmentId: EnvironmentId) =>
    Ref.update(cache, (current) => {
      if (!current.has(environmentId)) return current;
      const next = new Map(current);
      next.delete(environmentId);
      return next;
    });

  const targetFor = Effect.fn("PeerLinkProxy.targetFor")(function* (environmentId: EnvironmentId) {
    if (environmentId === (yield* environment.getEnvironmentId)) {
      return { ok: false as const, status: 404 };
    }
    const stored = yield* connectionsService.get(environmentId).pipe(Effect.result);
    if (Result.isFailure(stored)) {
      yield* forgetTarget(environmentId);
      return { ok: false as const, status: linkErrorStatus(stored.failure) };
    }
    if (Option.isNone(stored.success)) {
      yield* forgetTarget(environmentId);
      return { ok: false as const, status: 404 };
    }
    const entry = stored.success.value;
    if (entry.source === "link" && entry.access !== "full-access") {
      yield* forgetTarget(environmentId);
      return { ok: false as const, status: 403 };
    }
    const now = yield* DateTime.now;
    if (DateTime.isLessThanOrEqualTo(entry.expiresAt, now)) {
      yield* forgetTarget(environmentId);
      return { ok: false as const, status: 404 };
    }
    const cached = (yield* Ref.get(cache)).get(environmentId);
    if (
      cached !== undefined &&
      cached.expiresAtMs > now.epochMilliseconds &&
      entry.urls.includes(cached.url)
    ) {
      return { ok: true as const, url: cached.url };
    }
    const resolved = yield* connectionsService.target(environmentId).pipe(Effect.result);
    if (Result.isFailure(resolved)) {
      yield* forgetTarget(environmentId);
      return { ok: false as const, status: linkErrorStatus(resolved.failure) };
    }
    const resolvedAt = yield* DateTime.now;
    yield* rememberTarget(
      environmentId,
      resolved.success.url,
      resolvedAt.epochMilliseconds + TARGET_CACHE_TTL_MS,
    );
    return { ok: true as const, url: resolved.success.url };
  });

  const takeFor = Effect.fn("PeerLinkProxy.takeFor")(function* (
    subscription: PubSub.Subscription<EnvironmentId>,
    environmentId: EnvironmentId,
  ) {
    while (true) {
      if ((yield* PubSub.take(subscription)) === environmentId) return;
    }
  });

  const watchConnection = (environmentId: EnvironmentId) =>
    Effect.scoped(
      Effect.gen(function* () {
        const linkChanges = yield* links.subscribeChanges;
        const connectionChanges = yield* connectionsService.subscribeChanges;
        const current = yield* connectionsService.get(environmentId).pipe(Effect.result);
        if (Result.isFailure(current) || Option.isNone(current.success)) return;
        const entry = current.success.value;
        if (entry.source === "link" && entry.access !== "full-access") return;
        const now = yield* DateTime.now;
        const remaining = entry.expiresAt.epochMilliseconds - now.epochMilliseconds;
        if (remaining <= 0) return;
        const changed = Effect.race(
          takeFor(linkChanges, environmentId),
          takeFor(connectionChanges, environmentId),
        );
        yield* Effect.raceFirst(changed, Effect.sleep(Duration.millis(remaining)));
      }),
    );

  const handle = Effect.fn("PeerLinkProxy.handle")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const method = request.method;
    const upgrade = isWebSocketUpgrade(request);
    const parsed = parseProxyPath(request.url);
    if (!parsed.ok) {
      return HttpServerResponse.text(parsed.status === 404 ? "Not Found" : "Bad Request", {
        status: parsed.status,
      });
    }
    const pathStatus = validateProxyPath(parsed.rest, upgrade);
    if (pathStatus !== undefined) {
      return HttpServerResponse.text(pathStatus === 404 ? "Not Found" : "Bad Request", {
        status: pathStatus,
      });
    }
    const origin = request.headers.origin;
    const originRequired = upgrade || (method !== "GET" && method !== "HEAD");
    if (
      (originRequired && origin === undefined) ||
      (origin !== undefined && !auth.isBrowserOriginAllowed(request))
    ) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }
    const authenticated = yield* auth.authenticateBrowserCookie(request).pipe(Effect.result);
    if (Result.isFailure(authenticated)) {
      if (EnvironmentAuth.isServerAuthCredentialError(authenticated.failure)) {
        return HttpServerResponse.text("Unauthorized", { status: 401 });
      }
      return HttpServerResponse.text("Internal Server Error", { status: 500 });
    }
    const session = authenticated.success;
    if (!session.scopes.includes(AuthAccessWriteScope)) {
      return HttpServerResponse.text("Forbidden", { status: 403 });
    }
    const environmentId = parsed.environmentId;
    const target = yield* targetFor(environmentId);
    if (!target.ok) {
      return HttpServerResponse.text(
        target.status === 403
          ? "Forbidden"
          : target.status === 502
            ? "Bad Gateway"
            : target.status === 500
              ? "Internal Server Error"
              : "Not Found",
        { status: target.status },
      );
    }
    const upstreamUrl = `${target.url}${parsed.rest}${parsed.search}`;
    const invalidated = sessions.awaitInvalidation(session.sessionId).pipe(
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
      }),
    );
    const stop = Effect.raceFirst(invalidated, watchConnection(environmentId));

    if (upgrade) {
      const protocols = websocketProtocols(request);
      const headers = forwardRequestHeaders(request, true);
      return yield* Effect.raceFirst(
        proxyWebSocket(request, upstreamUrl.replace(/^http/, "ws"), protocols, headers),
        stop.pipe(Effect.as(HttpServerResponse.empty())),
      );
    }

    if (!HttpMethod.isHttpMethod(method)) {
      return HttpServerResponse.text("Method Not Allowed", { status: 405 });
    }
    const headers = forwardRequestHeaders(request);
    const contentType = headers["content-type"];
    const upstreamRequest = HttpClientRequest.make(method)(upstreamUrl).pipe(
      HttpClientRequest.setHeaders(headers),
      method === "GET" || method === "HEAD"
        ? (self) => self
        : (self) =>
            HttpClientRequest.bodyStream(
              self,
              request.stream,
              contentType === undefined ? undefined : { contentType },
            ),
    );
    const httpClient = HttpClient.withScope(baseHttpClient);
    const response = yield* httpClient.execute(upstreamRequest).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.catch(() => forgetTarget(environmentId).pipe(Effect.as(null))),
    );
    if (response === null) {
      return HttpServerResponse.text("Bad Gateway", { status: 502 });
    }
    const responseHeaders = forwardResponseHeaders(
      upstreamUrl,
      target.url,
      environmentId,
      response.headers,
    );
    const body =
      method === "HEAD" || response.status === 204 || response.status === 304
        ? Stream.empty
        : response.stream.pipe(Stream.interruptWhen(stop));
    return HttpServerResponse.stream(body, {
      status: response.status,
      headers: responseHeaders,
      ...(responseHeaders["content-type"] !== undefined
        ? { contentType: responseHeaders["content-type"] }
        : {}),
    });
  });

  return { handle };
});

export const layer = Layer.unwrap(
  Effect.map(make, (proxy) =>
    HttpRouter.add("*", `${PEER_LINK_PROXY_ROUTE_PREFIX}/*`, (request) => proxy.handle(request), {
      redactedParams: ["*"],
    }),
  ),
);
