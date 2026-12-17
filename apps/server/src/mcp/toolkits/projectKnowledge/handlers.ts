import { OrchestratorMcpFailure, type ProjectId } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectKnowledge from "../../../projectKnowledge/ProjectKnowledge.ts";
import { projectKnowledgeEligible } from "../../../projectKnowledge/eligibility.ts";
import {
  projectRecall,
  searchProjectArtifacts,
  searchProjectMemory,
  searchProjectWiki,
  searchProjectWikiScored,
} from "../../../search/projectSearch.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { boundIndexPages, categoryCounts, indexLineOf } from "../../../wiki/agentView.ts";
import * as ProjectWiki from "../../../wiki/ProjectWiki.ts";
import { isDirectTurn } from "../../directTurn.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MEMORY_BRIEF_BUDGET_CHARS, readView } from "../memoryBrief.ts";
import {
  indexOfSnapshot,
  readResultOfPage,
  summaryOfPage,
  wikiFailure,
  wikiOffNote,
  wikiOffReason,
} from "../suiteWiki/store.ts";
import {
  ProjectKnowledgeToolkit,
  type ProjectArtifactDeleteInput,
  type ProjectArtifactListInput,
  type ProjectArtifactListResult,
  type ProjectArtifactReadInput,
  type ProjectArtifactSearchInput,
  type ProjectArtifactWriteInput,
  type ProjectMemoryForgetInput,
  type ProjectMemoryReadInput,
  type ProjectMemorySearchInput,
  type ProjectMemoryWriteInput,
  type ProjectRecallInput,
  type ProjectTag,
  type ProjectWikiIndexInput,
  type ProjectWikiIndexProject,
  type ProjectWikiIndexResult,
  type ProjectWikiReadInput,
  type ProjectWikiSearchInput,
  type ProjectWikiSearchResult,
} from "./tools.ts";

const projectFailure = (
  error:
    | ProjectKnowledge.ProjectKnowledgeInputError
    | ProjectKnowledge.ProjectKnowledgeNotFoundError
    | ProjectKnowledge.ProjectKnowledgeStoreError,
): OrchestratorMcpFailure => {
  switch (error._tag) {
    case "ProjectKnowledgeInputError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.reason });
    case "ProjectKnowledgeNotFoundError":
      return new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });
    case "ProjectKnowledgeStoreError":
      return new OrchestratorMcpFailure({
        code: "orchestration_error",
        message: `The project store failed to ${error.operation}.`,
      });
  }
};

const NO_PROJECT_SCOPE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a project with project knowledge enabled.",
});
const wrongProject = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "A project thread can only use its own project; omit project.",
});
const missingProjectRef = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Pass project: a project's id or exact title from kcode_project_list.",
});
const NO_PROJECT_WIKI_ON_NOTE =
  "No project has a wiki turned on. Use project_recall or pass project to read one project's knowledge.";

interface CallerProject {
  readonly projectId: ProjectId;
  readonly title: string;
}

const isMaestroWithProjectKnowledge = (scope: McpInvocationContext.McpInvocationScope): boolean =>
  scope.thread !== undefined && scope.maestro === true && scope.projectKnowledgeEnabled === true;

const listEligibleProjects = Effect.fn("project.eligibleProjects")(function* () {
  const store = yield* ProjectStore.ProjectStoreV2;
  const settings = yield* ServerSettings.ServerSettingsService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const rows = yield* store.list().pipe(
    Effect.tapError((cause) => Effect.logWarning("project.list-failed", { cause })),
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The project store failed to list projects.",
        }),
    ),
  );
  const checked = yield* Effect.forEach(rows, (row) =>
    row.deletedAt !== null
      ? Effect.undefined
      : projectKnowledgeEligible(row.projectId).pipe(
          Effect.provideService(ServerSettings.ServerSettingsService, settings),
          Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders),
          Effect.orElseSucceed(() => false),
          Effect.map((eligible): CallerProject | undefined =>
            eligible ? { projectId: row.projectId, title: row.title } : undefined,
          ),
        ),
  );
  return checked.filter((project): project is CallerProject => project !== undefined);
});

const projectForCall = Effect.fn("project.forCall")(function* (ref: string | undefined) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.project !== undefined) {
    if (
      ref === undefined ||
      ref === scope.project.projectId ||
      ref.toLowerCase() === scope.project.title.toLowerCase()
    ) {
      return {
        projectId: scope.project.projectId,
        title: scope.project.title,
      } satisfies CallerProject;
    }
    return yield* wrongProject;
  }
  if (!isMaestroWithProjectKnowledge(scope)) return yield* NO_PROJECT_SCOPE;
  if (ref === undefined) return yield* missingProjectRef;
  const eligible = yield* listEligibleProjects();
  const byId = eligible.find((project) => project.projectId === ref);
  if (byId !== undefined) return byId;
  const normalized = ref.toLowerCase();
  const byTitle = eligible.filter((project) => project.title.toLowerCase() === normalized);
  if (byTitle.length === 1) return byTitle[0]!;
  if (byTitle.length > 1) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: `Several projects are titled "${ref}": ${byTitle
        .map((project) => project.projectId)
        .join(", ")}. Pass one of those ids as project.`,
    });
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message: `No eligible project matches "${ref}". Call kcode_project_list for a project's id or title.`,
  });
});

const maestroAllProjectWikis = (scope: McpInvocationContext.McpInvocationScope): boolean =>
  scope.project === undefined && isMaestroWithProjectKnowledge(scope);

const crossProjectWikiIndex = Effect.fn("project.wikiIndexAll")(function* (
  category: string | undefined,
) {
  const wiki = yield* ProjectWiki.ProjectWiki;
  const eligible = yield* listEligibleProjects();
  const projects: Array<ProjectWikiIndexProject> = [];
  const taggedPages: Array<Parameters<typeof summaryOfPage>[0] & { readonly project: ProjectTag }> =
    [];
  const countedPages: Array<Parameters<typeof summaryOfPage>[0]> = [];
  let pendingClaims = 0;
  let openConflicts = 0;
  let compiledThrough: string | null = null;
  for (const project of eligible) {
    const snapshot = yield* wiki
      .agentSnapshot(project.projectId)
      .pipe(Effect.mapError(wikiFailure));
    if (!snapshot.enabled) continue;
    const compiled = snapshot.pages.filter((page) => !page.generated);
    projects.push({
      id: project.projectId,
      title: project.title,
      pageCount: compiled.length,
      compiledThrough: snapshot.compiledThrough,
      pendingClaims: snapshot.pendingClaims,
      openConflicts: snapshot.openConflicts,
    });
    pendingClaims += snapshot.pendingClaims;
    openConflicts += snapshot.openConflicts;
    if (
      snapshot.compiledThrough !== null &&
      (compiledThrough === null || snapshot.compiledThrough > compiledThrough)
    ) {
      compiledThrough = snapshot.compiledThrough;
    }
    countedPages.push(...compiled);
    const tag = { id: project.projectId, title: project.title };
    taggedPages.push(
      ...(category === undefined
        ? compiled
        : compiled.filter((page) => page.category === category)
      ).map((page) => ({ ...page, project: tag })),
    );
  }
  if (projects.length === 0) {
    return {
      enabled: false,
      compiledThrough: null,
      pendingClaims: 0,
      openConflicts: 0,
      categories: categoryCounts([]),
      pages: [],
      omittedPages: 0,
      projects: [],
      note: NO_PROJECT_WIKI_ON_NOTE,
    } satisfies ProjectWikiIndexResult;
  }
  const bounded = boundIndexPages(taggedPages, undefined, (page) =>
    page.project === undefined ? indexLineOf(page) : `${page.project.title}: ${indexLineOf(page)}`,
  );
  const notes = [
    ...(taggedPages.length === 0 ? ["No pages are compiled yet in any project."] : []),
    ...(bounded.omittedPages === 0
      ? []
      : [
          `${bounded.omittedPages} ${bounded.omittedPages === 1 ? "page is" : "pages are"} left out; pass project (and category) to narrow it.`,
        ]),
  ];
  return {
    enabled: true,
    compiledThrough,
    pendingClaims,
    openConflicts,
    categories: categoryCounts(countedPages),
    pages: bounded.pages.map((page) => ({ ...summaryOfPage(page), project: page.project })),
    omittedPages: bounded.omittedPages,
    projects,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  } satisfies ProjectWikiIndexResult;
});

const crossProjectWikiSearch = Effect.fn("project.wikiSearchAll")(function* (query: string) {
  const eligible = yield* listEligibleProjects();
  const scored: Array<{
    readonly hit: ProjectWikiSearchResult["results"][number];
    readonly score: number;
  }> = [];
  let enabledProjects = 0;
  for (const project of eligible) {
    const result = yield* searchProjectWikiScored({ projectId: project.projectId, query });
    if (!result.enabled) continue;
    enabledProjects += 1;
    const tag = { id: project.projectId, title: project.title };
    for (const entry of result.results) {
      scored.push({ hit: { ...entry.hit, project: tag }, score: entry.score });
    }
  }
  if (enabledProjects === 0) {
    return {
      enabled: false,
      results: [],
      note: NO_PROJECT_WIKI_ON_NOTE,
    } satisfies ProjectWikiSearchResult;
  }
  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    if (right.hit.updatedAt !== left.hit.updatedAt) {
      return right.hit.updatedAt.localeCompare(left.hit.updatedAt);
    }
    if (left.hit.slug !== right.hit.slug) return left.hit.slug.localeCompare(right.hit.slug);
    return (left.hit.project?.id ?? "").localeCompare(right.hit.project?.id ?? "");
  });
  const results = scored.slice(0, 20).map((entry) => entry.hit);
  const omitted = scored.length - results.length;
  return {
    enabled: true,
    results,
    ...(omitted === 0
      ? {}
      : {
          note: `${omitted} more ${omitted === 1 ? "match is" : "matches are"} left out; pass project to narrow it.`,
        }),
  } satisfies ProjectWikiSearchResult;
});

export const layer = McpToolAccess.toLayer(ProjectKnowledgeToolkit, {
  project_recall: McpToolAccess.readsAsCaller((input: ProjectRecallInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      return yield* projectRecall({ projectId: project.projectId, query: input.query });
    }),
  ),
  project_memory_read: McpToolAccess.readsAsCaller((input: ProjectMemoryReadInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const entries = yield* knowledge
        .readMemories({ projectId: project.projectId })
        .pipe(Effect.mapError(projectFailure));
      return {
        project: { title: project.title },
        ...readView(input, entries, MEMORY_BRIEF_BUDGET_CHARS),
      };
    }),
  ),
  project_memory_search: McpToolAccess.readsAsCaller((input: ProjectMemorySearchInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      return yield* searchProjectMemory({ projectId: project.projectId, query: input.query });
    }),
  ),
  project_memory_write: McpToolAccess.actsAsCaller((input: ProjectMemoryWriteInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const project = yield* projectForCall(input.project);
      const threadId = scope.thread?.threadId;
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const origin =
        input.kind === "preference" && threadId !== undefined && (yield* isDirectTurn(threadId))
          ? "owner"
          : "member";
      const { entry, total, proposalFor } = yield* knowledge
        .writeMemory({
          projectId: project.projectId,
          key: input.key,
          text: input.text,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          origin,
          ...(threadId === undefined ? {} : { threadId }),
        })
        .pipe(Effect.mapError(projectFailure));
      return proposalFor === undefined
        ? { entry, total }
        : {
            entry,
            total,
            note: `"${proposalFor}" is the user's decision, so your change was saved as the proposal "${entry.key}" for the user to accept.`,
          };
    }),
  ),
  project_memory_forget: McpToolAccess.actsAsCaller((input: ProjectMemoryForgetInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const project = yield* projectForCall(input.project);
      const threadId = scope.thread?.threadId;
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      return yield* knowledge
        .forgetMemory({
          projectId: project.projectId,
          key: input.key,
          origin: "member",
          ...(threadId === undefined ? {} : { threadId }),
        })
        .pipe(Effect.mapError(projectFailure));
    }),
  ),
  project_artifact_list: McpToolAccess.readsAsCaller((input: ProjectArtifactListInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const artifacts = yield* knowledge
        .listArtifacts(project.projectId)
        .pipe(Effect.mapError(projectFailure));
      return { artifacts: [...artifacts] } satisfies ProjectArtifactListResult;
    }),
  ),
  project_artifact_read: McpToolAccess.readsAsCaller((input: ProjectArtifactReadInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      return yield* knowledge
        .readArtifact({ projectId: project.projectId, name: input.name })
        .pipe(Effect.mapError(projectFailure));
    }),
  ),
  project_artifact_search: McpToolAccess.readsAsCaller((input: ProjectArtifactSearchInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      return yield* searchProjectArtifacts({
        projectId: project.projectId,
        query: input.query,
      });
    }),
  ),
  project_artifact_write: McpToolAccess.actsAsCaller((input: ProjectArtifactWriteInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const project = yield* projectForCall(input.project);
      const threadId = scope.thread?.threadId;
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const artifact = yield* knowledge
        .writeArtifact({
          projectId: project.projectId,
          name: input.name,
          content: input.content,
          ...(input.expectedRevision === undefined
            ? {}
            : { expectedRevision: input.expectedRevision }),
          ...(threadId === undefined ? {} : { threadId }),
        })
        .pipe(Effect.mapError(projectFailure));
      const { content: _content, ...summary } = artifact;
      return summary;
    }),
  ),
  project_artifact_delete: McpToolAccess.actsAsCaller((input: ProjectArtifactDeleteInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      return yield* knowledge
        .deleteArtifact({ projectId: project.projectId, name: input.name })
        .pipe(Effect.mapError(projectFailure));
    }),
  ),
  project_wiki_index: McpToolAccess.readsAsCaller((input: ProjectWikiIndexInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (input.project === undefined && maestroAllProjectWikis(scope)) {
        return yield* crossProjectWikiIndex(input.category);
      }
      const project = yield* projectForCall(input.project);
      const wiki = yield* ProjectWiki.ProjectWiki;
      const snapshot = yield* wiki
        .agentSnapshot(project.projectId)
        .pipe(Effect.mapError(wikiFailure));
      return indexOfSnapshot(snapshot, input.category, "project");
    }),
  ),
  project_wiki_read: McpToolAccess.readsAsCaller((input: ProjectWikiReadInput) =>
    Effect.gen(function* () {
      const project = yield* projectForCall(input.project);
      const wiki = yield* ProjectWiki.ProjectWiki;
      const snapshot = yield* wiki
        .agentSnapshot(project.projectId)
        .pipe(Effect.mapError(wikiFailure));
      if (!snapshot.enabled) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: wikiOffReason("project"),
        });
      }
      const page = yield* wiki
        .readPage(project.projectId, input.slug)
        .pipe(Effect.mapError(wikiFailure));
      return readResultOfPage(page);
    }),
  ),
  project_wiki_search: McpToolAccess.readsAsCaller((input: ProjectWikiSearchInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (input.project === undefined && maestroAllProjectWikis(scope)) {
        return yield* crossProjectWikiSearch(input.query);
      }
      const project = yield* projectForCall(input.project);
      const result = yield* searchProjectWiki({
        projectId: project.projectId,
        query: input.query,
      });
      return result.enabled
        ? { enabled: true, results: result.results }
        : { enabled: false, results: [], note: wikiOffNote("project") };
    }),
  ),
});
