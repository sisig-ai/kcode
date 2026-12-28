/** The Suite wiki's wire schemas: compiled pages, claims, findings, runs, and each RPC's shapes. */
import * as Schema from "effect/Schema";

import { SuiteId, TrimmedString } from "./baseSchemas.ts";

/** Where a claim came from: a Suite memory, a Suite artifact, a finished member report, or a done Kanban card. */
export const WikiSourceKind = Schema.Literals(["memory", "artifact", "report", "kanban"]);
export type WikiSourceKind = typeof WikiSourceKind.Type;

/** Who stands behind the source: the user, the Suite agent, a member, or something outside. */
export const WikiSourceOrigin = Schema.Literals(["owner", "coordinator", "member", "external"]);
export type WikiSourceOrigin = typeof WikiSourceOrigin.Type;

/** Whether the claim's quote still matches the source it was lifted from. */
export const WikiQuoteState = Schema.Literals(["valid", "source_changed", "source_gone"]);
export type WikiQuoteState = typeof WikiQuoteState.Type;

export const WikiRunKind = Schema.Literals(["ingest", "lint", "undo"]);
export type WikiRunKind = typeof WikiRunKind.Type;

export const WikiRunTrigger = Schema.Literals(["user", "daily", "agent"]);
export type WikiRunTrigger = typeof WikiRunTrigger.Type;

export const WikiSchedule = Schema.Literals(["off", "daily"]);
export type WikiSchedule = typeof WikiSchedule.Type;

export const WikiRunState = Schema.Literals([
  "claimed",
  "planned",
  "applied",
  "noop",
  "failed",
  "rejected",
  "undone",
]);
export type WikiRunState = typeof WikiRunState.Type;

/** One claim as a page shows it: a numbered marker and the verbatim words behind it. */
export const WikiCitation = Schema.Struct({
  marker: Schema.String,
  claimId: Schema.String,
  sourceKind: WikiSourceKind,
  sourceRef: Schema.String,
  sourceVersion: Schema.String,
  sourceOrigin: WikiSourceOrigin,
  sourceAt: Schema.String,
  unit: Schema.NullOr(Schema.String),
  quote: Schema.String,
  text: Schema.String,
  quoteState: WikiQuoteState,
});
export type WikiCitation = typeof WikiCitation.Type;

/** A page in a list or an index; `body` is only on `WikiPage`. */
export const WikiPageSummary = Schema.Struct({
  pageId: Schema.String,
  slug: Schema.String,
  title: Schema.String,
  category: Schema.String,
  summary: Schema.String,
  revision: Schema.Number,
  updatedAt: Schema.String,
  sourceCount: Schema.Number,
  /** True only for the server-rendered `standing-orders` page. */
  generated: Schema.Boolean,
});
export type WikiPageSummary = typeof WikiPageSummary.Type;

export const WikiPage = Schema.Struct({
  ...WikiPageSummary.fields,
  body: Schema.String,
  compiledThrough: Schema.String,
  updatedBy: Schema.String,
  citations: Schema.Array(WikiCitation),
  linksTo: Schema.Array(Schema.String),
  linkedFrom: Schema.Array(Schema.String),
});
export type WikiPage = typeof WikiPage.Type;

export const WikiFindingKind = Schema.Literals([
  "broken_link",
  "orphan",
  "gap",
  "oversize",
  "unmarked",
  "source_changed",
  "source_gone",
  "stale",
  "owner_conflict",
  "contradiction",
  "secret",
]);
export type WikiFindingKind = typeof WikiFindingKind.Type;

export const WikiFinding = Schema.Struct({
  kind: WikiFindingKind,
  slug: Schema.NullOr(Schema.String),
  detail: Schema.String,
});
export type WikiFinding = typeof WikiFinding.Type;

/** Live counts for a run, computed from its plans so apply, reject and undo stay current. */
export const WikiRunCounts = Schema.Struct({
  sources: Schema.Number,
  pagesPlanned: Schema.Number,
  pagesApplied: Schema.Number,
  pagesRejected: Schema.Number,
  pagesRestored: Schema.Number,
  pagesSkipped: Schema.optionalKey(Schema.Number),
  claimsWaiting: Schema.Number,
  pagesHeld: Schema.optionalKey(Schema.Number),
});
export type WikiRunCounts = typeof WikiRunCounts.Type;

export const WikiRunSummary = Schema.Struct({
  runId: Schema.String,
  kind: WikiRunKind,
  trigger: WikiRunTrigger,
  state: WikiRunState,
  localDate: Schema.String,
  calls: Schema.Number,
  createdAt: Schema.String,
  appliedAt: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  undoesRunId: Schema.NullOr(Schema.String),
  counts: Schema.optional(WikiRunCounts),
  /** True when a run applied at least one page without a review. */
  autoApplied: Schema.optionalKey(Schema.Boolean),
});
export type WikiRunSummary = typeof WikiRunSummary.Type;

export const WikiPagePlanHeldReason = Schema.Literals([
  "owner",
  "contradiction",
  "checks",
  "undone",
  "waiting",
]);
export type WikiPagePlanHeldReason = typeof WikiPagePlanHeldReason.Type;

export const WikiPagePlanOutcome = Schema.Literals([
  "pending",
  "applied",
  "rejected",
  "skipped",
  "undone",
]);
export type WikiPagePlanOutcome = typeof WikiPagePlanOutcome.Type;

/** One page a run proposes: the body before and after, so a reviewer can accept or reject it. */
export const WikiPagePlanView = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  category: Schema.String,
  pageId: Schema.NullOr(Schema.String),
  isNew: Schema.Boolean,
  baseRevision: Schema.Number,
  beforeBody: Schema.String,
  afterBody: Schema.String,
  summary: Schema.String,
  citations: Schema.Array(WikiCitation),
  outcome: WikiPagePlanOutcome,
  problems: Schema.Array(Schema.String),
  /** Legacy: set on a pending page an older auto-apply build left for review. */
  heldReason: Schema.optionalKey(WikiPagePlanHeldReason),
});
export type WikiPagePlanView = typeof WikiPagePlanView.Type;

export const WikiRunDetail = Schema.Struct({
  run: WikiRunSummary,
  pages: Schema.Array(WikiPagePlanView),
  dropped: Schema.Array(
    Schema.Struct({ quote: Schema.NullOr(Schema.String), reason: Schema.String }),
  ),
  findings: Schema.Array(WikiFinding),
  pendingClaims: Schema.Number,
  pendingUnits: Schema.Number,
});
export type WikiRunDetail = typeof WikiRunDetail.Type;

/** What the reader needs on first load: the index and log pages, the page list, and counters. */
export const WikiIndex = Schema.Struct({
  enabled: Schema.Boolean,
  schedule: Schema.optionalKey(WikiSchedule),
  autoApply: Schema.optionalKey(Schema.Boolean),
  indexMarkdown: Schema.String,
  logMarkdown: Schema.String,
  pages: Schema.Array(WikiPageSummary),
  categories: Schema.Array(Schema.String),
  pendingClaims: Schema.Number,
  openConflicts: Schema.Number,
  compiledThrough: Schema.NullOr(Schema.String),
  callsToday: Schema.Number,
  callCap: Schema.Number,
  activeRunId: Schema.NullOr(Schema.String),
});
export type WikiIndex = typeof WikiIndex.Type;

export const WikiSearchHit = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  snippet: Schema.String,
});
export type WikiSearchHit = typeof WikiSearchHit.Type;

/** The Suite row's wiki counter, sent beside its memory stamp. */
export const SuiteWikiSummary = Schema.Struct({
  enabled: Schema.Boolean,
  schedule: Schema.optionalKey(WikiSchedule),
  autoApply: Schema.optionalKey(Schema.Boolean),
  pageCount: Schema.Number,
  lastRunAt: Schema.NullOr(Schema.String),
  lastRunState: Schema.NullOr(WikiRunState),
  stamp: Schema.String,
});
export type SuiteWikiSummary = typeof SuiteWikiSummary.Type;

export const SuiteWikiIndexInput = Schema.Struct({ suiteId: SuiteId });
export type SuiteWikiIndexInput = typeof SuiteWikiIndexInput.Type;

export const SuiteWikiReadPageInput = Schema.Struct({
  suiteId: SuiteId,
  slug: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64)),
});
export type SuiteWikiReadPageInput = typeof SuiteWikiReadPageInput.Type;

export const SuiteWikiSearchInput = Schema.Struct({
  suiteId: SuiteId,
  query: TrimmedString.check(Schema.isMaxLength(200)),
});
export type SuiteWikiSearchInput = typeof SuiteWikiSearchInput.Type;

export const SuiteWikiSearchResult = Schema.Struct({ hits: Schema.Array(WikiSearchHit) });
export type SuiteWikiSearchResult = typeof SuiteWikiSearchResult.Type;

export const SuiteWikiListRunsInput = Schema.Struct({ suiteId: SuiteId });
export type SuiteWikiListRunsInput = typeof SuiteWikiListRunsInput.Type;

export const SuiteWikiListRunsResult = Schema.Struct({ runs: Schema.Array(WikiRunSummary) });
export type SuiteWikiListRunsResult = typeof SuiteWikiListRunsResult.Type;

export const SuiteWikiReadRunInput = Schema.Struct({ suiteId: SuiteId, runId: Schema.String });
export type SuiteWikiReadRunInput = typeof SuiteWikiReadRunInput.Type;

export const SuiteWikiSetEnabledInput = Schema.Struct({
  suiteId: SuiteId,
  enabled: Schema.Boolean,
});
export type SuiteWikiSetEnabledInput = typeof SuiteWikiSetEnabledInput.Type;

export const SuiteWikiSetEnabledResult = Schema.Struct({ enabled: Schema.Boolean });
export type SuiteWikiSetEnabledResult = typeof SuiteWikiSetEnabledResult.Type;

export const SuiteWikiSetScheduleInput = Schema.Struct({
  suiteId: SuiteId,
  /** Omitted leaves the stored schedule unchanged; auto-apply is independent of it. */
  schedule: Schema.optionalKey(WikiSchedule),
  /** Omitted keeps the saved auto-apply setting. */
  autoApply: Schema.optionalKey(Schema.Boolean),
});
export type SuiteWikiSetScheduleInput = typeof SuiteWikiSetScheduleInput.Type;

export const SuiteWikiSetScheduleResult = Schema.Struct({
  schedule: WikiSchedule,
  autoApply: Schema.optionalKey(Schema.Boolean),
});
export type SuiteWikiSetScheduleResult = typeof SuiteWikiSetScheduleResult.Type;

export const SuiteWikiSynthesizeInput = Schema.Struct({ suiteId: SuiteId });
export type SuiteWikiSynthesizeInput = typeof SuiteWikiSynthesizeInput.Type;

export const SuiteWikiRunStarted = Schema.Struct({ runId: Schema.String });
export type SuiteWikiRunStarted = typeof SuiteWikiRunStarted.Type;

export const SuiteWikiLintInput = Schema.Struct({ suiteId: SuiteId });
export type SuiteWikiLintInput = typeof SuiteWikiLintInput.Type;

export const SuiteWikiLintResult = Schema.Struct({
  runId: Schema.String,
  findings: Schema.Array(WikiFinding),
});
export type SuiteWikiLintResult = typeof SuiteWikiLintResult.Type;

/** Omitted slugs applies or rejects every pending page. */
export const SuiteWikiApplyRunInput = Schema.Struct({
  suiteId: SuiteId,
  runId: Schema.String,
  slugs: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type SuiteWikiApplyRunInput = typeof SuiteWikiApplyRunInput.Type;

export const SuiteWikiRejectRunInput = SuiteWikiApplyRunInput;
export type SuiteWikiRejectRunInput = typeof SuiteWikiRejectRunInput.Type;

export const SuiteWikiUndoRunInput = Schema.Struct({ suiteId: SuiteId, runId: Schema.String });
export type SuiteWikiUndoRunInput = typeof SuiteWikiUndoRunInput.Type;
