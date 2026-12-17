import type { EnvironmentServerConfig } from "@kcode/client-runtime/connection";
import { scopeProjectRef } from "@kcode/client-runtime/environment";
import { projectKnowledgeEligible } from "@kcode/client-runtime/state/projectKnowledgeEligibility";
import type { EnvironmentProject } from "@kcode/client-runtime/state/shell";
import type { EnvironmentId, ProjectId } from "@kcode/contracts";

import { useProject } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useEnvironmentShellReadiness } from "../../state/shell";

type ProjectKnowledgeServerConfig = Pick<
  EnvironmentServerConfig,
  "settings" | "scratchWorkspaceRoot"
>;

export type ProjectKnowledgeAccess =
  | {
      readonly status: "loading";
      readonly environmentLabel: string | null;
      readonly project: EnvironmentProject | null;
    }
  | {
      readonly status: "environment-missing";
      readonly environmentLabel: null;
      readonly project: null;
    }
  | {
      readonly status: "not-connected";
      readonly environmentLabel: string | null;
      readonly project: EnvironmentProject | null;
    }
  | {
      readonly status: "project-missing";
      readonly environmentLabel: string | null;
      readonly project: null;
    }
  | {
      readonly status: "off";
      readonly environmentLabel: string | null;
      readonly project: EnvironmentProject;
      readonly serverConfig: ProjectKnowledgeServerConfig;
    }
  | {
      readonly status: "ready";
      readonly environmentLabel: string | null;
      readonly project: EnvironmentProject;
      readonly serverConfig: ProjectKnowledgeServerConfig;
    };

export function useProjectKnowledgeAccess(
  environmentId: EnvironmentId,
  projectId: ProjectId,
): ProjectKnowledgeAccess {
  const { isReady, presentation } = useEnvironmentPresentation(environmentId);
  const shell = useEnvironmentShellReadiness(environmentId);
  const project = useProject(scopeProjectRef(environmentId, projectId));
  const environmentLabel = presentation?.entry.target.label ?? null;
  if (!isReady) return { status: "loading", environmentLabel, project };
  if (presentation === null) {
    return { status: "environment-missing", environmentLabel: null, project: null };
  }
  const phase = presentation.connection.phase;
  if (phase === "connecting" || phase === "reconnecting") {
    return { status: "loading", environmentLabel, project };
  }
  if (phase !== "connected") return { status: "not-connected", environmentLabel, project };
  const serverConfig = presentation.serverConfig;
  if (serverConfig === null) return { status: "loading", environmentLabel, project };
  if (project === null) {
    return shell.synced || shell.hasError
      ? { status: "project-missing", environmentLabel, project: null }
      : { status: "loading", environmentLabel, project: null };
  }
  if (!projectKnowledgeEligible(project, serverConfig)) {
    return { status: "off", environmentLabel, project, serverConfig };
  }
  return { status: "ready", environmentLabel, project, serverConfig };
}

export function useShowProjectKnowledgeEnvironmentLabel(): boolean {
  const { environments } = useEnvironments();
  return (
    environments.filter((environment) => environment.connection.phase === "connected").length > 1
  );
}
