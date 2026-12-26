// oxlint-disable effecttsgo/node-builtin-import -- Node's HTTP client parses and streams responses over the tunnel's raw socket.
// Proxies browser requests to this machine's loopback ports through the same gate as PreviewTunnel.
import * as NodeHttp from "node:http";
import * as NodeStream from "node:stream";

import * as EffectNodeStream from "@effect/platform-node/NodeStream";
import * as NodeHttpServerRequest from "@effect/platform-node/NodeHttpServerRequest";
import { AuthTerminalOperateScope } from "@kcode/contracts";
import {
  isLocalLoopbackHost,
  isWildcardHost,
  normalizeHostname,
} from "@kcode/shared/hostClassification";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { authenticateMediaRequest, failEnvironmentInternal } from "../auth/http.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as PreviewTunnel from "./PreviewTunnel.ts";

export const PREVIEW_GATEWAY_ROUTE_PREFIX = "/api/preview/forward";

const SANDBOX_CONTENT_SECURITY_POLICY =
  "sandbox allow-scripts allow-forms allow-popups allow-modals allow-downloads";
const REQUEST_MAX_BYTES = 25 * 1024 * 1024;
const RESPONSE_MAX_BYTES = 50 * 1024 * 1024;
const RESPONSE_HEADER_TIMEOUT_MS = 30_000;
const RESPONSE_BODY_INACTIVITY_MS = 60_000;

export interface PreviewGatewayTimeouts {
  readonly headerMs: number;
  readonly bodyInactivityMs: number;
}

/** Overridable so tests can exercise the deadlines without waiting a minute. */
export const PreviewGatewayTimeouts = Context.Reference<PreviewGatewayTimeouts>(
  "kcode/preview/PreviewGateway/PreviewGatewayTimeouts",
  {
    defaultValue: () => ({
      headerMs: RESPONSE_HEADER_TIMEOUT_MS,
      bodyInactivityMs: RESPONSE_BODY_INACTIVITY_MS,
    }),
  },
);

const ALLOWED_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const DROPPED_REQUEST_HEADERS = new Set([
  "accept-encoding",
  "authorization",
  "connection",
  "content-length",
  "cookie",
  "dpop",
  "expect",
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

const DROPPED_RESPONSE_HEADERS = new Set([
  "age",
  "cache-control",
  "cdn-cache-control",
  "clear-site-data",
  "connection",
  "etag",
  "expires",
  "keep-alive",
  "last-modified",
  "pragma",
  "proxy-authenticate",
  "service-worker-allowed",
  "set-cookie",
  "surrogate-control",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "vary",
]);

class PreviewGatewayRequestBodyTooLargeError extends Schema.TaggedError<PreviewGatewayRequestBodyTooLargeError>()(
  "PreviewGatewayRequestBodyTooLargeError",
  {},
) {
  override get message(): string {
    return "The preview request body is too large.";
  }
}

class PreviewGatewayUpstreamError extends Schema.TaggedError<PreviewGatewayUpstreamError>()(
  "PreviewGatewayUpstreamError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "The preview upstream request failed.";
  }
}

class PreviewGatewayTimeoutError extends Schema.TaggedError<PreviewGatewayTimeoutError>()(
  "PreviewGatewayTimeoutError",
  {},
) {
  override get message(): string {
    return "The preview upstream server did not answer in time.";
  }
}

const GATEWAY_RESPONSE_HEADERS = {
  "cache-control": "private, no-store, no-transform",
  "x-content-type-options": "nosniff",
} as const;

// Locally generated answers are authenticated responses too, so caches must never replay them.
const gatewayText = (body: string, status: number, headers?: Record<string, string>) =>
  HttpServerResponse.text(body, {
    status,
    headers: { ...GATEWAY_RESPONSE_HEADERS, ...headers },
  });

// Authentication failures escape the handler and are answered by the router, bypassing gatewayText.
const appendGatewayResponseHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(HttpServerResponse.setHeaders(response, GATEWAY_RESPONSE_HEADERS)),
);

const isLoopbackUrlHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  return (
    isLocalLoopbackHost(normalized) ||
    isWildcardHost(normalized) ||
    normalized === "localhost" ||
    normalized.endsWith(".localhost")
  );
};

const previewGatewayPath = (port: number, path: string): string =>
  `${PREVIEW_GATEWAY_ROUTE_PREFIX}/${port}${path.startsWith("/") ? path : `/${path}`}`;

const parseForwardPath = (rawUrl: string) => {
  const queryIndex = rawUrl.indexOf("?");
  const rawPath = queryIndex === -1 ? rawUrl : rawUrl.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : rawUrl.slice(queryIndex);
  const prefix = `${PREVIEW_GATEWAY_ROUTE_PREFIX}/`;
  if (!rawPath.startsWith(prefix)) return { ok: false as const, status: 404 };
  const remainder = rawPath.slice(prefix.length);
  const slash = remainder.indexOf("/");
  const rawPort = slash === -1 ? remainder : remainder.slice(0, slash);
  const path = slash === -1 ? "/" : remainder.slice(slash);
  if (!/^[1-9]\d{0,4}$/.test(rawPort)) return { ok: false as const, status: 400 };
  const port = Number(rawPort);
  if (port > 65_535) return { ok: false as const, status: 400 };
  return { ok: true as const, port, path, search };
};

// The media ticket authenticates the gateway request; never hand it to the previewed app.
const forwardSearch = (search: string): string => {
  if (search.length < 2) return search;
  const params = new URLSearchParams(search.slice(1));
  if (!params.has("wsTicket") && !params.has("dpop")) return search;
  params.delete("wsTicket");
  params.delete("dpop");
  const remaining = params.toString();
  return remaining.length > 0 ? `?${remaining}` : "";
};

const isWebSocketUpgrade = (request: HttpServerRequest.HttpServerRequest) =>
  request.headers.upgrade?.toLowerCase() === "websocket";

const forwardRequestHeaders = (
  request: HttpServerRequest.HttpServerRequest,
  port: number,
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
      header.startsWith("tailscale-")
    ) {
      continue;
    }
    headers[header] = value;
  }
  headers.host = `127.0.0.1:${port}`;
  headers.connection = "close";
  return headers;
};

const rewriteLocation = (value: string, upstreamUrl: string): string | null => {
  let location: URL;
  try {
    location = new URL(value, upstreamUrl);
  } catch {
    return null;
  }
  if (location.protocol !== "http:" && location.protocol !== "https:") return null;
  if (!isLoopbackUrlHost(location.hostname)) return value;
  // The gateway dials upstreams over plain HTTP, so a loopback https redirect cannot be followed.
  if (location.protocol === "https:") return null;
  const port = Number(location.port || 80);
  return previewGatewayPath(port, `${location.pathname}${location.search}${location.hash}`);
};

const forwardResponseHeaders = (
  upstreamUrl: string,
  responseHeaders: NodeHttp.IncomingHttpHeaders,
): Record<string, string> | null => {
  const headers: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(responseHeaders)) {
    if (rawValue === undefined) continue;
    const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
    const header = name.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(header) || header.startsWith("access-control-")) {
      continue;
    }
    if (header === "location") {
      const rewritten = rewriteLocation(value, upstreamUrl);
      if (rewritten === null) return null;
      headers[header] = rewritten;
      continue;
    }
    headers[header] = value;
  }
  // Responses are authenticated per session, so shared or browser caches must never replay them.
  headers["cache-control"] = GATEWAY_RESPONSE_HEADERS["cache-control"];
  const policy = headers["content-security-policy"];
  headers["content-security-policy"] =
    policy === undefined || policy.trim().length === 0
      ? SANDBOX_CONTENT_SECURITY_POLICY
      : `${policy}, ${SANDBOX_CONTENT_SECURITY_POLICY}`;
  headers["x-content-type-options"] = GATEWAY_RESPONSE_HEADERS["x-content-type-options"];
  return headers;
};

const isSocketError = Schema.is(Socket.SocketError);
const isCleanSocketClose = (error: unknown): boolean =>
  isSocketError(error) && error.reason._tag === "SocketCloseError" && error.reason.code === 1000;

// Bridges the tunnel's Effect socket to the Node Duplex the HTTP client reads and writes.
const tunnelDuplex = (reader: Socket.Reader, writer: Socket.Writer): NodeStream.Duplex => {
  const pending: Array<Uint8Array | string> = [];
  let pulling = false;
  let ended = false;
  const duplex = new NodeStream.Duplex({
    allowHalfOpen: true,
    read() {
      if (ended) return;
      const pumpPending = () => {
        while (pending.length > 0) {
          const chunk = pending.shift()!;
          if (!duplex.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk)) return false;
        }
        return true;
      };
      if (!pumpPending() || pulling) return;
      pulling = true;
      Effect.runPromise(reader.pull).then(
        (chunks) => {
          pulling = false;
          if (duplex.destroyed || ended) return;
          pending.push(...chunks);
          pumpPending();
        },
        (error) => {
          pulling = false;
          if (duplex.destroyed || ended) return;
          // A close-delimited HTTP body ends at a normal socket EOF, which Effect reports as code 1000.
          if (isCleanSocketClose(error)) {
            ended = true;
            pumpPending();
            duplex.push(null);
            return;
          }
          duplex.destroy(error);
        },
      );
    },
    write(chunk, encoding, callback) {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk, encoding) : chunk;
      if (bytes.byteLength === 0) {
        callback();
        return;
      }
      Effect.runPromise(writer.write(bytes)).then(
        () => callback(),
        (error) => callback(error),
      );
    },
    final(callback) {
      callback();
    },
    destroy(error, callback) {
      pending.length = 0;
      callback(error);
    },
  });
  duplex.on("error", () => undefined);
  return duplex;
};

const waitForResponse = (
  clientRequest: NodeHttp.ClientRequest,
  headerTimeoutMs: number,
): Effect.Effect<
  NodeHttp.IncomingMessage,
  PreviewGatewayUpstreamError | PreviewGatewayTimeoutError
> =>
  Effect.callback<NodeHttp.IncomingMessage, PreviewGatewayUpstreamError>((resume) => {
    const cleanup = () => {
      clientRequest.off("response", onResponse);
      clientRequest.off("error", onError);
      clientRequest.off("close", onClose);
    };
    const onResponse = (response: NodeHttp.IncomingMessage) => {
      cleanup();
      resume(Effect.succeed(response));
    };
    const onError = (cause: Error) => {
      cleanup();
      resume(Effect.fail(new PreviewGatewayUpstreamError({ cause })));
    };
    const onClose = () => {
      cleanup();
      resume(
        Effect.fail(
          new PreviewGatewayUpstreamError({
            cause: new Error("The upstream socket closed before a response arrived."),
          }),
        ),
      );
    };
    clientRequest.once("response", onResponse);
    clientRequest.once("error", onError);
    clientRequest.once("close", onClose);
    return Effect.sync(cleanup);
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(headerTimeoutMs),
      orElse: () => Effect.fail(new PreviewGatewayTimeoutError()),
    }),
  );

const writeUpstreamChunk = (
  clientRequest: NodeHttp.ClientRequest,
  chunk: Uint8Array,
): Effect.Effect<void, PreviewGatewayUpstreamError> =>
  Effect.callback<void, PreviewGatewayUpstreamError>((resume) => {
    if (clientRequest.destroyed) {
      return resume(
        Effect.fail(
          new PreviewGatewayUpstreamError({
            cause: new Error("The upstream request was destroyed."),
          }),
        ),
      );
    }
    try {
      clientRequest.write(chunk, (error) => {
        resume(
          error === undefined || error === null
            ? Effect.void
            : Effect.fail(new PreviewGatewayUpstreamError({ cause: error })),
        );
      });
    } catch (cause) {
      resume(Effect.fail(new PreviewGatewayUpstreamError({ cause })));
    }
  });

const uploadRequestBody = Effect.fn("PreviewGateway.uploadRequestBody")(function* (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly clientRequest: NodeHttp.ClientRequest;
  readonly method: string;
}) {
  if (input.method !== "GET" && input.method !== "HEAD") {
    let bytes = 0;
    const body = input.request.stream.pipe(
      Stream.mapError((cause) => new PreviewGatewayUpstreamError({ cause })),
    );
    yield* Stream.runForEach(
      body,
      (
        chunk,
      ): Effect.Effect<
        void,
        PreviewGatewayRequestBodyTooLargeError | PreviewGatewayUpstreamError
      > => {
        bytes += chunk.byteLength;
        if (bytes > REQUEST_MAX_BYTES) {
          return Effect.fail(new PreviewGatewayRequestBodyTooLargeError());
        }
        return writeUpstreamChunk(input.clientRequest, chunk);
      },
    );
  }
  yield* Effect.sync(() => input.clientRequest.end());
});

const responseBody = (
  response: NodeHttp.IncomingMessage,
  inactivityMs: number,
): Stream.Stream<Uint8Array, PreviewGatewayUpstreamError | PreviewGatewayTimeoutError> =>
  EffectNodeStream.fromReadable<Uint8Array, PreviewGatewayUpstreamError>({
    evaluate: () => response,
    onError: (cause) => new PreviewGatewayUpstreamError({ cause }),
  }).pipe(
    Stream.mapAccumEffect(
      () => 0,
      (total, chunk) => {
        const next = total + chunk.byteLength;
        return next > RESPONSE_MAX_BYTES
          ? Effect.fail(
              new PreviewGatewayUpstreamError({
                cause: new Error("The preview response exceeded the size limit."),
              }),
            )
          : Effect.succeed([next, [chunk]] as const);
      },
    ),
    Stream.timeoutOrElse({
      duration: Duration.millis(inactivityMs),
      orElse: () => Stream.fail(new PreviewGatewayTimeoutError()),
    }),
  );

const requestServedPort = Effect.fn("PreviewGateway.requestServedPort")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const localPort = NodeHttpServerRequest.toIncomingMessage(request).socket.localPort;
  if (localPort !== undefined) return localPort;
  const server = yield* Effect.serviceOption(HttpServer.HttpServer);
  if (Option.isSome(server)) {
    const address = server.value.address;
    if (typeof address === "object" && address !== null && "port" in address) {
      const port = address.port;
      if (typeof port === "number") return port;
    }
  }
  const config = yield* Effect.serviceOption(ServerConfig.ServerConfig);
  return Option.isSome(config) ? config.value.port : undefined;
});

const tunnelErrorResponse = (
  error:
    | PreviewTunnel.PreviewTunnelDisabledError
    | PreviewTunnel.PreviewTunnelPortRefusedError
    | PreviewTunnel.PreviewTunnelConnectError,
) => {
  if (error._tag === "PreviewTunnelDisabledError") {
    return gatewayText(error.message, 403, {
      [PreviewTunnel.PREVIEW_TUNNEL_DISABLED_HEADER]: "1",
    });
  }
  const headers = { [PreviewTunnel.PREVIEW_TUNNEL_PORT_REFUSED_HEADER]: "1" };
  if (error._tag === "PreviewTunnelPortRefusedError")
    return gatewayText(error.message, 403, headers);
  return gatewayText(error.message, 404, headers);
};

const handle = Effect.fn("PreviewGateway.handle")(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  yield* appendGatewayResponseHeaders;
  const method = request.method;
  if (!ALLOWED_METHODS.has(method)) {
    return gatewayText("Method Not Allowed", 405);
  }
  const parsed = parseForwardPath(request.url);
  if (!parsed.ok) {
    return gatewayText(parsed.status === 404 ? "Not Found" : "Bad Request", parsed.status);
  }
  const upgrade = isWebSocketUpgrade(request);
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const origin = request.headers.origin;
  const originRequired = upgrade || (method !== "GET" && method !== "HEAD");
  if (
    (originRequired && origin === undefined) ||
    (origin !== undefined && !auth.isBrowserOriginAllowed(request))
  ) {
    return gatewayText("Forbidden", 403);
  }
  const session = yield* authenticateMediaRequest(AuthTerminalOperateScope);
  if (upgrade) {
    return gatewayText("WebSocket upgrades are not supported through the preview gateway.", 501);
  }
  if (method !== "GET" && method !== "HEAD") {
    const declared = request.headers["content-length"];
    if (declared !== undefined) {
      const size = Number(declared);
      if (!Number.isInteger(size) || size < 0) {
        return gatewayText("Bad Request", 400);
      }
      if (size > REQUEST_MAX_BYTES) {
        return gatewayText("Request body too large", 413);
      }
    }
  }

  const sessions = yield* SessionStore.SessionStore;
  const tunnel = yield* PreviewTunnel.PreviewTunnel;
  const turnedOff = yield* tunnel.watchTurnedOff;
  const servedPort = yield* requestServedPort(request);
  const timeouts = yield* PreviewGatewayTimeouts;
  const invalidated = sessions
    .awaitInvalidation(session.sessionId, session.proofKeyThumbprint)
    .pipe(
      Effect.catchTags({
        SessionCredentialVerificationError: (error) =>
          failEnvironmentInternal("internal_error", error).pipe(Effect.ignore),
      }),
    );
  const stop = Effect.raceFirst(
    invalidated.pipe(Effect.as("invalidated" as const)),
    turnedOff.pipe(Effect.as("disabled" as const)),
  );
  const requestSearch = forwardSearch(parsed.search);
  const upstreamPath = `${parsed.path}${requestSearch}`;
  const upstreamUrl = `http://127.0.0.1:${parsed.port}${upstreamPath}`;
  const headers = forwardRequestHeaders(request, parsed.port);

  const upstream = Effect.gen(function* () {
    const connected = yield* tunnel.connect({ port: parsed.port, servedPort }).pipe(
      Effect.map((connection) => ({ ok: true as const, connection })),
      Effect.catchTags({
        PreviewTunnelDisabledError: (error) =>
          Effect.succeed({ ok: false as const, response: tunnelErrorResponse(error) }),
        PreviewTunnelPortRefusedError: (error) =>
          Effect.succeed({ ok: false as const, response: tunnelErrorResponse(error) }),
        PreviewTunnelConnectError: (error) =>
          Effect.succeed({ ok: false as const, response: tunnelErrorResponse(error) }),
      }),
    );
    if (!connected.ok) return connected.response;

    const duplex = tunnelDuplex(connected.connection.reader, connected.connection.writer);
    const agent = new NodeHttp.Agent({ keepAlive: false, maxSockets: 1 });
    agent.createConnection = () => duplex;
    const clientRequest = NodeHttp.request({
      hostname: "127.0.0.1",
      port: parsed.port,
      method,
      path: upstreamPath,
      headers,
      agent,
    });
    // Errors after the response starts have no consumer; the request's own error listener must exist.
    clientRequest.on("error", () => undefined);
    const destroyUpstream = () => {
      clientRequest.destroy();
      agent.destroy();
    };
    yield* Effect.addFinalizer(() => Effect.sync(destroyUpstream));

    const respond = Effect.gen(function* () {
      const upload = yield* Effect.forkScoped(
        uploadRequestBody({ request, clientRequest, method }).pipe(
          Effect.as<
            PreviewGatewayRequestBodyTooLargeError | PreviewGatewayUpstreamError | undefined
          >(undefined),
          Effect.catch((error) => Effect.succeed(error)),
        ),
      );
      const response = yield* Effect.raceFirst(
        waitForResponse(clientRequest, timeouts.headerMs),
        Fiber.join(upload).pipe(
          Effect.flatMap((error) => (error === undefined ? Effect.never : Effect.fail(error))),
        ),
      );
      const status = response.statusCode ?? 502;
      if (status < 200 || status > 599) {
        response.destroy();
        return gatewayText("Bad Gateway", 502);
      }
      const declaredLength = response.headers["content-length"];
      if (declaredLength !== undefined) {
        const size = Number(declaredLength);
        if (Number.isFinite(size) && size > RESPONSE_MAX_BYTES) {
          response.destroy();
          return gatewayText("Bad Gateway", 502);
        }
      }
      const responseHeaders = forwardResponseHeaders(upstreamUrl, response.headers);
      if (responseHeaders === null) {
        response.destroy();
        return gatewayText("Bad Gateway", 502);
      }
      const options = {
        status,
        headers: responseHeaders,
        ...(responseHeaders["content-type"] !== undefined
          ? { contentType: responseHeaders["content-type"] }
          : {}),
      };
      if (method === "HEAD" || status === 204 || status === 304) {
        return HttpServerResponse.stream(Stream.empty, options);
      }
      const body = responseBody(response, timeouts.bodyInactivityMs);
      // Hold the headers until the first body chunk so a stalled body can still answer 504;
      // once streaming, a stall can only close the response.
      const [first, rest] = yield* Stream.peel(body, Sink.head());
      if (Option.isNone(first)) return HttpServerResponse.stream(Stream.empty, options);
      return HttpServerResponse.stream(
        Stream.concat(Stream.make(first.value), rest).pipe(Stream.interruptWhen(stop)),
        options,
      );
    }).pipe(Effect.onInterrupt(() => Effect.sync(destroyUpstream)));
    return yield* respond;
  }).pipe(Effect.interruptible);

  return yield* Effect.raceFirst(
    upstream,
    stop.pipe(
      Effect.map((reason) =>
        reason === "disabled"
          ? tunnelErrorResponse(new PreviewTunnel.PreviewTunnelDisabledError())
          : gatewayText("Bad Gateway", 502),
      ),
    ),
  ).pipe(
    Effect.catchTags({
      PreviewGatewayRequestBodyTooLargeError: () =>
        Effect.succeed(gatewayText("Request body too large", 413)),
      PreviewGatewayTimeoutError: () => Effect.succeed(gatewayText("Gateway Timeout", 504)),
      PreviewGatewayUpstreamError: () => Effect.succeed(gatewayText("Bad Gateway", 502)),
    }),
  );
});

export const routeLayer = HttpRouter.add(
  "*",
  `${PREVIEW_GATEWAY_ROUTE_PREFIX}/*`,
  (request) => handle(request),
  { redactedParams: ["*"] },
);
