import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Stream from "effect/Stream";
import { buildAnthropicRequest, createAnthropicDecoder } from "./anthropic.ts";
import { errorFromResponse, isErrorBody } from "./errors.ts";
import {
  endpointUrl,
  executeForResponse,
  LIST_MODELS_TIMEOUT,
  parseBodyText,
  protocolError,
  readBodyText,
  requestHeaders,
  streamAttempt,
  streamWithRetries,
  timeoutError,
} from "./http.ts";
import { buildOpenAIRequest, createOpenAIDecoder } from "./openai.ts";
import type {
  DirectApiClient,
  DirectApiConnection,
  ModelRequest,
  Redact,
  WireRetry,
} from "../types.ts";

export interface DirectApiClientOptions {
  readonly redact: Redact;
}

interface ListedModel {
  readonly id: string;
  readonly contextWindow?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const finitePositive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

const modelEntry = (
  entry: unknown,
  contextKeys: ReadonlyArray<string>,
): ListedModel | undefined => {
  if (!isRecord(entry) || typeof entry.id !== "string") return undefined;
  if (entry.supports_chat === false || entry.supports_tools === false) return undefined;
  const id = entry.id.trim();
  if (id.length === 0) return undefined;
  let contextWindow: number | undefined;
  for (const key of contextKeys) {
    contextWindow = finitePositive(entry[key]);
    if (contextWindow !== undefined) break;
  }
  return contextWindow === undefined ? { id } : { id, contextWindow };
};

const modelListEntries = (body: unknown): ReadonlyArray<unknown> => {
  if (!isRecord(body) || !Array.isArray(body.data)) return [];
  return body.data;
};

const parseOpenAIModels = (body: unknown): ReadonlyArray<ListedModel> =>
  modelListEntries(body).flatMap((entry) => {
    const model = modelEntry(entry, ["context_length", "context_window"]);
    return model === undefined ? [] : [model];
  });

const parseAnthropicModels = (body: unknown): ReadonlyArray<ListedModel> =>
  modelListEntries(body).flatMap((entry) => {
    const model = modelEntry(entry, ["context_window", "context_length", "max_input_tokens"]);
    return model === undefined ? [] : [model];
  });

export const makeDirectApiClient = Effect.fn("DirectApiClient.make")(function* (
  connection: DirectApiConnection,
  options: DirectApiClientOptions,
): Effect.fn.Return<DirectApiClient, never, HttpClient.HttpClient> {
  const httpClient = yield* HttpClient.HttpClient;
  const { redact } = options;

  const stream: DirectApiClient["stream"] = (
    request: ModelRequest,
    onRetry?: (retry: WireRetry) => Effect.Effect<void>,
  ) =>
    streamWithRetries({
      makeAttempt: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const url = yield* endpointUrl(connection, "generate", redact);
            const body =
              connection.protocol === "anthropic"
                ? buildAnthropicRequest(request)
                : buildOpenAIRequest(request);
            const httpRequest = HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeaders(requestHeaders(connection, "text/event-stream")),
              HttpClientRequest.bodyJsonUnsafe(body),
            );
            const decoder =
              connection.protocol === "anthropic"
                ? createAnthropicDecoder()
                : createOpenAIDecoder();
            return streamAttempt({
              client: httpClient,
              request: httpRequest,
              connection,
              redact,
              decoder,
            });
          }),
        ),
      onRetry,
    });

  const listModels: DirectApiClient["listModels"] = Effect.gen(function* () {
    const label = redact(connection.label);
    const url = yield* endpointUrl(connection, "models", redact);
    const httpRequest = HttpClientRequest.get(url).pipe(
      HttpClientRequest.setHeaders(requestHeaders(connection, "application/json")),
    );
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const response = yield* executeForResponse(httpClient, httpRequest, connection, redact);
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
        const text = yield* readBodyText(response, connection, redact);
        const decoded = decodeJson(text);
        if (Option.isNone(decoded)) {
          return yield* protocolError(
            connection,
            redact,
            `${label} returned a reply KCode couldn't read.`,
            response.status,
          );
        }
        if (isErrorBody(decoded.value)) {
          return yield* errorFromResponse({
            status: response.status,
            body: decoded.value,
            retryAfter: response.headers["retry-after"],
            label: connection.label,
            redact,
          });
        }
        const listed =
          connection.protocol === "anthropic"
            ? parseAnthropicModels(decoded.value)
            : parseOpenAIModels(decoded.value);
        return listed.filter((model) => redact(model.id) === model.id);
      }),
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: LIST_MODELS_TIMEOUT,
      orElse: () => Effect.fail(timeoutError(connection, redact)),
    }),
    Effect.withSpan("DirectApiClient.listModels"),
  );

  return { stream, listModels };
});
