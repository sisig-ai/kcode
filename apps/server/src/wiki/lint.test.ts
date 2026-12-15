// oxlint-disable effecttsgo/global-date -- lintWiki takes a plain Date in its contract, so the tests build one.
import { assert, it } from "@effect/vitest";

import { lintWiki, type LintAppliedClaim, type LintPage } from "./lint.ts";
import type { Finding } from "./types.ts";

const pages: LintPage[] = [
  {
    slug: "overview",
    body: "# Overview\n\nAlpha exists. [[alpha]] and see [[missing-x]]. [^s1]",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  {
    slug: "alpha",
    body: "# Alpha\n\nBeta exists [[beta]] and [[missing-x]]. [^s2]",
    updatedAt: "2026-01-01T00:00:00Z",
  },
  { slug: "beta", body: "# Beta\n\nNo links.", updatedAt: "2026-01-01T00:00:00Z" },
  { slug: "gamma", body: "# Gamma\n\nUnlinked.", updatedAt: "2026-01-01T00:00:00Z" },
];

const applied: LintAppliedClaim[] = [
  {
    claimId: "c1",
    slug: "alpha",
    marker: "s2",
    quote: "alpha quote that moved",
    sourceKind: "memory",
    sourceRef: "memory:1",
    sourceVersion: "v1",
  },
  {
    claimId: "c2",
    slug: "gamma",
    marker: "s9",
    quote: "gone quote text",
    sourceKind: "memory",
    sourceRef: "memory:2",
    sourceVersion: "v1",
  },
];

const run = () =>
  lintWiki({
    pages,
    applied,
    currentSource: (kind, ref) => {
      if (ref === "memory:1") {
        return { exists: true, version: "v2", text: "the quote is gone now" };
      }
      return { exists: false, version: "", text: "" };
    },
    now: new Date("2026-06-01T00:00:00Z"),
  });

const byKind = (findings: ReadonlyArray<Finding>, kind: Finding["kind"]) =>
  findings.filter((finding) => finding.kind === kind);

it("finds broken links and reports pages with two or more links to the same gap", () => {
  const { findings } = run();
  const broken = byKind(findings, "broken_link");
  assert.lengthOf(broken, 2);
  assert.deepEqual(broken.map((finding) => finding.slug).sort(), ["alpha", "overview"]);
  assert.deepEqual(
    byKind(findings, "gap").map((finding) => finding.slug),
    ["missing-x"],
  );
});

it("finds an orphan page but never reports overview", () => {
  const { findings } = run();
  const orphans = byKind(findings, "orphan").map((finding) => finding.slug);
  assert.include(orphans, "gamma");
  assert.notInclude(orphans, "overview");
  assert.notInclude(orphans, "alpha");
  assert.notInclude(orphans, "beta");
});

it("tracks quote state per applied claim and finds stale pages", () => {
  const result = run();
  assert.deepEqual(result.quoteStates, [
    { claimId: "c1", state: "source_changed" },
    { claimId: "c2", state: "source_gone" },
  ]);
  assert.deepEqual(
    byKind(result.findings, "source_changed").map((finding) => finding.slug),
    ["alpha"],
  );
  assert.deepEqual(
    byKind(result.findings, "source_gone").map((finding) => finding.slug),
    ["gamma"],
  );
  assert.deepEqual(
    byKind(result.findings, "stale").map((finding) => finding.slug),
    ["alpha"],
  );
});

it("counts blocks that carry no marker and pages that are oversize", () => {
  const result = lintWiki({
    pages: [
      { slug: "big", body: `# Big\n\n${"x".repeat(12001)}`, updatedAt: "2026-01-01T00:00:00Z" },
    ],
    applied: [],
    currentSource: () => ({ exists: false, version: "", text: "" }),
    now: new Date("2026-01-02T00:00:00Z"),
  });
  assert.deepEqual(
    byKind(result.findings, "oversize").map((finding) => finding.slug),
    ["big"],
  );
  assert.deepEqual(
    byKind(result.findings, "unmarked").map((finding) => finding.slug),
    ["big"],
  );
});

it("keeps a valid quote valid", () => {
  const result = lintWiki({
    pages: [{ slug: "alpha", body: "# Alpha\n\nText. [^s1]", updatedAt: "2026-01-01T00:00:00Z" }],
    applied: [applied[0]!],
    currentSource: () => ({
      exists: true,
      version: "v1",
      text: "before alpha quote   that moved after",
    }),
    now: new Date("2026-01-02T00:00:00Z"),
  });
  assert.deepEqual(result.quoteStates, [{ claimId: "c1", state: "valid" }]);
  assert.lengthOf(byKind(result.findings, "source_changed"), 0);
  assert.lengthOf(byKind(result.findings, "stale"), 0);
});
