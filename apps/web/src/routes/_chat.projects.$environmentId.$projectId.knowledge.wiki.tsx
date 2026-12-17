import { createFileRoute, Outlet } from "@tanstack/react-router";

interface ProjectWikiSearch {
  readonly run?: string | undefined;
}

const optionalRun = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

export const Route = createFileRoute("/_chat/projects/$environmentId/$projectId/knowledge/wiki")({
  validateSearch: (raw: Record<string, unknown>): ProjectWikiSearch => {
    const run = optionalRun(raw.run);
    return run === undefined ? {} : { run };
  },
  component: Outlet,
});
