import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { ProjectKnowledgeView } from "../components/projects/ProjectKnowledgeView";

export const Route = createFileRoute("/_chat/projects/$environmentId/$projectId/knowledge/memory")({
  component: function ProjectKnowledgeMemoryRoute() {
    const params = Route.useParams();
    return (
      <ProjectKnowledgeView
        environmentId={EnvironmentId.make(params.environmentId)}
        projectId={ProjectId.make(params.projectId)}
        tab="memory"
      />
    );
  },
});
