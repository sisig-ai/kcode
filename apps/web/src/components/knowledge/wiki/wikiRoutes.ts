import type { EnvironmentId, ProjectId, WikiCitation } from "@kcode/contracts";

export type ProjectWikiCitationTarget =
  | { readonly kind: "memory"; readonly key: string }
  | { readonly kind: "artifact"; readonly name: string };

export type SuiteWikiCitationTarget = { readonly kind: "kanban"; readonly card: string };

/** Where a project wiki citation opens: its memory entry or its artifact. */
export function projectWikiCitationTarget(
  citation: Pick<WikiCitation, "sourceKind" | "sourceRef">,
): ProjectWikiCitationTarget | null {
  if (citation.sourceKind === "memory") return { kind: "memory", key: citation.sourceRef };
  if (citation.sourceKind === "artifact") return { kind: "artifact", name: citation.sourceRef };
  return null;
}

/** Where a Suite wiki citation opens: only Kanban cards have their own route. */
export function suiteWikiCitationTarget(
  citation: Pick<WikiCitation, "sourceKind" | "sourceRef">,
): SuiteWikiCitationTarget | null {
  return citation.sourceKind === "kanban" ? { kind: "kanban", card: citation.sourceRef } : null;
}

export function projectKnowledgeRoute(environmentId: EnvironmentId, projectId: ProjectId) {
  return {
    to: "/projects/$environmentId/$projectId/knowledge",
    params: { environmentId, projectId },
  } as const;
}

export function projectWikiIndexRoute(environmentId: EnvironmentId, projectId: ProjectId) {
  return {
    to: "/projects/$environmentId/$projectId/knowledge/wiki",
    params: { environmentId, projectId },
  } as const;
}

export function projectWikiPageRoute(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  slug: string,
) {
  return {
    to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
    params: { environmentId, projectId, slug },
  } as const;
}

export function projectWikiRunRoute(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  slug: string | null,
  runId: string,
) {
  return slug === null
    ? ({
        to: "/projects/$environmentId/$projectId/knowledge/wiki",
        params: { environmentId, projectId },
        search: { run: runId },
      } as const)
    : ({
        to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
        params: { environmentId, projectId, slug },
        search: { run: runId },
      } as const);
}

export function projectWikiCloseRunRoute(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  slug: string | null,
) {
  return slug === null
    ? ({
        to: "/projects/$environmentId/$projectId/knowledge/wiki",
        params: { environmentId, projectId },
        search: {},
      } as const)
    : ({
        to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
        params: { environmentId, projectId, slug },
        search: {},
      } as const);
}
