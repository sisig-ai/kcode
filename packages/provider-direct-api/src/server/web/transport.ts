// oxlint-disable effecttsgo/node-builtin-import -- web fetch uses node:http, node:https, node:dns, node:zlib and node:stream for a validated connection.
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as NodeDns from "node:dns";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import type * as NodeStream from "node:stream";
import * as NodeZlib from "node:zlib";

import { checkWebUrl, hostOfUrl, isAllowedWebAddress, type AddressPolicy } from "./address.ts";

export class WebError extends Schema.TaggedError<WebError>()("WebError", {
  kind: Schema.Literals([
    "invalid-url",
    "blocked-address",
    "dns",
    "connection",
    "redirect",
    "encoding",
    "timeout",
    "response",
  ]),
  detail: Schema.String,
}) {
  override get message() {
    return this.detail;
  }
}

export interface WebFetchRequest {
  readonly url: string;
  readonly accept?: string;
  readonly maxBytes: number;
  readonly timeoutMs: number;
  readonly sameSiteRedirectsOnly?: boolean;
}

export interface WebFetchResponse {
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string;
  readonly body: Uint8Array;
  readonly truncated: boolean;
}

export interface WebTransport {
  readonly fetch: (request: WebFetchRequest) => Effect.Effect<WebFetchResponse, WebError>;
}

export type WebLookup = (
  hostname: string,
  callback: (
    error: NodeJS.ErrnoException | null,
    addresses: ReadonlyArray<NodeDns.LookupAddress>,
  ) => void,
) => void;

export interface NodeWebTransportOptions extends AddressPolicy {
  readonly lookup?: WebLookup;
}

const USER_AGENT = "Mozilla/5.0 (compatible; KCode/1.0)";
const MAX_REDIRECTS = 5;
const MAX_REDIRECT_URL_CHARS = 2_048;
const BLOCKED_ADDRESS_CODE = "EWEBADDRESS";
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const nodeLookup: WebLookup = (hostname, callback) => {
  NodeDns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error !== null) {
      callback(error, []);
      return;
    }
    callback(null, addresses);
  });
};

const blockedLookupError = (): NodeJS.ErrnoException =>
  Object.assign(new Error("Blocked address"), { code: BLOCKED_ADDRESS_CODE });

const webErrorFromRequestError = (error: NodeJS.ErrnoException): WebError => {
  if (error.code === BLOCKED_ADDRESS_CODE) {
    return new WebError({
      kind: "blocked-address",
      detail: "The address is local or private, so it cannot be reached.",
    });
  }
  if (error.code === "ENOTFOUND" || error.code === "EAI_AGAIN" || error.code === "EAI_NONAME") {
    return new WebError({
      kind: "dns",
      detail: "The site name could not be resolved.",
    });
  }
  if (error.code !== undefined && error.code.startsWith("ERR_TLS_")) {
    return new WebError({
      kind: "connection",
      detail: "The secure connection could not be established.",
    });
  }
  if (error.code === "CERT_HAS_EXPIRED" || error.code === "UNABLE_TO_VERIFY_LEAF_SIGNATURE") {
    return new WebError({
      kind: "connection",
      detail: "The secure connection could not be verified.",
    });
  }
  return new WebError({
    kind: "connection",
    detail: "Could not connect to the site.",
  });
};

const decompressorFor = (
  encoding: string | undefined,
): { readonly stream: NodeStream.Transform | undefined } | { readonly unsupported: true } => {
  if (encoding === undefined || encoding.trim().length === 0) return { stream: undefined };
  const normalized = encoding.trim().toLowerCase();
  if (normalized === "identity") return { stream: undefined };
  if (normalized === "gzip" || normalized === "x-gzip") return { stream: NodeZlib.createGunzip() };
  if (normalized === "deflate") return { stream: NodeZlib.createInflate() };
  if (normalized === "br") return { stream: NodeZlib.createBrotliDecompress() };
  return { unsupported: true };
};

const concatChunks = (chunks: ReadonlyArray<Uint8Array>, length: number): Uint8Array => {
  if (chunks.length === 1) return chunks[0]!;
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
};

interface RawHop {
  readonly status: number;
  readonly location?: string;
  readonly contentType: string;
  readonly body?: Uint8Array;
  readonly truncated?: boolean;
}

// One request. Redirect statuses finish on the headers; all other bodies are read here.
const requestHop = (
  url: URL,
  request: WebFetchRequest,
  options: {
    readonly allowLoopback: boolean;
    readonly lookup: WebLookup;
  },
): Effect.Effect<RawHop, WebError> =>
  Effect.callback<RawHop, WebError>((resume) => {
    let settled = false;
    let requestStream: NodeHttp.ClientRequest | undefined;
    let response: NodeHttp.IncomingMessage | undefined;
    let decompressor: NodeStream.Transform | undefined;

    const cleanup = () => {
      try {
        decompressor?.destroy();
      } catch {
        // Already closed.
      }
      try {
        response?.destroy();
      } catch {
        // Already closed.
      }
      try {
        requestStream?.destroy();
      } catch {
        // Already closed.
      }
    };

    const finish = (effect: Effect.Effect<RawHop, WebError>) => {
      if (settled) return;
      settled = true;
      cleanup();
      resume(effect);
    };

    const finishFailure = (error: WebError) => finish(Effect.fail(error));

    const lookup = (
      hostname: string,
      lookupOptions: NodeDns.LookupOptions,
      callback: (
        err: NodeJS.ErrnoException | null,
        address: string | NodeDns.LookupAddress[],
        family?: number,
      ) => void,
    ) => {
      options.lookup(hostname, (error, addresses) => {
        if (error !== null || addresses.length === 0) {
          callback(
            error ?? Object.assign(new Error("Address not found"), { code: "ENOTFOUND" }),
            "",
          );
          return;
        }
        const blocked = addresses.some(
          (entry) =>
            !isAllowedWebAddress(entry.address, {
              source: "dns",
              allowLoopback: options.allowLoopback,
            }),
        );
        if (blocked) {
          callback(blockedLookupError(), "");
          return;
        }
        if (lookupOptions.all === true) {
          callback(null, [...addresses]);
          return;
        }
        const first = addresses[0]!;
        callback(null, first.address, first.family);
      });
    };

    const host = hostOfUrl(url);
    const headers: Record<string, string> = {
      "User-Agent": USER_AGENT,
      Accept: request.accept ?? "*/*",
      "Accept-Encoding": "gzip, deflate, br",
      Connection: "close",
    };
    const requestOptions: NodeHttps.RequestOptions = {
      protocol: url.protocol,
      hostname: host,
      port: url.port === "" ? undefined : Number(url.port),
      path: `${url.pathname}${url.search}`,
      method: "GET",
      headers,
      lookup,
      agent: false,
    };

    try {
      const client = url.protocol === "https:" ? NodeHttps : NodeHttp;
      requestStream = client.request(requestOptions, (incoming) => {
        response = incoming;
        incoming.on("error", () => {
          finishFailure(
            new WebError({ kind: "response", detail: "The response could not be read." }),
          );
        });
        incoming.on("aborted", () => {
          finishFailure(new WebError({ kind: "response", detail: "The response was cut off." }));
        });

        const status = incoming.statusCode ?? 0;
        const location = incoming.headers.location;
        const contentType = incoming.headers["content-type"] ?? "";
        if (REDIRECT_STATUSES.has(status) && location !== undefined) {
          finish(Effect.succeed({ status, location, contentType }));
          return;
        }

        const encoding = incoming.headers["content-encoding"];
        const compressed = decompressorFor(Array.isArray(encoding) ? encoding[0] : encoding);
        if ("unsupported" in compressed) {
          finishFailure(
            new WebError({
              kind: "encoding",
              detail: "The site used an unsupported content encoding.",
            }),
          );
          return;
        }
        decompressor = compressed.stream;
        const bodyStream = decompressor ?? incoming;
        const chunks: Array<Uint8Array> = [];
        let total = 0;
        const maxBytes = Math.max(1, Math.trunc(request.maxBytes));

        const onData = (chunk: Uint8Array) => {
          if (settled) return;
          const remaining = maxBytes - total;
          if (remaining <= 0) return;
          const take = Math.min(remaining, chunk.length);
          const piece = new Uint8Array(take);
          piece.set(chunk.subarray(0, take));
          chunks.push(piece);
          total += take;
          if (total >= maxBytes) {
            finish(
              Effect.succeed({
                status,
                contentType,
                body: concatChunks(chunks, total),
                truncated: true,
              }),
            );
          }
        };
        const onEnd = () => {
          finish(
            Effect.succeed({
              status,
              contentType,
              body: concatChunks(chunks, total),
              truncated: false,
            }),
          );
        };
        const onStreamError = () => {
          finishFailure(
            new WebError({ kind: "response", detail: "The response could not be read." }),
          );
        };
        bodyStream.on("data", onData);
        bodyStream.on("end", onEnd);
        bodyStream.on("error", onStreamError);
        if (decompressor !== undefined) {
          incoming.pipe(decompressor);
          incoming.on("error", onStreamError);
        }
      });
    } catch {
      finishFailure(new WebError({ kind: "connection", detail: "Could not start the request." }));
      return Effect.sync(cleanup);
    }

    requestStream.on("error", (error: NodeJS.ErrnoException) => {
      finishFailure(webErrorFromRequestError(error));
    });
    requestStream.end();
    return Effect.sync(cleanup);
  });

const mapRedirectCheckFailure = (check: ReturnType<typeof checkWebUrl>): WebError => {
  if (check.ok) return new WebError({ kind: "redirect", detail: "The redirect is not valid." });
  if (check.kind === "blocked-address") {
    return new WebError({
      kind: "blocked-address",
      detail: "The page redirected to a local or private address, which is not allowed.",
    });
  }
  return new WebError({
    kind: "redirect",
    detail: "The page redirected to a URL that is not allowed.",
  });
};

const resolveRedirectUrl = (location: string, current: URL): URL | undefined => {
  try {
    return new URL(location, current);
  } catch {
    return undefined;
  }
};

const sameSiteHost = (host: string): string => (host.startsWith("www.") ? host.slice(4) : host);

const isSameSite = (current: URL, next: URL): boolean =>
  sameSiteHost(hostOfUrl(current)) === sameSiteHost(hostOfUrl(next));

const fetchWithRedirects = Effect.fn("web.fetchWithRedirects")(function* (
  initialUrl: URL,
  request: WebFetchRequest,
  options: {
    readonly allowLoopback: boolean;
    readonly lookup: WebLookup;
  },
): Effect.fn.Return<WebFetchResponse, WebError> {
  let current = initialUrl;
  let redirects = 0;
  while (true) {
    const hop = yield* requestHop(current, request, options);
    if (hop.location !== undefined && REDIRECT_STATUSES.has(hop.status)) {
      if (redirects >= MAX_REDIRECTS) {
        return yield* new WebError({
          kind: "redirect",
          detail: `The page redirected more than ${MAX_REDIRECTS} times.`,
        });
      }
      const next = resolveRedirectUrl(hop.location, current);
      if (next === undefined) {
        return yield* new WebError({
          kind: "redirect",
          detail: "The page redirected to a URL that is not valid.",
        });
      }
      if (current.protocol === "https:" && next.protocol === "http:") {
        return yield* new WebError({
          kind: "redirect",
          detail: "The page redirected from HTTPS to HTTP, which is not allowed.",
        });
      }
      const checked = checkWebUrl(next.href, options);
      if (!checked.ok) return yield* mapRedirectCheckFailure(checked);
      if (request.sameSiteRedirectsOnly === true && !isSameSite(current, checked.url)) {
        const target =
          checked.url.href.length <= MAX_REDIRECT_URL_CHARS
            ? checked.url.href
            : checked.url.href.slice(0, MAX_REDIRECT_URL_CHARS);
        return yield* new WebError({
          kind: "redirect",
          detail: `The page redirects to another site: ${target}. Call web_fetch with that URL if you need it.`,
        });
      }
      redirects += 1;
      current = checked.url;
      continue;
    }
    return {
      finalUrl: current.href,
      status: hop.status,
      contentType: hop.contentType,
      body: hop.body ?? new Uint8Array(),
      truncated: hop.truncated ?? false,
    };
  }
});

export const makeNodeWebTransport = (options: NodeWebTransportOptions = {}): WebTransport => {
  const allowLoopback = options.allowLoopback === true;
  const lookup = options.lookup ?? nodeLookup;
  return {
    fetch: Effect.fn("web.transport.fetch")(function* (request: WebFetchRequest) {
      const checked = checkWebUrl(request.url, { allowLoopback });
      if (!checked.ok) {
        return yield* new WebError({ kind: checked.kind, detail: checked.detail });
      }
      const result = yield* Effect.timeoutOption(
        fetchWithRedirects(checked.url, request, { allowLoopback, lookup }),
        Duration.millis(request.timeoutMs),
      );
      if (Option.isNone(result)) {
        return yield* new WebError({
          kind: "timeout",
          detail: "The request timed out.",
        });
      }
      return result.value;
    }),
  };
};

export class WebTransportService extends Context.Reference<WebTransport>(
  "@kcode/provider-direct-api/WebTransport",
  {
    defaultValue: () => makeNodeWebTransport(),
  },
) {}
