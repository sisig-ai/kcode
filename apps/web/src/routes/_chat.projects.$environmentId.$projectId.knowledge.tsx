import { EnvironmentId, ProjectId } from "@kcode/contracts";
import { createFileRoute, notFound, Outlet } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

const isEnvironmentId = Schema.is(EnvironmentId);
const isProjectId = Schema.is(ProjectId);

interface ProjectKnowledgeSearch {
  readonly artifact?: string | undefined;
}

const optionalArtifact = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 80 ? value : undefined;

export const Route = createFileRoute("/_chat/projects/$environmentId/$projectId/knowledge")({
  beforeLoad: ({ params }) => {
    if (!isEnvironmentId(params.environmentId) || !isProjectId(params.projectId)) {
      throw notFound();
    }
  },
  validateSearch: (raw: Record<string, unknown>): ProjectKnowledgeSearch => {
    const artifact = optionalArtifact(raw.artifact);
    return artifact === undefined ? {} : { artifact };
  },
  component: Outlet,
});
