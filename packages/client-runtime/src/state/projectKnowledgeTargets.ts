import type { EnvironmentId, ProjectId } from "@kcode/contracts";

export interface ProjectKnowledgeTargetProject {
  readonly projectId: ProjectId;
  readonly title: string;
}

export interface ConnectedProjectKnowledgeEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly projects: ReadonlyArray<ProjectKnowledgeTargetProject>;
}

export interface LinkedProjectKnowledgeEnvironments {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
  }>;
}

export interface ProjectKnowledgeTargetMachine {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly state: "connected" | "linked";
  readonly viaEnvironmentId?: EnvironmentId;
  readonly projects: ReadonlyArray<ProjectKnowledgeTargetProject>;
}

export function buildProjectKnowledgeTargets(input: {
  readonly connected: ReadonlyArray<ConnectedProjectKnowledgeEnvironment>;
  readonly linked: ReadonlyArray<LinkedProjectKnowledgeEnvironments>;
}): ReadonlyArray<ProjectKnowledgeTargetMachine> {
  const targets: Array<ProjectKnowledgeTargetMachine> = [];
  const seen = new Set<EnvironmentId>();
  const connectedIds = new Set<EnvironmentId>();
  for (const environment of input.connected) {
    connectedIds.add(environment.environmentId);
    if (seen.has(environment.environmentId)) continue;
    seen.add(environment.environmentId);
    targets.push({
      environmentId: environment.environmentId,
      label: environment.label,
      state: "connected",
      projects: environment.projects,
    });
  }
  for (const link of input.linked) {
    if (!connectedIds.has(link.viaEnvironmentId)) continue;
    for (const environment of link.environments) {
      if (seen.has(environment.environmentId)) continue;
      seen.add(environment.environmentId);
      targets.push({
        environmentId: environment.environmentId,
        label: environment.label,
        state: "linked",
        viaEnvironmentId: link.viaEnvironmentId,
        projects: [],
      });
    }
  }
  return targets;
}
