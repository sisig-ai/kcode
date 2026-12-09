import { createFileRoute, Outlet } from "@tanstack/react-router";

interface SuiteWikiSearch {
  readonly run?: string | undefined;
}

const optionalRun = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 ? value : undefined;

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId/wiki")({
  validateSearch: (raw: Record<string, unknown>): SuiteWikiSearch => {
    const run = optionalRun(raw.run);
    return run === undefined ? {} : { run };
  },
  component: Outlet,
});
