import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as ProjectKnowledge from "../../../projectKnowledge/ProjectKnowledge.ts";
import {
  projectRecall,
  searchProjectArtifacts,
  searchProjectMemory,
  searchProjectWiki,
} from "../../../search/projectSearch.ts";
import * as ProjectWiki from "../../../wiki/ProjectWiki.ts";
import { isDirectTurn } from "../../directTurn.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MEMORY_BRIEF_BUDGET_CHARS, readView } from "../memoryBrief.ts";
import {
  indexOfSnapshot,
  readResultOfPage,
  wikiFailure,
  wikiOffNote,
  wikiOffReason,
} from "../suiteWiki/store.ts";
import {
  ProjectKnowledgeToolkit,
  type ProjectArtifactDeleteInput,
  type ProjectArtifactListResult,
  type ProjectArtifactReadInput,
  type ProjectArtifactSearchInput,
  type ProjectArtifactWriteInput,
  type ProjectMemoryForgetInput,
  type ProjectMemoryReadInput,
  type ProjectMemorySearchInput,
  type ProjectMemoryWriteInput,
  type ProjectRecallInput,
  type ProjectWikiIndexInput,
  type ProjectWikiReadInput,
  type ProjectWikiSearchInput,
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

const projectScopeOfCaller = Effect.fn("project.scopeOfCaller")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.project === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message:
        "This tool is only available to threads in a project with project knowledge enabled.",
    });
  }
  return { project: scope.project, threadId: scope.thread?.threadId };
});

export const layer = McpToolAccess.toLayer(ProjectKnowledgeToolkit, {
  project_recall: McpToolAccess.readsAsCaller((input: ProjectRecallInput) =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
      return yield* projectRecall({ projectId: project.projectId, query: input.query });
    }),
  ),
  project_memory_read: McpToolAccess.readsAsCaller((input: ProjectMemoryReadInput) =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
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
      const { project } = yield* projectScopeOfCaller();
      return yield* searchProjectMemory({ projectId: project.projectId, query: input.query });
    }),
  ),
  project_memory_write: McpToolAccess.actsAsCaller((input: ProjectMemoryWriteInput) =>
    Effect.gen(function* () {
      const { project, threadId } = yield* projectScopeOfCaller();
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
      const { project, threadId } = yield* projectScopeOfCaller();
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
  project_artifact_list: McpToolAccess.readsAsCaller(() =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const artifacts = yield* knowledge
        .listArtifacts(project.projectId)
        .pipe(Effect.mapError(projectFailure));
      return { artifacts: [...artifacts] } satisfies ProjectArtifactListResult;
    }),
  ),
  project_artifact_read: McpToolAccess.readsAsCaller((input: ProjectArtifactReadInput) =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      return yield* knowledge
        .readArtifact({ projectId: project.projectId, name: input.name })
        .pipe(Effect.mapError(projectFailure));
    }),
  ),
  project_artifact_search: McpToolAccess.readsAsCaller((input: ProjectArtifactSearchInput) =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
      return yield* searchProjectArtifacts({
        projectId: project.projectId,
        query: input.query,
      });
    }),
  ),
  project_artifact_write: McpToolAccess.actsAsCaller((input: ProjectArtifactWriteInput) =>
    Effect.gen(function* () {
      const { project, threadId } = yield* projectScopeOfCaller();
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
      const { project } = yield* projectScopeOfCaller();
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      return yield* knowledge
        .deleteArtifact({ projectId: project.projectId, name: input.name })
        .pipe(Effect.mapError(projectFailure));
    }),
  ),
  project_wiki_index: McpToolAccess.readsAsCaller((input: ProjectWikiIndexInput) =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
      const wiki = yield* ProjectWiki.ProjectWiki;
      const snapshot = yield* wiki
        .agentSnapshot(project.projectId)
        .pipe(Effect.mapError(wikiFailure));
      return indexOfSnapshot(snapshot, input.category, "project");
    }),
  ),
  project_wiki_read: McpToolAccess.readsAsCaller((input: ProjectWikiReadInput) =>
    Effect.gen(function* () {
      const { project } = yield* projectScopeOfCaller();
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
      const { project } = yield* projectScopeOfCaller();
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
