import { assert, it } from "@effect/vitest";

import {
  applyEdit,
  blocksNeedingMarkers,
  duplicateHeadingPaths,
  markersIn,
  parseSections,
  sectionOwnContent,
  wikilinksIn,
} from "./markdown.ts";

const body = "## Alpha\n\nAlpha body.\n\n## Beta\n\nBeta body.";

it("parses sections with heading paths and levels", () => {
  const sections = parseSections(
    [
      "preamble",
      "",
      "## A",
      "",
      "text a",
      "",
      "### A1",
      "",
      "text a1",
      "",
      "## B",
      "",
      "text b",
    ].join("\n"),
  );
  assert.deepEqual(
    sections.map((section) => ({ path: section.path, level: section.level })),
    [
      { path: "", level: 0 },
      { path: "A", level: 2 },
      { path: "A > A1", level: 3 },
      { path: "B", level: 2 },
    ],
  );
  assert.equal(sections[1]!.start, 2);
  assert.equal(sections[1]!.end, 9);
  assert.equal(sections[2]!.start, 6);
  assert.equal(sections[3]!.start, 10);
});

it("ignores headings inside fenced code", () => {
  const sections = parseSections(["## Real", "", "```", "## Fake", "```", "", "Tail."].join("\n"));
  assert.deepEqual(
    sections.map((section) => section.path),
    ["Real"],
  );
});

it("reports duplicate heading paths", () => {
  assert.deepEqual(duplicateHeadingPaths("## A\n\nx\n\n## A\n\ny"), ["A"]);
  assert.deepEqual(duplicateHeadingPaths("## A\n\n### B\n\n## A\n\n### B"), ["A", "A > B"]);
  assert.deepEqual(duplicateHeadingPaths("## A\n\n## B"), []);
});

it("lists footnote markers in order", () => {
  assert.deepEqual(markersIn("a [^s1] b [^c3] c [^s1]"), ["s1", "c3", "s1"]);
  assert.deepEqual(markersIn("plain text"), []);
});

it("extracts unique wikilink slugs and ignores fenced code", () => {
  const text = [
    "See [[alpha]] and [[beta|Beta page]].",
    "Again [[alpha]].",
    "```",
    "[[inside-code]]",
    "```",
  ].join("\n");
  assert.deepEqual(wikilinksIn(text), ["alpha", "beta"]);
});

it("selects paragraphs, list items and quotes that need markers", () => {
  const text = [
    "## Heading",
    "",
    "Paragraph one. [^s1]",
    "",
    "```ts",
    "code();",
    "```",
    "",
    "| a | b |",
    "",
    "- item one [^s2]",
    "- item two",
    "",
    "> quote [^s3]",
    "",
    "> [!conflict] Sources disagree",
    '> "x" [^s1]',
  ].join("\n");
  assert.deepEqual(blocksNeedingMarkers(text), [
    "Paragraph one. [^s1]",
    "- item one [^s2]",
    "- item two",
    "> quote [^s3]",
  ]);
});

it("appends a new section under an existing parent", () => {
  const result = applyEdit(body, {
    op: "add_section",
    path: "Beta > Gamma",
    text: "Gamma body.",
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "### Gamma\n\nGamma body.");
  assert.equal(sectionOwnContent(result.body, "Alpha"), "Alpha body.");
  assert.equal(sectionOwnContent(result.body, "Beta"), "Beta body.");
});

it("appends a top-level section with two hashes", () => {
  const result = applyEdit(body, { op: "add_section", path: "Delta", text: "Delta body." });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "## Delta\n\nDelta body.");
});

it("refuses to add a section path that already exists", () => {
  assert.deepEqual(applyEdit(body, { op: "add_section", path: "Alpha", text: "x" }), {
    ok: false,
    reason: "path_exists",
  });
});

it("refuses to add a section under a missing parent", () => {
  assert.deepEqual(applyEdit(body, { op: "add_section", path: "Missing > Child", text: "x" }), {
    ok: false,
    reason: "missing_parent",
  });
});

it("appends to a section before its first child heading", () => {
  const nested = ["## A", "", "A own.", "", "### A1", "", "A1 own."].join("\n");
  const result = applyEdit(nested, { op: "append_to_section", path: "A", text: "More A." });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "A own.\n\nMore A.\n\n### A1");
  assert.equal(sectionOwnContent(result.body, "A > A1"), "A1 own.");
});

it("replaces a section's own content and keeps unnamed sections identical", () => {
  const result = applyEdit(body, { op: "replace_section", path: "Beta", text: "New beta." });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.equal(sectionOwnContent(result.body, "Beta"), "New beta.");
  assert.equal(
    result.body.slice(0, result.body.indexOf("## Beta")),
    body.slice(0, body.indexOf("## Beta")),
  );
});

it("refuses to append or replace a missing path", () => {
  assert.deepEqual(applyEdit(body, { op: "append_to_section", path: "Nope", text: "x" }), {
    ok: false,
    reason: "missing_path",
  });
  assert.deepEqual(applyEdit(body, { op: "replace_section", path: "Nope", text: "x" }), {
    ok: false,
    reason: "missing_path",
  });
});
