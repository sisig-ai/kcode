// oxlint-disable effecttsgo/node-builtin-import -- SSRF-safe proxy pins raw node:http(s) TLS/SNI connections and resolves DNS itself.
// oxlint-disable effecttsgo/global-timers -- Node socket deadlines must cover connect, headers and body without Effect runtime timers.
import * as NodeDnsPromises from "node:dns/promises";
import * as NodeHttp from "node:http";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";

import { AuthOrchestrationReadScope } from "@kcode/contracts";
import { isPublicFaviconHost } from "@kcode/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as HttpEffect from "effect/http/HttpEffect";

import { authenticateMediaRequest } from "./auth/http.ts";
import { requestUrl } from "./requestUrl.ts";

// Auth failures escape the handler and are answered by the router, bypassing errorResponse.
const MEDIA_PROXY_ERROR_HEADERS = {
  "cache-control": "private, no-store",
  "x-content-type-options": "nosniff",
} as const;
const appendMediaProxyErrorHeaders = HttpEffect.appendPreResponseHandler((_request, response) =>
  Effect.succeed(
    response.status >= 400
      ? HttpServerResponse.setHeaders(response, MEDIA_PROXY_ERROR_HEADERS)
      : response,
  ),
);

export const MEDIA_PROXY_ROUTE = "/api/media/proxy";
export const MEDIA_PROXY_MAX_URL_LENGTH = 4096;
export const MEDIA_PROXY_MAX_BODY_BYTES = 25 * 1024 * 1024;

const HEADER_TIMEOUT_MS = 12_000;
const TOTAL_TIMEOUT_MS = 30_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const MEDIA_TYPE_PATTERN = /^(?:image|video|audio)\/[\w!#$&^.+-]+$/i;
const ALLOWED_APPLICATION_TYPES = new Set(["application/pdf", "application/octet-stream"]);
const SVG_CSP = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

// Upstream sees only these headers; callers cannot forward cookies, auth or origin metadata.
const UPSTREAM_REQUEST_HEADERS: Readonly<Record<string, string>> = {
  accept: "image/*,video/*,audio/*,application/pdf,application/octet-stream;q=0.9,*/*;q=0.1",
  "user-agent": "KCode-MediaProxy",
};

const HTML_SNIFF =
  /^(?:\s|<\?xml[^>]*\?>|<!--[\s\S]*?-->)*(?:<!doctype\s+html|<html[\s>]|<head[\s>]|<body[\s>]|<script[\s>])/i;

export interface ResolvedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

export interface MediaProxyUpstreamResponse {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly abort: () => void;
}

export interface MediaProxyDeps {
  readonly resolve: (hostname: string) => Promise<ReadonlyArray<ResolvedAddress>>;
  readonly request: (input: {
    readonly url: URL;
    readonly addresses: ReadonlyArray<ResolvedAddress>;
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  }) => Promise<MediaProxyUpstreamResponse>;
}

export type MediaProxyFailureCode =
  | "invalid_url"
  | "blocked_target"
  | "upstream_failure"
  | "too_large"
  | "disallowed_type";

export interface MediaProxyFailure {
  readonly _tag: "failure";
  readonly code: MediaProxyFailureCode;
  readonly status: number;
  readonly message: string;
}

export interface MediaProxySuccess {
  readonly _tag: "success";
  readonly status: 200;
  readonly contentType: string;
  readonly body: Uint8Array;
}

export type MediaProxyOutcome = MediaProxySuccess | MediaProxyFailure;

type BodyReadResult =
  | { readonly _tag: "ok"; readonly body: Uint8Array }
  | { readonly _tag: "too_large" }
  | { readonly _tag: "failed" };

const failure = (
  code: MediaProxyFailureCode,
  status: number,
  message: string,
): MediaProxyFailure => ({ _tag: "failure", code, status, message });

const invalidUrl = (message: string) => failure("invalid_url", 400, message);
const blockedTarget = (message: string) => failure("blocked_target", 403, message);

const bareHostname = (hostname: string) => hostname.replace(/^\[|\]$/g, "");

const validateTargetUrl = (url: URL): MediaProxyFailure | null => {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return invalidUrl("Only http and https URLs are supported.");
  }
  if (url.username !== "" || url.password !== "") {
    return invalidUrl("URLs with credentials are not supported.");
  }
  const hostname = bareHostname(url.hostname);
  if (hostname.length === 0) return invalidUrl("Missing media host.");
  if (!isPublicFaviconHost(hostname)) {
    return blockedTarget("The media host is not a public address.");
  }
  return null;
};

/** Parses the requested URL and applies the static host/scheme checks before any DNS lookup. */
export const parseMediaProxyTarget = (
  rawUrl: string,
): { readonly url: URL } | { readonly failure: MediaProxyFailure } => {
  if (rawUrl.length === 0 || rawUrl.length > MEDIA_PROXY_MAX_URL_LENGTH) {
    return { failure: invalidUrl("The media URL is missing or too long.") };
  }
  if (/[\u0000-\u001f\u007f]/.test(rawUrl) || /^https?:\/\/[^/?#]*@/i.test(rawUrl)) {
    return { failure: invalidUrl("The media URL is invalid.") };
  }
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { failure: invalidUrl("The media URL is invalid.") };
  }
  const invalid = validateTargetUrl(url);
  return invalid ? { failure: invalid } : { url };
};

const normalizeHeaders = (
  headers: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string>> => {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) normalized[name.toLowerCase()] = value;
  }
  return normalized;
};

const mediaType = (header: string | undefined): string | null => {
  const type = header?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return MEDIA_TYPE_PATTERN.test(type) || ALLOWED_APPLICATION_TYPES.has(type) ? type : null;
};

const looksLikeHtml = (body: Uint8Array): boolean => {
  const sample = new TextDecoder().decode(body.subarray(0, 1024)).replace(/^\uFEFF/, "");
  return HTML_SNIFF.test(sample);
};

const defaultResolve: MediaProxyDeps["resolve"] = async (hostname) => {
  const literal = NodeNet.isIP(hostname);
  if (literal === 4 || literal === 6) {
    return [{ address: hostname, family: literal }];
  }
  const results = await NodeDnsPromises.lookup(hostname, { all: true, verbatim: true });
  return results.map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));
};

const defaultRequest: MediaProxyDeps["request"] = ({ url, addresses, headers, signal }) =>
  new Promise<MediaProxyUpstreamResponse>((resolve, reject) => {
    if (addresses.length === 0) {
      reject(new Error("The media host has no usable address."));
      return;
    }
    let settled = false;
    let response: NodeHttp.IncomingMessage | undefined;
    let upstream: NodeHttp.ClientRequest | undefined;
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    let totalTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = () => {
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      if (totalTimer !== undefined) clearTimeout(totalTimer);
      headerTimer = undefined;
      totalTimer = undefined;
    };
    const timeoutError = () => new Error("The media host did not respond in time.");
    const abort = () => {
      clearTimers();
      signal.removeEventListener("abort", onAbort);
      upstream?.destroy();
      response?.destroy();
    };
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      abort();
      reject(error);
    };
    const onAbort = () => {
      fail(new Error("The media request was aborted."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    const lookup: NodeNet.LookupFunction = (_hostname, options, callback) => {
      if (options.all) {
        callback(
          null,
          addresses.map(({ address, family }) => ({ address, family })),
        );
        return;
      }
      const primary = addresses[0]!;
      callback(null, primary.address, primary.family);
    };

    const onResponse = (incoming: NodeHttp.IncomingMessage) => {
      if (settled) {
        incoming.destroy();
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onAbort);
      if (headerTimer !== undefined) clearTimeout(headerTimer);
      headerTimer = undefined;
      response = incoming;
      incoming.on("error", () => {});
      incoming.once("end", clearTimers);
      incoming.once("close", clearTimers);
      const responseHeaders: Record<string, string | undefined> = {};
      for (const name of ["content-type", "content-length", "location"] as const) {
        const value = incoming.headers[name];
        responseHeaders[name] = Array.isArray(value) ? value[0] : value;
      }
      resolve({
        status: incoming.statusCode ?? 502,
        headers: responseHeaders,
        chunks: incoming as AsyncIterable<Uint8Array>,
        abort,
      });
    };

    upstream = (url.protocol === "https:" ? NodeHttps.request : NodeHttp.request)(
      url,
      { method: "GET", headers, agent: false, lookup },
      onResponse,
    );
    upstream.on("error", (error) => {
      fail(new Error(error.message, { cause: error }));
    });
    headerTimer = setTimeout(() => {
      fail(timeoutError());
    }, HEADER_TIMEOUT_MS);
    totalTimer = setTimeout(() => {
      clearTimers();
      if (!settled) {
        fail(timeoutError());
        return;
      }
      response?.destroy(timeoutError());
    }, TOTAL_TIMEOUT_MS);
    upstream.end();
  });

const readBoundedBody = async (
  response: MediaProxyUpstreamResponse,
  headers: Readonly<Record<string, string>>,
  maxBytes: number,
): Promise<BodyReadResult> => {
  const declaredLength = Number(headers["content-length"]);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { _tag: "too_large" };
  }
  try {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of response.chunks) {
      total += chunk.byteLength;
      if (total > maxBytes) return { _tag: "too_large" };
      chunks.push(chunk);
    }
    if (chunks.length === 0) return { _tag: "ok", body: new Uint8Array(0) };
    if (chunks.length === 1) return { _tag: "ok", body: chunks[0]! };
    const body = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { _tag: "ok", body };
  } catch {
    return { _tag: "failed" };
  }
};

const resolveHostname = (
  resolve: MediaProxyDeps["resolve"],
  hostname: string,
): Promise<ReadonlyArray<ResolvedAddress> | null> =>
  resolve(hostname).then(
    (addresses) => addresses,
    () => null,
  );

const resolveRedirectUrl = (location: string, base: URL): URL | null => {
  try {
    return new URL(location, base);
  } catch {
    return null;
  }
};

const validateResolvedAddresses = (
  addresses: ReadonlyArray<ResolvedAddress>,
): ReadonlyArray<ResolvedAddress> | MediaProxyFailure => {
  if (addresses.length === 0) {
    return failure("upstream_failure", 502, "The media host could not be resolved.");
  }
  const validated: ResolvedAddress[] = [];
  for (const entry of addresses) {
    const address = bareHostname(entry.address);
    const family = NodeNet.isIP(address);
    // Check every answer, not just the first: a mixed answer must not smuggle in a local address.
    if ((family !== 4 && family !== 6) || address.includes("%") || !isPublicFaviconHost(address)) {
      return blockedTarget("The media host resolved to a non-public address.");
    }
    validated.push({ address, family });
  }
  return validated;
};

export const isMediaProxySuccess = (outcome: MediaProxyOutcome): outcome is MediaProxySuccess =>
  outcome._tag === "success";

export const fetchMediaProxy = Effect.fn("MediaProxy.fetch")(function* (
  rawUrl: string,
  deps?: Partial<MediaProxyDeps>,
) {
  const parsed = parseMediaProxyTarget(rawUrl);
  if ("failure" in parsed) return parsed.failure;
  const resolve = deps?.resolve ?? defaultResolve;
  const request = deps?.request ?? defaultRequest;
  let currentUrl = parsed.url;
  let redirects = 0;

  while (true) {
    const resolved = yield* Effect.promise(() =>
      resolveHostname(resolve, bareHostname(currentUrl.hostname)),
    );
    if (resolved === null) {
      return failure("upstream_failure", 502, "The media host could not be resolved.");
    }
    const addresses = validateResolvedAddresses(resolved);
    if ("_tag" in addresses) return addresses;

    // Interrupting this fiber aborts the signal, which cancels the in-flight hop's request.
    const response = yield* Effect.tryPromise({
      try: (signal) =>
        request({
          url: currentUrl,
          addresses,
          headers: UPSTREAM_REQUEST_HEADERS,
          signal,
        }),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
    if (response === null) {
      return failure("upstream_failure", 502, "The media host could not be reached.");
    }

    const hop = yield* Effect.gen(function* () {
      const headers = normalizeHeaders(response.headers);
      if (REDIRECT_STATUSES.has(response.status)) {
        const location = headers.location;
        if (location === undefined || location.trim().length === 0) {
          return failure("upstream_failure", 502, "The media host returned an invalid redirect.");
        }
        if (redirects >= MAX_REDIRECTS) {
          return failure("upstream_failure", 502, "The media host redirected too many times.");
        }
        const nextUrl = resolveRedirectUrl(location, currentUrl);
        if (nextUrl === null) {
          return invalidUrl("The media host returned an invalid redirect.");
        }
        const invalid = validateTargetUrl(nextUrl);
        if (invalid !== null) return invalid;
        return { _tag: "redirect" as const, url: nextUrl };
      }
      if (response.status < 200 || response.status >= 300) {
        return response.status === 404
          ? failure("upstream_failure", 404, "The media host did not find the file.")
          : failure("upstream_failure", 502, "The media host returned an error.");
      }
      const contentType = mediaType(headers["content-type"]);
      if (contentType === null) {
        return failure(
          "disallowed_type",
          415,
          "The media host did not return a supported media type.",
        );
      }
      const bodyResult = yield* Effect.promise(() =>
        readBoundedBody(response, headers, MEDIA_PROXY_MAX_BODY_BYTES),
      );
      if (bodyResult._tag === "too_large") {
        return failure("too_large", 413, "The media file is too large.");
      }
      if (bodyResult._tag === "failed") {
        return failure("upstream_failure", 502, "The media host response was interrupted.");
      }
      if (looksLikeHtml(bodyResult.body)) {
        return failure("disallowed_type", 415, "The media host returned an HTML page.");
      }
      return {
        _tag: "success" as const,
        status: 200 as const,
        contentType,
        body: bodyResult.body,
      } satisfies MediaProxySuccess;
    }).pipe(Effect.ensuring(Effect.sync(() => response.abort())));

    if ("_tag" in hop && hop._tag === "redirect") {
      currentUrl = hop.url;
      redirects++;
      continue;
    }
    return hop;
  }
});

const errorResponse = (outcome: MediaProxyFailure) =>
  HttpServerResponse.text(outcome.message, {
    status: outcome.status,
    headers: { "cache-control": "private, no-store", "x-content-type-options": "nosniff" },
  });

const successResponse = (outcome: MediaProxySuccess) => {
  const headers: Record<string, string> = {
    "content-type": outcome.contentType,
    "content-length": String(outcome.body.byteLength),
    "cache-control": "private, max-age=3600",
    "x-content-type-options": "nosniff",
    "content-disposition": "inline",
  };
  if (outcome.contentType === "image/svg+xml") {
    headers["content-security-policy"] = SVG_CSP;
  }
  return HttpServerResponse.uint8Array(outcome.body, {
    status: outcome.status,
    headers,
    contentType: outcome.contentType,
  });
};

export const toHttpResponse = (outcome: MediaProxyOutcome) =>
  isMediaProxySuccess(outcome) ? successResponse(outcome) : errorResponse(outcome);

export const makeRoute = (deps?: Partial<MediaProxyDeps>) =>
  HttpRouter.add(
    "GET",
    MEDIA_PROXY_ROUTE,
    Effect.gen(function* () {
      yield* appendMediaProxyErrorHeaders;
      const request = yield* HttpServerRequest.HttpServerRequest;
      yield* authenticateMediaRequest(AuthOrchestrationReadScope);
      const url = Option.getOrNull(requestUrl(request));
      if (url === null) {
        return toHttpResponse(invalidUrl("The request URL is invalid."));
      }
      const rawUrl = url.searchParams.get("url");
      if (rawUrl === null) {
        return toHttpResponse(invalidUrl("The media URL is missing."));
      }
      return toHttpResponse(yield* fetchMediaProxy(rawUrl, deps));
    }),
  );

export const routeLayer = makeRoute();
