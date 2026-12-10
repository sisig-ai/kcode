import { expect, it } from "@effect/vitest";

import { searchArtifacts, type ArtifactSearchArtifact } from "./artifactSearch.ts";

const artifact = (
  name: string,
  content: string,
  updatedAt: string,
  revision = 1,
): ArtifactSearchArtifact => ({ name, content, revision, updatedAt });

it("ranks a name match first, then a heading match, then a body match", () => {
  const result = searchArtifacts(
    [
      artifact("other.md", "The release ships soon.", "2026-01-03T00:00:00Z"),
      artifact("plan.md", "# Plan\n\n## Release\n\nNothing else.", "2026-01-02T00:00:00Z"),
      artifact("release-notes.md", "Nothing here.", "2026-01-01T00:00:00Z", 4),
    ],
    "release",
  );

  expect(result.artifacts.map((hit) => hit.name)).toEqual([
    "release-notes.md",
    "plan.md",
    "other.md",
  ]);
  expect(result.artifacts[0]).toEqual({
    name: "release-notes.md",
    revision: 4,
    updatedAt: "2026-01-01T00:00:00Z",
    matches: [],
  });
});

it("ranks more distinct query words first, then the newest on a tie", () => {
  const result = searchArtifacts(
    [
      artifact("newer-one-word.md", "The release is planned.", "2026-01-09T00:00:00Z"),
      artifact("both-words.md", "The release date is set.", "2026-01-01T00:00:00Z"),
      artifact("older-one-word.md", "The release is planned.", "2026-01-02T00:00:00Z"),
    ],
    "release date",
  );

  expect(result.artifacts.map((hit) => hit.name)).toEqual([
    "both-words.md",
    "newer-one-word.md",
    "older-one-word.md",
  ]);
});

it("reports the line, nearest heading and an excerpt around each match", () => {
  const result = searchArtifacts(
    [
      artifact(
        "plan.md",
        "# Plan\n\nIntro\n\nNever deploy on Friday.\nFriday again, and Friday once more.\nA fourth Friday line.",
        "2026-01-01T00:00:00Z",
        2,
      ),
    ],
    "friday",
  );

  expect(result.artifacts[0]?.matches).toHaveLength(3);
  expect(result.artifacts[0]?.matches[0]).toMatchObject({
    line: 5,
    heading: "Plan",
  });
  expect(result.artifacts[0]?.matches[0]?.excerpt).toContain("Never deploy on Friday.");
  expect(result.artifacts[0]?.matches[1]).toMatchObject({ line: 6, heading: "Plan" });
});

it("uses the heading on the matching line itself and null before any heading", () => {
  const result = searchArtifacts(
    [
      artifact(
        "plan.md",
        "A friday note before headings.\n\n## Release friday\n\nBody.",
        "2026-01-01T00:00:00Z",
      ),
    ],
    "friday",
  );

  expect(result.artifacts[0]?.matches[0]).toMatchObject({ line: 1, heading: null });
  expect(result.artifacts[0]?.matches[1]).toMatchObject({ line: 3, heading: "Release friday" });
});

it("caps the result at 10 artifacts and says how many were left out", () => {
  const result = searchArtifacts(
    Array.from({ length: 12 }, (_, index) =>
      artifact(
        `plan-${index}.md`,
        "The release ships.",
        `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
      ),
    ),
    "release",
  );

  expect(result.artifacts).toHaveLength(10);
  expect(result.note).toContain("2 more artifacts are left out");
});

it("keeps excerpts within about 6,000 characters and says when a match is left out", () => {
  const line = `${"x".repeat(300)} friday`;
  const result = searchArtifacts(
    Array.from({ length: 10 }, (_, index) =>
      artifact(`plan-${index}.md`, [line, line, line].join("\n"), "2026-01-01T00:00:00Z"),
    ),
    "friday",
  );

  const excerptChars = result.artifacts.reduce(
    (total, hit) => total + hit.matches.reduce((sum, match) => sum + match.excerpt.length, 0),
    0,
  );
  expect(excerptChars).toBeLessThanOrEqual(6_000);
  expect(result.note).toContain("left out");
});

it("returns nothing for a query with no words or no matches", () => {
  const artifacts = [artifact("plan.md", "Nothing here.", "2026-01-01T00:00:00Z")];

  expect(searchArtifacts(artifacts, "!!!")).toEqual({ artifacts: [] });
  expect(searchArtifacts(artifacts, "kubernetes")).toEqual({ artifacts: [] });
});
