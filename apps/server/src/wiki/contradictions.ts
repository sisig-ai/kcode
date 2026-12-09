import type { ClaimMeta } from "./types.ts";

export type RemovalVerdict =
  | "refused_owner"
  | "earlier_owner_newer"
  | "earlier_owner_override"
  | "same_source_newer"
  | "conflict_block"
  | "refused_no_replacement";

const SEVERITY: ReadonlyArray<RemovalVerdict> = [
  "refused_owner",
  "refused_no_replacement",
  "conflict_block",
  "earlier_owner_newer",
  "earlier_owner_override",
  "same_source_newer",
];

function isNewer(candidate: ClaimMeta, removed: ClaimMeta): boolean {
  return Date.parse(candidate.sourceAt) > Date.parse(removed.sourceAt);
}

export function judgeRemoval(removed: ClaimMeta, added: ReadonlyArray<ClaimMeta>): RemovalVerdict {
  if (added.length === 0) return "refused_no_replacement";

  const sameSourceNewer = added.some(
    (claim) =>
      claim.sourceKind === removed.sourceKind &&
      claim.sourceRef === removed.sourceRef &&
      isNewer(claim, removed) &&
      (removed.sourceOrigin !== "owner" || claim.sourceOrigin === "owner"),
  );
  if (sameSourceNewer) return "same_source_newer";

  if (removed.sourceOrigin === "owner") {
    const ownerNewer = added.some(
      (claim) => claim.sourceOrigin === "owner" && isNewer(claim, removed),
    );
    return ownerNewer ? "earlier_owner_newer" : "refused_owner";
  }

  if (added.some((claim) => claim.sourceOrigin === "owner")) return "earlier_owner_override";
  return "conflict_block";
}

export function strictest(results: ReadonlyArray<RemovalVerdict>): RemovalVerdict {
  for (const verdict of SEVERITY) {
    if (results.includes(verdict)) return verdict;
  }
  return "same_source_newer";
}

export function isRefusal(verdict: RemovalVerdict): boolean {
  return verdict === "refused_owner" || verdict === "refused_no_replacement";
}
