import type { WikiIndex, WikiPageSummary, WikiRunSummary } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupWikiPages,
  selectWikiRuns,
  WIKI_PAGE_LINK_PREFIX,
  wikiMarkdownToReaderMarkdown,
  wikiPageSlugFromHref,
} from "./projectWiki";

const page = (slug: string, title: string, category: string): WikiPageSummary => ({
  pageId: slug,
  slug,
  title,
  category,
  summary: `${title} summary`,
  revision: 1,
  updatedAt: "2026-12-17T10:00:00.000Z",
  sourceCount: 1,
  generated: slug === "standing-orders",
});

const indexOf = (
  pages: ReadonlyArray<WikiPageSummary>,
  categories: ReadonlyArray<string>,
): WikiIndex => ({
  enabled: true,
  schedule: "off",
  indexMarkdown: "",
  logMarkdown: "",
  pages,
  categories,
  pendingClaims: 0,
  openConflicts: 0,
  compiledThrough: null,
  callsToday: 0,
  callCap: 10,
  activeRunId: null,
});

const run = (
  runId: string,
  overrides: Partial<Pick<WikiRunSummary, "kind" | "state">> = {},
): WikiRunSummary => ({
  runId,
  kind: "ingest",
  trigger: "user",
  state: "planned",
  localDate: "2026-12-17",
  calls: 1,
  createdAt: "2026-12-17T10:00:00.000Z",
  appliedAt: null,
  summary: null,
  undoesRunId: null,
  ...overrides,
});

describe("wiki page grouping", () => {
  it("keeps standing orders out of categories and follows the index category order", () => {
    const grouped = groupWikiPages(
      indexOf(
        [
          page("standing-orders", "Standing orders", "overview"),
          page("beta", "Beta", "decisions"),
          page("alpha", "Alpha", "architecture"),
          page("gamma", "Gamma", "decisions"),
        ],
        ["architecture", "decisions", "empty"],
      ),
    );

    expect(grouped.standingOrders?.slug).toBe("standing-orders");
    expect(grouped.categories.map((category) => category.label)).toEqual([
      "Architecture",
      "Decisions",
    ]);
    expect(grouped.categories[0]?.pages.map((entry) => entry.slug)).toEqual(["alpha"]);
    expect(grouped.categories[1]?.pages.map((entry) => entry.slug)).toEqual(["beta", "gamma"]);
  });

  it("adds a category that the index did not list after the listed ones", () => {
    const grouped = groupWikiPages(
      indexOf(
        [page("alpha", "Alpha", "architecture"), page("misc", "Misc", "other")],
        ["architecture"],
      ),
    );

    expect(grouped.categories.map((category) => category.category)).toEqual([
      "architecture",
      "other",
    ]);
  });
});

describe("wiki run selection", () => {
  it("shows the newest run and offers undo on the newest applied ingest run", () => {
    const selection = selectWikiRuns([
      run("newest", { state: "noop" }),
      run("applied-older", { state: "applied" }),
      run("applied-oldest", { state: "applied" }),
    ]);

    expect(selection.latest?.runId).toBe("newest");
    expect(selection.latestApplied?.runId).toBe("applied-older");
  });

  it("does not select an undo run or a non-ingest run for undo", () => {
    const selection = selectWikiRuns([
      run("undo-run", { kind: "undo", state: "applied" }),
      run("lint-run", { kind: "lint", state: "applied" }),
      run("ingest-undone", { state: "undone" }),
    ]);

    expect(selection.latest?.runId).toBe("undo-run");
    expect(selection.latestApplied).toBeNull();
  });
});

describe("wiki markdown for the mobile renderer", () => {
  const known = new Set(["alpha", "beta-page"]);

  it("links known wiki pages and renders unknown wiki pages as text", () => {
    const markdown = wikiMarkdownToReaderMarkdown(
      "See [[alpha]], [[beta-page|Beta page]] and [[missing|Nowhere]].",
      known,
    );

    expect(markdown).toBe(
      `See [alpha](${WIKI_PAGE_LINK_PREFIX}/alpha), [Beta page](${WIKI_PAGE_LINK_PREFIX}/beta-page) and _Nowhere_.`,
    );
    expect(wikiPageSlugFromHref(`${WIKI_PAGE_LINK_PREFIX}/beta-page`)).toBe("beta-page");
    expect(wikiPageSlugFromHref("#cite-s1")).toBeNull();
  });

  it("numbers citations by first appearance and leaves fenced code alone", () => {
    const body = [
      "First [^s2], second [^s1], again [^s2].",
      "```md",
      "See [[alpha]] and [^s1].",
      "```",
    ].join("\n");

    expect(wikiMarkdownToReaderMarkdown(body, known)).toBe(
      [
        "First [1](#cite-s2), second [2](#cite-s1), again [1](#cite-s2).",
        "```md",
        "See [[alpha]] and [^s1].",
        "```",
      ].join("\n"),
    );
  });

  it("labels a conflict alert in the first line of the blockquote", () => {
    expect(wikiMarkdownToReaderMarkdown("> [!conflict]\n> Two sources disagree.", known)).toBe(
      "> **Conflict ·**\n> Two sources disagree.",
    );
  });
});
