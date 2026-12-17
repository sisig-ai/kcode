import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { createFileRoute, notFound } from "@tanstack/react-router";

import { ProjectKnowledgeView } from "../components/projects/ProjectKnowledgeView";

const isSlug = (value: string) =>
  value.length > 0 && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);

export const Route = createFileRoute(
  "/_chat/projects/$environmentId/$projectId/knowledge/wiki/$slug",
)({
  beforeLoad: ({ params }) => {
    if (!isSlug(params.slug)) throw notFound();
  },
  component: function ProjectKnowledgeWikiPageRoute() {
    const params = Route.useParams();
    const search = Route.useSearch();
    return (
      <ProjectKnowledgeView
        environmentId={EnvironmentId.make(params.environmentId)}
        projectId={ProjectId.make(params.projectId)}
        tab="wiki"
        slug={params.slug}
        runId={search.run ?? null}
      />
    );
  },
});
