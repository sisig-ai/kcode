import { assert, it } from "@effect/vitest";

import { normalizeWhitespace, verifyQuote } from "./quotes.ts";

const unitText = [
  "The deploy uses bun for tests and builds.",
  "It runs on Fridays after 14:00 local time.",
].join("\n");

it("accepts a real quote that only differs in whitespace", () => {
  assert.deepEqual(verifyQuote("The deploy uses bun for\ntests and builds.", unitText), {
    ok: true,
  });
  assert.deepEqual(verifyQuote("  deploy uses bun for tests  ", unitText), { ok: true });
});

it("rejects a quote with one changed word", () => {
  assert.deepEqual(verifyQuote("The deploy uses node for tests and builds.", unitText), {
    ok: false,
    reason: "not_found",
  });
});

it("rejects a quote copied from a different unit", () => {
  assert.deepEqual(verifyQuote("We never deploy on Fridays.", unitText), {
    ok: false,
    reason: "not_found",
  });
});

it("rejects quotes shorter than the minimum", () => {
  assert.deepEqual(verifyQuote("bun", unitText), { ok: false, reason: "too_short" });
});

it("rejects quotes longer than the maximum", () => {
  const long = `${unitText} ${"x".repeat(400)}`;
  assert.deepEqual(verifyQuote(long, long), { ok: false, reason: "too_long" });
});

it("collapses whitespace runs", () => {
  assert.equal(normalizeWhitespace("  a \t\n b  "), "a b");
});
