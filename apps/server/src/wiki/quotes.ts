import { QUOTE_MAX_CHARS, QUOTE_MIN_CHARS } from "./types.ts";

export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export type QuoteVerdict =
  | { ok: true }
  | { ok: false; reason: "too_short" | "too_long" | "not_found" };

export function verifyQuote(quote: string, unitText: string): QuoteVerdict {
  const normalizedQuote = normalizeWhitespace(quote);
  if (normalizedQuote.length < QUOTE_MIN_CHARS) return { ok: false, reason: "too_short" };
  if (normalizedQuote.length > QUOTE_MAX_CHARS) return { ok: false, reason: "too_long" };
  if (!normalizeWhitespace(unitText).includes(normalizedQuote)) {
    return { ok: false, reason: "not_found" };
  }
  return { ok: true };
}
