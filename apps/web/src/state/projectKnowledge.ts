import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import {
  createProjectKnowledgeEnvironmentAtoms,
  type ProjectKnowledgeTarget,
} from "@kcode/client-runtime/state/projectKnowledge";
import { projectKnowledgeEligible } from "@kcode/client-runtime/state/projectKnowledgeEligibility";
import type { EnvironmentId, ProjectId, ProjectKnowledgeSummary } from "@kcode/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export { projectKnowledgeEligible } from "@kcode/client-runtime/state/projectKnowledgeEligibility";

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

export interface ProjectKnowledgeProject {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly isScratch?: true;
}

export function projectKnowledgeScopeKey(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): string {
  return `${environmentId}:${projectId}`;
}

export function findProjectKnowledgeTarget(
  projects: ReadonlyArray<ProjectKnowledgeProject>,
  serverConfigs: ReadonlyMap<
    EnvironmentId,
    Pick<EnvironmentServerConfig, "settings" | "scratchWorkspaceRoot"> | undefined
  >,
): ProjectKnowledgeTarget | null {
  for (const project of projects) {
    if (projectKnowledgeEligible(project, serverConfigs.get(project.environmentId))) {
      return { environmentId: project.environmentId, projectId: project.id };
    }
  }
  return null;
}
