import { expect, it } from "vite-plus/test";

import {
  wikiCitationNumbers,
  wikiMarkdownToReaderMarkdown,
  wikiOrderedCitations,
} from "./wikiMarkdown";

const known = new Set(["alpha", "beta-page"]);

it("turns a wikilink to a known page into a route link with its label", () => {
  const markdown = wikiMarkdownToReaderMarkdown(
    "See [[alpha]] and [[beta-page|Beta page]].",
    known,
    "/suites/e/s/wiki",
  );

  expect(markdown).toBe(
    "See [alpha](/suites/e/s/wiki/alpha) and [Beta page](/suites/e/s/wiki/beta-page).",
  );
});

it("renders a wikilink to an unknown page as muted text, not a link", () => {
  const markdown = wikiMarkdownToReaderMarkdown("See [[missing|Nowhere]].", known, "/wiki");

  expect(markdown).toBe("See _Nowhere_.");
  expect(markdown).not.toContain("](");
});

it("numbers citations by first appearance and keeps a repeated marker on its number", () => {
  const markdown = wikiMarkdownToReaderMarkdown(
    "First [^s2], second [^s1], again [^s2].",
    known,
    "/wiki",
  );

  expect(markdown).toBe("First [1](#cite-s2), second [2](#cite-s1), again [1](#cite-s2).");
});

it("leaves fenced code untouched", () => {
  const body = ["```md", "See [[alpha]] and [^s1].", "```", "See [[alpha]]."].join("\n");

  const markdown = wikiMarkdownToReaderMarkdown(body, known, "/wiki");

  expect(markdown).toBe(
    ["```md", "See [[alpha]] and [^s1].", "```", "See [alpha](/wiki/alpha)."].join("\n"),
  );
});

it("labels a conflict alert in the first line of the blockquote", () => {
  const markdown = wikiMarkdownToReaderMarkdown("> [!conflict]\n> Two sources disagree.", known);

  expect(markdown).toBe("> **Conflict ·**\n> Two sources disagree.");
});

it("orders citations like the chips, with unplaced markers last", () => {
  const citations = [{ marker: "s9" }, { marker: "s1" }, { marker: "s2" }];

  expect(wikiOrderedCitations("A [^s2] B [^s1]", citations).map((c) => c.marker)).toEqual([
    "s2",
    "s1",
    "s9",
  ]);
  expect(wikiCitationNumbers("A [^s2] B [^s1]")).toEqual(
    new Map([
      ["s2", 1],
      ["s1", 2],
    ]),
  );
});
