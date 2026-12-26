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
import { buildOpenAIRequest, createOpenAIDecoder, type MaxTokensField } from "./openai.ts";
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
  readonly maxOutputTokens?: number;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const finitePositive = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;

const firstPositive = (
  keys: ReadonlyArray<string>,
  lookup: (key: string) => unknown,
): number | undefined => {
  for (const key of keys) {
    const value = finitePositive(lookup(key));
    if (value !== undefined) return value;
  }
  return undefined;
};

const outputCapOf = (entry: Record<string, unknown>, protocol: DirectApiProtocol) => {
  const topProvider = isRecord(entry.top_provider) ? entry.top_provider : undefined;
  const direct = firstPositive(["max_output_tokens", "max_completion_tokens"], (key) => entry[key]);
  if (direct !== undefined) return direct;
  if (topProvider !== undefined) {
    const nested = firstPositive(
      ["max_completion_tokens", "max_output_tokens"],
      (key) => topProvider[key],
    );
    if (nested !== undefined) return nested;
  }
  return protocol === "anthropic" ? finitePositive(entry.max_tokens) : undefined;
};

const modelEntry = (
  entry: unknown,
  contextKeys: ReadonlyArray<string>,
  protocol: DirectApiProtocol,
): ListedModel | undefined => {
  if (!isRecord(entry) || typeof entry.id !== "string") return undefined;
  if (entry.supports_chat === false || entry.supports_tools === false) return undefined;
  const id = entry.id.trim();
  if (id.length === 0) return undefined;
  const contextWindow = firstPositive(contextKeys, (key) => entry[key]);
  const maxOutputTokens = outputCapOf(entry, protocol);
  return {
    id,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
  };
};

const modelListEntries = (body: unknown): ReadonlyArray<unknown> => {
  if (!isRecord(body) || !Array.isArray(body.data)) return [];
  return body.data;
};

const parseOpenAIModels = (body: unknown): ReadonlyArray<ListedModel> =>
  modelListEntries(body).flatMap((entry) => {
    const model = modelEntry(entry, ["context_length", "context_window"], "openai");
    return model === undefined ? [] : [model];
  });

const parseAnthropicModels = (body: unknown): ReadonlyArray<ListedModel> =>
  modelListEntries(body).flatMap((entry) => {
    const model = modelEntry(
      entry,
      ["context_window", "context_length", "max_input_tokens"],
      "anthropic",
    );
    return model === undefined ? [] : [model];
  });

type LadderStage = "full" | "budget" | "plain" | "no-images";

interface ModelMemory {
  stage?: LadderStage;
  toolChoiceUnsupported?: boolean;
  maxTokensField?: MaxTokensField;
}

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

const withoutToolChoice = (request: ModelRequest): ModelRequest => {
  const { toolChoice: _toolChoice, ...rest } = request;
  return rest;
};

const withCap = (request: ModelRequest, cap: number | undefined): ModelRequest => ({
  ...request,
  maxOutputTokens: cap,
});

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

const buildBody = (
  connection: DirectApiConnection,
  rung: LadderRung,
  maxTokensField: MaxTokensField,
): Record<string, unknown> => {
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
      return buildOpenAIRequest(rung.request, { maxTokensField });
  }
};

const sentCapOf = (rung: LadderRung, protocol: DirectApiProtocol): number | undefined =>
  protocol === "anthropic"
    ? (rung.request.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS)
    : rung.request.maxOutputTokens;

const initialCap = (
  request: ModelRequest,
  protocol: DirectApiProtocol,
  metadataCap: number | undefined,
): number | undefined => {
  if (protocol === "anthropic") {
    const base = request.maxOutputTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS;
    return metadataCap === undefined ? base : Math.min(base, metadataCap);
  }
  if (request.maxOutputTokens === undefined) return undefined;
  return metadataCap === undefined
    ? request.maxOutputTokens
    : Math.min(request.maxOutputTokens, metadataCap);
};

const MAX_MATCH_DETAIL_CHARS = 4_000;
const MAX_TOKENS_DETAIL = /max_(completion_|output_)?tokens/iu;
const BUDGET_DETAIL = /budget/iu;
const TOOL_CHOICE_DETAIL = /tool[_ ]choice/iu;
const CAP_NUMBER =
  /(?<![\p{L}\p{N}_/-])(?<!\d\.)(?:\d{1,3}(?:,\d{3})+|\d+)(?![\p{L}\p{N}_/-]|\.\d)/gu;
const MAX_TOKENS_FIELD_WORDING =
  /not (?:a )?supported|unsupported|not available|does not support|not allowed|unknown parameter|unrecognized|invalid parameter/iu;
const MAX_TOKENS_CAP_WORDING =
  /too large|supports? at most|maximum allowed|at most \d|maximum of|maximum \d|exceeds?|must be (?:less|<=|<|no more)|greater than|more than|over \d|above \d|>\s*\d/iu;

const numbersIn = (text: string): ReadonlyArray<number> => {
  const numbers: Array<number> = [];
  for (const match of text.matchAll(CAP_NUMBER)) {
    const value = Number(match[0].replaceAll(",", ""));
    if (Number.isSafeInteger(value)) numbers.push(value);
  }
  return numbers;
};

const serverDetailOf = (detail: string, label: string): string => {
  const bounded =
    detail.length <= MAX_MATCH_DETAIL_CHARS ? detail : detail.slice(0, MAX_MATCH_DETAIL_CHARS);
  const prefix = /\(HTTP \d+\)\.[ \t]*/u.exec(bounded);
  if (prefix !== null) return bounded.slice(prefix.index + prefix[0].length);
  return bounded.startsWith(`${label} `) ? bounded.slice(label.length + 1) : bounded;
};

const rejectedMaxTokensField = (detail: string): MaxTokensField | undefined => {
  if (!MAX_TOKENS_FIELD_WORDING.test(detail)) return undefined;
  if (MAX_TOKENS_CAP_WORDING.test(detail)) return undefined;
  const after =
    /['"`]?(max_completion_tokens|max_tokens)['"`]?[\s:=-]+(?:is\s+|are\s+)?(?:not\s+(?:a\s+)?supported|unsupported|not\s+available|not\s+allowed|does\s+not\s+support|unknown|unrecognized|invalid)/iu.exec(
      detail,
    );
  if (after !== null) return after[1]?.toLowerCase() as MaxTokensField;
  const before =
    /(?:unsupported|not\s+(?:a\s+)?supported|does\s+not\s+support|unknown|unrecognized|invalid)(?:\s+parameter)?[\s:=-]*['"`]?(max_completion_tokens|max_tokens)/iu.exec(
      detail,
    );
  if (before !== null) return before[1]?.toLowerCase() as MaxTokensField;
  return undefined;
};

const otherMaxTokensField = (field: MaxTokensField): MaxTokensField =>
  field === "max_tokens" ? "max_completion_tokens" : "max_tokens";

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

const asContextOverflow = (error: DirectApiError): DirectApiError =>
  error.kind === "context_overflow"
    ? error
    : new DirectApiError({
        kind: "context_overflow",
        detail: error.detail,
        status: error.status,
        retryable: false,
        retryAfterMs: null,
        ...(error.contextLimit === undefined ? {} : { contextLimit: error.contextLimit }),
      });

export const makeDirectApiClient = Effect.fn("DirectApiClient.make")(function* (
  connection: DirectApiConnection,
  options: DirectApiClientOptions,
): Effect.fn.Return<DirectApiClient, never, HttpClient.HttpClient> {
  const httpClient = yield* HttpClient.HttpClient;
  const { redact } = options;
  const label = redact(connection.label);

  const memories = new Map<string, ModelMemory>();
  const metadataCaps = new Map<string, number>();

  const streamRung = (
    rung: LadderRung,
    body: Record<string, unknown>,
    onRetry?: (retry: WireRetry) => Effect.Effect<void>,
  ): Stream.Stream<WireEvent, DirectApiError> =>
    streamWithRetries({
      makeAttempt: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const url = yield* endpointUrl(connection, "generate", redact);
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
      let memory = memories.get(key);
      if (memory === undefined) {
        memory = {};
        memories.set(key, memory);
      }
      const remembered = memory;
      let currentCap = initialCap(request, connection.protocol, metadataCaps.get(request.model));
      let currentField: MaxTokensField =
        connection.protocol === "openai"
          ? (remembered.maxTokensField ?? "max_tokens")
          : "max_tokens";
      let firstInvalid: DirectApiError | undefined;
      let dropToolChoice = remembered.toolChoiceUnsupported === true;
      let learnToolChoice = false;
      let learnField: MaxTokensField | undefined;
      let everyFailureWas400 = true;
      const corrections = {
        field: false,
        cap: false,
        room: false,
      };
      const seenBodies = new Set<string>();

      const effectiveRequest = (): ModelRequest => {
        let next = withCap(request, currentCap);
        if (dropToolChoice) next = withoutToolChoice(next);
        return next;
      };
      const rungsNow = (): ReadonlyArray<LadderRung> =>
        buildRungs(effectiveRequest(), connection.protocol, remembered.stage);
      const defaultInvalid = () =>
        new DirectApiError({
          kind: "invalid_request",
          detail: `${label} rejected the request.`,
          status: null,
          retryable: false,
          retryAfterMs: null,
        });

      const run = (
        rungs: ReadonlyArray<LadderRung>,
        startIndex = 0,
      ): Stream.Stream<WireEvent, DirectApiError> => {
        const fail = (): Stream.Stream<WireEvent, DirectApiError> =>
          Stream.fail(firstInvalid ?? defaultInvalid());
        const tryRung = (index: number): Stream.Stream<WireEvent, DirectApiError> =>
          Stream.suspend(() => {
            const rung = rungs[index];
            if (rung === undefined) {
              if (
                everyFailureWas400 &&
                !dropToolChoice &&
                request.toolChoice !== undefined &&
                request.tools.length > 0
              ) {
                dropToolChoice = true;
                learnToolChoice = true;
                firstInvalid = undefined;
                everyFailureWas400 = true;
                return run(rungsNow());
              }
              return fail();
            }
            const body = buildBody(connection, rung, currentField);
            const bodyKey = JSON.stringify(body);
            if (seenBodies.has(bodyKey)) return tryRung(index + 1);
            seenBodies.add(bodyKey);
            let emitted = false;
            let servedModel: string | undefined;
            const sentCap = sentCapOf(rung, connection.protocol);
            return streamRung(rung, body, onRetry).pipe(
              Stream.tap((event) =>
                Effect.sync(() => {
                  if (event.type === "model") {
                    servedModel = event.model;
                  } else if (event.type === "done") {
                    if (
                      rung.learnable &&
                      servedModel !== undefined &&
                      servedModel === request.model
                    ) {
                      remembered.stage = rung.stage;
                    }
                    if (learnToolChoice) {
                      remembered.toolChoiceUnsupported = true;
                      learnToolChoice = false;
                    }
                    if (learnField !== undefined) {
                      remembered.maxTokensField = learnField;
                      learnField = undefined;
                    }
                  }
                }),
              ),
              Stream.map((event) => {
                emitted = true;
                if (
                  event.type === "done" &&
                  sentCap !== undefined &&
                  sentCap !== request.maxOutputTokens
                ) {
                  return { ...event, outputCap: sentCap };
                }
                return event;
              }),
              Stream.catchIf(
                (error) =>
                  !emitted &&
                  (error.kind === "invalid_request" || error.kind === "context_overflow"),
                (error) => {
                  if (firstInvalid === undefined) firstInvalid = error;
                  const detail = serverDetailOf(error.detail, label);

                  if (
                    error.kind === "context_overflow" ||
                    (error.kind === "invalid_request" && error.contextLimit !== undefined)
                  ) {
                    const contextLimit = error.contextLimit;
                    if (
                      contextLimit !== undefined &&
                      currentCap !== undefined &&
                      !corrections.room
                    ) {
                      const room = contextLimit.limit - contextLimit.inputTokens - 256;
                      if (room >= 4096 && room < currentCap) {
                        corrections.room = true;
                        currentCap = room;
                        firstInvalid = undefined;
                        everyFailureWas400 = true;
                        return run(rungsNow());
                      }
                    }
                    return Stream.fail(asContextOverflow(error));
                  }

                  if (error.status !== 400) everyFailureWas400 = false;

                  if (connection.protocol === "openai" && currentCap !== undefined) {
                    const rejected = rejectedMaxTokensField(detail);
                    if (rejected === currentField) {
                      firstInvalid = undefined;
                      everyFailureWas400 = true;
                      if (!corrections.field) {
                        corrections.field = true;
                        currentField = otherMaxTokensField(currentField);
                        learnField = currentField;
                        return tryRung(index);
                      }
                      currentCap = undefined;
                      learnField = undefined;
                      return run(rungsNow());
                    }
                  }

                  if (
                    !corrections.cap &&
                    MAX_TOKENS_DETAIL.test(detail) &&
                    !BUDGET_DETAIL.test(detail) &&
                    rejectedMaxTokensField(detail) === undefined
                  ) {
                    const corrected = correctedMaxOutputTokens(
                      rung.request,
                      connection.protocol,
                      detail,
                    );
                    if (corrected !== undefined) {
                      corrections.cap = true;
                      currentCap = corrected.value;
                      firstInvalid = undefined;
                      everyFailureWas400 = true;
                      return run(rungsNow());
                    }
                  }

                  if (
                    TOOL_CHOICE_DETAIL.test(detail) &&
                    rung.request.toolChoice !== undefined &&
                    rung.request.tools.length > 0 &&
                    !dropToolChoice
                  ) {
                    dropToolChoice = true;
                    learnToolChoice = true;
                    firstInvalid = undefined;
                    everyFailureWas400 = true;
                    return run(rungsNow(), index);
                  }

                  return tryRung(index + 1);
                },
              ),
            );
          });
        return tryRung(startIndex);
      };
      return run(rungsNow());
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
        const visible = listed.filter((model) => redact(model.id) === model.id);
        metadataCaps.clear();
        for (const model of visible) {
          if (model.maxOutputTokens !== undefined) {
            metadataCaps.set(model.id, model.maxOutputTokens);
          }
        }
        return visible;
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
