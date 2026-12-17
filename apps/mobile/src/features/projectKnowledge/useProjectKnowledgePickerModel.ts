import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { useLinkedEnvironmentLinks } from "../../state/peerLinks";
import { projectKnowledgePickerModel } from "./projectKnowledgeProjects";

/**
 * The picker also lists linked machines when asked; settings only reads the counts, so it
 * passes false and asks for no link lists.
 */
export function useProjectKnowledgePickerModel(includeLinkedEnvironments = false) {
  const { isReady, environments } = useEnvironments();
  const projects = useProjects();
  const connectedIds = environments
    .filter((environment) => environment.connection.phase === "connected")
    .map((environment) => environment.environmentId);
  const linkedEnvironments = useLinkedEnvironmentLinks(
    includeLinkedEnvironments ? connectedIds : null,
  );
  return {
    isReady,
    ...projectKnowledgePickerModel(
      environments.map((environment) => ({
        environmentId: environment.environmentId,
        label: environment.label,
        connected: environment.connection.phase === "connected",
        serverConfig: environment.serverConfig,
      })),
      projects,
      linkedEnvironments,
    ),
  };
}
