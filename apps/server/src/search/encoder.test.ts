import { expect, it } from "@effect/vitest";

import { cosine, loadEncoder, MODEL_ID, quantize } from "./encoder.ts";

const norm = (vector: Float32Array): number => {
  let sum = 0;
  for (const value of vector) sum += value * value;
  return Math.sqrt(sum);
};

it("loads the pinned model and embeds normalized 256-dimension vectors", async () => {
  expect(MODEL_ID).toContain("mini-semantic-search@0.3.0");
  expect(MODEL_ID).toContain("potion-base-8M");
  expect(MODEL_ID).toContain("int8maxabs");

  const encoder = await loadEncoder();
  expect(encoder).not.toBeNull();

  const vector = encoder!.embed("cancel my subscription");
  expect(vector).toHaveLength(256);
  expect(norm(vector)).toBeCloseTo(1, 5);
  expect(Array.from(encoder!.embed("cancel my subscription"))).toEqual(Array.from(vector));
  expect(Array.from(encoder!.embed(""))).toEqual(Array.from(new Float32Array(256)));
});

it("ranks a zero-overlap paraphrase above unrelated text through quantized bytes", async () => {
  const encoder = await loadEncoder();
  expect(encoder).not.toBeNull();

  const queryText = "locked cannot forgot credentials";
  const passwordText = "password reset account access";
  const tokens = (text: string): Set<string> =>
    new Set(
      text
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean),
    );
  const passwordTokens = tokens(passwordText);
  expect([...tokens(queryText)].filter((token) => passwordTokens.has(token))).toEqual([]);

  const query = encoder!.embed(queryText);
  const docs = [
    ["password", passwordText],
    ["shipping", "Standard shipping takes three to five business days for delivery"],
    ["cake", "Chocolate cake recipe needs flour sugar cocoa butter and eggs to bake"],
    ["invoice", "Billing invoice for last month subscription payment is available in settings"],
  ] as const;
  const ranked = docs
    .map(([id, text]) => ({ id, score: cosine(query, quantize(encoder!.embed(text))) }))
    .sort((a, b) => b.score - a.score);

  expect(ranked[0]?.id).toBe("password");
  expect(ranked[0]?.score).toBeGreaterThan(0.4);
  expect(ranked[1]?.score).toBeLessThan(ranked[0]!.score);
});

it("quantize and cosine round-trip, and invalid inputs score zero", async () => {
  const encoder = await loadEncoder();
  expect(encoder).not.toBeNull();

  const vector = encoder!.embed("reset my password");
  const bytes = quantize(vector);
  expect(bytes).toHaveLength(256);
  expect(cosine(vector, bytes)).toBeGreaterThan(0.99);
  expect(cosine(vector, quantize(vector.map((value) => -value)))).toBeLessThan(-0.9);

  expect(cosine(vector, new Uint8Array(12))).toBe(0);
  expect(cosine(new Float32Array(12), bytes)).toBe(0);
  expect(cosine(new Float32Array(256), bytes)).toBe(0);
  expect(cosine(vector, new Uint8Array(256))).toBe(0);
  const withNaN = Float32Array.from(vector);
  withNaN[3] = Number.NaN;
  expect(cosine(withNaN, bytes)).toBe(0);

  expect(Array.from(quantize(new Float32Array(12)))).toEqual(Array.from(new Uint8Array(256)));
  const quantizedNaN = quantize(withNaN);
  expect(quantizedNaN[3]).toBe(0);
});

it("quantize scales by max-abs so the largest component saturates int8 at any vector scale", async () => {
  const encoder = await loadEncoder();
  expect(encoder).not.toBeNull();

  const vector = encoder!.embed("reset my password");
  const scaled = vector.map((value) => value * 0.01);
  const decode = (byte: number): number => (byte < 128 ? byte : byte - 256);
  const scaledBytes = quantize(scaled);
  expect(Math.max(...scaledBytes.map((byte) => Math.abs(decode(byte))))).toBe(127);
  expect(cosine(scaled, scaledBytes)).toBeGreaterThan(0.99);
  expect(cosine(vector, scaledBytes)).toBeGreaterThan(0.99);
});
