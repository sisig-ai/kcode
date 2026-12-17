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

export interface ProjectKnowledgePickerLinkedEnvironment {
  /** The connected environment that links to this machine. */
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export interface ProjectKnowledgePickerSection<
  Project extends ProjectKnowledgePickerProject = ProjectKnowledgePickerProject,
> {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projects: ReadonlyArray<Project>;
  /** Set when the section is a linked machine this app can connect itself to through a connected environment. */
  readonly linkedViaEnvironmentId?: EnvironmentId;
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
  linkedEnvironments: ReadonlyArray<ProjectKnowledgePickerLinkedEnvironment> = [],
): ProjectKnowledgePickerModel<Project> {
  const connectedIds = new Set(
    environments
      .filter((environment) => environment.connected)
      .map((environment) => environment.environmentId),
  );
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
  const linkedIds = new Set<EnvironmentId>();
  for (const linked of linkedEnvironments) {
    if (!connectedIds.has(linked.viaEnvironmentId)) continue;
    if (linked.viaEnvironmentId === linked.environmentId) continue;
    if (connectedIds.has(linked.environmentId)) continue;
    if (linkedIds.has(linked.environmentId)) continue;
    linkedIds.add(linked.environmentId);
    sections.push({
      environmentId: linked.environmentId,
      label: linked.label,
      projects: [],
      linkedViaEnvironmentId: linked.viaEnvironmentId,
    });
  }
  return {
    connectedEnvironments: connected.length,
    knowledgeEnabledEnvironments: knowledgeEnabled.length,
    showEnvironmentLabels: connected.length > 1,
    sections,
  };
}
