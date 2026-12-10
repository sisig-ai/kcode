import { expect, it } from "@effect/vitest";

import { rankMemoryEntries, type MemorySearchEntry } from "./memorySearch.ts";

const entry = (
  key: string,
  text: string,
  updatedAt: string,
  kind = "fact",
  origin?: string,
): MemorySearchEntry => ({ key, text, kind, updatedAt, origin });

it("puts the user's decisions first among the matches", () => {
  const result = rankMemoryEntries(
    [
      entry("status", "The release date moved.", "2026-01-09T00:00:00Z", "thread", "coordinator"),
      entry("ship-date", "The release is set.", "2026-01-01T00:00:00Z", "project", "owner"),
      entry(
        "legacy-decision",
        "The date is fixed there too.",
        "2026-01-02T00:00:00Z",
        "preference",
      ),
    ],
    "release date",
  );

  expect(result.entries.map((hit) => hit.key)).toEqual(["ship-date", "legacy-decision", "status"]);
});

it("then ranks by how many query words match, then by how new it is", () => {
  const result = rankMemoryEntries(
    [
      entry("older-both", "The release date is set.", "2026-01-01T00:00:00Z"),
      entry("newer-one", "The release is planned.", "2026-01-09T00:00:00Z"),
      entry("newer-both", "The release date is set.", "2026-01-05T00:00:00Z"),
    ],
    "release date",
  );

  expect(result.entries.map((hit) => hit.key)).toEqual(["newer-both", "older-both", "newer-one"]);
});

it("matches words in any order and leaves out entries with no word in them", () => {
  const result = rankMemoryEntries(
    [
      entry("scattered", "The date of the release is not set.", "2026-01-01T00:00:00Z"),
      entry("other", "The changelog ships Friday.", "2026-01-09T00:00:00Z"),
      entry("reversed", "Release: date unknown.", "2026-01-05T00:00:00Z"),
    ],
    "release date",
  );

  expect(result.entries.map((hit) => hit.key)).toEqual(["reversed", "scattered"]);
});

it("ranks a full-phrase match above a newer scattered match with the same word count", () => {
  const result = rankMemoryEntries(
    [
      entry("scattered-newer", "The date of the release is set.", "2026-01-09T00:00:00Z"),
      entry("phrase-older", "The release date is set.", "2026-01-01T00:00:00Z"),
    ],
    "release date",
  );

  expect(result.entries.map((hit) => hit.key)).toEqual(["phrase-older", "scattered-newer"]);
});

it("caps the result at 20 and counts the rest", () => {
  const result = rankMemoryEntries(
    Array.from({ length: 25 }, (_, index) =>
      entry(
        `key-${index}`,
        "The release ships.",
        `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00Z`,
      ),
    ),
    "release",
  );

  expect(result.entries).toHaveLength(20);
  expect(result.omitted).toBe(5);
});
