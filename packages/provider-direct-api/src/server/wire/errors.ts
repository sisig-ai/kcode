import type { OrchestrationV2ProviderFailureClass } from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DirectApiError, type Redact } from "../types.ts";

const MAX_SERVER_MESSAGE_LENGTH = 300;
const MAX_CONTEXT_LIMIT_TEXT_LENGTH = 4_000;
const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const MAX_RETRY_AFTER_MS = 60_000;
const CONTEXT_LIMIT_PATTERN =
  /context_length_exceeded|prompt is too long|maximum context length|too many tokens(?!\s+per\b)|context window|exceed context limit|input token count/iu;
const QUOTA_CODE_PATTERN = /insufficient_quota|billing|quota/iu;
const NUMBER = String.raw`(?<!\d)(\d{1,3}(?:,\d{3})+|\d+)`;
const CONTEXT_LIMIT_PATTERNS: ReadonlyArray<{
  readonly pattern: RegExp;
  readonly limit: number;
  readonly inputTokens: number;
}> = [
  {
    pattern: new RegExp(
      String.raw`input length and\s+['"\u0060]?max_tokens['"\u0060]?\s+exceed context limit:\s*${NUMBER}\s*\+\s*${NUMBER}\s*>\s*${NUMBER}`,
      "iu",
    ),
    limit: 3,
    inputTokens: 1,
  },
  {
    pattern: new RegExp(
      String.raw`prompt is too long:\s*${NUMBER}\s+tokens?\s*>\s*${NUMBER}\s+maximum`,
      "iu",
    ),
    limit: 2,
    inputTokens: 1,
  },
  {
    pattern: new RegExp(
      String.raw`maximum context length (?:is|of) ${NUMBER} tokens and (?:your )?request has ${NUMBER} input tokens`,
      "iu",
    ),
    limit: 1,
    inputTokens: 2,
  },
  {
    pattern: new RegExp(String.raw`\(\s*${NUMBER}\s*>\s*${NUMBER}\s*-\s*${NUMBER}\s*\)`, "iu"),
    limit: 2,
    inputTokens: 3,
  },
  {
    pattern: new RegExp(
      String.raw`maximum context length (?:is|of) ${NUMBER} tokens[\s\S]{0,200}?you requested (?:about\s+)?${NUMBER} tokens\s*\(${NUMBER}\s+(?:in the messages|in messages|of text input|input tokens|in the prompt)`,
      "iu",
    ),
    limit: 1,
    inputTokens: 3,
  },
  {
    pattern: new RegExp(
      String.raw`maximum context length (?:is|of) ${NUMBER} tokens[\s\S]{0,200}?\(${NUMBER}\s+(?:in the messages|in messages|of text input|input tokens|in the prompt)`,
      "iu",
    ),
    limit: 1,
    inputTokens: 2,
  },
  {
    pattern: new RegExp(
      String.raw`${NUMBER}\s+(?:input|prompt)\s+tokens?\s*\+\s*${NUMBER}\s+(?:output|max_tokens|completion)\s+tokens?\s*>\s*${NUMBER}`,
      "iu",
    ),
    limit: 3,
    inputTokens: 1,
  },
  {
    pattern: new RegExp(
      String.raw`input length (?:is |=|:)?\s*${NUMBER}[\s\S]{0,80}?max_tokens[\s\S]{0,80}?(?:exceed|>|exceeds)[^\d]{0,40}${NUMBER}`,
      "iu",
    ),
    limit: 2,
    inputTokens: 1,
  },
  {
    pattern: new RegExp(
      String.raw`input token count\s*\(?${NUMBER}\)?[\s\S]{0,100}?(?:maximum|limit)[^\d]{0,40}?\(?${NUMBER}\)?`,
      "iu",
    ),
    limit: 2,
    inputTokens: 1,
  },
  {
    pattern: new RegExp(
      String.raw`input tokens?\s*\(?${NUMBER}\)?[\s\S]{0,80}?max_tokens\s*\(?${NUMBER}\)?[\s\S]{0,100}?(?:context (?:size|length|window)|limit)[^\d]{0,30}${NUMBER}`,
      "iu",
    ),
    limit: 3,
    inputTokens: 1,
  },
];

const parseCount = (value: string | undefined, allowZero: boolean): number | undefined => {
  if (value === undefined) return undefined;
  const parsed = Number(value.replaceAll(",", ""));
  if (!Number.isSafeInteger(parsed) || parsed < 0 || (!allowZero && parsed === 0)) return undefined;
  return parsed;
};

const parseContextLimit = (
  text: string,
): { readonly limit: number; readonly inputTokens: number } | undefined => {
  const candidate =
    text.length <= MAX_CONTEXT_LIMIT_TEXT_LENGTH
      ? text
      : text.slice(0, MAX_CONTEXT_LIMIT_TEXT_LENGTH);
  for (const entry of CONTEXT_LIMIT_PATTERNS) {
    const match = entry.pattern.exec(candidate);
    if (match === null) continue;
    const limit = parseCount(match[entry.limit], false);
    const inputTokens = parseCount(match[entry.inputTokens], true);
    if (limit !== undefined && inputTokens !== undefined) return { limit, inputTokens };
  }
  return undefined;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const bounded = (text: string): string => {
  if (text.length <= MAX_SERVER_MESSAGE_LENGTH) return text;
  let end = 0;
  let count = 0;
  while (end < text.length && count < MAX_SERVER_MESSAGE_LENGTH) {
    const code = text.charCodeAt(end);
    const paired =
      code >= 0xd800 &&
      code <= 0xdbff &&
      end + 1 < text.length &&
      text.charCodeAt(end + 1) >= 0xdc00 &&
      text.charCodeAt(end + 1) <= 0xdfff;
    end += paired ? 2 : 1;
    count += 1;
  }
  return text.slice(0, end);
};

interface ParsedErrorBody {
  readonly message: string | undefined;
  readonly code: string | undefined;
  readonly status: number | undefined;
  readonly hasError: boolean;
}

const STREAM_KEYS = ["choices", "delta", "content", "data"] as const;

const parseHttpStatus = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;

const hasNonEmptyError = (error: unknown): boolean => {
  if (error === undefined || error === null) return false;
  if (typeof error === "string") return error.trim().length > 0;
  if (Array.isArray(error)) return error.length > 0;
  if (isRecord(error)) return Object.keys(error).length > 0;
  return true;
};

const parseErrorBody = (body: unknown): ParsedErrorBody => {
  let value = body;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return { message: undefined, code: undefined, status: undefined, hasError: false };
    }
    const decoded = decodeJson(trimmed);
    if (Option.isNone(decoded)) {
      return { message: trimmed, code: undefined, status: undefined, hasError: false };
    }
    value = decoded.value;
  }
  if (!isRecord(value)) {
    return { message: undefined, code: undefined, status: undefined, hasError: false };
  }

  const error = value.error;
  const nested = isRecord(error) ? error : undefined;
  const failedResponse = isRecord(value.response) ? value.response : undefined;
  const responseError = failedResponse?.error;
  const responseNested = isRecord(responseError) ? responseError : undefined;
  const message =
    typeof nested?.message === "string"
      ? nested.message
      : typeof error === "string"
        ? error
        : typeof responseNested?.message === "string"
          ? responseNested.message
          : typeof responseError === "string"
            ? responseError
            : typeof value.message === "string"
              ? value.message
              : typeof value.detail === "string"
                ? value.detail
                : undefined;
  const codeParts = [
    nested?.code,
    nested?.type,
    responseNested?.code,
    responseNested?.type,
    value.code,
    value.type,
  ].filter((part): part is string => typeof part === "string");
  const status =
    parseHttpStatus(nested?.code) ??
    parseHttpStatus(nested?.status) ??
    parseHttpStatus(responseNested?.code) ??
    parseHttpStatus(responseNested?.status) ??
    parseHttpStatus(value.code) ??
    parseHttpStatus(value.status);
  const hasTopLevelMessage =
    typeof value.message === "string" && !STREAM_KEYS.some((key) => Object.hasOwn(value, key));
  return {
    message,
    code: codeParts.length === 0 ? undefined : bounded(codeParts.join(" ")),
    status,
    hasError:
      hasNonEmptyError(error) ||
      hasNonEmptyError(responseError) ||
      value.type === "response.failed" ||
      hasTopLevelMessage ||
      value.type === "error",
  };
};

/** True for an OpenAI, Anthropic or Fireworks error object, including a 2xx one. */
export const isErrorBody = (body: unknown): boolean => parseErrorBody(body).hasError;

const detailWithMessage = (base: string, message: string | undefined): string =>
  message === undefined || message.length === 0 ? base : `${base} ${message}`;

const rawServerMessageOf = (body: unknown, redact: Redact): string | undefined => {
  const parsed = parseErrorBody(body);
  if (parsed.message === undefined) return undefined;
  const redacted = redact(parsed.message).trim();
  return redacted.length === 0 ? undefined : redacted;
};

const parseRetryAfter = (value: string | null | undefined): number | null => {
  if (value === undefined || value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds)) return null;
    return Math.min(seconds * 1_000, MAX_RETRY_AFTER_MS);
  }
  const date = Date.parse(trimmed);
  if (!Number.isFinite(date)) return null;
  const delta = date - DateTime.toEpochMillis(DateTime.nowUnsafe());
  if (delta <= 0) return null;
  return Math.min(delta, MAX_RETRY_AFTER_MS);
};

const errorBodyKind = (
  status: number,
  parsed: ParsedErrorBody,
  message: string | undefined,
):
  | "auth"
  | "permission"
  | "rate_limit"
  | "quota"
  | "context_overflow"
  | "not_found"
  | "invalid_request"
  | "server" => {
  const code = parsed.code ?? "";
  const combined = `${code} ${message ?? ""}`;
  if (QUOTA_CODE_PATTERN.test(code)) return "quota";
  if (/unauthorized|authentication|invalid[_ -]?api[_ -]?key|invalid[_ -]?token/iu.test(code)) {
    return "auth";
  }
  if (/permission|forbidden/iu.test(code)) return "permission";
  if (/rate[_ -]?limit/iu.test(code)) return "rate_limit";
  if (/not[_ -]?found/iu.test(code)) return "not_found";
  if (CONTEXT_LIMIT_PATTERN.test(combined)) return "context_overflow";
  if (
    /overloaded|internal|server[_ -]?error|service[_ -]?unavailable|api[_ -]?error|timeout[_ -]?error/iu.test(
      code,
    )
  ) {
    return "server";
  }
  if (status >= 500 || status === 408) return "server";
  return "invalid_request";
};

export interface ErrorFromResponseInput {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter?: string | null | undefined;
  readonly label: string;
  readonly redact: Redact;
}

export const errorFromResponse = (input: ErrorFromResponseInput): DirectApiError => {
  const { redact } = input;
  const label = redact(input.label);
  const parsed = parseErrorBody(input.body);
  const status =
    input.status >= 200 && input.status < 300 && parsed.status !== undefined
      ? parsed.status
      : input.status;
  const rawMessage = rawServerMessageOf(input.body, redact);
  const message = rawMessage === undefined ? undefined : bounded(rawMessage);
  const contextLimit = parseContextLimit(rawMessage ?? "");
  const retryAfterMs = parseRetryAfter(input.retryAfter);
  const make = (kind: DirectApiError["kind"], detail: string, retryable: boolean): DirectApiError =>
    new DirectApiError({
      kind,
      detail,
      status,
      retryable,
      retryAfterMs: retryable ? retryAfterMs : null,
      ...(contextLimit === undefined ? {} : { contextLimit }),
    });

  if (status === 401) {
    return make(
      "auth",
      detailWithMessage(
        `${label} rejected the API key (HTTP 401). Check the key in Settings → Providers.`,
        message,
      ),
      false,
    );
  }
  if (status === 402 || QUOTA_CODE_PATTERN.test(parsed.code ?? "")) {
    return make(
      "quota",
      detailWithMessage(`${label} reported a quota or billing problem (HTTP ${status}).`, message),
      false,
    );
  }
  if (status === 403) {
    return make(
      "permission",
      detailWithMessage(`${label} refused this request (HTTP 403).`, message),
      false,
    );
  }
  if (status === 404) {
    return make(
      "not_found",
      detailWithMessage(`${label} could not find that model or endpoint (HTTP 404).`, message),
      false,
    );
  }
  if (status === 429) {
    return make(
      "rate_limit",
      detailWithMessage(`${label} rate-limited the request (HTTP 429).`, message),
      true,
    );
  }
  if (status === 413 || CONTEXT_LIMIT_PATTERN.test(`${parsed.code ?? ""} ${message ?? ""}`)) {
    return make(
      "context_overflow",
      "This conversation no longer fits the model's context window, even after compacting it. Start a new thread, or pick a model with a larger window.",
      false,
    );
  }
  if (status === 408 || status >= 500) {
    return make(
      "server",
      detailWithMessage(`${label} failed the request (HTTP ${status}).`, message),
      true,
    );
  }
  if (status >= 400) {
    return make(
      "invalid_request",
      detailWithMessage(`${label} rejected the request (HTTP ${status}).`, message),
      false,
    );
  }

  // A 2xx error object (such as a mid-stream error event) carries its category in type or code.
  const kind = errorBodyKind(status, parsed, message);
  switch (kind) {
    case "auth":
      return make("auth", detailWithMessage(`${label} rejected the credentials.`, message), false);
    case "permission":
      return make(
        "permission",
        detailWithMessage(`${label} refused this request.`, message),
        false,
      );
    case "quota":
      return make(
        "quota",
        detailWithMessage(`${label} reported a quota or billing problem.`, message),
        false,
      );
    case "context_overflow":
      return make(
        "context_overflow",
        "This conversation no longer fits the model's context window, even after compacting it. Start a new thread, or pick a model with a larger window.",
        false,
      );
    case "not_found":
      return make(
        "not_found",
        detailWithMessage(`${label} could not find that model or endpoint.`, message),
        false,
      );
    case "rate_limit":
      return make(
        "rate_limit",
        detailWithMessage(`${label} rate-limited the request.`, message),
        true,
      );
    case "server":
      return make("server", detailWithMessage(`${label} failed the request.`, message), true);
    case "invalid_request":
      return make(
        "invalid_request",
        detailWithMessage(`${label} rejected the request.`, message),
        false,
      );
  }
};

export interface ProviderFailureFields {
  readonly class: OrchestrationV2ProviderFailureClass;
  readonly retryable: boolean;
  readonly code: string;
}

export const providerFailureFields = (error: DirectApiError): ProviderFailureFields => {
  const failureClass: OrchestrationV2ProviderFailureClass =
    error.kind === "rate_limit" || error.kind === "quota"
      ? "usage_limit"
      : error.kind === "auth" || error.kind === "permission"
        ? "permission_error"
        : error.kind === "network" || error.kind === "timeout"
          ? "transport_error"
          : error.kind === "context_overflow" || error.kind === "invalid_request"
            ? "validation_error"
            : "provider_error";
  return { class: failureClass, retryable: error.retryable, code: error.kind };
};
