import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type {
  WikiCitation,
  WikiFinding,
  WikiFindingKind,
  WikiPagePlanView,
  WikiRunDetail,
} from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, CheckIcon, RotateCcwIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { toastManager } from "../../ui/toast";
import { wikiLineDiff } from "../../suites/wiki/wikiDiff";
import {
  WIKI_FINDING_KIND_LABELS,
  WIKI_PAGE_HELD_REASON_LABELS,
  WIKI_PAGE_HELD_TITLE,
  WIKI_PLAN_OUTCOME_LABELS,
  WIKI_RUN_AUTO_APPLIED_LABEL,
  WIKI_RUN_KIND_LABELS,
  WIKI_RUN_PAGES_HELD_LABEL,
  WIKI_RUN_PAGES_SKIPPED_LABEL,
  WIKI_RUN_STATE_LABELS,
  WIKI_SOURCE_KIND_LABELS,
  WIKI_SOURCE_ORIGIN_LABELS,
  wikiRunSummaryText,
} from "../../suites/wiki/wikiLabels";
import type { WikiRunState } from "./useWiki";
import type { WikiSource } from "./wikiSource";

const PLAN_OUTCOME_VARIANTS = {
  pending: "warning",
  applied: "success",
  rejected: "outline",
  skipped: "outline",
  undone: "outline",
} as const;

function groupFindings(
  findings: ReadonlyArray<WikiFinding>,
): ReadonlyArray<readonly [WikiFindingKind, ReadonlyArray<WikiFinding>]> {
  const groups = new Map<WikiFindingKind, Array<WikiFinding>>();
  for (const finding of findings) {
    const group = groups.get(finding.kind);
    if (group === undefined) groups.set(finding.kind, [finding]);
    else group.push(finding);
  }
  return [...groups.entries()];
}

export function WikiRunPanel({
  source,
  runId,
  state,
  onChanged,
  onClose,
}: {
  readonly source: WikiSource;
  readonly runId: string;
  readonly state: WikiRunState;
  readonly onChanged: () => void;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const applyCommand = source.commands.applyRun;
  const rejectCommand = source.commands.rejectRun;
  const undoCommand = source.commands.undoRun;
  const canApply = source.canApplyRun;
  const canReject = source.canRejectRun;
  const canUndo = source.canUndoRun;
  const [busy, setBusy] = useState(false);

  const fail = (title: string, result: Parameters<typeof squashAtomCommandFailure>[0]) => {
    toastManager.add({
      type: "error",
      title,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const apply = async (slugs?: ReadonlyArray<string>) => {
    if (busy) return;
    setBusy(true);
    const result = await applyCommand(runId, slugs);
    setBusy(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't apply this edit.`, result);
      return;
    }
    onChanged();
  };

  const reject = async (slugs?: ReadonlyArray<string>) => {
    if (busy) return;
    setBusy(true);
    const result = await rejectCommand(runId, slugs);
    setBusy(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't reject this edit.`, result);
      return;
    }
    onChanged();
  };

  const undo = async () => {
    if (busy) return;
    setBusy(true);
    const result = await undoCommand(runId);
    setBusy(false);
    if (result._tag === "Failure") {
      fail(gt`Couldn't undo this run.`, result);
      return;
    }
    onChanged();
  };

  return (
    <div className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4 @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:flex-1 @min-[768px]/wiki:overflow-y-auto">
      <div className="flex items-center gap-1">
        <Button size="xs" variant="ghost" aria-label={gt`Back to the wiki`} onClick={onClose}>
          <ArrowLeftIcon />
        </Button>
        <h2 className="min-w-0 flex-1 truncate font-semibold text-foreground text-sm">
          <T>Run review</T>
        </h2>
      </div>

      {state.status === "loading" ? (
        <p className="text-muted-foreground text-xs">
          <T>Loading</T>
        </p>
      ) : state.status === "error" ? (
        <p className="text-muted-foreground text-xs">
          <T>This run is not available.</T>
        </p>
      ) : state.status !== "ready" ? null : (
        <RunBody
          detail={state.detail}
          busy={busy}
          canApply={canApply}
          canReject={canReject}
          canUndo={canUndo}
          onApply={(slugs) => void apply(slugs)}
          onReject={(slugs) => void reject(slugs)}
          onUndo={() => void undo()}
        />
      )}
    </div>
  );
}

function RunBody({
  detail,
  busy,
  canApply,
  canReject,
  canUndo,
  onApply,
  onReject,
  onUndo,
}: {
  readonly detail: WikiRunDetail;
  readonly busy: boolean;
  readonly canApply: boolean;
  readonly canReject: boolean;
  readonly canUndo: boolean;
  readonly onApply: (slugs?: ReadonlyArray<string>) => void;
  readonly onReject: (slugs?: ReadonlyArray<string>) => void;
  readonly onUndo: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const pending = detail.pages.filter((page) => page.outcome === "pending");
  const findingGroups = groupFindings(detail.findings);
  const waiting = detail.pendingUnits > 0 ? detail.pendingUnits : detail.pendingClaims;
  const summary = wikiRunSummaryText(detail.run, m) ?? detail.run.summary;
  const held = detail.run.counts?.pagesHeld ?? 0;
  const skipped = detail.run.counts?.pagesSkipped ?? 0;
  const canUndoRun =
    detail.run.kind === "ingest" &&
    (detail.run.state === "applied" ||
      (detail.run.state === "planned" && (detail.run.counts?.pagesApplied ?? 0) > 0));

  return (
    <>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge size="sm" variant="outline">
          {m(WIKI_RUN_KIND_LABELS[detail.run.kind])}
        </Badge>
        <Badge size="sm" variant="secondary">
          {m(WIKI_RUN_STATE_LABELS[detail.run.state])}
        </Badge>
        {detail.run.autoApplied ? (
          <Badge size="sm" variant="success">
            {m(WIKI_RUN_AUTO_APPLIED_LABEL)}
          </Badge>
        ) : null}
        {held > 0 ? (
          <Badge size="sm" variant="warning">
            {m(WIKI_RUN_PAGES_HELD_LABEL({ count: held }))}
          </Badge>
        ) : null}
        {skipped > 0 ? (
          <Badge size="sm" variant="outline">
            {m(WIKI_RUN_PAGES_SKIPPED_LABEL({ count: skipped }))}
          </Badge>
        ) : null}
        <span className="text-muted-foreground text-xs">
          {formatRelativeTimeLabel(detail.run.createdAt, undefined, m)}
        </span>
        {summary === null ? null : (
          <span className="min-w-0 truncate text-muted-foreground text-xs">{summary}</span>
        )}
      </div>

      {pending.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1">
          <Button size="xs" disabled={busy || !canApply} onClick={() => onApply()}>
            <CheckIcon />
            <T>Approve all</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !canReject}
            onClick={() => onReject()}
          >
            <XIcon />
            <T>Reject all</T>
          </Button>
        </div>
      ) : null}

      {canUndoRun ? (
        <div className="flex items-center gap-1">
          <Button size="xs" variant="outline" disabled={busy || !canUndo} onClick={onUndo}>
            <RotateCcwIcon />
            <T>Undo this run</T>
          </Button>
        </div>
      ) : null}

      {waiting > 0 ? (
        <p className="rounded-md border border-border/60 bg-muted/40 px-2 py-1.5 text-muted-foreground text-xs">
          {detail.run.trigger === "user"
            ? gt`${{ count: waiting }} source sections are still waiting and will be retried on the next run.`
            : gt`${{ count: waiting }} source sections wait for the next run because of the daily limit.`}
        </p>
      ) : null}

      <ul className="flex flex-col gap-3">
        {detail.pages.map((page) => (
          <WikiPagePlan
            key={page.slug}
            page={page}
            busy={busy}
            canApply={canApply}
            canReject={canReject}
            onApply={onApply}
            onReject={onReject}
          />
        ))}
      </ul>

      {detail.dropped.length === 0 ? null : (
        <details className="rounded-md border border-border/50 px-2 py-1.5">
          <summary className="cursor-pointer text-foreground text-xs">
            <T>Dropped claims</T> ({detail.dropped.length})
          </summary>
          <ul className="flex flex-col gap-1 pt-1.5">
            {detail.dropped.map((dropped) => (
              <li
                key={`${dropped.reason}:${dropped.quote ?? ""}`}
                className="text-muted-foreground text-xs"
              >
                {dropped.quote === null ? null : (
                  <span className="block text-foreground italic">{dropped.quote}</span>
                )}
                <span>{dropped.reason}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {findingGroups.length === 0 ? null : (
        <section className="flex flex-col gap-1.5">
          <h3 className="font-medium text-foreground text-xs">
            <T>Findings</T>
          </h3>
          <ul className="flex flex-col gap-1.5">
            {findingGroups.map(([kind, findings]) => (
              <li key={kind} className="flex flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Badge size="sm" variant={kind === "owner_conflict" ? "warning" : "outline"}>
                    {m(WIKI_FINDING_KIND_LABELS[kind])}
                  </Badge>
                  {kind === "owner_conflict" ? (
                    <span className="text-muted-foreground text-xs">
                      <T>An owner decision was protected from a non-owner edit.</T>
                    </span>
                  ) : null}
                </div>
                <ul className="flex flex-col pl-2">
                  {findings.map((finding) => (
                    <li
                      key={`${kind}:${finding.slug ?? ""}:${finding.detail}`}
                      className="break-words text-muted-foreground text-xs"
                    >
                      {finding.detail}
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function WikiPagePlan({
  page,
  busy,
  canApply,
  canReject,
  onApply,
  onReject,
}: {
  readonly page: WikiPagePlanView;
  readonly busy: boolean;
  readonly canApply: boolean;
  readonly canReject: boolean;
  readonly onApply: (slugs?: ReadonlyArray<string>) => void;
  readonly onReject: (slugs?: ReadonlyArray<string>) => void;
}) {
  const m = useMessages();
  const lines = wikiLineDiff(page.beforeBody, page.afterBody);
  const seen = new Map<string, number>();
  const rows = lines.map((line) => {
    const base = `${line.kind}:${line.text}`;
    const occurrence = seen.get(base) ?? 0;
    seen.set(base, occurrence + 1);
    return { line, key: `${base}#${occurrence}` };
  });
  return (
    <li
      className="flex flex-col gap-2 rounded-md border border-border/60 p-2"
      data-wiki-plan={page.slug}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate font-medium text-foreground text-sm">
          {page.title}
        </span>
        {page.isNew ? (
          <Badge size="sm" variant="success">
            <T>New</T>
          </Badge>
        ) : null}
        <Badge size="sm" variant={PLAN_OUTCOME_VARIANTS[page.outcome]}>
          {m(WIKI_PLAN_OUTCOME_LABELS[page.outcome])}
        </Badge>
      </div>
      <code className="truncate font-mono text-muted-foreground text-2xs">{page.slug}</code>
      {page.summary.length === 0 ? null : (
        <p className="text-muted-foreground text-xs">{page.summary}</p>
      )}
      {page.problems.length === 0 ? null : (
        <ul className="flex flex-col gap-0.5">
          {page.problems.map((problem) => (
            <li key={`${page.slug}:${problem}`} className="text-destructive text-xs">
              {problem}
            </li>
          ))}
        </ul>
      )}
      <div className="max-h-72 overflow-auto rounded-md border border-border/50 font-mono text-2xs">
        {rows.map(({ line, key }) => (
          <div
            key={key}
            data-wiki-diff={line.kind}
            className={
              line.kind === "add"
                ? "whitespace-pre-wrap break-all bg-success/10 px-2 text-success-foreground"
                : line.kind === "remove"
                  ? "whitespace-pre-wrap break-all bg-destructive/10 px-2 text-destructive-foreground line-through"
                  : "whitespace-pre-wrap break-all px-2 text-muted-foreground"
            }
          >
            {line.text.length === 0 ? " " : line.text}
          </div>
        ))}
      </div>
      {page.citations.length === 0 ? null : (
        <ul className="flex flex-col gap-1">
          {page.citations.map((citation) => (
            <PlanCitation key={citation.claimId} citation={citation} />
          ))}
        </ul>
      )}
      {page.outcome === "pending" && page.heldReason !== undefined ? (
        <div className="flex flex-col gap-0.5 rounded-md border border-warning/40 bg-warning/8 px-2 py-1.5 text-xs">
          <p className="font-medium text-foreground">{m(WIKI_PAGE_HELD_TITLE)}</p>
          <p className="text-muted-foreground">
            {m(WIKI_PAGE_HELD_REASON_LABELS[page.heldReason])}
          </p>
        </div>
      ) : null}
      {page.outcome === "pending" ? (
        <div className="flex items-center gap-1">
          <Button size="xs" disabled={busy || !canApply} onClick={() => onApply([page.slug])}>
            <CheckIcon />
            <T>Approve</T>
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={busy || !canReject}
            onClick={() => onReject([page.slug])}
          >
            <XIcon />
            <T>Reject</T>
          </Button>
        </div>
      ) : null}
    </li>
  );
}

function PlanCitation({ citation }: { readonly citation: WikiCitation }) {
  const m = useMessages();
  return (
    <li className="flex flex-col gap-0.5 text-xs">
      <blockquote className="border-s-2 border-border/60 ps-2 text-foreground italic">
        {citation.quote}
      </blockquote>
      <span className="text-muted-foreground">
        {m(WIKI_SOURCE_KIND_LABELS[citation.sourceKind])} ·{" "}
        {m(WIKI_SOURCE_ORIGIN_LABELS[citation.sourceOrigin])} · {citation.sourceRef}
      </span>
    </li>
  );
}
