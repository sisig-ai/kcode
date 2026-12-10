import { expect, it } from "@effect/vitest";

import { recall } from "./recall.ts";

const memory = (
  key: string,
  text: string,
  updatedAt: string,
  kind = "fact",
  origin = "coordinator",
) => ({ key, text, kind, origin, updatedAt });

const wiki = (slug: string, excerpt: string, updatedAt: string, title = "Merge policy") => ({
  slug,
  title,
  excerpt,
  updatedAt,
});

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

it("puts wiki hits below owner decisions and above other memory, commitments, artifacts, archive and checkpoints", () => {
  const result = recall({
    query: "friday deploy",
    memories: [
      memory("status", "The Friday deploy landed.", "2026-01-09T00:00:00Z"),
      memory("no-friday", "Never deploy on Friday.", "2026-01-01T00:00:00Z", "fact", "owner"),
    ],
    commitments: [
      {
        id: "c-1",
        outcome: "Friday deploy",
        doneWhen: "the Friday deploy is done",
        resolution: null,
        evidence: null,
        state: "open",
        updatedAt: "2026-01-08T00:00:00Z",
      },
    ],
    artifacts: [
      {
        name: "plan.md",
        content: "The Friday deploy plan.",
        updatedAt: "2026-01-07T00:00:00Z",
      },
    ],
    wiki: [wiki("merge-policy", "Never deploy on Friday.", "2026-01-03T00:00:00Z")],
    archived: [
      {
        key: "old-deploy",
        text: "Deploy on Friday.",
        kind: "project",
        reason: "archive: stale",
        archivedAt: "2025-12-01T04:00:00.000Z",
      },
    ],
    checkpoints: [
      {
        localDate: "2025-11-30",
        direction: "Friday deploy.",
        dayOutcomes: [],
        ledger: [],
      },
    ],
  });

  expect(result.results.map((hit) => [hit.source, hit.ref])).toEqual([
    ["memory", "no-friday"],
    ["wiki", "merge-policy"],
    ["memory", "status"],
    ["commitment", "c-1"],
    ["artifact", "plan.md"],
    ["archive", "old-deploy"],
    ["checkpoint", "2025-11-30"],
  ]);
  expect(result.results[1]).toEqual({
    source: "wiki",
    ref: "merge-policy",
    date: "2026-01-03",
    snippet: "Merge policy: Never deploy on Friday.",
  });
});

it("caps wiki hits at five and keeps the order the wiki search gave them", () => {
  const result = recall({
    query: "friday",
    memories: [],
    commitments: [],
    artifacts: [],
    wiki: [
      wiki("first", "Friday one.", "2026-01-01T00:00:00Z"),
      wiki("second", "Friday two.", "2026-01-02T00:00:00Z"),
      wiki("third", "Friday three.", "2026-01-03T00:00:00Z"),
      wiki("fourth", "Friday four.", "2026-01-04T00:00:00Z"),
      wiki("fifth", "Friday five.", "2026-01-05T00:00:00Z"),
      wiki("sixth", "Friday six.", "2026-01-06T00:00:00Z"),
      wiki("seventh", "Friday seven.", "2026-01-07T00:00:00Z"),
    ],
  });

  expect(result.results.map((hit) => hit.ref)).toEqual([
    "first",
    "second",
    "third",
    "fourth",
    "fifth",
  ]);
});

it("leaves room for a non-wiki hit when wiki hits would use the whole budget", () => {
  const excerpt = "Friday. ".repeat(40);
  const result = recall({
    query: "friday",
    memories: [memory("status", "The Friday deploy.", "2026-01-09T00:00:00Z")],
    commitments: [],
    artifacts: [],
    wiki: [
      wiki("one", excerpt, "2026-01-03T00:00:00Z", "One"),
      wiki("two", excerpt, "2026-01-03T00:00:00Z", "Two"),
      wiki("three", excerpt, "2026-01-03T00:00:00Z", "Three"),
      wiki("four", excerpt, "2026-01-03T00:00:00Z", "Four"),
      wiki("five", excerpt, "2026-01-03T00:00:00Z", "Five"),
    ],
    budget: 1000,
  });

  expect(result.results.map((hit) => hit.ref)).toContain("status");
  expect(result.results.map((hit) => hit.source)).toEqual(["wiki", "memory"]);
  expect(result.results.reduce((total, hit) => total + hit.snippet.length, 0)).toBeLessThanOrEqual(
    1000,
  );
});

it("leaves generated wiki pages out of recall hits", () => {
  const result = recall({
    query: "friday",
    memories: [
      memory("no-friday", "Never merge on a Friday.", "2026-01-01T00:00:00Z", "fact", "owner"),
    ],
    commitments: [],
    artifacts: [],
    wiki: [
      {
        ...wiki(
          "standing-orders",
          "Never merge on a Friday.",
          "2026-01-02T00:00:00Z",
          "Standing orders",
        ),
        generated: true,
      },
      wiki("merge-policy", "Never merge on Fridays.", "2026-01-03T00:00:00Z"),
    ],
  });

  expect(result.results.map((hit) => hit.ref)).toEqual(["no-friday", "merge-policy"]);
});
