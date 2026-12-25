import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Stream from "effect/Stream";
import {
  ANTHROPIC_DEFAULT_MAX_TOKENS,
  anthropicEffortBudget,
  buildAnthropicRequest,
  createAnthropicDecoder,
} from "./anthropic.ts";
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
import { buildResponsesRequest, createResponsesDecoder } from "./responses.ts";
import { DirectApiError } from "../types.ts";
import type {
  DirectApiClient,
  DirectApiConnection,
  DirectApiProtocol,
  ModelRequest,
  Redact,
  TranscriptEntry,
  WireEvent,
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

type LadderStage = "full" | "budget" | "plain" | "no-images";

interface LadderRung {
  readonly stage: LadderStage;
  readonly request: ModelRequest;
  readonly includeReasoning: boolean;
  readonly thinkingBudgetTokens: number | undefined;
  readonly learnable: boolean;
}

const effortPresent = (request: ModelRequest): boolean =>
  request.effort !== undefined && request.effort.length > 0;

const withoutEffort = (request: ModelRequest): ModelRequest => {
  const { effort: _effort, ...rest } = request;
  return rest;
};

const withoutImages = (request: ModelRequest): ModelRequest => {
  const { images: _images, ...rest } = request;
  return rest;
};

const withoutReasoningLimit = (request: ModelRequest): ModelRequest => {
  const { reasoningLimit: _reasoningLimit, ...rest } = request;
  return rest;
};

const stripReasoning = (request: ModelRequest): ModelRequest => {
  const entries = request.entries.map((entry, index): TranscriptEntry => {
    if (
      index < request.currentTurnStart ||
      entry.role !== "assistant" ||
      entry.reasoning === undefined
    ) {
      return entry;
    }
    const { reasoning: _reasoning, ...rest } = entry;
    return rest;
  });
  return { ...request, entries };
};

const stripOptionalFields = (request: ModelRequest): ModelRequest =>
  stripReasoning(withoutReasoningLimit(withoutEffort(request)));

const hasReplayedReasoning = (request: ModelRequest, protocol: DirectApiProtocol): boolean => {
  for (let index = request.currentTurnStart; index < request.entries.length; index += 1) {
    const entry = request.entries[index];
    if (entry === undefined || entry.role !== "assistant" || entry.reasoning === undefined)
      continue;
    for (const block of entry.reasoning) {
      if (protocol === "anthropic" && (block.type === "thinking" || block.type === "redacted")) {
        return true;
      }
      if (protocol === "openai" && block.type === "thinking" && block.text.length > 0) return true;
      if (protocol === "openai-responses" && block.type === "encrypted") return true;
    }
  }
  return false;
};

const hasOptionalFields = (request: ModelRequest, protocol: DirectApiProtocol): boolean =>
  effortPresent(request) ||
  hasReplayedReasoning(request, protocol) ||
  protocol === "openai-responses";

const hasImagesToSend = (request: ModelRequest): boolean => {
  if (request.images === undefined || request.images.size === 0) return false;
  for (const entry of request.entries) {
    if (entry.role !== "user" && entry.role !== "tool") continue;
    for (const ref of entry.images ?? []) {
      if (request.images.has(ref.key)) return true;
    }
  }
  return false;
};

const startStage = (
  remembered: LadderStage | undefined,
  request: ModelRequest,
  protocol: DirectApiProtocol,
): LadderStage => {
  if (remembered === undefined || remembered === "full") return "full";
  if (remembered === "no-images") return "no-images";
  if (remembered === "plain") return "plain";
  if (protocol === "anthropic" && effortPresent(request)) {
    if (request.effort === "none") return "full";
    return anthropicEffortBudget(request) === undefined ? "plain" : "budget";
  }
  return "full";
};

const buildNormalRungs = (
  request: ModelRequest,
  protocol: DirectApiProtocol,
  remembered: LadderStage | undefined,
): ReadonlyArray<LadderRung> => {
  const start = startStage(remembered, request, protocol);
  const rungs: Array<LadderRung> = [];
  const preserveBudgetLearning = remembered === "budget" && start === "full";
  const learnable = !preserveBudgetLearning;
  const pushFull = () =>
    rungs.push({
      stage: "full",
      request,
      includeReasoning: true,
      thinkingBudgetTokens: undefined,
      learnable,
    });
  const pushBudget = () => {
    if (protocol !== "anthropic") return;
    const budget = anthropicEffortBudget(request);
    if (budget === undefined) return;
    rungs.push({
      stage: "budget",
      request,
      includeReasoning: true,
      thinkingBudgetTokens: budget,
      learnable,
    });
  };
  const pushPlain = () =>
    rungs.push({
      stage: "plain",
      request: stripOptionalFields(request),
      includeReasoning: false,
      thinkingBudgetTokens: undefined,
      learnable,
    });
  const pushNoImages = () =>
    rungs.push({
      stage: "no-images",
      request: withoutImages(stripOptionalFields(request)),
      includeReasoning: false,
      thinkingBudgetTokens: undefined,
      learnable,
    });
  const optional = hasOptionalFields(request, protocol);
  const images = hasImagesToSend(request);
  if (start === "full") {
    pushFull();
    pushBudget();
    if (optional) pushPlain();
    if (images) pushNoImages();
  } else if (start === "budget") {
    pushBudget();
    if (optional) pushPlain();
    if (images) pushNoImages();
  } else if (start === "plain") {
    pushPlain();
    if (images) pushNoImages();
  } else {
    pushNoImages();
  }
  return rungs;
};

const limitRung = (
  request: ModelRequest,
  stage: LadderStage,
  thinkingBudgetTokens?: number,
): LadderRung => ({
  stage,
  request,
  includeReasoning: true,
  thinkingBudgetTokens,
  learnable: false,
});

const rungIdentity = (rung: LadderRung): string =>
  rung.thinkingBudgetTokens !== undefined
    ? `budget:${rung.thinkingBudgetTokens}`
    : `${rung.stage}:${rung.includeReasoning ? "reasoning" : "plain"}:${rung.request.effort ?? ""}`;

const buildRungs = (
  request: ModelRequest,
  protocol: DirectApiProtocol,
  remembered: LadderStage | undefined,
): ReadonlyArray<LadderRung> => {
  const normalRequest = withoutReasoningLimit(request);
  const normalRungs = buildNormalRungs(normalRequest, protocol, remembered);
  let allRungs: ReadonlyArray<LadderRung> = normalRungs;
  if (
    request.reasoningLimit !== undefined &&
    request.effort !== "none" &&
    remembered !== "plain" &&
    remembered !== "no-images"
  ) {
    const extras: Array<LadderRung> = [];
    if (request.reasoningLimit === "off") {
      extras.push(limitRung({ ...request, effort: "none" }, "full"));
    }
    const lowRequest: ModelRequest = { ...request, effort: "low" };
    if (remembered !== "budget") {
      extras.push(limitRung(lowRequest, "full"));
    }
    if (protocol === "anthropic") {
      const budget = anthropicEffortBudget(lowRequest);
      if (budget !== undefined) extras.push(limitRung(lowRequest, "budget", budget));
    }
    allRungs = [...extras, ...normalRungs];
  }
  const learnableNormal = new Set(normalRungs.filter((rung) => rung.learnable).map(rungIdentity));
  const seen = new Set<string>();
  const kept: Array<LadderRung> = [];
  for (const rung of allRungs) {
    const identity = rungIdentity(rung);
    if (seen.has(identity)) continue;
    seen.add(identity);
    kept.push(
      !rung.learnable && learnableNormal.has(identity) ? { ...rung, learnable: true } : rung,
    );
  }
  return kept;
};

const buildBody = (connection: DirectApiConnection, rung: LadderRung): Record<string, unknown> => {
  switch (connection.protocol) {
    case "anthropic":
      return rung.thinkingBudgetTokens === undefined
        ? buildAnthropicRequest(rung.request)
        : buildAnthropicRequest(rung.request, { thinkingBudgetTokens: rung.thinkingBudgetTokens });
    case "openai-responses":
      return rung.includeReasoning
        ? buildResponsesRequest(rung.request)
        : buildResponsesRequest(rung.request, { includeReasoning: false });
    case "openai":
      return buildOpenAIRequest(rung.request);
  }
};

const MAX_TOKENS_DETAIL = /max_(completion_|output_)?tokens/iu;
const BUDGET_DETAIL = /budget/iu;
const CAP_NUMBER =
  /(?<![\p{L}\p{N}_/-])(?<!\d\.)(?:\d{1,3}(?:,\d{3})+|\d+)(?![\p{L}\p{N}_/-]|\.\d)/gu;

const numbersIn = (text: string): ReadonlyArray<number> => {
  const numbers: Array<number> = [];
  for (const match of text.matchAll(CAP_NUMBER)) {
    const value = Number(match[0].replaceAll(",", ""));
    if (Number.isSafeInteger(value)) numbers.push(value);
  }
  return numbers;
};

const serverDetailOf = (detail: string, label: string): string => {
  const prefix = /\(HTTP \d+\)\.[ \t]*/u.exec(detail);
  if (prefix !== null) return detail.slice(prefix.index + prefix[0].length);
  return detail.startsWith(`${label} `) ? detail.slice(label.length + 1) : detail;
};

const correctedMaxOutputTokens = (
  request: ModelRequest,
  protocol: DirectApiProtocol,
  detail: string,
): { readonly value: number | undefined } | undefined => {
  const sentCap =
    protocol === "anthropic"
      ? (request.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS)
      : request.maxOutputTokens;
  if (sentCap === undefined) return undefined;
  const candidates = numbersIn(detail).filter((value) => value >= 256 && value < sentCap);
  if (candidates.length > 0) return { value: Math.max(...candidates) };
  if (protocol === "anthropic") {
    return 8192 < sentCap ? { value: 8192 } : undefined;
  }
  return { value: undefined };
};

export const makeDirectApiClient = Effect.fn("DirectApiClient.make")(function* (
  connection: DirectApiConnection,
  options: DirectApiClientOptions,
): Effect.fn.Return<DirectApiClient, never, HttpClient.HttpClient> {
  const httpClient = yield* HttpClient.HttpClient;
  const { redact } = options;
  const label = redact(connection.label);

  const learned = new Map<string, LadderStage>();

  const streamRung = (
    rung: LadderRung,
    onRetry?: (retry: WireRetry) => Effect.Effect<void>,
  ): Stream.Stream<WireEvent, DirectApiError> =>
    streamWithRetries({
      makeAttempt: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const url = yield* endpointUrl(connection, "generate", redact);
            const body = buildBody(connection, rung);
            const httpRequest = HttpClientRequest.post(url).pipe(
              HttpClientRequest.setHeaders(requestHeaders(connection, "text/event-stream")),
              HttpClientRequest.bodyJsonUnsafe(body),
            );
            const decoder =
              connection.protocol === "anthropic"
                ? createAnthropicDecoder()
                : connection.protocol === "openai-responses"
                  ? createResponsesDecoder()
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

  const stream: DirectApiClient["stream"] = (
    request: ModelRequest,
    onRetry?: (retry: WireRetry) => Effect.Effect<void>,
  ) =>
    Stream.suspend(() => {
      const key = `${connection.protocol}\0${request.model}`;
      const remembered = learned.get(key);
      let capFallbackUsed = false;
      const runLadder = (
        rungs: ReadonlyArray<LadderRung>,
      ): Stream.Stream<WireEvent, DirectApiError> => {
        let firstInvalid: DirectApiError | undefined;
        const tryRung = (index: number): Stream.Stream<WireEvent, DirectApiError> => {
          const rung = rungs[index];
          if (rung === undefined) {
            return Stream.fail(
              firstInvalid ??
                new DirectApiError({
                  kind: "invalid_request",
                  detail: `${label} rejected the request.`,
                  status: null,
                  retryable: false,
                  retryAfterMs: null,
                }),
            );
          }
          let emitted = false;
          let servedModel: string | undefined;
          return streamRung(rung, onRetry).pipe(
            Stream.tap((event) =>
              Effect.sync(() => {
                if (event.type === "model") {
                  servedModel = event.model;
                } else if (
                  event.type === "done" &&
                  rung.learnable &&
                  servedModel !== undefined &&
                  servedModel === request.model
                ) {
                  learned.set(key, rung.stage);
                }
              }),
            ),
            Stream.map((event) => {
              emitted = true;
              return event;
            }),
            Stream.catchIf(
              (error) => error.kind === "invalid_request" && !emitted,
              (error) => {
                if (firstInvalid === undefined) firstInvalid = error;
                const detail = serverDetailOf(error.detail, label);
                if (
                  !capFallbackUsed &&
                  MAX_TOKENS_DETAIL.test(detail) &&
                  !BUDGET_DETAIL.test(detail)
                ) {
                  const corrected = correctedMaxOutputTokens(request, connection.protocol, detail);
                  if (corrected !== undefined) {
                    capFallbackUsed = true;
                    const correctedRequest: ModelRequest = {
                      ...request,
                      maxOutputTokens: corrected.value,
                    };
                    return runLadder(buildRungs(correctedRequest, connection.protocol, remembered));
                  }
                }
                const next = index + 1;
                if (next >= rungs.length) return Stream.fail(firstInvalid);
                return tryRung(next);
              },
            ),
          );
        };
        return tryRung(0);
      };
      return runLadder(buildRungs(request, connection.protocol, remembered));
    });

  const listModels: DirectApiClient["listModels"] = Effect.gen(function* () {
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
