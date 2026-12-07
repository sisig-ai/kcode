import { assert, describe, it } from "@effect/vitest";

import {
  buildMemoryBrief,
  MEMORY_BRIEF_BUDGET_CHARS,
  readView,
  renderMemoryBriefText,
} from "./memoryBrief.ts";

const entry = (key: string, kind: string, minute: number, text = `About ${key}.`) => ({
  key,
  text,
  kind,
  updatedAt: `2026-01-01T00:${String(minute).padStart(2, "0")}:00.000Z`,
});

describe("buildMemoryBrief", () => {
  it("puts preferences first, then projects, then the newest of the rest", () => {
    const brief = buildMemoryBrief([
      entry("status-old", "thread", 1),
      entry("rule", "preference", 0),
      entry("fact-new", "fact", 9),
      entry("project", "project", 5),
      entry("rule-new", "preference", 8),
    ]);
    assert.deepEqual(
      brief.entries.map(({ key }) => key),
      ["rule-new", "rule", "project", "fact-new", "status-old"],
    );
    assert.equal(brief.omitted, 0);
    assert.isUndefined(brief.note);
  });

  it("keeps an old preference over many newer status lines and says what it left out", () => {
    const statuses = Array.from({ length: 30 }, (_, index) =>
      entry(`status-${index}`, "thread", 10 + index, "x".repeat(580)),
    );
    const brief = buildMemoryBrief([entry("never-merge-friday", "preference", 0), ...statuses]);

    assert.equal(brief.entries[0]?.key, "never-merge-friday");
    const used = brief.entries.reduce((sum, { key, text }) => sum + key.length + text.length, 0);
    assert.isAtMost(used, MEMORY_BRIEF_BUDGET_CHARS);
    assert.equal(brief.omitted, 31 - brief.entries.length);
    assert.isAbove(brief.omitted, 0);
    assert.equal(
      brief.note,
      `${brief.omitted} more entries are not in this brief. Pass query to search them, or all: true with offset and limit to page through every entry.`,
    );
    assert.include(
      renderMemoryBriefText(brief),
      "- [preference] never-merge-friday: About never-merge-friday.",
    );
    assert.isTrue(renderMemoryBriefText(brief).endsWith(brief.note ?? ""));
  });
});

describe("readView", () => {
  const b = entry("b", "fact", 2);
  const a = entry("a", "preference", 1);
  const c = entry("c", "fact", 3);
  const entries = [b, a, c];

  it("returns the brief by default, every match for a search, and one page with all", () => {
    assert.deepEqual(readView({}, entries), {
      entries: [a, c, b],
    });
    assert.deepEqual(readView({ query: "b" }, [b]), { entries: [b] });
    assert.deepEqual(readView({ all: true, offset: 1, limit: 1 }, entries), {
      entries: [c],
      note: "Entries 2-2 of 3. Pass offset 2 for the next page.",
    });
    assert.deepEqual(readView({ all: true, offset: 2 }, entries), { entries: [b] });
  });
});
