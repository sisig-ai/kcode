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
import { CheckIcon, PencilIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react";
import { useState } from "react";

import { formatUpcomingTimestamp } from "~/timestampFormat";
import { useClientSettings } from "../../hooks/useSettings";
import { useQuietThreadShell } from "../../state/entities";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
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
    <div className="flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader title={<T>Commitments</T>} />
      {suite.commitments.length === 0 ? (
        <p className="px-3 py-4 text-muted-foreground text-xs">
          <T>No commitments yet. The Suite agent tracks what it promised here.</T>
        </p>
      ) : (
        <>
          <SuiteListFilter
            value={filter}
            onValueChange={changeFilter}
            placeholder={gt`Filter commitments`}
          />
          {matching.open.length === 0 && matching.closed.length === 0 ? (
            <p className="px-3 py-4 text-muted-foreground text-xs">
              {filtering ? (
                <T>No matches</T>
              ) : (
                <T>Nothing is open. Every commitment here is done or dropped.</T>
              )}
            </p>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
              {matching.open.length === 0 ? (
                <p className="px-3 py-4 text-muted-foreground text-xs">
                  <T>Nothing is open. Every commitment here is done or dropped.</T>
                </p>
              ) : (
                <>
                  <p className="flex items-center justify-between px-3 pt-3 pb-1 font-medium text-muted-foreground text-xs">
                    <span>{gt({
                      context: "commitments group heading: not yet done, adjective",
                    })`Open`}</span>
                    <span className="tabular-nums">{matching.open.length}</span>
                  </p>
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
                  <p className="flex items-center justify-between px-3 pt-3 pb-1 font-medium text-muted-foreground text-xs">
                    <span>
                      <T>Closed</T>
                    </span>
                    <span className="tabular-nums">{matching.closed.length}</span>
                  </p>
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
          )}
        </>
      )}
    </div>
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
  const [correctingKey, setCorrectingKey] = useState<string | null>(null);
  const [correction, setCorrection] = useState("");
  const [forgettingKey, setForgettingKey] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const threadRef =
    commitment.threadId === null
      ? null
      : scopeThreadRef(commitment.threadEnvironmentId ?? suiteEnvironmentId, commitment.threadId);
  const threadShell = useQuietThreadShell(threadRef);
  const threadTitle = threadShell?.title.trim() ?? "";
  const due =
    commitment.dueAt === null
      ? null
      : formatUpcomingTimestamp(commitment.dueAt, timestampFormat, undefined, undefined, m);
  const detail =
    commitment.evidence !== null && commitment.evidence.length > 0
      ? commitment.evidence
      : commitment.resolution;
  const closed = isClosedCommitment(commitment);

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

  const startCorrecting = (key: string) => {
    const entry = entryByKey.get(key);
    if (entry === undefined) return;
    setForgettingKey(null);
    setCorrection(entry.text);
    setCorrectingKey(key);
  };

  const saveCorrection = async () => {
    if (correctingKey === null) return;
    setSaving(true);
    const saved = await onCorrect(correctingKey, correction.trim());
    setSaving(false);
    if (!saved) return;
    setCorrectingKey(null);
    setCorrection("");
  };

  const confirmForget = async () => {
    if (forgettingKey === null) return;
    setSaving(true);
    const forgotten = await onForget(forgettingKey);
    setSaving(false);
    if (!forgotten) return;
    setForgettingKey(null);
  };

  return (
    <li className="flex flex-col gap-1.5 px-3 py-2" data-suite-commitment="">
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <span className="min-w-0 flex-1 break-words font-medium text-foreground text-xs">
          {commitment.outcome}
        </span>
        <Badge size="sm" variant={COMMITMENT_STATE_VARIANTS[commitment.state]}>
          {m(COMMITMENT_STATE_LABELS[commitment.state])}
        </Badge>
      </div>
      <p className="break-words text-muted-foreground text-xs">
        <T>
          Done when: <Var>{commitment.doneWhen}</Var>
        </T>
      </p>
      {due === null && threadRef === null ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground text-xs">
          {due === null ? null : (
            <span>
              <T>
                Due <Var>{due}</Var>
              </T>
            </span>
          )}
          {threadRef === null || threadTitle.length === 0 ? null : (
            <Button size="micro" variant="link" onClick={openThread}>
              {threadTitle}
            </Button>
          )}
        </div>
      )}
      {commitment.flag === null ? null : (
        <p className="flex items-start gap-1 text-warning-foreground text-xs">
          <TriangleAlertIcon aria-hidden className="mt-0.5 size-3 shrink-0 stroke-current" />
          <span className="min-w-0 break-words">{commitment.flag}</span>
        </p>
      )}
      {detail === null || detail.length === 0 ? null : (
        <p className="line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground text-xs">
          {detail}
        </p>
      )}
      {commitment.reliesOn.length === 0 ? null : (
        <div className="flex flex-col gap-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground text-xs">
              <T>Relies on:</T>
            </span>
            {commitment.reliesOn.map((key) => (
              <span
                key={key}
                className="inline-flex items-center gap-0.5 rounded-sm border border-border/60 pr-0.5 pl-1.5"
              >
                <span className="min-w-0 truncate text-foreground text-xs">{key}</span>
                {entryByKey.has(key) ? (
                  <>
                    <Button
                      size="icon-tiny"
                      variant="ghost"
                      aria-label={gt`Correct ${{ key }}`}
                      disabled={!canCorrect}
                      onClick={() => startCorrecting(key)}
                    >
                      <PencilIcon />
                    </Button>
                    <Button
                      size="icon-tiny"
                      variant="ghost"
                      aria-label={gt`Forget ${{ key }}`}
                      disabled={!canForget}
                      onClick={() => {
                        setCorrectingKey(null);
                        setForgettingKey(key);
                      }}
                    >
                      <Trash2Icon />
                    </Button>
                  </>
                ) : null}
              </span>
            ))}
          </div>
          {correctingKey === null ? null : (
            <div className="flex flex-col gap-1">
              <Input
                size="compact"
                value={correction}
                aria-label={gt`Correction for ${{ key: correctingKey }}`}
                onChange={(event) => setCorrection(event.target.value)}
              />
              <div className="flex items-center justify-end gap-1">
                <Button size="micro" variant="ghost" onClick={() => setCorrectingKey(null)}>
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
      )}
      <div className="flex flex-wrap items-center gap-1">
        {closed ? (
          <Button
            size="micro"
            variant="outline"
            disabled={!canUpdate}
            onClick={() => onSetState("open")}
          >
            <T>Reopen</T>
          </Button>
        ) : (
          <>
            <Button
              size="micro"
              variant="outline"
              disabled={!canUpdate}
              onClick={() => onSetState("done")}
            >
              <CheckIcon />
              <T>Mark done</T>
            </Button>
            <Button
              size="micro"
              variant="ghost"
              disabled={!canUpdate}
              onClick={() => onSetState("dropped")}
            >
              <T>Drop</T>
            </Button>
          </>
        )}
      </div>
    </li>
  );
}
