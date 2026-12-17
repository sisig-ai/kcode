import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type {
  EnvironmentId,
  MemoryConsolidationRunSummary,
  SuiteId,
  SuiteMemoryOrigin,
} from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, part, plural, T, useGT, useMessages, type Msg } from "gt-react";
import { useEffect, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { MemoriesPanel, type KnowledgeMemoriesSource } from "../knowledge/MemoriesPanel";
import { MEMORY_RUN_STATE_LABELS, MemoryCleanupReviewDialog } from "./MemoryCleanupReviewDialog";

const SUITE_MEMORY_ORIGIN_LABELS: Record<SuiteMemoryOrigin, string | Msg> = {
  owner: msg("You"),
  coordinator: msg("Suite agent"),
  member: msg("Thread"),
};

export function SuiteMemoriesPanel({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const writeMemory = useAtomCommand(suiteCommands.writeSuiteMemory, { reportFailure: false });
  const undoMemory = useAtomCommand(suiteCommands.undoSuiteMemory, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, {
    reportFailure: false,
  });
  const canCorrect = useAtomValue(suiteCommands.writeSuiteMemory.permissionAtom(environmentId));
  const canUndo = useAtomValue(suiteCommands.undoSuiteMemory.permissionAtom(environmentId));
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const suiteId = suite.id;
  const loadMemories = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["loadMemories"]>[0]) =>
      listMemories({ environmentId, input: { suiteId, ...input } }),
  );
  const saveMemory = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["writeMemory"]>[0]) =>
      writeMemory({ environmentId, input: { suiteId, ...input } }),
  );
  const removeMemory = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["forgetMemory"]>[0]) =>
      forgetMemory({ environmentId, input: { suiteId, ...input } }),
  );
  const restoreMemory = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["undoMemory"]>[0]) =>
      undoMemory({ environmentId, input: { suiteId, ...input } }),
  );
  const source: KnowledgeMemoriesSource = {
    environmentId,
    scopeKey: suite.id,
    memoryVersion: suite.memoryStamp ?? suite.memoryCount,
    filterPlaceholder: gt`Filter memories`,
    emptyText: <T>No memories yet. The Suite agent saves decisions and facts here.</T>,
    errorText: <T>I couldn't load this Suite's memories.</T>,
    originLabels: SUITE_MEMORY_ORIGIN_LABELS,
    canCorrect,
    canUndo,
    canForget,
    loadMemories,
    writeMemory: saveMemory,
    forgetMemory: removeMemory,
    undoMemory: restoreMemory,
    footer: <CleanupRunsSection environmentId={environmentId} suiteId={suiteId} />,
  };
  return <MemoriesPanel source={source} />;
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
