import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import { isScratchProject } from "@kcode/client-runtime/state/projects";
import { isCoordinatorProjectId, type ProjectId } from "@kcode/contracts";

export interface ProjectKnowledgeEligibilityProject {
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly isScratch?: true;
}

export function projectKnowledgeEligible(
  project: Pick<ProjectKnowledgeEligibilityProject, "id" | "workspaceRoot" | "isScratch">,
  serverConfig:
    | Pick<EnvironmentServerConfig, "settings" | "scratchWorkspaceRoot">
    | null
    | undefined,
): boolean {
  if (serverConfig == null) return false;
  if (serverConfig.settings?.projectKnowledge?.enabled !== true) return false;
  if (isCoordinatorProjectId(project.id)) return false;
  return !isScratchProject(project, serverConfig.scratchWorkspaceRoot ?? null);
}
