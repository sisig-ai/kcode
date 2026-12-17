import type { EnvironmentId, ProjectId, ProjectKnowledgeSummary } from "@kcode/contracts";

import { WikiView } from "../knowledge/wiki/WikiView";
import { useProjectWikiSource } from "./useProjectWikiSource";

export function ProjectWikiPanel({
  environmentId,
  projectId,
  summary,
  slug,
  runId,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly summary: ProjectKnowledgeSummary;
  readonly slug: string | null;
  readonly runId: string | null;
}) {
  const source = useProjectWikiSource(environmentId, projectId, summary);
  return <WikiView source={source} slug={slug} runId={runId} embedded />;
}
