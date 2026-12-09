import { assert, it } from "@effect/vitest";

import type { UnitMeta } from "./types.ts";
import {
  batchUnits,
  hashText,
  isFinishedReport,
  isSkippedArtifact,
  memoryUnit,
  reportBody,
  reportUnit,
  splitArtifactUnits,
} from "./units.ts";

const meta: UnitMeta = {
  sourceKind: "artifact",
  sourceRef: "artifact:plan",
  sourceVersion: "v1",
  sourceOrigin: "member",
  sourceAt: "2026-01-01T00:00:00.000Z",
};

it("splits an artifact at headings and joins the heading path with >", () => {
  const units = splitArtifactUnits(
    meta,
    [
      "Intro line.",
      "",
      "## Plan",
      "",
      "Plan text.",
      "",
      "### Phase 1",
      "",
      "Phase text.",
      "",
      "## Notes",
      "",
      "Notes text.",
    ].join("\n"),
  );
  assert.deepEqual(
    units.map((unit) => unit.path),
    [null, "Plan", "Plan > Phase 1", "Notes"],
  );
  assert.include(units[2]!.text, "### Phase 1");
  assert.include(units[2]!.text, "Phase text.");
  assert.equal(units[0]!.hash, hashText(units[0]!.text));
});

it("keeps a # inside a fenced code block out of the heading path", () => {
  const units = splitArtifactUnits(
    meta,
    ["## Setup", "", "```md", "# this is code", "```", "", "Tail."].join("\n"),
  );
  assert.lengthOf(units, 1);
  assert.equal(units[0]!.path, "Setup");
  assert.include(units[0]!.text, "# this is code");
});

it("splits an oversize section at paragraph boundaries with numbered paths", () => {
  const paragraphs = Array.from({ length: 30 }, (_, index) => `${"p".repeat(299)}${index % 10}`);
  const units = splitArtifactUnits(meta, ["## Big", "", ...paragraphs].join("\n\n"));
  assert.isAbove(units.length, 1);
  for (const unit of units) assert.isAtMost(unit.text.length, 6000);
  assert.equal(units[0]!.path, "Big");
  assert.equal(units[1]!.path, "Big (2)");
});

it("hard-splits a paragraph longer than the unit maximum", () => {
  const units = splitArtifactUnits(meta, ["## Huge", "", "x".repeat(13000)].join("\n\n"));
  assert.deepEqual(
    units.map((unit) => unit.path),
    ["Huge", "Huge (2)", "Huge (3)"],
  );
  assert.equal(units[0]!.text.length, 6000);
  const total = "## Huge".length + 2 + 13000;
  assert.equal(units[2]!.text.length, total - 12000);
});

it("skips empty sections", () => {
  const units = splitArtifactUnits(meta, ["", "", "## Full", "", "Text."].join("\n"));
  assert.deepEqual(
    units.map((unit) => unit.path),
    ["Full"],
  );
});

it("batches units greedily under the character budget", () => {
  const unit = (text: string) => reportUnit(meta, text);
  const batches = batchUnits(
    [unit("a".repeat(10)), unit("b".repeat(10)), unit("c".repeat(10))],
    25,
  );
  assert.deepEqual(
    batches.map((batch) => batch.length),
    [2, 1],
  );
  const oversized = batchUnits([unit("x".repeat(30)), unit("y".repeat(5))], 25);
  assert.deepEqual(
    oversized.map((batch) => batch.length),
    [1, 1],
  );
});

it("skips archive, conflict and listed artifact names", () => {
  assert.isTrue(isSkippedArtifact("memory-archive", []));
  assert.isTrue(isSkippedArtifact("Plan (conflict)", []));
  assert.isTrue(isSkippedArtifact("Plan", ["Plan"]));
  assert.isFalse(isSkippedArtifact("Plan", ["Other"]));
});

it("builds memory and report units with a null path", () => {
  const memory = memoryUnit(meta, "deploy", "Fridays after 14:00");
  assert.equal(memory.text, "deploy: Fridays after 14:00");
  assert.isNull(memory.path);
  assert.lengthOf(memory.hash, 16);
  const report = reportUnit(meta, "A report.");
  assert.equal(report.text, "A report.");
  assert.isNull(report.path);
});

it("recognizes only finished reports", () => {
  const finished = "Report from thread [Deploy](kcode-thread://abc): finished.\n\nShipped it.";
  const blocked = "Report from thread [Deploy](kcode-thread://abc): blocked.\n\nWaiting.";
  assert.isTrue(isFinishedReport(finished));
  assert.isFalse(isFinishedReport(blocked));
  assert.isFalse(isFinishedReport("no header at all"));
  assert.equal(reportBody(finished), "Shipped it.");
  assert.equal(reportBody(blocked), "blocked.\n\nWaiting.");
});
