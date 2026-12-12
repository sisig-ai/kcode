import { expect, it } from "@effect/vitest";

import { fuse } from "./fusion.ts";

it("keeps the first lexical hit first, then ranks the rest by reciprocal rank fusion", () => {
  const result = fuse(
    ["exact", "lexical-second"],
    [
      { id: "para-top", score: 0.9 },
      { id: "exact", score: 0.85 },
      { id: "para-second", score: 0.5 },
    ],
    10,
  );

  expect(result.map((hit) => hit.id)).toEqual([
    "exact",
    "para-top",
    "lexical-second",
    "para-second",
  ]);
  const exact = result[0]!;
  const paraTop = result[1]!;
  expect(exact.score).toBeGreaterThan(paraTop.score);
  expect(paraTop.score).toBeCloseTo(0.9);
  for (let i = 1; i < result.length; i++) {
    expect(result[i - 1]!.score).toBeGreaterThan(result[i]!.score);
  }
});

it("lets a top paraphrase into the limit when lexical hits fill it", () => {
  const result = fuse(["exact", "weak-2", "weak-3", "weak-4"], [{ id: "para-top", score: 0.9 }], 2);
  expect(result.map((hit) => hit.id)).toEqual(["exact", "para-top"]);
  expect(
    fuse(["exact", "weak-2", "weak-3"], [{ id: "para-top", score: 0.9 }], 3).map((hit) => hit.id),
  ).toEqual(["exact", "para-top", "weak-2"]);
});

it("ranks a document with support from both lists above single-support hits", () => {
  const result = fuse(
    ["exact", "both", "lex-only"],
    [
      { id: "both", score: 0.9 },
      { id: "para", score: 0.85 },
    ],
    10,
  );
  expect(result.map((hit) => hit.id)).toEqual(["exact", "both", "para", "lex-only"]);
  for (let i = 1; i < result.length; i++) {
    expect(result[i - 1]!.score).toBeGreaterThan(result[i]!.score);
  }
});

it("favors lexical hits on a reciprocal rank tie", () => {
  const result = fuse(
    ["exact", "lex-second"],
    [
      { id: "para-top", score: 0.9 },
      { id: "para-second", score: 0.8 },
    ],
    10,
  );
  expect(result.map((hit) => hit.id)).toEqual(["exact", "para-top", "lex-second", "para-second"]);
});

it("returns lexical unchanged when there are no semantic hits", () => {
  const result = fuse(["a", "b", "c"], [], 2);
  expect(result.map((hit) => hit.id)).toEqual(["a", "b"]);
});

it("drops semantic hits below the floor and non-finite scores", () => {
  const result = fuse(
    [],
    [
      { id: "noise", score: 0.05 },
      { id: "nan", score: Number.NaN },
      { id: "signal", score: 0.9 },
    ],
    10,
  );

  expect(result.map((hit) => hit.id)).toEqual(["signal"]);
});

it("dedupes lexical and semantic ids, keeping the best semantic rank", () => {
  const result = fuse(
    ["a", "a", "b"],
    [
      { id: "b", score: 0.4 },
      { id: "c", score: 0.95 },
      { id: "c", score: 0.3 },
      { id: "b", score: 0.9 },
    ],
    10,
  );

  expect(result.map((hit) => hit.id)).toEqual(["a", "b", "c"]);
  expect(result[1]!.score).toBeGreaterThan(result[2]!.score);
});

it("orders semantic-only hits by cosine with descending scores", () => {
  const result = fuse(
    [],
    [
      { id: "low", score: 0.3 },
      { id: "high", score: 0.95 },
      { id: "mid", score: 0.6 },
    ],
    10,
  );

  expect(result.map((hit) => hit.id)).toEqual(["high", "mid", "low"]);
  expect(result[0]!.score).toBeGreaterThan(result[1]!.score);
  expect(result[1]!.score).toBeGreaterThan(result[2]!.score);
  expect(result[0]!.score).toBeCloseTo(0.95);
});

it("scores semantic-only hits by actual cosine across calls", () => {
  const weak = fuse([], [{ id: "weak", score: 0.19 }], 10)[0]!;
  const strong = fuse([], [{ id: "strong", score: 0.95 }], 10)[0]!;
  expect(strong.score).toBeGreaterThan(weak.score);
  expect(strong.score).toBeCloseTo(0.95);
  expect(weak.score).toBeCloseTo(0.19);
  const second = fuse(
    [],
    [
      { id: "top", score: 0.97 },
      { id: "second", score: 0.95 },
    ],
    10,
  );
  expect(second[1]!.score).toBeGreaterThan(weak.score);
});

it("keeps lexical hits above weak semantic-only hits across calls", () => {
  const lexical = fuse(["exact", "second"], [], 10);
  const weak = fuse([], [{ id: "weak", score: 0.19 }], 10)[0]!;
  const strong = fuse([], [{ id: "strong", score: 0.95 }], 10)[0]!;
  expect(lexical[0]!.score).toBeGreaterThan(weak.score);
  expect(lexical[1]!.score).toBeGreaterThan(weak.score);
  expect(lexical[0]!.score).toBeGreaterThan(strong.score);
});

it("respects the limit, including zero", () => {
  expect(fuse(["a"], [{ id: "b", score: 0.9 }], 0)).toEqual([]);
  expect(fuse(["a", "b"], [{ id: "c", score: 0.9 }], 1).map((hit) => hit.id)).toEqual(["a"]);
  expect(fuse([], [{ id: "c", score: 0.9 }], 0)).toEqual([]);
});
