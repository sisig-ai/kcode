import { EnvironmentId, ProjectId, type WikiCitation } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  projectKnowledgeRoute,
  projectWikiCitationTarget,
  projectWikiCloseRunRoute,
  projectWikiIndexRoute,
  projectWikiPageRoute,
  projectWikiRunRoute,
  suiteWikiCitationTarget,
} from "./wikiRoutes";

const environmentId = EnvironmentId.make("environment-1");
const projectId = ProjectId.make("project-1");

function citation(
  overrides: Partial<Pick<WikiCitation, "sourceKind" | "sourceRef">> = {},
): Pick<WikiCitation, "sourceKind" | "sourceRef"> {
  return { sourceKind: "memory", sourceRef: "prefers-tabs", ...overrides };
}

describe("project wiki routes", () => {
  it("builds the knowledge index, index, page, and run routes", () => {
    expect(projectKnowledgeRoute(environmentId, projectId)).toEqual({
      to: "/projects/$environmentId/$projectId/knowledge",
      params: { environmentId, projectId },
    });
    expect(projectWikiIndexRoute(environmentId, projectId)).toEqual({
      to: "/projects/$environmentId/$projectId/knowledge/wiki",
      params: { environmentId, projectId },
    });
    expect(projectWikiPageRoute(environmentId, projectId, "overview")).toEqual({
      to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
      params: { environmentId, projectId, slug: "overview" },
    });
    expect(projectWikiRunRoute(environmentId, projectId, null, "run-1")).toEqual({
      to: "/projects/$environmentId/$projectId/knowledge/wiki",
      params: { environmentId, projectId },
      search: { run: "run-1" },
    });
    expect(projectWikiRunRoute(environmentId, projectId, "overview", "run-1")).toEqual({
      to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
      params: { environmentId, projectId, slug: "overview" },
      search: { run: "run-1" },
    });
    expect(projectWikiCloseRunRoute(environmentId, projectId, "overview")).toEqual({
      to: "/projects/$environmentId/$projectId/knowledge/wiki/$slug",
      params: { environmentId, projectId, slug: "overview" },
      search: {},
    });
  });

  it("maps memory and artifact citations to their knowledge targets", () => {
    expect(projectWikiCitationTarget(citation())).toEqual({
      kind: "memory",
      key: "prefers-tabs",
    });
    expect(
      projectWikiCitationTarget(citation({ sourceKind: "artifact", sourceRef: "plan.md" })),
    ).toEqual({ kind: "artifact", name: "plan.md" });
    expect(
      projectWikiCitationTarget(citation({ sourceKind: "report", sourceRef: "report-1" })),
    ).toBeNull();
    expect(
      projectWikiCitationTarget(citation({ sourceKind: "kanban", sourceRef: "PK-1" })),
    ).toBeNull();
  });
});

describe("Suite wiki citations", () => {
  it("links only Kanban cards", () => {
    expect(
      suiteWikiCitationTarget(citation({ sourceKind: "kanban", sourceRef: "PK-001" })),
    ).toEqual({
      kind: "kanban",
      card: "PK-001",
    });
    expect(suiteWikiCitationTarget(citation())).toBeNull();
    expect(
      suiteWikiCitationTarget(citation({ sourceKind: "artifact", sourceRef: "plan.md" })),
    ).toBeNull();
  });
});
