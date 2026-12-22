import { assert, it } from "@effect/vitest";

import {
  autoHoldReason,
  parsePagePlan,
  verifyPagePlan,
  type AppliedClaim,
  type PagePlanInput,
  type PendingClaim,
} from "./plan.ts";
import type { ClaimMeta } from "./types.ts";

const baseClaim = (claimId: string, overrides: Partial<ClaimMeta> = {}): ClaimMeta => ({
  claimId,
  sourceKind: "memory",
  sourceRef: "memory:owner",
  sourceVersion: "v1",
  sourceOrigin: "member",
  sourceAt: "2026-01-01T00:00:00.000Z",
  ...overrides,
});

const pendingClaim = (label: string, overrides: Partial<PendingClaim> = {}): PendingClaim => ({
  ...baseClaim(`claim-${label}`, { sourceRef: `report:${label}` }),
  label,
  quote: `quote for ${label} is long enough`,
  text: `text for ${label}`,
  ...overrides,
});

const appliedClaim = (marker: string, overrides: Partial<AppliedClaim> = {}): AppliedClaim => ({
  ...baseClaim(`claim-${marker}`, { sourceRef: `report:${marker}` }),
  marker,
  quote: `quote for ${marker} stays here`,
  text: `text for ${marker}`,
  ...overrides,
});

const pagePlan = (overrides: Partial<PagePlanInput> = {}): PagePlanInput => ({
  pageId: "page-1",
  baseRevision: 1,
  edits: [],
  uses: [],
  unused: [],
  ...overrides,
});

it("relabels a pending claim to the next page marker", () => {
  const result = verifyPagePlan({
    body: "## Overview\n\nExisting text. [^s1]",
    plan: pagePlan({
      edits: [{ op: "append_to_section", path: "Overview", text: "New fact here. [^c1]" }],
      uses: [{ marker: "c1", claim: "c1" }],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 7,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "New fact here. [^s7]");
  assert.deepEqual(result.used, [{ claimId: "claim-c1", marker: "s7" }]);
});

it("drops a paragraph with an unknown marker and a paragraph with no marker", () => {
  const good = (label: string) => `Fact ${label}. [^c1]`;
  const result = verifyPagePlan({
    body: "## Overview\n\nExisting text. [^s1]",
    plan: pagePlan({
      edits: [
        {
          op: "append_to_section",
          path: "Overview",
          text: [
            good("one"),
            good("two"),
            "Bad fact. [^c9]",
            "No marker paragraph.",
            good("three"),
            good("four"),
            good("five"),
          ].join("\n\n"),
        },
      ],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 2,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.notInclude(result.body, "Bad fact.");
  assert.notInclude(result.body, "No marker paragraph.");
  assert.deepEqual(
    result.droppedParagraphs.map((dropped) => dropped.reason),
    ["unknown_marker", "no_marker"],
  );
});

it("rejects a plan that drops more than 30 percent of marked blocks", () => {
  const result = verifyPagePlan({
    body: "## Overview\n\nExisting text. [^s1]",
    plan: pagePlan({
      edits: [
        {
          op: "append_to_section",
          path: "Overview",
          text: ["Good fact. [^c1]", "Bad fact. [^c9]", "No marker paragraph."].join("\n\n"),
        },
      ],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 2,
  });
  assert.isFalse(result.ok);
  if (result.ok) return;
  assert.equal(result.reason, "too_many_dropped");
});

it("drops a paragraph that contains a secret and reports it", () => {
  const result = verifyPagePlan({
    body: "## Overview\n\nExisting text. [^s1]",
    plan: pagePlan({
      edits: [
        {
          op: "append_to_section",
          path: "Overview",
          text: [
            "Our key is sk-abcdefghijklmnopqrstuvwx [^c1]",
            "Fact one. [^c1]",
            "Fact two. [^c1]",
            "Fact three. [^c1]",
          ].join("\n\n"),
        },
      ],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 2,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.notInclude(result.body, "sk-abcdefghijklmnopqrstuvwx");
  assert.isTrue(result.findings.some((finding) => finding.kind === "secret"));
  assert.deepEqual(result.droppedParagraphs, [
    { text: "Our key is sk-abcdefghijklmnopqrstuvwx [^c1]", reason: "secret" },
  ]);
});

it("refuses to remove an owner claim and keeps the old text", () => {
  const body = "## Decisions\n\nDeploy on Fridays. [^s2]\n\n## Open\n\nNothing yet. [^s3]";
  const result = verifyPagePlan({
    body,
    plan: pagePlan({
      edits: [
        { op: "replace_section", path: "Decisions", text: "Deploy on Tuesdays. [^c1]" },
        { op: "append_to_section", path: "Open", text: "Still open. [^c2]" },
      ],
      unused: [{ claim: "c1", reason: "off_topic" }],
    }),
    pending: [
      pendingClaim("c1", { sourceRef: "report:b", quote: "Deploy on Tuesdays." }),
      pendingClaim("c2", { sourceRef: "report:c" }),
    ],
    applied: [
      appliedClaim("s2", { sourceOrigin: "owner", quote: "Deploy on Fridays." }),
      appliedClaim("s3", { quote: "Nothing yet." }),
    ],
    nextMarkerNumber: 4,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "Deploy on Fridays. [^s2]");
  assert.include(result.body, "Still open. [^s5]");
  const conflict = result.findings.find((finding) => finding.kind === "owner_conflict");
  assert.isDefined(conflict);
  assert.include(conflict!.detail, "Fridays");
  assert.include(conflict!.detail, "Tuesdays");
  assert.deepEqual(result.unused, [{ claimId: "claim-c1", reason: "off_topic" }]);
});

it("keeps both sides in a conflict block when two member sources disagree", () => {
  const result = verifyPagePlan({
    body: "## Open\n\nWe might use Postgres. [^s1]",
    plan: pagePlan({
      edits: [{ op: "replace_section", path: "Open", text: "We will use SQLite. [^c1]" }],
    }),
    pending: [pendingClaim("c1", { sourceRef: "report:b", quote: "We will use SQLite." })],
    applied: [appliedClaim("s1", { sourceRef: "report:a", quote: "We might use Postgres." })],
    nextMarkerNumber: 2,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "We might use Postgres. [^s1]");
  assert.include(result.body, "> [!conflict] Sources disagree");
  assert.include(result.body, '> "We might use Postgres." [^s1]');
  assert.include(result.body, '> "We will use SQLite." [^s2]');
  assert.isTrue(result.findings.some((finding) => finding.kind === "contradiction"));
  assert.deepEqual(result.used, [{ claimId: "claim-c1", marker: "s2" }]);
});

it("supersedes a removed claim when the same source is newer", () => {
  const result = verifyPagePlan({
    body: "## Notes\n\nWe use bun for tests and builds. [^s1]",
    plan: pagePlan({
      edits: [
        {
          op: "replace_section",
          path: "Notes",
          text: "We use node for tests and release builds. [^c1]",
        },
      ],
    }),
    pending: [
      pendingClaim("c1", {
        sourceRef: "report:a",
        sourceAt: "2026-02-01T00:00:00.000Z",
        quote: "We use node for tests and release builds.",
      }),
    ],
    applied: [
      appliedClaim("s1", { sourceRef: "report:a", quote: "We use bun for tests and builds." }),
    ],
    nextMarkerNumber: 2,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.deepEqual(result.superseded, [{ claimId: "claim-s1" }]);
  assert.notInclude(result.body, "bun");
});

it("moves an older owner claim into the Earlier section", () => {
  const result = verifyPagePlan({
    body: "## Architecture\n\nDeploy on Fridays at noon because the owner asked. [^s3]",
    plan: pagePlan({
      edits: [
        {
          op: "replace_section",
          path: "Architecture",
          text: "Deploy on Tuesdays at noon, per the owner's new order. [^c1]",
        },
      ],
    }),
    pending: [
      pendingClaim("c1", {
        sourceOrigin: "owner",
        sourceRef: "memory:owner-2",
        sourceAt: "2026-02-01T00:00:00.000Z",
      }),
    ],
    applied: [appliedClaim("s3", { sourceOrigin: "owner" })],
    nextMarkerNumber: 4,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.include(result.body, "## Earlier");
  assert.include(result.body, "Deploy on Fridays at noon because the owner asked. [^s3]");
  assert.notInclude(result.body.slice(0, result.body.indexOf("## Earlier")), "Fridays at noon");
  assert.deepEqual(result.earlier, [{ claimId: "claim-s3" }]);
});

it("refuses a replace that would shrink a section by more than 30 percent", () => {
  const result = verifyPagePlan({
    body: "## History\n\nWe shipped the first version on Monday after a long design phase and several reviews. [^s1]",
    plan: pagePlan({
      edits: [{ op: "replace_section", path: "History", text: "Shipped. [^c1]" }],
    }),
    pending: [pendingClaim("c1", { sourceRef: "report:a", sourceAt: "2026-02-01T00:00:00.000Z" })],
    applied: [appliedClaim("s1", { sourceRef: "report:a" })],
    nextMarkerNumber: 2,
  });
  assert.isFalse(result.ok);
  if (result.ok) return;
  assert.equal(result.reason, "stale_replace");
  const stale = result.findings.find((finding) => finding.kind === "stale");
  assert.isDefined(stale);
  assert.include(stale!.detail, "Shipped.");
});

it("fails when an edit creates duplicate headings", () => {
  const result = verifyPagePlan({
    body: "## A\n\nfirst [^s1]\n\n## A\n\nsecond",
    plan: pagePlan({
      edits: [{ op: "add_section", path: "B", text: "New text. [^c1]" }],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 2,
  });
  assert.isFalse(result.ok);
  if (result.ok) return;
  assert.equal(result.reason, "duplicate_headings");
});

it("records a gap and fails when no edit applies", () => {
  const result = verifyPagePlan({
    body: "## A\n\ntext",
    plan: pagePlan({
      edits: [{ op: "replace_section", path: "Missing", text: "x [^c1]" }],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 2,
  });
  assert.isFalse(result.ok);
  if (result.ok) return;
  assert.equal(result.reason, "edit_failed");
  assert.isTrue(
    result.findings.some(
      (finding) => finding.kind === "gap" && finding.detail === "missing section Missing",
    ),
  );
});

it("reports pending claims that the plan neither used nor listed", () => {
  const result = verifyPagePlan({
    body: "## Overview\n\nSome text. [^s1]",
    plan: pagePlan({
      edits: [{ op: "append_to_section", path: "Overview", text: "New fact. [^c2]" }],
      unused: [{ claim: "c1", reason: "off_topic" }],
    }),
    pending: [pendingClaim("c1"), pendingClaim("c2"), pendingClaim("c3")],
    applied: [],
    nextMarkerNumber: 2,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.deepEqual(result.unused, [
    { claimId: "claim-c1", reason: "off_topic" },
    { claimId: "claim-c3", reason: "not_used" },
  ]);
});

it("creates the first section of a new page", () => {
  const result = verifyPagePlan({
    body: "",
    plan: pagePlan({
      pageId: null,
      baseRevision: 0,
      newPage: { slug: "overview", title: "Overview", category: "overview" },
      edits: [{ op: "add_section", path: "Overview", text: "What this Suite is. [^c1]" }],
    }),
    pending: [pendingClaim("c1")],
    applied: [],
    nextMarkerNumber: 1,
  });
  assert.isTrue(result.ok);
  if (!result.ok) return;
  assert.isTrue(result.body.startsWith("## Overview"));
  assert.include(result.body, "[^s1]");
});

it("parses a plan wrapped in prose and a json fence", () => {
  const reply = [
    "Here is the plan:",
    "```json",
    JSON.stringify({
      baseRevision: 3,
      summary: "Add a note.",
      edits: [{ op: "append_to_section", path: "Overview", text: "Text. [^c1]" }],
      uses: [{ marker: "c1", claim: "c1" }],
      unused: [],
    }),
    "```",
  ].join("\n");
  const parsed = parsePagePlan(reply);
  assert.isTrue(parsed.ok);
  if (!parsed.ok) return;
  assert.equal(parsed.plan.baseRevision, 3);
  assert.equal(parsed.plan.edits.length, 1);
});

it("rejects malformed plans", () => {
  const withEdit = (edit: unknown) =>
    JSON.stringify({ baseRevision: 1, edits: [edit], uses: [], unused: [] });
  const badOp = parsePagePlan(withEdit({ op: "delete_page", path: "A", text: "x" }));
  assert.isFalse(badOp.ok);
  if (badOp.ok) return;
  assert.include(badOp.problem, "op");

  const badRevision = parsePagePlan(JSON.stringify({ edits: [], uses: [], unused: [] }));
  assert.isFalse(badRevision.ok);

  const badNewPage = parsePagePlan(
    JSON.stringify({
      baseRevision: 0,
      edits: [],
      uses: [],
      unused: [],
      newPage: { slug: "Bad Slug", title: "Title", category: "overview" },
    }),
  );
  assert.isFalse(badNewPage.ok);
  if (badNewPage.ok) return;
  assert.include(badNewPage.problem, "slug");

  const badCategory = parsePagePlan(
    JSON.stringify({
      baseRevision: 0,
      edits: [],
      uses: [],
      unused: [],
      newPage: { slug: "ok-slug", title: "Title", category: "recipes" },
    }),
  );
  assert.isFalse(badCategory.ok);

  const oversize = parsePagePlan(
    withEdit({ op: "append_to_section", path: "A", text: "x".repeat(16001) }),
  );
  assert.isFalse(oversize.ok);
  if (oversize.ok) return;
  assert.include(oversize.problem, "16000");
});

it("autoHoldReason maps owner, contradiction, undone, waiting and checks in order", () => {
  const finding = (kind: "owner_conflict" | "contradiction" | "gap") => ({
    kind,
    slug: "page",
    detail: "detail",
  });
  const context = (
    overrides: {
      removedOwnerClaim?: boolean;
      leavesOutOwnerClaim?: boolean;
      mixesOwnerWithOther?: boolean;
      pageHasOwnerClaim?: boolean;
      usesUndoneClaim?: boolean;
      usesWaitingClaim?: boolean;
    } = {},
  ) => ({
    removedOwnerClaim: false,
    leavesOutOwnerClaim: false,
    mixesOwnerWithOther: false,
    pageHasOwnerClaim: false,
    usesUndoneClaim: false,
    usesWaitingClaim: false,
    ...overrides,
  });
  const plan = (findings: ReadonlyArray<ReturnType<typeof finding>>, droppedParagraphs = 0) => ({
    findings,
    droppedParagraphs,
  });
  assert.isNull(autoHoldReason(plan([]), context()));
  assert.isNull(autoHoldReason(plan([]), context({ pageHasOwnerClaim: true })));
  assert.equal(autoHoldReason(plan([]), context({ removedOwnerClaim: true })), "owner");
  assert.equal(autoHoldReason(plan([]), context({ leavesOutOwnerClaim: true })), "owner");
  assert.equal(autoHoldReason(plan([]), context({ mixesOwnerWithOther: true })), "owner");
  assert.equal(autoHoldReason(plan([finding("owner_conflict")]), context()), "checks");
  assert.equal(
    autoHoldReason(plan([finding("owner_conflict")]), context({ pageHasOwnerClaim: true })),
    "owner",
  );
  assert.equal(autoHoldReason(plan([finding("contradiction")]), context()), "contradiction");
  assert.equal(
    autoHoldReason(plan([finding("owner_conflict"), finding("contradiction")]), context()),
    "contradiction",
  );
  assert.equal(
    autoHoldReason(
      plan([finding("owner_conflict"), finding("contradiction")]),
      context({ pageHasOwnerClaim: true }),
    ),
    "owner",
  );
  assert.equal(
    autoHoldReason(plan([finding("owner_conflict")]), context({ mixesOwnerWithOther: true })),
    "owner",
  );
  assert.equal(
    autoHoldReason(plan([finding("owner_conflict")]), context({ usesWaitingClaim: true })),
    "waiting",
  );
  assert.equal(
    autoHoldReason(plan([finding("contradiction"), finding("gap")]), context()),
    "contradiction",
  );
  assert.equal(autoHoldReason(plan([]), context({ usesUndoneClaim: true })), "undone");
  assert.equal(autoHoldReason(plan([]), context({ usesWaitingClaim: true })), "waiting");
  assert.equal(
    autoHoldReason(plan([]), context({ removedOwnerClaim: true, usesUndoneClaim: true })),
    "owner",
  );
  assert.equal(
    autoHoldReason(plan([]), context({ leavesOutOwnerClaim: true, usesWaitingClaim: true })),
    "owner",
  );
  assert.equal(
    autoHoldReason(plan([]), context({ mixesOwnerWithOther: true, usesWaitingClaim: true })),
    "owner",
  );
  assert.equal(
    autoHoldReason(plan([finding("contradiction")]), context({ usesUndoneClaim: true })),
    "contradiction",
  );
  assert.equal(
    autoHoldReason(plan([finding("gap")]), context({ usesUndoneClaim: true })),
    "undone",
  );
  assert.equal(
    autoHoldReason(plan([], 1), context({ usesUndoneClaim: true, usesWaitingClaim: true })),
    "undone",
  );
  assert.equal(
    autoHoldReason(
      plan([finding("gap")]),
      context({ usesUndoneClaim: true, usesWaitingClaim: true }),
    ),
    "undone",
  );
  assert.equal(
    autoHoldReason(plan([finding("gap")]), context({ usesWaitingClaim: true })),
    "waiting",
  );
  assert.equal(autoHoldReason(plan([], 1), context({ usesWaitingClaim: true })), "waiting");
  assert.equal(autoHoldReason(plan([finding("gap")]), context()), "checks");
  assert.equal(autoHoldReason(plan([], 1), context()), "checks");
  assert.equal(
    autoHoldReason(plan([finding("gap")], 1), context({ usesUndoneClaim: true })),
    "undone",
  );
});
