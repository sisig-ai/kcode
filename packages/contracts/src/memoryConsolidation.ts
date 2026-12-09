/** Memory consolidation: plans, runs, proposals, the archive, and their RPC shapes. */
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  SuiteId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { MaestroMemoryKey, MaestroMemoryKind, MaestroMemoryText } from "./maestro.ts";

/** Which memory store a run, proposal, or archive row belongs to. */
export const MemoryConsolidationScope = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("suite"), suiteId: SuiteId }),
  Schema.Struct({ kind: Schema.Literal("maestro") }),
]);
export type MemoryConsolidationScope = typeof MemoryConsolidationScope.Type;

export const MemoryConsolidationMode = Schema.Literals(["shadow", "auto", "manual"]);
export type MemoryConsolidationMode = typeof MemoryConsolidationMode.Type;

export const MemoryConsolidationState = Schema.Literals([
  "planned",
  "applying",
  "applied",
  "noop",
  "failed",
  "undone",
]);
export type MemoryConsolidationState = typeof MemoryConsolidationState.Type;

export const MemoryProposalState = Schema.Literals(["pending", "approved", "dismissed", "stale"]);
export type MemoryProposalState = typeof MemoryProposalState.Type;

export const MemoryConsolidationReason = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
);
export type MemoryConsolidationReason = typeof MemoryConsolidationReason.Type;

/** `duplicate_of:<key>` or `stale_thread:<threadId>`. */
export const MemoryForgetReason = Schema.String.check(
  Schema.isPattern(/^(duplicate_of|stale_thread):.+$/),
  Schema.isMaxLength(200),
);
export type MemoryForgetReason = typeof MemoryForgetReason.Type;

const ConsolidationArchiveOp = Schema.Struct({
  op: Schema.Literal("archive"),
  key: MaestroMemoryKey,
  reason: MemoryConsolidationReason,
});

const ConsolidationForgetOp = Schema.Struct({
  op: Schema.Literal("forget"),
  key: MaestroMemoryKey,
  reason: MemoryForgetReason,
});

const ConsolidationMergeOp = Schema.Struct({
  op: Schema.Literal("merge"),
  sourceKeys: Schema.Array(MaestroMemoryKey).check(Schema.isMinLength(2)),
  newKey: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  reason: MemoryConsolidationReason,
});

const ConsolidationRewriteOp = Schema.Struct({
  op: Schema.Literal("rewrite"),
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  reason: MemoryConsolidationReason,
});

export const ConsolidationOp = Schema.Union([
  ConsolidationArchiveOp,
  ConsolidationForgetOp,
  ConsolidationMergeOp,
  ConsolidationRewriteOp,
]);
export type ConsolidationOp = typeof ConsolidationOp.Type;

/** One memory entry as it stood when the plan was made, so a proposal can show before and after. */
export const MemoryConsolidationSource = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  origin: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
});
export type MemoryConsolidationSource = typeof MemoryConsolidationSource.Type;

export const MemoryConsolidationRunSummary = Schema.Struct({
  runId: TrimmedNonEmptyString,
  scopeId: Schema.String,
  suiteId: Schema.NullOr(SuiteId),
  localDate: Schema.String,
  mode: MemoryConsolidationMode,
  state: MemoryConsolidationState,
  createdAt: IsoDateTime,
  appliedAt: Schema.NullOr(IsoDateTime),
  undoneAt: Schema.NullOr(IsoDateTime),
  appliedCount: NonNegativeInt,
  proposalCount: NonNegativeInt,
  droppedCount: NonNegativeInt,
  charsBefore: Schema.NullOr(NonNegativeInt),
  charsAfter: Schema.NullOr(NonNegativeInt),
  reason: Schema.NullOr(Schema.String),
});
export type MemoryConsolidationRunSummary = typeof MemoryConsolidationRunSummary.Type;

/** An operation the plan discarded, and the check that dropped it (V1 to V6). */
export const MemoryConsolidationDroppedOp = Schema.Struct({
  op: ConsolidationOp,
  rule: Schema.String,
});
export type MemoryConsolidationDroppedOp = typeof MemoryConsolidationDroppedOp.Type;

/** A planned lossless operation with the entry text it was verified against. */
export const MemoryConsolidationLosslessOp = Schema.Struct({
  op: ConsolidationOp,
  sources: Schema.Array(MemoryConsolidationSource),
});
export type MemoryConsolidationLosslessOp = typeof MemoryConsolidationLosslessOp.Type;

export const MemoryConsolidationRunDetail = Schema.Struct({
  ...MemoryConsolidationRunSummary.fields,
  applied: Schema.Array(ConsolidationOp),
  dropped: Schema.Array(MemoryConsolidationDroppedOp),
  planNotes: Schema.Array(Schema.String),
  /** The planned lossless set from plan_json; older servers send none. */
  lossless: Schema.optionalKey(Schema.Array(MemoryConsolidationLosslessOp)),
});
export type MemoryConsolidationRunDetail = typeof MemoryConsolidationRunDetail.Type;

export const MemoryProposal = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
  runId: TrimmedNonEmptyString,
  op: ConsolidationOp,
  sources: Schema.Array(MemoryConsolidationSource),
  state: MemoryProposalState,
  createdAt: IsoDateTime,
  resolvedAt: Schema.NullOr(IsoDateTime),
});
export type MemoryProposal = typeof MemoryProposal.Type;

/** One archived entry. Rows are immutable once written; only a human erase removes them. */
export const MemoryArchiveEntry = Schema.Struct({
  archiveId: TrimmedNonEmptyString,
  scopeId: Schema.String,
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  origin: Schema.NullOr(Schema.String),
  updatedAt: IsoDateTime,
  reason: Schema.String,
  replacedBy: Schema.NullOr(MaestroMemoryKey),
  archivedAt: IsoDateTime,
  runId: TrimmedNonEmptyString,
});
export type MemoryArchiveEntry = typeof MemoryArchiveEntry.Type;

export const MemoryConsolidationListRunsInput = Schema.Struct({
  scope: MemoryConsolidationScope,
});
export type MemoryConsolidationListRunsInput = typeof MemoryConsolidationListRunsInput.Type;

export const MemoryConsolidationListRunsResult = Schema.Struct({
  runs: Schema.Array(MemoryConsolidationRunSummary),
});
export type MemoryConsolidationListRunsResult = typeof MemoryConsolidationListRunsResult.Type;

export const MemoryConsolidationGetRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type MemoryConsolidationGetRunInput = typeof MemoryConsolidationGetRunInput.Type;

export const MemoryConsolidationGetRunResult = Schema.Struct({
  run: Schema.NullOr(MemoryConsolidationRunDetail),
});
export type MemoryConsolidationGetRunResult = typeof MemoryConsolidationGetRunResult.Type;

export const MemoryConsolidationListProposalsInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type MemoryConsolidationListProposalsInput =
  typeof MemoryConsolidationListProposalsInput.Type;

export const MemoryConsolidationListProposalsResult = Schema.Struct({
  proposals: Schema.Array(MemoryProposal),
});
export type MemoryConsolidationListProposalsResult =
  typeof MemoryConsolidationListProposalsResult.Type;

export const MemoryConsolidationUndoRunInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type MemoryConsolidationUndoRunInput = typeof MemoryConsolidationUndoRunInput.Type;

/** Keys restored from the snapshot; keys a later write changed are skipped and listed. */
export const MemoryConsolidationUndoRunResult = Schema.Struct({
  restored: Schema.Array(MaestroMemoryKey),
  skipped: Schema.Array(MaestroMemoryKey),
});
export type MemoryConsolidationUndoRunResult = typeof MemoryConsolidationUndoRunResult.Type;

export const MemoryConsolidationApplyLosslessSetInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type MemoryConsolidationApplyLosslessSetInput =
  typeof MemoryConsolidationApplyLosslessSetInput.Type;

export const MemoryConsolidationApplyLosslessSetResult = Schema.Struct({
  applied: Schema.Array(MaestroMemoryKey),
  skipped: Schema.Array(MaestroMemoryKey),
});
export type MemoryConsolidationApplyLosslessSetResult =
  typeof MemoryConsolidationApplyLosslessSetResult.Type;

export const MemoryApproveProposalInput = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
});
export type MemoryApproveProposalInput = typeof MemoryApproveProposalInput.Type;

export const MemoryApproveProposalResult = Schema.Struct({
  proposal: MemoryProposal,
});
export type MemoryApproveProposalResult = typeof MemoryApproveProposalResult.Type;

export const MemoryDismissProposalInput = Schema.Struct({
  proposalId: TrimmedNonEmptyString,
});
export type MemoryDismissProposalInput = typeof MemoryDismissProposalInput.Type;

export const MemoryDismissProposalResult = Schema.Struct({
  proposal: MemoryProposal,
});
export type MemoryDismissProposalResult = typeof MemoryDismissProposalResult.Type;

export const MemoryApproveAllProposalsInput = Schema.Struct({
  runId: TrimmedNonEmptyString,
});
export type MemoryApproveAllProposalsInput = typeof MemoryApproveAllProposalsInput.Type;

export const MemoryApproveAllProposalsResult = Schema.Struct({
  approved: Schema.Array(Schema.String),
  stale: Schema.Array(Schema.String),
});
export type MemoryApproveAllProposalsResult = typeof MemoryApproveAllProposalsResult.Type;

export const MemoryConsolidationListJournalInput = Schema.Struct({
  scope: MemoryConsolidationScope,
  limit: PositiveInt,
});
export type MemoryConsolidationListJournalInput = typeof MemoryConsolidationListJournalInput.Type;

export const MemoryConsolidationListJournalResult = Schema.Struct({
  entries: Schema.Array(MemoryArchiveEntry),
});
export type MemoryConsolidationListJournalResult = typeof MemoryConsolidationListJournalResult.Type;

export const MemoryConsolidationEraseJournalEntryInput = Schema.Struct({
  archiveId: TrimmedNonEmptyString,
});
export type MemoryConsolidationEraseJournalEntryInput =
  typeof MemoryConsolidationEraseJournalEntryInput.Type;

export const MemoryConsolidationEraseJournalEntryResult = Schema.Struct({
  erased: Schema.Boolean,
});
export type MemoryConsolidationEraseJournalEntryResult =
  typeof MemoryConsolidationEraseJournalEntryResult.Type;

export const MemoryConsolidationRunNowInput = Schema.Struct({
  scope: MemoryConsolidationScope,
});
export type MemoryConsolidationRunNowInput = typeof MemoryConsolidationRunNowInput.Type;

/** The run for today, or null when no run could be made (feature off, suite not owned, no model). */
export const MemoryConsolidationRunNowResult = Schema.Struct({
  run: Schema.NullOr(MemoryConsolidationRunSummary),
});
export type MemoryConsolidationRunNowResult = typeof MemoryConsolidationRunNowResult.Type;

export class MemoryConsolidationError extends Schema.TaggedError<MemoryConsolidationError>()(
  "MemoryConsolidationError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
