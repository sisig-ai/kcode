import { expect, it } from "@effect/vitest";

import { recall } from "./recall.ts";

const memory = (
  key: string,
  text: string,
  updatedAt: string,
  kind = "fact",
  origin = "coordinator",
) => ({ key, text, kind, origin, updatedAt });

it("puts an owner decision before a newer status line with the same score", () => {
  const result = recall({
    query: "release date",
    memories: [
      memory("status-thread-a", "Thread A is waiting on the release date.", "2026-01-03T00:00:00Z"),
      memory("ship-date", "The release date is the 14th.", "2026-01-01T00:00:00Z", "fact", "owner"),
    ],
    commitments: [],
    artifacts: [],
  });

  expect(result.results.map((hit) => hit.ref)).toEqual(["ship-date", "status-thread-a"]);
  expect(result.results[0]).toEqual({
    source: "memory",
    ref: "ship-date",
    date: "2026-01-01",
    snippet: "[fact] ship-date: The release date is the 14th.",
    origin: "owner",
  });
  expect(result.note).toBeUndefined();
});

it("ranks by how many query words match, then by how new it is", () => {
  const result = recall({
    query: "changelog gate",
    memories: [
      memory("older", "The changelog is the gate.", "2026-01-01T00:00:00Z"),
      memory("newer", "The changelog is the gate.", "2026-01-05T00:00:00Z"),
      memory("partial", "The changelog is long.", "2026-01-09T00:00:00Z"),
    ],
    commitments: [],
    artifacts: [],
  });

  expect(result.results.map((hit) => hit.ref)).toEqual(["newer", "older", "partial"]);
});

it("searches commitments and artifacts, cutting an artifact to a window around the match", () => {
  const filler = "x".repeat(400);
  const result = recall({
    query: "friday",
    memories: [],
    commitments: [
      {
        id: "c-1",
        outcome: "Ship 1.0",
        doneWhen: "The release lands before Friday.",
        resolution: null,
        evidence: null,
        state: "open",
        updatedAt: "2026-01-04T00:00:00Z",
      },
    ],
    artifacts: [
      {
        name: "plan.md",
        content: `${filler} never deploy on Friday ${filler}`,
        updatedAt: "2026-01-03T00:00:00Z",
      },
    ],
  });

  expect(result.results.map((hit) => hit.ref)).toEqual(["c-1", "plan.md"]);
  expect(result.results[0]?.snippet).toBe(
    "Ship 1.0 (open), done when: The release lands before Friday.",
  );
  const artifact = result.results[1]?.snippet ?? "";
  expect(artifact).toContain("never deploy on Friday");
  expect(artifact.startsWith("…")).toBe(true);
  expect(artifact.endsWith("…")).toBe(true);
  expect(artifact.length).toBeLessThanOrEqual(240);
});

it("stops adding snippets at the budget and says how many were left out", () => {
  const result = recall({
    query: "release",
    memories: [
      memory("one", "The release is the 14th.", "2026-01-03T00:00:00Z"),
      memory("two", "The release is the 15th.", "2026-01-02T00:00:00Z"),
      memory("three", "The release is the 16th.", "2026-01-01T00:00:00Z"),
    ],
    commitments: [],
    artifacts: [],
    budget: 80,
  });

  expect(result.results.map((hit) => hit.ref)).toEqual(["one", "two"]);
  expect(result.note).toContain("1 more match is left out");
  expect(result.note).toContain("narrower words");
});

it("counts the query's words of two or more letters and says so when nothing matches", () => {
  const result = recall({
    query: "a kubernetes",
    memories: [memory("ship-date", "The release date is the 14th.", "2026-01-01T00:00:00Z")],
    commitments: [],
    artifacts: [],
  });

  expect(result.results).toEqual([]);
  expect(result.note).toContain("Nothing in this Suite's memory");
});

it("searches archived entries and checkpoints below live memory", () => {
  const result = recall({
    query: "friday",
    memories: [memory("status", "The last deploy was on a Friday.", "2026-01-05T00:00:00Z")],
    commitments: [],
    artifacts: [],
    archived: [
      {
        key: "old-deploy",
        text: "Deploy only on a Friday.",
        kind: "project",
        reason: "archive: stale",
        archivedAt: "2025-12-01T04:00:00.000Z",
      },
    ],
    checkpoints: [
      {
        localDate: "2025-11-30",
        direction: "Ship on Friday.",
        dayOutcomes: ["Friday deploy landed."],
        ledger: [{ quote: "Friday deploy is fine.", gloss: "An older decision." }],
      },
    ],
  });

  expect(result.results.map((hit) => hit.source)).toEqual([
    "memory",
    "archive",
    "checkpoint",
    "checkpoint",
    "checkpoint",
  ]);
  expect(result.results[1]).toMatchObject({
    source: "archive",
    ref: "old-deploy",
    date: "2025-12-01",
    snippet: "[archived project] old-deploy: Deploy only on a Friday.",
  });
  expect(result.results[0]).toMatchObject({ source: "memory", ref: "status" });
  expect(result.results.some((hit) => hit.snippet.includes('"Friday deploy is fine."'))).toBe(true);
  expect(
    result.results
      .filter((hit) => hit.source === "checkpoint")
      .every((hit) => hit.ref === "2025-11-30"),
  ).toBe(true);
});
