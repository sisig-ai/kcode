import type {
  ConsolidationOp,
  MemoryConsolidationRunDetail,
  MemoryConsolidationRunSummary,
  MemoryConsolidationSource,
  MemoryProposal,
} from "@kcode/contracts";

export type ConsolidationAfter = { readonly key: string; readonly text: string };

export type LosslessReviewItem = {
  readonly op: ConsolidationOp;
  readonly sources: ReadonlyArray<MemoryConsolidationSource>;
};

/** The entry an operation writes, or null when the operation only removes entries. */
export function consolidationAfter(op: ConsolidationOp): ConsolidationAfter | null {
  switch (op.op) {
    case "merge":
      return { key: op.newKey, text: op.text };
    case "rewrite":
      return { key: op.key, text: op.text };
    case "archive":
    case "forget":
      return null;
  }
}

export function pendingProposals(
  proposals: ReadonlyArray<MemoryProposal>,
): ReadonlyArray<MemoryProposal> {
  return proposals.filter((proposal) => proposal.state === "pending");
}

/** Runs a Suggestions list opens: only runs that raised proposals are suggestions. */
export function runsWithProposals(
  runs: ReadonlyArray<MemoryConsolidationRunSummary>,
): ReadonlyArray<MemoryConsolidationRunSummary> {
  return runs.filter((run) => run.proposalCount > 0);
}

/**
 * The lossless set of a run, when the server sends one. Older servers send no `lossless` field,
 * so the review screen skips the Safe cleanups section instead of inventing rows.
 */
export function losslessReviewItems(
  run: MemoryConsolidationRunDetail,
): ReadonlyArray<LosslessReviewItem> {
  return (run.lossless ?? []).map((entry) => ({ op: entry.op, sources: entry.sources }));
}
