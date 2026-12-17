import type { EnvironmentId, ProjectId, ProjectKnowledgeSummary } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T } from "gt-react";

import { useStableCallback } from "~/hooks/useStableCallback";
import {
  projectKnowledgeCommands,
  projectKnowledgeQueries,
  projectKnowledgeScopeKey,
} from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";
import { useAtomQueryRunner } from "../../state/use-atom-query-runner";
import { ArtifactsPanel, type KnowledgeArtifactsSource } from "../knowledge/ArtifactsPanel";

export function ProjectArtifactsPanel({
  environmentId,
  projectId,
  summary,
  artifact,
  onArtifactChange,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly summary: ProjectKnowledgeSummary;
  readonly artifact: string | null;
  readonly onArtifactChange: (name: string | null) => void;
}) {
  const readArtifact = useAtomQueryRunner(projectKnowledgeQueries.readArtifact, {
    reportFailure: false,
    refresh: true,
  });
  const writeArtifact = useAtomCommand(projectKnowledgeCommands.writeProjectArtifact, {
    reportFailure: false,
  });
  const deleteArtifact = useAtomCommand(projectKnowledgeCommands.deleteProjectArtifact, {
    reportFailure: false,
  });
  const canWrite = useAtomValue(
    projectKnowledgeCommands.writeProjectArtifact.permissionAtom(environmentId),
  );
  const canDelete = useAtomValue(
    projectKnowledgeCommands.deleteProjectArtifact.permissionAtom(environmentId),
  );
  const loadArtifact = useStableCallback(
    (input: Parameters<KnowledgeArtifactsSource["readArtifact"]>[0]) =>
      readArtifact({ environmentId, input: { projectId, ...input } }),
  );
  const saveArtifact = useStableCallback(
    (input: Parameters<KnowledgeArtifactsSource["writeArtifact"]>[0]) =>
      writeArtifact({ environmentId, input: { projectId, ...input } }),
  );
  const removeArtifact = useStableCallback(
    (input: Parameters<KnowledgeArtifactsSource["deleteArtifact"]>[0]) =>
      deleteArtifact({ environmentId, input: { projectId, ...input } }),
  );
  const source: KnowledgeArtifactsSource = {
    environmentId,
    scopeKey: projectKnowledgeScopeKey(environmentId, projectId),
    artifacts: summary.artifacts,
    emptyText: <T>No artifacts yet. Threads in this project write shared documents here.</T>,
    selected: artifact,
    onSelectedChange: onArtifactChange,
    canWrite,
    canDelete,
    readArtifact: loadArtifact,
    writeArtifact: saveArtifact,
    deleteArtifact: removeArtifact,
  };
  return <ArtifactsPanel source={source} />;
}
