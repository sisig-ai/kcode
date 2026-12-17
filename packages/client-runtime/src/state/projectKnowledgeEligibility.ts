import type { EnvironmentServerConfig } from "../connection/index.ts";
import { isCoordinatorProjectId, type ProjectId } from "@kcode/contracts";

import { isScratchProject } from "./projects.ts";

export interface ProjectKnowledgeEligibilityProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly isScratch?: true;
}

export function projectKnowledgeEnabled(
  serverConfig: Pick<EnvironmentServerConfig, "settings"> | null | undefined,
): boolean {
  return serverConfig?.settings?.projectKnowledge?.enabled === true;
}

export function projectKnowledgeEligible(
  project: Pick<ProjectKnowledgeEligibilityProject, "id" | "workspaceRoot" | "isScratch">,
  serverConfig:
    | Pick<EnvironmentServerConfig, "settings" | "scratchWorkspaceRoot">
    | null
    | undefined,
): boolean {
  if (serverConfig == null) return false;
  if (!projectKnowledgeEnabled(serverConfig)) return false;
  if (isCoordinatorProjectId(project.id)) return false;
  return !isScratchProject(project, serverConfig.scratchWorkspaceRoot ?? null);
}
