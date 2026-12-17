import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { projectKnowledgePickerModel } from "./projectKnowledgeProjects";

export function useProjectKnowledgePickerModel() {
  const { isReady, environments } = useEnvironments();
  const projects = useProjects();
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
    ),
  };
}
