import { useAtomValue } from "@effect/atom-react";
import {
  createProjectKnowledgeEnvironmentAtoms,
  type ProjectKnowledgeTarget,
} from "@kcode/client-runtime/state/projectKnowledge";
import {
  projectKnowledgeEligible,
  projectKnowledgeEnabled,
} from "@kcode/client-runtime/state/projectKnowledgeEligibility";
import type { EnvironmentId, ProjectId, ProjectKnowledgeSummary } from "@kcode/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export { projectKnowledgeEligible, projectKnowledgeEnabled };

const projectKnowledgeEnvironment = createProjectKnowledgeEnvironmentAtoms(connectionAtomRuntime, {
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
});

export const projectKnowledgeCommands = projectKnowledgeEnvironment.commands;
export const projectKnowledgeQueries = projectKnowledgeEnvironment.queries;

export function useProjectKnowledgeSummary(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ProjectKnowledgeSummary {
  return useAtomValue(projectKnowledgeEnvironment.summaryAtom({ environmentId, projectId }));
}

export function useProjectKnowledgeSummaryReceived(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): boolean {
  return useAtomValue(
    projectKnowledgeEnvironment.summaryReceivedAtom({ environmentId, projectId }),
  );
}

export function projectKnowledgeScopeKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return `${environmentId}:${projectId}`;
}

export type { ProjectKnowledgeTarget };
