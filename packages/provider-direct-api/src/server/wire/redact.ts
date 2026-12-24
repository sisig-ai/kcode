import type { Redact } from "../types.ts";

const REDACTED = "[REDACTED]";
const MIN_SECRET_LENGTH = 8;
const HEADER_NAMES =
  "authorization|x-api-key|x-anthropic-api-key|x-openai-api-key|x-fireworks-api-key";
// Values are bounded to a single line and have no nested quantifiers.
const QUOTED_VALUE = `"([^"\\\\\\r\\n]{8,})"|'([^'\\\\\\r\\n]{8,})'`;
const TOKEN_VALUE = `([A-Za-z0-9._~+/=-]{8,})`;

const JSON_HEADER_PAIR = new RegExp(
  `"(${HEADER_NAMES})"(\\s*:\\s*)(?:${QUOTED_VALUE}|${TOKEN_VALUE})`,
  "gi",
);
const HEADER_PAIR = new RegExp(
  `(?<![A-Za-z0-9_-])(${HEADER_NAMES})(\\s*[:=]\\s*)(?:${QUOTED_VALUE}|${TOKEN_VALUE})`,
  "gi",
);
const AUTH_SCHEME = /\b(Bearer|Basic)\s+([A-Za-z0-9._~+/=-]{8,})/gi;
const FW_TOKEN = /(?<![A-Za-z0-9_-])fw_[A-Za-z0-9]{8,}/g;
const SK_TOKEN = /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{16,}/g;

const looksLikeAuthToken = (token: string): boolean =>
  /\d/.test(token) || /[a-z][A-Z]/.test(token) || token.length >= 24;

const shouldReplaceHeaderValue = (token: string | undefined): boolean =>
  // Unquoted values need a digit so type-like values such as `authorization: string` survive.
  token === undefined || /\d/.test(token);

const secretVariants = (secret: string): ReadonlyArray<string> => {
  if (secret.length < MIN_SECRET_LENGTH || secret === REDACTED) return [];
  const variants = new Set<string>([secret]);
  if (secret.includes("\n") || secret.includes("\r")) {
    // Live output is redacted one line at a time, so each line is a variant too.
    for (const line of secret.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed.length >= MIN_SECRET_LENGTH && !trimmed.startsWith("-----")) {
        variants.add(trimmed);
      }
    }
  }
  const jsonEscaped = JSON.stringify(secret).slice(1, -1);
  if (jsonEscaped.length >= MIN_SECRET_LENGTH) variants.add(jsonEscaped);
  try {
    const urlEncoded = encodeURIComponent(secret);
    if (urlEncoded.length >= MIN_SECRET_LENGTH) variants.add(urlEncoded);
  } catch {
    // A lone surrogate has no URL encoding; the exact form still covers it.
  }
  return [...variants].sort((left, right) => right.length - left.length);
};

/**
 * Redacts configured secrets, header-like pairs, auth schemes and common token shapes.
 * It is idempotent and runs in time linear to the input length.
 */
export const makeRedactor = (secrets: ReadonlyArray<string>): Redact => {
  const orderedSecrets = secrets
    .flatMap(secretVariants)
    .sort((left, right) => right.length - left.length);
  return (text: string): string => {
    let result = text;
    for (const secret of orderedSecrets) {
      if (result.includes(secret)) result = result.split(secret).join(REDACTED);
    }

    result = result.replace(
      JSON_HEADER_PAIR,
      (
        match: string,
        name: string,
        separator: string,
        _doubleQuoted: string | undefined,
        _singleQuoted: string | undefined,
        token: string | undefined,
      ) => (shouldReplaceHeaderValue(token) ? `"${name}"${separator}"${REDACTED}"` : match),
    );
    result = result.replace(
      HEADER_PAIR,
      (
        match: string,
        name: string,
        separator: string,
        _doubleQuoted: string | undefined,
        _singleQuoted: string | undefined,
        token: string | undefined,
      ) => (shouldReplaceHeaderValue(token) ? `${name}${separator}${REDACTED}` : match),
    );
    result = result.replace(AUTH_SCHEME, (match, scheme: string, token: string) =>
      looksLikeAuthToken(token) ? `${scheme} ${REDACTED}` : match,
    );
    result = result.replace(FW_TOKEN, REDACTED);
    result = result.replace(SK_TOKEN, REDACTED);
    return result;
  };
};

const MAX_HELD_CHARACTERS = 4096;

/**
 * Redacts live output while holding the current unfinished line, so a prefix
 * and a token split across chunks are still redacted as one line.
 */
export const makeStreamRedactor = (
  redact: Redact,
): { readonly push: (chunk: string) => string; readonly flush: () => string } => {
  let pending = "";
  return {
    push: (chunk: string): string => {
      pending += chunk;
      const lineBreak = Math.max(pending.lastIndexOf("\n"), pending.lastIndexOf("\r"));
      let output = "";
      if (lineBreak >= 0) {
        output += redact(pending.slice(0, lineBreak + 1));
        pending = pending.slice(lineBreak + 1);
      }
      if (pending.length > MAX_HELD_CHARACTERS) {
        const held = pending;
        const fullRedacted = redact(held);
        let cut = held.length - MAX_HELD_CHARACTERS;
        while (cut > 0 && redact(held.slice(0, cut)) + redact(held.slice(cut)) !== fullRedacted) {
          cut -= 1;
        }
        output += redact(held.slice(0, cut));
        pending = held.slice(cut);
      }
      return output;
    },
    flush: (): string => {
      const ready = pending;
      pending = "";
      return ready.length === 0 ? "" : redact(ready);
    },
  };
};
