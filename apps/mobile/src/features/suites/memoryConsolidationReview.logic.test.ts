import type {
  MemoryConsolidationRunDetail,
  MemoryConsolidationRunSummary,
  MemoryProposal,
} from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  consolidationAfter,
  losslessReviewItems,
  pendingProposals,
  runsWithProposals,
} from "./memoryConsolidationReview";

const runSummary = (
  overrides: Partial<MemoryConsolidationRunSummary>,
): MemoryConsolidationRunSummary => ({
  runId: "run-1",
  scopeId: "maestro",
  suiteId: null,
  localDate: "2026-12-09",
  mode: "shadow",
  state: "planned",
  createdAt: "2026-12-09T04:00:00.000Z",
  appliedAt: null,
  undoneAt: null,
  appliedCount: 0,
  proposalCount: 0,
  droppedCount: 0,
  charsBefore: null,
  charsAfter: null,
  reason: null,
  ...overrides,
});

const runDetail = (
  lossless: MemoryConsolidationRunDetail["lossless"],
): MemoryConsolidationRunDetail => ({
  ...runSummary({}),
  applied: [],
  dropped: [],
  planNotes: [],
  lossless,
});

describe("memory consolidation review logic", () => {
  it("shows merge and rewrite after-text and treats archive and forget as removed", () => {
    expect(
      consolidationAfter({
        op: "merge",
        sourceKeys: ["a", "b"],
        newKey: "merged",
        text: "Combined text",
        kind: "fact",
        reason: "same topic",
      }),
    ).toEqual({ key: "merged", text: "Combined text" });
    expect(
      consolidationAfter({ op: "rewrite", key: "a", text: "Tighter text", reason: "shorter" }),
    ).toEqual({ key: "a", text: "Tighter text" });
    expect(consolidationAfter({ op: "archive", key: "a", reason: "old" })).toBeNull();
    expect(consolidationAfter({ op: "forget", key: "a", reason: "duplicate_of:b" })).toBeNull();
  });

  it("reads the lossless set when the server sends one, and skips a missing field", () => {
    expect(losslessReviewItems(runDetail(undefined))).toEqual([]);
    const items = losslessReviewItems(
      runDetail([
        {
          op: { op: "forget", key: "dup", reason: "duplicate_of:kept" },
          sources: [
            {
              key: "dup",
              text: "Same text",
              kind: "fact",
              origin: null,
              updatedAt: "2026-12-01T00:00:00.000Z",
            },
          ],
        },
      ]),
    );
    expect(items).toHaveLength(1);
    expect(items[0]?.op).toEqual({ op: "forget", key: "dup", reason: "duplicate_of:kept" });
    expect(items[0]?.sources[0]?.text).toBe("Same text");
  });

  it("keeps only pending proposals and runs that raised proposals", () => {
    const proposal = (state: MemoryProposal["state"]): MemoryProposal => ({
      proposalId: `p-${state}`,
      runId: "run-1",
      op: { op: "archive", key: "a", reason: "old" },
      sources: [],
      state,
      createdAt: "2026-12-09T04:00:00.000Z",
      resolvedAt: null,
    });
    expect(
      pendingProposals([proposal("pending"), proposal("stale"), proposal("approved")]).map(
        (entry) => entry.state,
      ),
    ).toEqual(["pending"]);
    expect(
      runsWithProposals([
        runSummary({ runId: "quiet", proposalCount: 0 }),
        runSummary({ runId: "loud", proposalCount: 2 }),
      ]).map((run) => run.runId),
    ).toEqual(["loud"]);
  });
});
