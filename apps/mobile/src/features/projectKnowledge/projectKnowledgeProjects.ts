import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import {
  projectKnowledgeEligible,
  projectKnowledgeEnabled,
  type ProjectKnowledgeEligibilityProject,
} from "@kcode/client-runtime/state/projectKnowledgeEligibility";
import type { EnvironmentId } from "@kcode/contracts";

export interface ProjectKnowledgePickerEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly connected: boolean;
  readonly serverConfig: Pick<EnvironmentServerConfig, "settings" | "scratchWorkspaceRoot"> | null;
}

export interface ProjectKnowledgePickerProject extends ProjectKnowledgeEligibilityProject {
  readonly environmentId: EnvironmentId;
  readonly title: string;
}

export interface ProjectKnowledgePickerSection<
  Project extends ProjectKnowledgePickerProject = ProjectKnowledgePickerProject,
> {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projects: ReadonlyArray<Project>;
}

export interface ProjectKnowledgePickerModel<
  Project extends ProjectKnowledgePickerProject = ProjectKnowledgePickerProject,
> {
  readonly connectedEnvironments: number;
  readonly knowledgeEnabledEnvironments: number;
  readonly showEnvironmentLabels: boolean;
  readonly sections: ReadonlyArray<ProjectKnowledgePickerSection<Project>>;
}

export function projectKnowledgePickerModel<Project extends ProjectKnowledgePickerProject>(
  environments: ReadonlyArray<ProjectKnowledgePickerEnvironment>,
  projects: ReadonlyArray<Project>,
): ProjectKnowledgePickerModel<Project> {
  const connected = environments.filter(
    (environment) => environment.connected && environment.serverConfig !== null,
  );
  const knowledgeEnabled = connected.filter((environment) =>
    projectKnowledgeEnabled(environment.serverConfig),
  );
  const sections: ProjectKnowledgePickerSection<Project>[] = [];
  for (const environment of knowledgeEnabled) {
    const eligible = projects.filter(
      (project) =>
        project.environmentId === environment.environmentId &&
        projectKnowledgeEligible(project, environment.serverConfig),
    );
    if (eligible.length === 0) continue;
    sections.push({
      environmentId: environment.environmentId,
      label: environment.label,
      projects: eligible,
    });
  }
  return {
    connectedEnvironments: connected.length,
    knowledgeEnabledEnvironments: knowledgeEnabled.length,
    showEnvironmentLabels: connected.length > 1,
    sections,
  };
}
