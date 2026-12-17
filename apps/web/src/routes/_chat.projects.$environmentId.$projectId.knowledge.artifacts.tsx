import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { ProjectKnowledgeView } from "../components/projects/ProjectKnowledgeView";

export const Route = createFileRoute(
  "/_chat/projects/$environmentId/$projectId/knowledge/artifacts",
)({
  component: function ProjectKnowledgeArtifactsRoute() {
    const params = Route.useParams();
    const search = Route.useSearch();
    return (
      <ProjectKnowledgeView
        environmentId={EnvironmentId.make(params.environmentId)}
        projectId={ProjectId.make(params.projectId)}
        tab="artifacts"
        artifact={search.artifact ?? null}
      />
    );
  },
});
