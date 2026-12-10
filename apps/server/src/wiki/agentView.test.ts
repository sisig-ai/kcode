import type { WikiCitation, WikiPage } from "@kcode/contracts";
import { assert, it } from "@effect/vitest";

import { boundIndexPages, categoryCounts, conflictsOf, searchWikiPages } from "./agentView.ts";

const citation = (overrides: Partial<WikiCitation> = {}): WikiCitation => ({
  marker: "s1",
  claimId: "claim-1",
  sourceKind: "memory",
  sourceRef: "release-date",
  sourceVersion: "v1",
  sourceOrigin: "owner",
  sourceAt: "2026-01-01T00:00:00.000Z",
  unit: null,
  quote: "Ships on the fourteenth.",
  text: "The release ships on the fourteenth.",
  quoteState: "valid",
  ...overrides,
});

const page = (overrides: Partial<WikiPage> & { readonly slug: string }): WikiPage => ({
  pageId: `page-${overrides.slug}`,
  title: overrides.slug,
  category: "overview",
  summary: "A page.",
  revision: 1,
  updatedAt: "2026-01-01T00:00:00.000Z",
  sourceCount: 1,
  generated: false,
  body: "Body.",
  compiledThrough: "2026-01-01T00:00:00.000Z",
  updatedBy: "seed",
  citations: [],
  linksTo: [],
  linkedFrom: [],
  ...overrides,
});

it("ranks a title match before a body match and breaks a tie by newest updatedAt", () => {
  const hits = searchWikiPages(
    [
      page({
        slug: "body-only",
        body: "The parser ships first.",
        updatedAt: "2026-03-01T00:00:00.000Z",
      }),
      page({ slug: "title-match", title: "Parser plan", updatedAt: "2026-01-01T00:00:00.000Z" }),
      page({ slug: "title-newer", title: "Parser notes", updatedAt: "2026-02-01T00:00:00.000Z" }),
    ],
    "parser",
  );
  assert.deepEqual(
    hits.map((hit) => hit.slug),
    ["title-newer", "title-match", "body-only"],
  );
});

it("finds a page only through a claim quote and returns that citation", () => {
  const hits = searchWikiPages(
    [
      page({
        slug: "release",
        title: "Release",
        body: "See the notes.",
        summary: "Release notes.",
        citations: [citation()],
      }),
    ],
    "fourteenth",
  );
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0]!.citations, [
    {
      marker: "s1",
      quote: "Ships on the fourteenth.",
      sourceKind: "memory",
      sourceRef: "release-date",
      sourceOrigin: "owner",
      sourceAt: "2026-01-01T00:00:00.000Z",
    },
  ]);
  assert.include(hits[0]!.excerpt, "fourteenth");
});

it("caps hits at 20, windows the excerpt around the first match, and returns nothing for a blank query", () => {
  const many = Array.from({ length: 25 }, (_, index) =>
    page({ slug: `p-${index}`, body: `word ${index} ${"x".repeat(400)} needle here` }),
  );
  const hits = searchWikiPages(many, "needle");
  assert.equal(hits.length, 20);
  assert.isTrue(hits[0]!.excerpt.length <= 202);
  assert.include(hits[0]!.excerpt, "needle");
  assert.deepEqual(searchWikiPages(many, "  "), []);
});

it("ignores one-letter query words, like recall does", () => {
  const pages = [
    page({ slug: "alpha", title: "Alpha", body: "A harmless page about things." }),
    page({ slug: "parser-plan", title: "Parser plan", body: "Build order." }),
  ];
  assert.deepEqual(searchWikiPages(pages, "a"), []);
  assert.deepEqual(
    searchWikiPages(pages, "a parser").map((hit) => hit.slug),
    ["parser-plan"],
  );
});

it("returns each conflict block whole, counted by its header", () => {
  const body = [
    "Intro.",
    "",
    "> [!conflict] Sources disagree",
    '> "Never merge on Fridays." [^s1]',
    '> "Merge any day." [^s2]',
    "",
    "After.",
    "",
    "> [!conflict] Sources disagree",
    '> "One." [^s3]',
    '> "Two." [^s4]',
  ].join("\n");
  const blocks = conflictsOf(body);
  assert.equal(blocks.length, 2);
  assert.include(blocks[0]!, "[^s1]");
  assert.include(blocks[0]!, "[^s2]");
  assert.deepEqual(conflictsOf("No conflicts."), []);
});

it("counts pages per category and bounds index lines with an omitted note", () => {
  assert.deepEqual(
    categoryCounts([
      page({ slug: "a", category: "decisions" }),
      page({ slug: "b", category: "overview" }),
    ]).filter((entry) => entry.count > 0),
    [
      { category: "overview", count: 1 },
      { category: "decisions", count: 1 },
    ],
  );

  const pages = Array.from({ length: 5 }, (_, index) =>
    page({ slug: `p-${index}`, summary: "s".repeat(60) }),
  );
  const line = `- [[p-0|p-0]]: ${"s".repeat(60)} (updated 2026-01-01, 1 sources)`.length;
  const bounded = boundIndexPages(pages, (line + 1) * 2);
  assert.equal(bounded.pages.length, 2);
  assert.equal(bounded.omittedPages, 3);
  assert.equal(bounded.note, "3 pages left out; pass category to narrow it.");
  assert.equal(boundIndexPages(pages).omittedPages, 0);
});
