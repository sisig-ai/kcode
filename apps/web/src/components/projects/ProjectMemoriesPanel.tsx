import type { ProjectKnowledgeSummary } from "@kcode/contracts";
import type { EnvironmentId, ProjectId, SuiteMemoryOrigin } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, type Msg } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import {
  projectKnowledgeCommands,
  projectKnowledgeQueries,
  projectKnowledgeScopeKey,
} from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { MemoriesPanel, type KnowledgeMemoriesSource } from "../knowledge/MemoriesPanel";

const PROJECT_MEMORY_ORIGIN_LABELS: Record<SuiteMemoryOrigin, string | Msg> = {
  owner: msg("You"),
  coordinator: msg("Maestro"),
  member: msg("Thread"),
};

export function ProjectMemoriesPanel({
  environmentId,
  projectId,
  summary,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly summary: ProjectKnowledgeSummary;
}) {
  const gt = useGT();
  const listMemories = useAtomQueryRunner(projectKnowledgeQueries.listMemories, {
    reportFailure: false,
    refresh: true,
  });
  const writeMemory = useAtomCommand(projectKnowledgeCommands.writeProjectMemory, {
    reportFailure: false,
  });
  const forgetMemory = useAtomCommand(projectKnowledgeCommands.forgetProjectMemory, {
    reportFailure: false,
  });
  const undoMemory = useAtomCommand(projectKnowledgeCommands.undoProjectMemory, {
    reportFailure: false,
  });
  const canCorrect = useAtomValue(
    projectKnowledgeCommands.writeProjectMemory.permissionAtom(environmentId),
  );
  const canForget = useAtomValue(
    projectKnowledgeCommands.forgetProjectMemory.permissionAtom(environmentId),
  );
  const canUndo = useAtomValue(
    projectKnowledgeCommands.undoProjectMemory.permissionAtom(environmentId),
  );
  const loadMemories = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["loadMemories"]>[0]) =>
      listMemories({ environmentId, input: { projectId, ...input } }),
  );
  const saveMemory = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["writeMemory"]>[0]) =>
      writeMemory({ environmentId, input: { projectId, ...input } }),
  );
  const removeMemory = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["forgetMemory"]>[0]) =>
      forgetMemory({ environmentId, input: { projectId, ...input } }),
  );
  const restoreMemory = useStableCallback(
    (input: Parameters<KnowledgeMemoriesSource["undoMemory"]>[0]) =>
      undoMemory({ environmentId, input: { projectId, ...input } }),
  );
  const source: KnowledgeMemoriesSource = {
    environmentId,
    scopeKey: projectKnowledgeScopeKey(environmentId, projectId),
    memoryVersion: summary.revision,
    filterPlaceholder: gt`Filter memories`,
    emptyText: <T>No memories yet. Threads in this project share decisions and facts here.</T>,
    errorText: <T>I couldn't load this project's memories.</T>,
    originLabels: PROJECT_MEMORY_ORIGIN_LABELS,
    helperText: (
      <p className="px-3 pt-2 text-muted-foreground text-xs">
        <T>
          Entries you wrote are protected. A thread's change to one arrives as a proposal with a key
          ending in <code>-proposal</code>. Accept it by editing your entry, or dismiss it by
          forgetting the proposal.
        </T>
      </p>
    ),
    canCorrect,
    canUndo,
    canForget,
    loadMemories,
    writeMemory: saveMemory,
    forgetMemory: removeMemory,
    undoMemory: restoreMemory,
  };
  return (
    <div className="mx-auto flex min-h-0 w-full max-w-3xl flex-1 flex-col">
      <MemoriesPanel source={source} />
    </div>
  );
}
