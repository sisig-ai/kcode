import type {
  WikiFindingKind,
  WikiPagePlanHeldReason,
  WikiPagePlanOutcome,
  WikiQuoteState,
  WikiRunKind,
  WikiRunState,
  WikiRunSummary,
  WikiSourceKind,
  WikiSourceOrigin,
} from "@kcode/contracts";
import { mSource, msg, part, plural, type Msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";

type Label = string | Msg;

export const WIKI_SOURCE_KIND_LABELS: Record<WikiSourceKind, Label> = {
  memory: msg("Memory"),
  artifact: msg("Artifact"),
  report: msg("Report"),
  kanban: msg("Kanban card"),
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

export const WIKI_RUN_AUTO_APPLIED_LABEL = msg("Auto-applied");

export const WIKI_RUN_PAGES_HELD_LABEL = ({ count }: { count: number }) =>
  msg`${{ count }} held for review`;

export const WIKI_RUN_PAGES_SKIPPED_LABEL = ({ count }: { count: number }) =>
  msg`${{ count }} skipped`;

export const WIKI_PAGE_HELD_TITLE = msg("Held for review");

export const WIKI_PAGE_HELD_REASON_LABELS: Record<WikiPagePlanHeldReason, Label> = {
  owner: msg(
    "This change could override one of your decisions, so it was not applied automatically.",
  ),
  contradiction: msg("Sources disagree here, so it was not applied automatically."),
  checks: msg("Part of this change failed a check, so it was not applied automatically."),
  undone: msg(
    "This change brings back one you undid or rejected, so it was not applied automatically.",
  ),
  waiting: msg(
    "An earlier run already left this change for your review, so it was not applied automatically.",
  ),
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
  undone: msg("Undone"),
};

const SOURCE_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} source`, other: part`${{ count }} sources` })}`;

const PAGE_PLANNED_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} page planned`, other: part`${{ count }} pages planned` })}`;

const PAGE_UPDATED_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} page updated`, other: part`${{ count }} pages updated` })}`;

const PAGE_REJECTED_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} page rejected`, other: part`${{ count }} pages rejected` })}`;

const PAGE_RESTORED_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} page restored`, other: part`${{ count }} pages restored` })}`;

const PAGE_SKIPPED_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} page skipped`, other: part`${{ count }} pages skipped` })}`;

const CLAIM_WAITING_PART = ({ count }: { count: number }) =>
  msg`${plural({ count }, { one: part`${{ count }} claim waiting`, other: part`${{ count }} claims waiting` })}`;

/** Live summary from run counts; null means the caller shows the stored summary. */
export function wikiRunSummaryText(
  run: WikiRunSummary,
  resolve: MessageResolver = mSource,
): string | null {
  const counts = run.counts;
  if (counts === undefined || run.state === "failed") return null;
  const parts: Array<string> = [];
  if (run.kind === "undo") {
    if (counts.pagesRestored > 0)
      parts.push(resolve(PAGE_RESTORED_PART({ count: counts.pagesRestored })));
  } else if (run.kind === "ingest") {
    if (counts.sources > 0) parts.push(resolve(SOURCE_PART({ count: counts.sources })));
    if (run.state === "planned") {
      if (counts.pagesApplied > 0)
        parts.push(resolve(PAGE_UPDATED_PART({ count: counts.pagesApplied })));
      if (counts.pagesRestored > 0)
        parts.push(resolve(PAGE_RESTORED_PART({ count: counts.pagesRestored })));
      if (counts.pagesPlanned > 0)
        parts.push(resolve(PAGE_PLANNED_PART({ count: counts.pagesPlanned })));
      if (counts.pagesRejected > 0)
        parts.push(resolve(PAGE_REJECTED_PART({ count: counts.pagesRejected })));
      if (counts.claimsWaiting > 0)
        parts.push(resolve(CLAIM_WAITING_PART({ count: counts.claimsWaiting })));
    } else if (run.state === "applied") {
      if (counts.pagesApplied > 0)
        parts.push(resolve(PAGE_UPDATED_PART({ count: counts.pagesApplied })));
      if (counts.pagesRejected > 0)
        parts.push(resolve(PAGE_REJECTED_PART({ count: counts.pagesRejected })));
    } else if (run.state === "undone") {
      if (counts.pagesRestored > 0)
        parts.push(resolve(PAGE_RESTORED_PART({ count: counts.pagesRestored })));
      if (counts.pagesRejected > 0)
        parts.push(resolve(PAGE_REJECTED_PART({ count: counts.pagesRejected })));
    } else {
      if (counts.pagesApplied > 0)
        parts.push(resolve(PAGE_UPDATED_PART({ count: counts.pagesApplied })));
      if (counts.pagesRejected > 0)
        parts.push(resolve(PAGE_REJECTED_PART({ count: counts.pagesRejected })));
    }
    if ((counts.pagesSkipped ?? 0) > 0)
      parts.push(resolve(PAGE_SKIPPED_PART({ count: counts.pagesSkipped ?? 0 })));
  }
  return parts.length === 0 ? null : parts.join(", ");
}
