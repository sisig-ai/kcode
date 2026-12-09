import { scopeThreadRef } from "@kcode/client-runtime/environment";
import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type {
  EnvironmentId,
  MemoryConsolidationRunSummary,
  SuiteId,
  SuiteMemoryEntry,
  SuiteMemoryOrigin,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { PencilIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { useQuietThreadShell } from "../../state/entities";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { MEMORY_RUN_STATE_LABELS, MemoryCleanupReviewDialog } from "./MemoryCleanupReviewDialog";
import { SuiteListFilter, SuiteListMore } from "./SuiteListMore";
import { SuitePanelHeader } from "./SuitePanelHeader";
import { useSuiteMemoryPages } from "./useSuiteMemoryEntries";

const MEMORY_KIND_LABELS = {
  preference: msg("Preference"),
  project: msg("Project"),
  thread: msg("Thread"),
  fact: msg("Fact"),
};

const MEMORY_ORIGIN_LABELS: Record<SuiteMemoryOrigin, string | Msg> = {
  owner: msg("You"),
  coordinator: msg("Suite agent"),
  member: msg("Thread"),
};

const PROPOSAL_KEY_SUFFIX = "-proposal";

export function SuiteMemoriesPanel({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const m = useMessages();
  const writeMemory = useAtomCommand(suiteCommands.writeSuiteMemory, { reportFailure: false });
  const undoMemory = useAtomCommand(suiteCommands.undoSuiteMemory, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const canCorrect = useAtomValue(suiteCommands.writeSuiteMemory.permissionAtom(environmentId));
  const canUndo = useAtomValue(suiteCommands.undoSuiteMemory.permissionAtom(environmentId));
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const [filter, setFilter] = useState("");
  const memories = useSuiteMemoryPages(environmentId, suite, filter);
  const suiteId = suite.id;

  const correct = async (entry: SuiteMemoryEntry, text: string): Promise<boolean> => {
    const result = await writeMemory({
      environmentId,
      input: { suiteId, key: entry.key, text, kind: entry.kind },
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

  const undo = async (key: string) => {
    const result = await undoMemory({ environmentId, input: { suiteId, key } });
    if (result._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: gt`Couldn't undo that change.`,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Try again in a moment.`,
      });
      return;
    }
    memories.reload();
  };

  const forget = async (key: string): Promise<boolean> => {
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

  if (
    memories.state.status === "loading" ||
    memories.state.status === "error" ||
    memories.state.entries.length === 0
  ) {
    const filtering = filter.trim().length > 0;
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <SuitePanelHeader title={<T>Memories</T>} />
        <SuiteListFilter
          value={filter}
          onValueChange={setFilter}
          placeholder={gt`Filter memories`}
        />
        <p className="px-3 py-4 text-muted-foreground text-xs">
          {memories.state.status === "loading" ? (
            <T>Loading</T>
          ) : memories.state.status === "error" ? (
            <T>I couldn't load this Suite's memories.</T>
          ) : filtering ? (
            <T>No matches</T>
          ) : (
            <T>No memories yet. The Suite agent saves decisions and facts here.</T>
          )}
        </p>
        <CleanupRunsSection environmentId={environmentId} suiteId={suiteId} />
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader title={<T>Memories</T>} />
      <SuiteListFilter value={filter} onValueChange={setFilter} placeholder={gt`Filter memories`} />
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <ul className="flex flex-col divide-y divide-border/50">
          {memories.state.entries.map((entry) => (
            <SuiteMemoryRow
              key={entry.key}
              entry={entry}
              environmentId={environmentId}
              canCorrect={canCorrect}
              canUndo={canUndo}
              canForget={canForget}
              onCorrect={correct}
              onUndo={(key) => void undo(key)}
              onForget={forget}
            />
          ))}
        </ul>
        <SuiteListMore
          hasMore={memories.state.hasMore}
          loading={memories.loadingMore}
          onLoadMore={memories.loadMore}
        />
        <CleanupRunsSection environmentId={environmentId} suiteId={suiteId} />
      </div>
    </div>
  );
}

type CleanupRunsState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly runs: ReadonlyArray<MemoryConsolidationRunSummary> };

function CleanupRunsSection({
  environmentId,
  suiteId,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
}) {
  const gt = useGT();
  const m = useMessages();
  const listRuns = useAtomCommand(suiteCommands.listMemoryConsolidationRuns, {
    reportFailure: false,
  });
  const [state, setState] = useState<CleanupRunsState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's cleanup runs from the server when the scope changes or a run changes
  useEffect(() => {
    let cancelled = false;
    void listRuns({
      environmentId,
      input: { scope: { kind: "suite", suiteId } },
    }).then((result) => {
      if (cancelled) return;
      setState(
        result._tag === "Success"
          ? { status: "ready", runs: result.value.runs }
          : { status: "error" },
      );
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a reload after a run changes re-reads the cleanup runs
  }, [environmentId, listRuns, reloadNonce, suiteId]);

  if (state.status !== "ready" || state.runs.length === 0) return null;
  const runs = state.runs.slice(0, 10);

  return (
    <div className="flex flex-col">
      <p className="px-3 pt-3 pb-1 font-medium text-muted-foreground text-xs">
        <T>Cleanup runs</T>
      </p>
      <ul className="flex flex-col divide-y divide-border/50">
        {runs.map((run) => (
          <li key={run.runId}>
            <button
              type="button"
              onClick={() => setSelectedRunId(run.runId)}
              className="flex w-full min-w-0 cursor-pointer flex-col gap-0.5 px-3 py-2 text-left focus-visible:outline-2 focus-visible:outline-ring"
            >
              <span className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="font-medium text-foreground text-xs">{run.localDate}</span>
                <Badge size="sm" variant="outline">
                  {m(MEMORY_RUN_STATE_LABELS[run.state])}
                </Badge>
              </span>
              <span className="text-muted-foreground text-xs">
                {gt`${{ applied: run.appliedCount }} applied · ${plural(
                  { proposals: run.proposalCount },
                  {
                    one: part`${{ proposals: run.proposalCount }} proposal`,
                    other: part`${{ proposals: run.proposalCount }} proposals`,
                  },
                )} · ${{ dropped: run.droppedCount }} dropped`}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {selectedRunId === null ? null : (
        <MemoryCleanupReviewDialog
          environmentId={environmentId}
          runId={selectedRunId}
          onClose={() => setSelectedRunId(null)}
          onChanged={() => setReloadNonce((nonce) => nonce + 1)}
        />
      )}
    </div>
  );
}

function SuiteMemoryRow({
  entry,
  environmentId,
  canCorrect,
  canUndo,
  canForget,
  onCorrect,
  onUndo,
  onForget,
}: {
  readonly entry: SuiteMemoryEntry;
  readonly environmentId: EnvironmentId;
  readonly canCorrect: boolean;
  readonly canUndo: boolean;
  readonly canForget: boolean;
  readonly onCorrect: (entry: SuiteMemoryEntry, text: string) => Promise<boolean>;
  readonly onUndo: (key: string) => void;
  readonly onForget: (key: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const m = useMessages();
  const [correcting, setCorrecting] = useState(false);
  const [correction, setCorrection] = useState("");
  const [saving, setSaving] = useState(false);
  const origin = entry.origin ?? (entry.kind === "preference" ? "owner" : "coordinator");
  const authorRef =
    origin === "owner" || entry.updatedByThreadId === undefined || entry.updatedByThreadId === null
      ? null
      : scopeThreadRef(environmentId, entry.updatedByThreadId);
  const authorShell = useQuietThreadShell(authorRef);
  const author = authorShell?.title.trim() ?? null;
  const date = formatRelativeTimeLabel(entry.updatedAt, undefined, m);

  const startCorrecting = () => {
    setCorrection(entry.text);
    setCorrecting(true);
  };

  const saveCorrection = async () => {
    setSaving(true);
    const saved = await onCorrect(entry, correction.trim());
    setSaving(false);
    if (!saved) return;
    setCorrecting(false);
    setCorrection("");
  };

  return (
    <li className="flex flex-col gap-1 px-3 py-2">
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 truncate font-medium text-foreground text-xs">
              {entry.key}
            </span>
            <Badge size="sm" variant="outline">
              {m(MEMORY_KIND_LABELS[entry.kind])}
            </Badge>
            <Badge size="sm" variant="secondary">
              {m(MEMORY_ORIGIN_LABELS[origin])}
            </Badge>
            {entry.key.endsWith(PROPOSAL_KEY_SUFFIX) ? (
              <Badge size="sm" variant="warning">
                <T>Proposal</T>
              </Badge>
            ) : null}
          </div>
          {correcting ? null : (
            <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs">
              {entry.text}
            </p>
          )}
          {correcting ? null : (
            <p className="text-muted-foreground text-xs opacity-70">
              {author === null || author.length === 0 ? date : gt`${{ author }} · ${{ date }}`}
            </p>
          )}
        </div>
        {correcting ? null : (
          <div className="flex shrink-0 items-center">
            {entry.versions === undefined || entry.versions <= 0 ? null : (
              <Button
                size="xs"
                variant="ghost"
                aria-label={gt`Undo ${{ key: entry.key }}`}
                disabled={!canUndo}
                onClick={() => onUndo(entry.key)}
              >
                <Undo2Icon />
              </Button>
            )}
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Correct ${{ key: entry.key }}`}
              disabled={!canCorrect}
              onClick={startCorrecting}
            >
              <PencilIcon />
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Forget ${{ key: entry.key }}`}
              disabled={!canForget}
              onClick={() => void onForget(entry.key)}
            >
              <Trash2Icon />
            </Button>
          </div>
        )}
      </div>
      {correcting ? (
        <div className="flex flex-col gap-1">
          <Input
            size="compact"
            value={correction}
            aria-label={gt`Correction for ${{ key: entry.key }}`}
            onChange={(event) => setCorrection(event.target.value)}
          />
          <div className="flex items-center justify-end gap-1">
            <Button size="micro" variant="ghost" onClick={() => setCorrecting(false)}>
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
      ) : null}
    </li>
  );
}
