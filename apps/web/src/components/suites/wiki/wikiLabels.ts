import type {
  WikiFindingKind,
  WikiPagePlanOutcome,
  WikiQuoteState,
  WikiRunKind,
  WikiRunState,
  WikiSourceKind,
  WikiSourceOrigin,
} from "@kcode/contracts";
import { msg, type Msg } from "gt-react";

type Label = string | Msg;

export const WIKI_SOURCE_KIND_LABELS: Record<WikiSourceKind, Label> = {
  memory: msg("Memory"),
  artifact: msg("Artifact"),
  report: msg("Report"),
};

export const WIKI_SOURCE_ORIGIN_LABELS: Record<WikiSourceOrigin, Label> = {
  owner: msg("Owner"),
  coordinator: msg("Coordinator"),
  member: msg("Member"),
  external: msg("External"),
};

export const WIKI_QUOTE_STATE_LABELS: Partial<Record<WikiQuoteState, Label>> = {
  source_changed: msg("Source changed since compile"),
  source_gone: msg("Source removed"),
};

export const WIKI_RUN_KIND_LABELS: Record<WikiRunKind, Label> = {
  ingest: msg("Build"),
  lint: msg("Lint"),
  undo: msg("Undo"),
};

export const WIKI_RUN_STATE_LABELS: Record<WikiRunState, Label> = {
  claimed: msg("Running"),
  planned: msg("Ready for review"),
  applied: msg("Applied"),
  noop: msg("No change"),
  failed: msg("Failed"),
  rejected: msg("Rejected"),
  undone: msg("Undone"),
};

export const WIKI_FINDING_KIND_LABELS: Record<WikiFindingKind, Label> = {
  broken_link: msg("Broken links"),
  orphan: msg("Orphans"),
  gap: msg("Gaps"),
  oversize: msg("Oversized pages"),
  unmarked: msg("Unmarked claims"),
  source_changed: msg("Changed sources"),
  source_gone: msg("Removed sources"),
  stale: msg("Stale pages"),
  owner_conflict: msg("Owner conflicts"),
  contradiction: msg("Contradictions"),
  secret: msg("Secrets"),
};

export const WIKI_PLAN_OUTCOME_LABELS: Record<WikiPagePlanOutcome, Label> = {
  pending: msg("Pending"),
  applied: msg("Applied"),
  rejected: msg("Rejected"),
  skipped: msg("Skipped"),
};
