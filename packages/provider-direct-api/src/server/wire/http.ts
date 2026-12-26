import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Redacted from "effect/Redacted";
import * as Duration from "effect/Duration";
import * as Sse from "effect/encoding/Sse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import type * as HttpClientError from "effect/http/HttpClientError";
import type * as Scope from "effect/Scope";
import { imageUnavailableText } from "../history.ts";
import { DirectApiError } from "../types.ts";
import type {
  DirectApiConnection,
  ImageData,
  ImageRef,
  Redact,
  WireEvent,
  WireRetry,
} from "../types.ts";
import { errorFromResponse, isErrorBody } from "./errors.ts";

export type SseEventData = Record<string, unknown> | "[DONE]";

export interface ResolvedImageRefs {
  readonly images: ReadonlyArray<ImageData>;
  readonly missingText: string;
}

export const resolveImageRefs = (
  refs: ReadonlyArray<ImageRef> | undefined,
  images: ReadonlyMap<string, ImageData> | undefined,
): ResolvedImageRefs => {
  if (refs === undefined || refs.length === 0) return { images: [], missingText: "" };
  const resolved: Array<ImageData> = [];
  const missing: Array<string> = [];
  for (const ref of refs) {
    const image = images?.get(ref.key);
    if (image === undefined) missing.push(imageUnavailableText(ref));
    else resolved.push(image);
  }
  return { images: resolved, missingText: missing.join("\n") };
};

export const joinTextParts = (text: string, extra: string): string =>
  extra.length === 0 ? text : text.length === 0 ? extra : `${text}\n${extra}`;

export const joinBlankLine = (left: string, right: string): string =>
  left.length === 0 ? right : right.length === 0 ? left : `${left}\n\n${right}`;

export const imageDataUri = (image: ImageData): string =>
  `data:${image.mimeType};base64,${image.base64}`;

export interface StreamDecoder {
  (event: SseEventData): ReadonlyArray<WireEvent>;
  readonly end: () => ReadonlyArray<WireEvent>;
}

export type EndpointKind = "generate" | "models";

const MAX_RETRIES = 5;
const RESPONSE_TIMEOUT = Duration.minutes(5);
const STREAM_IDLE_TIMEOUT = Duration.minutes(5);
export const LIST_MODELS_TIMEOUT = Duration.seconds(15);

const MAX_RETRY_DELAY_MS = 30_000;
const MAX_RETRY_AFTER_MS = 60_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const baseUrlError = (connection: DirectApiConnection, redact: Redact): DirectApiError =>
  new DirectApiError({
    kind: "invalid_request",
    detail: `${redact(connection.label)} has an invalid base URL. Set the Base URL in Settings → Providers.`,
    status: null,
    retryable: false,
    retryAfterMs: null,
  });

/**
 * Resolves the generate or models endpoint, accepting a base URL that already
 * includes the protocol path the user pasted.
 */
export const endpointUrl = (
  connection: DirectApiConnection,
  kind: EndpointKind,
  redact: Redact = (text) => text,
): Effect.Effect<string, DirectApiError> =>
  Effect.suspend(() => {
    let url: URL;
    try {
      url = new URL(connection.baseUrl.trim());
    } catch {
      return Effect.fail(baseUrlError(connection, redact));
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return Effect.fail(baseUrlError(connection, redact));
    }
    url.search = "";
    url.hash = "";
    let pathname = url.pathname.replace(/\/+$/u, "");
    if (connection.protocol === "anthropic") {
      if (pathname.endsWith("/v1/messages")) {
        pathname = pathname.slice(0, -"/v1/messages".length);
      } else if (pathname.endsWith("/v1")) {
        pathname = pathname.slice(0, -"/v1".length);
      }
      url.pathname = `${pathname}${kind === "generate" ? "/v1/messages" : "/v1/models"}`;
    } else if (connection.protocol === "openai-responses") {
      if (pathname.endsWith("/responses")) {
        pathname = pathname.slice(0, -"/responses".length);
      } else if (pathname.endsWith("/chat/completions")) {
        pathname = pathname.slice(0, -"/chat/completions".length);
      }
      url.pathname = `${pathname}${kind === "generate" ? "/responses" : "/models"}`;
    } else {
      if (pathname.endsWith("/chat/completions")) {
        pathname = pathname.slice(0, -"/chat/completions".length);
      }
      url.pathname = `${pathname}${kind === "generate" ? "/chat/completions" : "/models"}`;
    }
    return Effect.succeed(url.toString());
  });

export const requestHeaders = (
  connection: DirectApiConnection,
  accept: string,
): Record<string, string> => {
  const headers: Record<string, string> = { accept };
  const apiKey = Redacted.value(connection.apiKey);
  if (connection.protocol === "anthropic") {
    headers["anthropic-version"] = "2023-06-01";
    if (apiKey.length > 0) {
      if (connection.authHeader === "bearer") {
        headers.authorization = `Bearer ${apiKey}`;
      } else {
        headers["x-api-key"] = apiKey;
      }
    }
  } else if (apiKey.length > 0) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  return headers;
};

export const timeoutError = (connection: DirectApiConnection, redact: Redact): DirectApiError =>
  new DirectApiError({
    kind: "timeout",
    detail: `${redact(connection.label)} took too long to respond.`,
    status: null,
    retryable: true,
    retryAfterMs: null,
  });

export const protocolError = (
  connection: DirectApiConnection,
  redact: Redact,
  detail: string,
  status: number | null,
  retryable = false,
): DirectApiError =>
  new DirectApiError({
    kind: "protocol",
    detail: redact(detail),
    status,
    retryable,
    retryAfterMs: null,
  });

const mapHttpClientError = (
  connection: DirectApiConnection,
  redact: Redact,
  error: HttpClientError.HttpClientError,
): DirectApiError => {
  const label = redact(connection.label);
  const reason = error.reason;
  if (reason._tag === "InvalidUrlError") {
    return new DirectApiError({
      kind: "invalid_request",
      detail: `${label} has an invalid base URL. Set the Base URL in Settings → Providers.`,
      status: null,
      retryable: false,
      retryAfterMs: null,
    });
  }
  return new DirectApiError({
    kind: "network",
    detail: `Couldn't reach ${label}. Check the base URL and your connection.`,
    status: null,
    retryable: true,
    retryAfterMs: null,
  });
};

export const executeForResponse = (
  client: HttpClient.HttpClient,
  request: HttpClientRequest.HttpClientRequest,
  connection: DirectApiConnection,
  redact: Redact,
): Effect.Effect<HttpClientResponse.HttpClientResponse, DirectApiError, Scope.Scope> =>
  HttpClient.withScope(client)
    .execute(request)
    .pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError((error) => mapHttpClientError(connection, redact, error)),
      Effect.timeoutOrElse({
        duration: RESPONSE_TIMEOUT,
        orElse: () => Effect.fail(timeoutError(connection, redact)),
      }),
    );

export const readBodyText = (
  response: HttpClientResponse.HttpClientResponse,
  connection: DirectApiConnection,
  redact: Redact,
): Effect.Effect<string, DirectApiError> =>
  response.text.pipe(
    Effect.mapError((error) => mapHttpClientError(connection, redact, error)),
    Effect.timeoutOrElse({
      duration: STREAM_IDLE_TIMEOUT,
      orElse: () => Effect.fail(timeoutError(connection, redact)),
    }),
  );

export const parseBodyText = (text: string): unknown => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return text;
  }
};

const truncatedError = (): DirectApiError =>
  new DirectApiError({
    kind: "network",
    detail: "The connection closed before the reply finished.",
    status: null,
    retryable: true,
    retryAfterMs: null,
  });

export interface StreamAttemptInput {
  readonly client: HttpClient.HttpClient;
  readonly request: HttpClientRequest.HttpClientRequest;
  readonly connection: DirectApiConnection;
  readonly redact: Redact;
  readonly decoder: StreamDecoder;
}

const sseStream = (
  response: HttpClientResponse.HttpClientResponse,
  input: StreamAttemptInput,
): Stream.Stream<WireEvent, DirectApiError> => {
  const { connection, redact, decoder } = input;
  const label = redact(connection.label);
  const pending: Array<string> = [];
  const parser = Sse.makeParser((event) => {
    if (event._tag === "Event") pending.push(event.data);
  });
  let sawDone = false;

  const parseChunk = (chunk: string): Effect.Effect<ReadonlyArray<WireEvent>, DirectApiError> =>
    Effect.suspend(() => {
      pending.length = 0;
      const parseError = parser.feed(chunk);
      const dataEvents = pending.slice();
      pending.length = 0;
      const out: Array<WireEvent> = [];
      for (const data of dataEvents) {
        let eventData: SseEventData;
        if (data.trim() === "[DONE]") {
          eventData = "[DONE]";
        } else {
          const decoded = decodeJson(data);
          if (Option.isNone(decoded) || !isRecord(decoded.value)) {
            return Effect.fail(
              protocolError(
                connection,
                redact,
                `${label} sent an event stream KCode could not read.`,
                response.status,
                true,
              ),
            );
          }
          const parsed = decoded.value;
          if (isErrorBody(parsed)) {
            return Effect.fail(
              errorFromResponse({
                status: response.status,
                body: parsed,
                retryAfter: response.headers["retry-after"],
                label: connection.label,
                redact,
              }),
            );
          }
          eventData = parsed;
        }
        const events = decoder(eventData);
        for (const wireEvent of events) {
          out.push(wireEvent);
          if (wireEvent.type === "done") {
            sawDone = true;
            return Effect.succeed(out);
          }
        }
      }
      if (parseError !== undefined) {
        return Effect.fail(
          protocolError(
            connection,
            redact,
            `${label} sent an event stream KCode could not read.`,
            response.status,
            true,
          ),
        );
      }
      return Effect.succeed(out);
    });

  const body = response.stream.pipe(
    Stream.mapError((error) => mapHttpClientError(connection, redact, error)),
    Stream.timeoutOrElse({
      duration: STREAM_IDLE_TIMEOUT,
      orElse: () => Stream.fail(timeoutError(connection, redact)),
    }),
    Stream.decodeText,
    Stream.mapEffect(parseChunk),
    Stream.flattenIterable,
  );

  const tail = Effect.suspend((): Effect.Effect<Stream.Stream<WireEvent, DirectApiError>> => {
    if (sawDone) return Effect.succeed(Stream.empty);
    const events = decoder.end();
    if (!events.some((event) => event.type === "done")) {
      return Effect.succeed(Stream.fail(truncatedError()));
    }
    for (const event of events) {
      if (event.type === "done") sawDone = true;
    }
    return Effect.succeed(Stream.fromIterable(events));
  });

  return body.pipe(Stream.concat(Stream.unwrap(tail)));
};

export const streamAttempt = (
  input: StreamAttemptInput,
): Stream.Stream<WireEvent, DirectApiError> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const { connection, redact } = input;
      const label = redact(connection.label);
      const response = yield* executeForResponse(input.client, input.request, connection, redact);
      if (response.status < 200 || response.status >= 300) {
        const text = yield* readBodyText(response, connection, redact).pipe(
          Effect.orElseSucceed(() => ""),
        );
        return yield* errorFromResponse({
          status: response.status,
          body: parseBodyText(text),
          retryAfter: response.headers["retry-after"],
          label: connection.label,
          redact,
        });
      }
      const contentType = (response.headers["content-type"] ?? "").toLowerCase();
      if (contentType.includes("json")) {
        const text = yield* readBodyText(response, connection, redact);
        const decoded = decodeJson(text);
        if (Option.isSome(decoded) && isErrorBody(decoded.value)) {
          return yield* errorFromResponse({
            status: response.status,
            body: decoded.value,
            retryAfter: response.headers["retry-after"],
            label: connection.label,
            redact,
          });
        }
        return yield* protocolError(
          connection,
          redact,
          `${label} returned JSON instead of an event stream.`,
          response.status,
        );
      }
      return sseStream(response, input);
    }),
  );

const retryDelayMs = Effect.fn("DirectApiClient.retryDelay")(function* (
  attempt: number,
  retryAfterMs: number | null,
) {
  const base = Math.min(MAX_RETRY_DELAY_MS, 1_000 * 2 ** (attempt - 1));
  const jitter = yield* Random.next;
  const jittered = base * (1 + 0.25 * jitter);
  const delay = retryAfterMs !== null && retryAfterMs > jittered ? retryAfterMs : jittered;
  return Math.min(MAX_RETRY_AFTER_MS, Math.round(delay));
});

export interface StreamRetryInput {
  readonly makeAttempt: () => Stream.Stream<WireEvent, DirectApiError>;
  readonly onRetry?: ((retry: WireRetry) => Effect.Effect<void>) | undefined;
}

export const streamWithRetries = (
  input: StreamRetryInput,
): Stream.Stream<WireEvent, DirectApiError> =>
  Stream.suspend(() => {
    let emittedSinceStart = false;
    const loop = (retriesSoFar: number): Stream.Stream<WireEvent, DirectApiError> =>
      Stream.suspend(() =>
        input.makeAttempt().pipe(
          Stream.takeUntil((event) => event.type === "done"),
          Stream.map((event) => {
            if (event.type !== "restart") emittedSinceStart = true;
            return event;
          }),
          Stream.catchIf(
            (error) => error.retryable && retriesSoFar < MAX_RETRIES,
            (error) =>
              Stream.unwrap(
                Effect.gen(function* () {
                  const attempt = retriesSoFar + 1;
                  const delayMs = yield* retryDelayMs(attempt, error.retryAfterMs);
                  if (input.onRetry !== undefined) {
                    yield* input.onRetry({
                      attempt,
                      maxAttempts: MAX_RETRIES,
                      delayMs,
                      error,
                    });
                  }
                  yield* Effect.sleep(Duration.millis(delayMs));
                  const restart = emittedSinceStart;
                  emittedSinceStart = false;
                  return restart
                    ? Stream.concat(Stream.make({ type: "restart" } as const), loop(attempt))
                    : loop(attempt);
                }),
              ),
          ),
        ),
      );
    return loop(0);
  });
