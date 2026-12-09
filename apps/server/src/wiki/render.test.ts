import { assert, it } from "@effect/vitest";

import { renderIndex, renderLog, renderStandingOrders, type IndexPage } from "./render.ts";

const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

const page = (overrides: Partial<IndexPage> & { slug: string }): IndexPage => ({
  title: overrides.slug,
  category: "overview",
  summary: `Summary for ${overrides.slug}`,
  updatedAt: "2026-01-01T00:00:00Z",
  sourceCount: 1,
  ...overrides,
});

it("renders the index header, categories and page lines exactly", () => {
  const output = renderIndex({
    pages: [
      page({ slug: "overview", title: "Overview", summary: "What this is.", sourceCount: 2 }),
      page({
        slug: "alpha",
        title: "Alpha",
        category: "decisions",
        summary: "Ship it.",
        updatedAt: "2026-01-02T00:00:00Z",
      }),
      page({
        slug: "zeta",
        title: "Zeta",
        category: "misc",
        summary: "Other.",
        updatedAt: "2026-01-02T00:00:00Z",
      }),
    ],
    categories: ["overview", "decisions", "architecture"],
    compiledThrough: "2026-01-03T00:00:00Z",
    pendingClaims: 3,
    openConflicts: 1,
  });
  assert.equal(
    output,
    [
      "# Index",
      "",
      "Compiled through 2026-01-03; 3 claims waiting.",
      "Open conflicts: 1.",
      "",
      "- [[standing-orders|Standing orders]]: Every owner decision, verbatim.",
      "",
      "## Overview",
      "- [[overview|Overview]]: What this is. (updated 2026-01-01, 2 sources)",
      "",
      "## Decisions",
      "- [[alpha|Alpha]]: Ship it. (updated 2026-01-02, 1 sources)",
      "",
      "## Other",
      "- [[zeta|Zeta]]: Other. (updated 2026-01-02, 1 sources)",
    ].join("\n"),
  );
});

it("says never when the wiki has not compiled yet", () => {
  const output = renderIndex({
    pages: [],
    categories: ["overview"],
    compiledThrough: null,
    pendingClaims: 0,
    openConflicts: 0,
  });
  assert.include(output, "Compiled through never; 0 claims waiting.");
  assert.notInclude(output, "## ");
});

it("sorts pages by title inside a category", () => {
  const output = renderIndex({
    pages: [
      page({ slug: "zulu", title: "Zulu", category: "history" }),
      page({ slug: "alpha", title: "Alpha", category: "history" }),
    ],
    categories: ["history"],
    compiledThrough: "2026-01-01T00:00:00Z",
    pendingClaims: 0,
    openConflicts: 0,
  });
  assert.isBelow(output.indexOf("[[alpha|Alpha]]"), output.indexOf("[[zulu|Zulu]]"));
});

it("lists every page exactly once", () => {
  const categories = [
    "overview",
    "decisions",
    "architecture",
    "entities",
    "runbooks",
    "history",
    "open",
  ];
  const pages = Array.from({ length: 50 }, (_, index) =>
    page({
      slug: `page-${index}`,
      title: `Page ${String(index).padStart(2, "0")}`,
      category: categories[index % categories.length]!,
      updatedAt: `2026-01-${String((index % 28) + 1).padStart(2, "0")}T00:00:00Z`,
      sourceCount: index,
    }),
  );
  const output = renderIndex({
    pages,
    categories,
    compiledThrough: "2026-02-01T00:00:00Z",
    pendingClaims: 0,
    openConflicts: 0,
  });
  for (const item of pages) {
    assert.equal(countOf(output, `[[${item.slug}|`), 1, `${item.slug} appears once`);
  }
  assert.equal(countOf(output, "## Other"), 0);
});

it("lists every log run exactly once, newest last", () => {
  const runs = Array.from({ length: 30 }, (_, index) => ({
    kind: "ingest",
    state: "done",
    createdAt: `2026-01-${String((index % 28) + 1).padStart(2, "0")}T00:00:00Z`,
    summary: index % 2 === 0 ? `Run ${index}` : null,
    localDate: `2026-01-${String((index % 28) + 1).padStart(2, "0")}`,
  }));
  const output = renderLog(runs);
  assert.isTrue(output.startsWith("# Log\n\n"));
  assert.equal(countOf(output, "## ["), 30);
  for (const run of runs) {
    const line = `## [${run.localDate}] ${run.kind} | ${run.summary ?? run.state}`;
    assert.isAtLeast(countOf(output, line), 1, line);
  }
  assert.isBelow(output.indexOf("Run 0"), output.indexOf("Run 28"));
});

it("renders standing orders sorted by key with every line quoted", () => {
  const output = renderStandingOrders([
    { key: "b", text: "b text", updatedAt: "2026-01-03T00:00:00Z" },
    { key: "a", text: "line1\nline2", updatedAt: "2026-01-02T00:00:00Z" },
  ]);
  assert.equal(
    output,
    [
      "# Standing orders",
      "",
      "Every decision the owner recorded in Suite memory, verbatim. Generated; never edited by a model.",
      "",
      "## a",
      "",
      "> line1",
      "> line2",
      "",
      "_Recorded 2026-01-02._",
      "",
      "## b",
      "",
      "> b text",
      "",
      "_Recorded 2026-01-03._",
      "",
    ].join("\n"),
  );
});
