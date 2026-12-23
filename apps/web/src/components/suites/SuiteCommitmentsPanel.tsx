import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type {
  EnvironmentId,
  SuiteCommitment,
  SuiteCommitmentState,
  SuiteMemoryEntry,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages, Var, type Msg } from "gt-react";
import {
  CheckIcon,
  PencilIcon,
  Trash2Icon,
  TriangleAlertIcon,
  Undo2Icon,
  XIcon,
} from "lucide-react";
import { useRef, useState, type ReactNode } from "react";

import { cn } from "~/lib/utils";
import { formatUpcomingTimestamp } from "~/timestampFormat";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { InlineProse } from "../knowledge/InlineProse";
import { Knowledge } from "../knowledge/KnowledgeSlots";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { SuiteListFilter, SuiteListMore } from "./SuiteListMore";
import { SuitePanelHeader } from "./SuitePanelHeader";
import { useSuiteMemoryEntries } from "./useSuiteMemoryEntries";

const COMMITMENT_STATE_LABELS: Record<SuiteCommitmentState, string | Msg> = {
  open: msg({ context: "commitment state" })`Open`,
  ready_for_review: msg("Ready for review"),
  waiting_user: msg("Waiting on you"),
  done: msg({ context: "commitment state" })`Done`,
  dropped: msg({ context: "commitment state" })`Dropped`,
};

const COMMITMENT_STATE_VARIANTS: Record<
  SuiteCommitmentState,
  "outline" | "info" | "warning" | "success" | "secondary"
> = {
  open: "outline",
  ready_for_review: "info",
  waiting_user: "warning",
  done: "success",
  dropped: "secondary",
};

/** What the user should act on first: what waits on them, then reviews, then the rest. */
const OPEN_STATE_RANK: Record<SuiteCommitmentState, number> = {
  waiting_user: 0,
  ready_for_review: 1,
  open: 2,
  done: 3,
  dropped: 4,
};

export function isClosedCommitment(commitment: SuiteCommitment): boolean {
  return commitment.state === "done" || commitment.state === "dropped";
}

function timestampOf(isoDate: string | null): number {
  if (isoDate === null) return Number.NaN;
  return Date.parse(isoDate);
}

/** Missing and unparseable dates sort last, so a commitment without a due date never leads. */
function dueAtOf(commitment: SuiteCommitment): number {
  const dueAt = timestampOf(commitment.dueAt);
  return Number.isNaN(dueAt) ? Number.POSITIVE_INFINITY : dueAt;
}

function closedAtOf(commitment: SuiteCommitment): number {
  const closedAt = timestampOf(commitment.closedAt);
  return Number.isNaN(closedAt) ? Number.NEGATIVE_INFINITY : closedAt;
}

function compareOpen(left: SuiteCommitment, right: SuiteCommitment): number {
  const byState = OPEN_STATE_RANK[left.state] - OPEN_STATE_RANK[right.state];
  if (byState !== 0) return byState;
  const byDueAt = dueAtOf(left) - dueAtOf(right);
  if (byDueAt !== 0) return byDueAt;
  return right.createdAt.localeCompare(left.createdAt);
}

function compareClosed(left: SuiteCommitment, right: SuiteCommitment): number {
  const byClosedAt = closedAtOf(right) - closedAtOf(left);
  if (byClosedAt !== 0) return byClosedAt;
  return right.updatedAt.localeCompare(left.updatedAt);
}

/** How many rows each group shows before it offers or auto-loads more. */
const COMMITMENT_PAGE_SIZE = 10;
const COMMITMENT_PAGE_STEP = 20;

/** The filter searches every commitment the Suite holds, not the page on screen. */
function commitmentMatches(commitment: SuiteCommitment, query: string): boolean {
  return [
    commitment.outcome,
    commitment.doneWhen,
    commitment.evidence ?? "",
    commitment.resolution ?? "",
    commitment.flag ?? "",
    commitment.owner,
    ...commitment.reliesOn,
  ]
    .join(" ")
    .toLowerCase()
    .includes(query);
}

export function SuiteCommitmentsPanel({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateCommitment = useAtomCommand(suiteCommands.updateSuiteCommitment, {
    reportFailure: false,
  });
  const writeMemory = useAtomCommand(suiteCommands.writeSuiteMemory, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const canUpdate = useAtomValue(suiteCommands.updateSuiteCommitment.permissionAtom(environmentId));
  const canCorrect = useAtomValue(suiteCommands.writeSuiteMemory.permissionAtom(environmentId));
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const memories = useSuiteMemoryEntries(environmentId, suite);
  const suiteId = suite.id;
  const [filter, setFilter] = useState("");
  const [openLimit, setOpenLimit] = useState(COMMITMENT_PAGE_SIZE);
  const [closedLimit, setClosedLimit] = useState(COMMITMENT_PAGE_SIZE);

  const entryByKey = new Map<string, SuiteMemoryEntry>(
    memories.state.status === "ready"
      ? memories.state.entries.map((entry) => [entry.key, entry])
      : [],
  );

  const open: Array<SuiteCommitment> = [];
  const closed: Array<SuiteCommitment> = [];
  for (const commitment of suite.commitments) {
    (isClosedCommitment(commitment) ? closed : open).push(commitment);
  }
  open.sort(compareOpen);
  closed.sort(compareClosed);

  const filtering = filter.trim().length > 0;
  const query = filter.trim().toLowerCase();
  const matching = filtering
    ? {
        open: open.filter((commitment) => commitmentMatches(commitment, query)),
        closed: closed.filter((commitment) => commitmentMatches(commitment, query)),
      }
    : { open, closed };
  const openRows = matching.open.slice(0, openLimit);
  const closedRows = matching.closed.slice(0, closedLimit);

  const changeFilter = (value: string) => {
    setFilter(value);
    setOpenLimit(COMMITMENT_PAGE_SIZE);
    setClosedLimit(COMMITMENT_PAGE_SIZE);
  };

  const setState = async (commitment: SuiteCommitment, state: SuiteCommitmentState) => {
    const result = await updateCommitment({
      environmentId,
      input: { suiteId, commitmentId: commitment.id, state },
    });
    if (result._tag === "Success") return;
    toastManager.add({
      type: "error",
      title: gt`Couldn't update that commitment.`,
      description:
        thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
    });
  };

  const correctMemory = async (key: string, text: string): Promise<boolean> => {
    const kind = entryByKey.get(key)?.kind;
    const result = await writeMemory({
      environmentId,
      input: { suiteId, key, text, ...(kind === undefined ? {} : { kind }) },
    });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't save that correction.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return false;
    }
    memories.reload();
    return true;
  };

  const forgetMemoryOf = async (key: string): Promise<boolean> => {
    const result = await forgetMemory({ environmentId, input: { suiteId, key } });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't forget that memory.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return false;
    }
    memories.reload();
    return true;
  };

  return (
    <div className="@container/commitments flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader
        title={<T>Commitments</T>}
        {...(matching.open.length === 0 ? {} : { count: matching.open.length })}
      />
      {suite.commitments.length === 0 ? (
        <div className="mx-auto flex w-full max-w-3xl flex-col">
          <Knowledge.Note>
            <T>No commitments yet. The Suite agent tracks what it promised here.</T>
          </Knowledge.Note>
        </div>
      ) : (
        <>
          <div className="mx-auto flex w-full max-w-3xl flex-col">
            <SuiteListFilter
              value={filter}
              onValueChange={changeFilter}
              placeholder={gt`Filter commitments`}
            />
          </div>
          {matching.open.length === 0 && matching.closed.length === 0 ? (
            <div className="mx-auto flex w-full max-w-3xl flex-col">
              <Knowledge.Note>
                {filtering ? (
                  <T>No matches</T>
                ) : (
                  <T>Nothing is open. Every commitment here is done or dropped.</T>
                )}
              </Knowledge.Note>
            </div>
          ) : (
            /* oxlint-disable-next-line kcode/require-centered-scroll-gutter -- the gutter is only needed when the panel is wide enough to center the column beside the pane */
            <div className="@min-[48rem]/commitments:scrollbar-gutter-both flex min-h-0 flex-1 flex-col overflow-y-auto">
              <div className="mx-auto flex w-full max-w-3xl flex-1 flex-col">
                {matching.open.length === 0 ? (
                  <Knowledge.Note>
                    <T>Nothing is open. Every commitment here is done or dropped.</T>
                  </Knowledge.Note>
                ) : (
                  <>
                    <Knowledge.Heading count={matching.open.length}>
                      {gt({
                        context: "commitments group heading: not yet done, adjective",
                      })`Open`}
                    </Knowledge.Heading>
                    <ul className="flex flex-col divide-y divide-border/50">
                      {openRows.map((commitment) => (
                        <CommitmentRow
                          key={commitment.id}
                          commitment={commitment}
                          suiteEnvironmentId={environmentId}
                          canUpdate={canUpdate}
                          canCorrect={canCorrect}
                          canForget={canForget}
                          entryByKey={entryByKey}
                          onSetState={(state) => void setState(commitment, state)}
                          onCorrect={correctMemory}
                          onForget={forgetMemoryOf}
                        />
                      ))}
                    </ul>
                    <SuiteListMore
                      hasMore={matching.open.length > openLimit}
                      loading={false}
                      onLoadMore={() => setOpenLimit((limit) => limit + COMMITMENT_PAGE_STEP)}
                    />
                  </>
                )}
                {matching.closed.length === 0 ? null : (
                  <>
                    <Knowledge.Heading count={matching.closed.length}>
                      <T>Closed</T>
                    </Knowledge.Heading>
                    <ul className="flex flex-col divide-y divide-border/50">
                      {closedRows.map((commitment) => (
                        <CommitmentRow
                          key={commitment.id}
                          commitment={commitment}
                          suiteEnvironmentId={environmentId}
                          canUpdate={canUpdate}
                          canCorrect={canCorrect}
                          canForget={canForget}
                          entryByKey={entryByKey}
                          onSetState={(state) => void setState(commitment, state)}
                          onCorrect={correctMemory}
                          onForget={forgetMemoryOf}
                        />
                      ))}
                    </ul>
                    <SuiteListMore
                      hasMore={matching.closed.length > closedLimit}
                      loading={false}
                      onLoadMore={() => setClosedLimit((limit) => limit + COMMITMENT_PAGE_STEP)}
                    />
                  </>
                )}
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CommitmentDetail({
  label,
  children,
}: {
  readonly label: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <>
      <dt className="whitespace-nowrap text-muted-foreground">{label}</dt>
      <dd className="min-w-0 wrap-anywhere text-foreground">{children}</dd>
    </>
  );
}

function CommitmentRow({
  commitment,
  suiteEnvironmentId,
  canUpdate,
  canCorrect,
  canForget,
  entryByKey,
  onSetState,
  onCorrect,
  onForget,
}: {
  readonly commitment: SuiteCommitment;
  readonly suiteEnvironmentId: EnvironmentId;
  readonly canUpdate: boolean;
  readonly canCorrect: boolean;
  readonly canForget: boolean;
  readonly entryByKey: ReadonlyMap<string, SuiteMemoryEntry>;
  readonly onSetState: (state: SuiteCommitmentState) => void;
  readonly onCorrect: (key: string, text: string) => Promise<boolean>;
  readonly onForget: (key: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const nowMinute = useNowMinute();
  const [correctingKey, setCorrectingKey] = useState<string | null>(null);
  const [correction, setCorrection] = useState("");
  const [forgettingKey, setForgettingKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const correctionTriggerRef = useRef<HTMLButtonElement | null>(null);

  const threadRef =
    commitment.threadId === null
      ? null
      : scopeThreadRef(commitment.threadEnvironmentId ?? suiteEnvironmentId, commitment.threadId);
  const threadShell = useQuietThreadShell(threadRef);
  const threadTitle = threadShell?.title.trim() ?? "";
  const closed = isClosedCommitment(commitment);
  const due =
    commitment.dueAt === null
      ? null
      : formatUpcomingTimestamp(commitment.dueAt, timestampFormat, undefined, undefined, m);
  const dueAtMs = commitment.dueAt === null ? null : Date.parse(commitment.dueAt);
  const nowMs = Date.parse(`${nowMinute}:00.000Z`);
  const overdue = !closed && dueAtMs !== null && !Number.isNaN(dueAtMs) && dueAtMs < nowMs;
  const doneWhen = commitment.doneWhen.trim().length > 0 ? commitment.doneWhen : null;
  const evidence =
    commitment.evidence !== null && commitment.evidence.trim().length > 0
      ? commitment.evidence
      : null;
  const resolution =
    commitment.resolution !== null && commitment.resolution.trim().length > 0
      ? commitment.resolution
      : null;
  const detail = evidence ?? resolution;
  const detailLabel = evidence !== null ? <T>Evidence:</T> : <T>Resolution:</T>;
  const flag =
    commitment.flag !== null && commitment.flag.trim().length > 0 ? commitment.flag : null;
  const threadVisible = threadRef !== null && threadTitle.length > 0;

  const openThread = () => {
    if (threadRef === null) return;
    if (threadRef.environmentId !== suiteEnvironmentId) {
      void navigate({
        to: "/linked/$viaEnvironmentId/$linkedEnvironmentId/$linkedThreadId",
        params: {
          viaEnvironmentId: suiteEnvironmentId,
          linkedEnvironmentId: threadRef.environmentId,
          linkedThreadId: threadRef.threadId,
        },
      });
      return;
    }
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(threadRef) });
  };

  const startCorrecting = (key: string, trigger: HTMLButtonElement) => {
    const entry = entryByKey.get(key);
    if (entry === undefined) return;
    correctionTriggerRef.current = trigger;
    setForgettingKey(null);
    setCorrection(entry.text);
    setCorrectingKey(key);
  };

  const closeCorrection = () => {
    setCorrectingKey(null);
    setCorrection("");
    correctionTriggerRef.current?.focus();
    correctionTriggerRef.current = null;
  };

  const saveCorrection = async () => {
    if (correctingKey === null || saving || correction.trim().length === 0 || !canCorrect) {
      return;
    }
    setSaving(true);
    const saved = await onCorrect(correctingKey, correction.trim());
    setSaving(false);
    if (!saved) return;
    closeCorrection();
  };

  const confirmForget = async () => {
    if (forgettingKey === null) return;
    setSaving(true);
    const forgotten = await onForget(forgettingKey);
    setSaving(false);
    if (!forgotten) return;
    setForgettingKey(null);
  };

  const actionButtonClassName =
    "opacity-0 transition-opacity group-hover/key:opacity-100 group-focus-within/key:opacity-100 pointer-coarse:opacity-100";

  return (
    <Knowledge.Card data-suite-commitment="">
      <Knowledge.CardHeader className="items-start">
        <Badge size="sm" variant={COMMITMENT_STATE_VARIANTS[commitment.state]}>
          {m(COMMITMENT_STATE_LABELS[commitment.state])}
        </Badge>
        {due === null ? null : (
          <span
            className={cn(
              "min-w-0 flex-1 wrap-anywhere text-2xs tabular-nums",
              overdue ? "font-medium text-warning-foreground" : "text-muted-foreground",
            )}
          >
            {overdue ? (
              <T>
                Overdue: <Var>{due}</Var>
              </T>
            ) : (
              <T>
                Due <Var>{due}</Var>
              </T>
            )}
          </span>
        )}
        <Knowledge.CardActions>
          {closed ? (
            <SharedTooltipTrigger
              render={
                <Button
                  size="icon-xs"
                  variant="outline"
                  disabled={!canUpdate}
                  onClick={() => onSetState("open")}
                />
              }
              label={<T>Reopen</T>}
            >
              <Undo2Icon aria-hidden />
              <span className="sr-only">
                <T>Reopen</T>
              </span>
            </SharedTooltipTrigger>
          ) : (
            <>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="outline"
                    disabled={!canUpdate}
                    onClick={() => onSetState("done")}
                  />
                }
                label={<T>Mark done</T>}
              >
                <CheckIcon aria-hidden />
                <span className="sr-only">
                  <T>Mark done</T>
                </span>
              </SharedTooltipTrigger>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    disabled={!canUpdate}
                    onClick={() => onSetState("dropped")}
                  />
                }
                label={<T>Drop</T>}
              >
                <XIcon aria-hidden />
                <span className="sr-only">
                  <T>Drop</T>
                </span>
              </SharedTooltipTrigger>
            </>
          )}
        </Knowledge.CardActions>
      </Knowledge.CardHeader>
      <Knowledge.Prose
        text={commitment.outcome}
        className={closed ? "text-muted-foreground" : "font-normal text-foreground"}
      />
      {doneWhen === null &&
      detail === null &&
      flag === null &&
      !threadVisible &&
      commitment.reliesOn.length === 0 ? null : (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] items-start gap-x-1.5 gap-y-1 text-xs">
          {doneWhen === null ? null : (
            <CommitmentDetail label={<T>Done when:</T>}>
              <span className="whitespace-pre-wrap">
                <InlineProse text={doneWhen} />
              </span>
            </CommitmentDetail>
          )}
          {detail === null ? null : (
            <CommitmentDetail label={detailLabel}>
              <span className="whitespace-pre-wrap">
                <InlineProse text={detail} />
              </span>
            </CommitmentDetail>
          )}
          {flag === null ? null : (
            <CommitmentDetail label={<T>Flag:</T>}>
              <span className="flex min-w-0 items-start gap-1">
                <TriangleAlertIcon
                  aria-hidden
                  className="mt-0.5 size-3 shrink-0 text-warning-foreground"
                />
                <span className="min-w-0 whitespace-pre-wrap">
                  <InlineProse text={flag} />
                </span>
              </span>
            </CommitmentDetail>
          )}
          {threadVisible ? (
            <CommitmentDetail label={<T>Thread:</T>}>
              <SharedTooltipTrigger
                render={
                  <Button
                    size="micro"
                    variant="link"
                    className="max-w-full justify-start"
                    onClick={openThread}
                  />
                }
                label={threadTitle}
              >
                <span className="min-w-0 truncate">{threadTitle}</span>
              </SharedTooltipTrigger>
            </CommitmentDetail>
          ) : null}
          {commitment.reliesOn.length === 0 ? null : (
            <CommitmentDetail label={<T>Relies on:</T>}>
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  {commitment.reliesOn.map((key) => {
                    const correctLabel = gt`Correct ${{ key }}`;
                    const forgetLabel = gt`Forget ${{ key }}`;
                    const hasActions = entryByKey.has(key);
                    return (
                      <span
                        key={key}
                        className={cn(
                          "group/key relative flex max-w-full min-w-0 items-center rounded-sm border border-border/60 py-px pr-1.5 pl-1.5",
                          hasActions && "pointer-coarse:pr-10",
                        )}
                      >
                        <Knowledge.Key value={key} className="leading-4" />
                        {hasActions ? (
                          <span
                            className={cn(
                              "absolute inset-y-0 end-0 flex items-center gap-0.5 rounded-sm bg-background ps-1 pe-0.5 pointer-events-none group-hover/key:pointer-events-auto group-focus-within/key:pointer-events-auto pointer-coarse:pointer-events-auto",
                              actionButtonClassName,
                            )}
                          >
                            <SharedTooltipTrigger
                              render={
                                <Button
                                  size="icon-tiny"
                                  variant="ghost"
                                  aria-label={correctLabel}
                                  disabled={!canCorrect}
                                  onClick={(event) => startCorrecting(key, event.currentTarget)}
                                />
                              }
                              label={correctLabel}
                            >
                              <PencilIcon aria-hidden />
                            </SharedTooltipTrigger>
                            <SharedTooltipTrigger
                              render={
                                <Button
                                  size="icon-tiny"
                                  variant="ghost"
                                  aria-label={forgetLabel}
                                  disabled={!canForget}
                                  onClick={() => {
                                    setCorrectingKey(null);
                                    setForgettingKey(key);
                                  }}
                                />
                              }
                              label={forgetLabel}
                            >
                              <Trash2Icon aria-hidden />
                            </SharedTooltipTrigger>
                          </span>
                        ) : null}
                      </span>
                    );
                  })}
                </div>
                {correctingKey === null ? null : (
                  <div className="flex min-w-0 flex-col gap-1">
                    <Textarea
                      size="sm"
                      rows={2}
                      value={correction}
                      aria-label={gt`Correction for ${{ key: correctingKey }}`}
                      autoFocus
                      onChange={(event) => setCorrection(event.target.value)}
                      onKeyDown={(event) => {
                        if (event.nativeEvent.isComposing) return;
                        if (event.key === "Escape") {
                          event.preventDefault();
                          event.stopPropagation();
                          closeCorrection();
                          return;
                        }
                        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                          event.preventDefault();
                          void saveCorrection();
                        }
                      }}
                    />
                    <div className="flex items-center justify-end gap-1">
                      <Button size="micro" variant="ghost" onClick={closeCorrection}>
                        <T>Cancel</T>
                      </Button>
                      <Button
                        size="micro"
                        disabled={saving || correction.trim().length === 0 || !canCorrect}
                        onClick={() => void saveCorrection()}
                      >
                        <T>Save</T>
                      </Button>
                    </div>
                  </div>
                )}
                {forgettingKey === null ? null : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <p className="min-w-0 flex-1 text-foreground text-xs">
                      <T>Forget this memory?</T>
                    </p>
                    <Button size="micro" variant="ghost" onClick={() => setForgettingKey(null)}>
                      <T>Cancel</T>
                    </Button>
                    <Button
                      size="micro"
                      variant="destructive"
                      disabled={saving || !canForget}
                      onClick={() => void confirmForget()}
                    >
                      <T>Forget</T>
                    </Button>
                  </div>
                )}
              </div>
            </CommitmentDetail>
          )}
        </dl>
      )}
    </Knowledge.Card>
  );
}
