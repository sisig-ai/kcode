import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import {
  projectKnowledgeEligible,
  projectKnowledgeEnabled,
  type ProjectKnowledgeEligibilityProject,
} from "@kcode/client-runtime/state/projectKnowledgeEligibility";
import { buildProjectKnowledgeTargets } from "@kcode/client-runtime/state/project-knowledge-targets";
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
  const connected = environments.filter(
    (environment) => environment.connected && environment.serverConfig !== null,
  );
  const knowledgeEnabled = connected.filter((environment) =>
    projectKnowledgeEnabled(environment.serverConfig),
  );
  const eligibleByEnvironment = new Map<EnvironmentId, ReadonlyArray<Project>>();
  const connectedTargets = environments
    .filter((environment) => environment.connected)
    .map((environment) => {
      const eligible =
        environment.serverConfig !== null && projectKnowledgeEnabled(environment.serverConfig)
          ? projects.filter(
              (project) =>
                project.environmentId === environment.environmentId &&
                projectKnowledgeEligible(project, environment.serverConfig),
            )
          : [];
      if (!eligibleByEnvironment.has(environment.environmentId)) {
        eligibleByEnvironment.set(environment.environmentId, eligible);
      }
      return {
        environmentId: environment.environmentId,
        label: environment.label,
        projects: eligible.map((project) => ({ projectId: project.id, title: project.title })),
      };
    });
  const linkedByVia = new Map<
    EnvironmentId,
    Array<{ readonly environmentId: EnvironmentId; readonly label: string }>
  >();
  for (const linked of linkedEnvironments) {
    const group = linkedByVia.get(linked.viaEnvironmentId) ?? [];
    group.push({ environmentId: linked.environmentId, label: linked.label });
    linkedByVia.set(linked.viaEnvironmentId, group);
  }
  const targets = buildProjectKnowledgeTargets({
    connected: connectedTargets,
    linked: [...linkedByVia].map(([viaEnvironmentId, linked]) => ({
      viaEnvironmentId,
      environments: linked,
    })),
  });
  const knowledgeEnabledIds = new Set(
    knowledgeEnabled.map((environment) => environment.environmentId),
  );
  const sections: ProjectKnowledgePickerSection<Project>[] = [];
  for (const target of targets) {
    if (target.state === "linked") {
      if (target.viaEnvironmentId === undefined) continue;
      sections.push({
        environmentId: target.environmentId,
        label: target.label,
        projects: [],
        linkedViaEnvironmentId: target.viaEnvironmentId,
      });
      continue;
    }
    if (!knowledgeEnabledIds.has(target.environmentId)) continue;
    const eligible = eligibleByEnvironment.get(target.environmentId) ?? [];
    if (eligible.length === 0) continue;
    sections.push({
      environmentId: target.environmentId,
      label: target.label,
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
