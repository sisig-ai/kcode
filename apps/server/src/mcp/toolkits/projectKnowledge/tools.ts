/** The tools that read and write a project's shared memory and Artifacts: every thread in it shares them. */
import {
  MaestroMemoryKind,
  OrchestratorMcpFailure,
  ProjectId,
  ProjectMemoryEntry,
  SuiteArtifactContent,
  SuiteArtifactName,
  TrimmedNonEmptyString,
  WikiPageSummary,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as ProjectKnowledge from "../../../projectKnowledge/ProjectKnowledge.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as ProjectWiki from "../../../wiki/ProjectWiki.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  SuiteArtifactSearchResult,
  SuiteArtifactDeleteResult,
  SuiteArtifactListResult,
  SuiteArtifactReadResult,
  SuiteArtifactWriteResult,
} from "../suiteArtifacts/tools.ts";
import {
  SuiteMemoryForgetResult,
  SuiteMemorySearchResult,
  SuiteMemoryWriteResult,
} from "../suiteMemory/tools.ts";
import { SuiteWikiReadResult, SuiteWikiSearchCitation } from "../suiteWiki/tools.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ProjectStore.ProjectStoreV2,
  ProjectKnowledge.ProjectKnowledge,
  ServerSettings.ServerSettingsService,
  ManagedProjectFolders.ManagedProjectFolders,
  ThreadManagementService.ThreadManagementService,
  SqlClient.SqlClient,
];

const wikiDependencies = [...dependencies, ProjectWiki.ProjectWiki];

const Query = TrimmedNonEmptyString.check(Schema.isMaxLength(200));
const MemoryKey = TrimmedNonEmptyString.check(Schema.isMaxLength(64));
const MemoryText = TrimmedNonEmptyString.check(Schema.isMaxLength(600));
const ProjectRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(128))).annotate({
  description: "Maestro only: a project's id or exact title.",
});

export const ProjectRecallInput = Schema.Struct({
  project: ProjectRef,
  query: Query,
});
export type ProjectRecallInput = typeof ProjectRecallInput.Type;

export const ProjectRecallHit = Schema.Struct({
  source: Schema.Literals(["memory", "commitment", "artifact", "archive", "checkpoint", "wiki"]),
  ref: Schema.String,
  date: Schema.String,
  snippet: Schema.String,
  origin: Schema.optional(Schema.String),
});
export type ProjectRecallHit = typeof ProjectRecallHit.Type;

export const ProjectRecallResult = Schema.Struct({
  results: Schema.Array(ProjectRecallHit),
  note: Schema.optional(Schema.String),
});
export type ProjectRecallResult = typeof ProjectRecallResult.Type;

export const ProjectMemoryReadInput = Schema.Struct({
  project: ProjectRef,
  all: Schema.optional(Schema.Boolean).annotate({
    description:
      "Every entry, preferences first, one page at a time. Use only when the brief is not enough.",
  }),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: "With all: the first entry to return. Defaults to 0.",
  }),
  limit: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(200)),
  ).annotate({ description: "With all: how many entries to return, 1-200. Defaults to 50." }),
});
export type ProjectMemoryReadInput = typeof ProjectMemoryReadInput.Type;

export const ProjectMemoryReadResult = Schema.Struct({
  project: Schema.Struct({ title: Schema.String }),
  entries: Schema.Array(ProjectMemoryEntry),
  omitted: Schema.optional(Schema.Int),
  note: Schema.optional(Schema.String),
});
export type ProjectMemoryReadResult = typeof ProjectMemoryReadResult.Type;

export const ProjectMemorySearchInput = Schema.Struct({
  project: ProjectRef,
  query: Query,
});
export type ProjectMemorySearchInput = typeof ProjectMemorySearchInput.Type;

export const ProjectMemoryWriteInput = Schema.Struct({
  project: ProjectRef,
  key: MemoryKey,
  text: MemoryText,
  kind: Schema.optional(MaestroMemoryKind).annotate({
    description: "One of preference, project, thread, or fact. Defaults to fact.",
  }),
});
export type ProjectMemoryWriteInput = typeof ProjectMemoryWriteInput.Type;

export const ProjectMemoryForgetInput = Schema.Struct({
  project: ProjectRef,
  key: MemoryKey,
});
export type ProjectMemoryForgetInput = typeof ProjectMemoryForgetInput.Type;

export const ProjectArtifactListInput = Schema.Struct({
  project: ProjectRef,
});
export type ProjectArtifactListInput = typeof ProjectArtifactListInput.Type;

export const ProjectArtifactListResult = SuiteArtifactListResult;
export type ProjectArtifactListResult = typeof ProjectArtifactListResult.Type;

export const ProjectArtifactReadInput = Schema.Struct({
  project: ProjectRef,
  name: SuiteArtifactName,
});
export type ProjectArtifactReadInput = typeof ProjectArtifactReadInput.Type;

export const ProjectArtifactReadResult = SuiteArtifactReadResult;
export type ProjectArtifactReadResult = typeof ProjectArtifactReadResult.Type;

export const ProjectArtifactSearchInput = Schema.Struct({
  project: ProjectRef,
  query: Query,
});
export type ProjectArtifactSearchInput = typeof ProjectArtifactSearchInput.Type;

export const ProjectArtifactSearchResult = SuiteArtifactSearchResult;
export type ProjectArtifactSearchResult = typeof ProjectArtifactSearchResult.Type;

export const ProjectArtifactWriteInput = Schema.Struct({
  project: ProjectRef,
  name: SuiteArtifactName,
  content: SuiteArtifactContent,
  expectedRevision: Schema.optional(Schema.Number).annotate({
    description:
      "The revision you read. A save is refused if the artifact has moved on, so merge and read again.",
  }),
});
export type ProjectArtifactWriteInput = typeof ProjectArtifactWriteInput.Type;

export const ProjectArtifactWriteResult = SuiteArtifactWriteResult;
export type ProjectArtifactWriteResult = typeof ProjectArtifactWriteResult.Type;

export const ProjectArtifactDeleteInput = Schema.Struct({
  project: ProjectRef,
  name: SuiteArtifactName,
});
export type ProjectArtifactDeleteInput = typeof ProjectArtifactDeleteInput.Type;

export const ProjectArtifactDeleteResult = SuiteArtifactDeleteResult;
export type ProjectArtifactDeleteResult = typeof ProjectArtifactDeleteResult.Type;

export const ProjectTag = Schema.Struct({
  id: ProjectId,
  title: Schema.String,
});
export type ProjectTag = typeof ProjectTag.Type;

export const ProjectWikiIndexProject = Schema.Struct({
  id: ProjectId,
  title: Schema.String,
  pageCount: Schema.Number,
  compiledThrough: Schema.NullOr(Schema.String),
  pendingClaims: Schema.Number,
  openConflicts: Schema.Number,
});
export type ProjectWikiIndexProject = typeof ProjectWikiIndexProject.Type;

export const ProjectWikiIndexInput = Schema.Struct({
  project: ProjectRef,
  category: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
    description:
      "Only pages in this category, such as decisions or runbooks. Omit for every category.",
  }),
});
export type ProjectWikiIndexInput = typeof ProjectWikiIndexInput.Type;

export const ProjectWikiIndexResult = Schema.Struct({
  enabled: Schema.Boolean,
  compiledThrough: Schema.NullOr(Schema.String),
  pendingClaims: Schema.Number,
  openConflicts: Schema.Number,
  categories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
  pages: Schema.Array(
    Schema.Struct({
      ...WikiPageSummary.fields,
      project: Schema.optional(ProjectTag),
    }),
  ),
  omittedPages: Schema.Number,
  projects: Schema.optional(Schema.Array(ProjectWikiIndexProject)),
  note: Schema.optional(Schema.String),
});
export type ProjectWikiIndexResult = typeof ProjectWikiIndexResult.Type;

export const ProjectWikiReadInput = Schema.Struct({
  project: ProjectRef,
  slug: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "The page slug, as listed, such as build-and-test.",
  }),
});
export type ProjectWikiReadInput = typeof ProjectWikiReadInput.Type;

export const ProjectWikiReadResult = SuiteWikiReadResult;
export type ProjectWikiReadResult = typeof ProjectWikiReadResult.Type;

export const ProjectWikiSearchInput = Schema.Struct({
  project: ProjectRef,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "What to look for, as a few words. Example: 'test setup'.",
  }),
});
export type ProjectWikiSearchInput = typeof ProjectWikiSearchInput.Type;

export const ProjectWikiSearchHit = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  category: Schema.String,
  excerpt: Schema.String,
  updatedAt: Schema.String,
  generated: Schema.optional(Schema.Boolean),
  citations: Schema.Array(SuiteWikiSearchCitation),
  project: Schema.optional(ProjectTag),
});
export type ProjectWikiSearchHit = typeof ProjectWikiSearchHit.Type;

export const ProjectWikiSearchResult = Schema.Struct({
  enabled: Schema.Boolean,
  results: Schema.Array(ProjectWikiSearchHit),
  note: Schema.optional(Schema.String),
});
export type ProjectWikiSearchResult = typeof ProjectWikiSearchResult.Type;

const ProjectRecallTool = Tool.make("project_recall", {
  description:
    "Search this project's wiki, memory and Artifacts at once, by words and meaning. The user's decisions come first, then wiki pages, then the closest other matches. Returns snippets and refs. In a Suite thread, search suite_recall first. Example: {query:'release steps'}.",
  parameters: ProjectRecallInput,
  success: ProjectRecallResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Recall what this project knows")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectMemoryReadTool = Tool.make("project_memory_read", {
  description:
    "Read this project's memory: short durable facts every thread in the project shares. No arguments returns a brief, the user's decisions first; all:true with offset and limit pages through every entry. To find one entry use project_memory_search.",
  parameters: ProjectMemoryReadInput,
  success: ProjectMemoryReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read this project's memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectMemorySearchTool = Tool.make("project_memory_search", {
  description:
    "Search this project's memory by words and meaning. Returns matching entries, the user's decisions first. Example: {query:'package manager'}.",
  parameters: ProjectMemorySearchInput,
  success: SuiteMemorySearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Search this project's memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectMemoryWriteTool = Tool.make("project_memory_write", {
  description:
    "Save or replace one durable fact about this project, keyed by a short slug, under 600 characters: a convention, architecture fact, gotcha or decision that any future thread in this codebase needs. The user's decisions are protected: your change to one is saved as a proposal. Never save task or thread status. In a Suite thread, facts about the Suite's goal go to suite_memory_write. Example: {key:'package-manager', text:'pnpm only; npm breaks the lockfile.'}.",
  parameters: ProjectMemoryWriteInput,
  success: SuiteMemoryWriteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a project memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectMemoryForgetTool = Tool.make("project_memory_forget", {
  description: "Delete one fact from this project's memory by key, when it is wrong or obsolete.",
  parameters: ProjectMemoryForgetInput,
  success: SuiteMemoryForgetResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Forget a project memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectArtifactListTool = Tool.make("project_artifact_list", {
  description:
    "List this project's Artifacts: name, revision and updatedAt. An inventory; to find one use project_artifact_search.",
  parameters: ProjectArtifactListInput,
  success: ProjectArtifactListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List this project's artifacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectArtifactReadTool = Tool.make("project_artifact_read", {
  description:
    "Read one of this project's Artifacts in full, with its revision. Read before writing.",
  parameters: ProjectArtifactReadInput,
  success: ProjectArtifactReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a project artifact")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectArtifactSearchTool = Tool.make("project_artifact_search", {
  description:
    "Search this project's Artifacts by name, content and meaning. Returns the best matches with excerpts; read one with project_artifact_read. Example: {query:'auth design'}.",
  parameters: ProjectArtifactSearchInput,
  success: ProjectArtifactSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Search this project's artifacts")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectArtifactWriteTool = Tool.make("project_artifact_write", {
  description:
    "Save a project Artifact: a markdown document every thread in this project and the user can read, for designs, runbooks and findings about the codebase. Write the whole document; it replaces what is stored. Pass the revision you read as expectedRevision so a concurrent edit is refused. In a Suite thread, the Suite's plans and reports go to suite_artifact_write.",
  parameters: ProjectArtifactWriteInput,
  success: ProjectArtifactWriteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a project artifact")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectArtifactDeleteTool = Tool.make("project_artifact_delete", {
  description: "Delete one of this project's Artifacts, when the user asks or it is obsolete.",
  parameters: ProjectArtifactDeleteInput,
  success: ProjectArtifactDeleteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Delete a project artifact")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectWikiIndexTool = Tool.make("project_wiki_index", {
  description:
    "List this project's wiki pages by category. An inventory; to find something use project_wiki_search.",
  parameters: ProjectWikiIndexInput,
  success: ProjectWikiIndexResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: wikiDependencies,
})
  .annotate(Tool.Title, "List this project's wiki pages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectWikiReadTool = Tool.make("project_wiki_read", {
  description:
    "Read one project wiki page in full: markdown, citations with the quote behind each claim, open conflicts, and links. Example: {slug:'build-and-test'}.",
  parameters: ProjectWikiReadInput,
  success: ProjectWikiReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: wikiDependencies,
})
  .annotate(Tool.Title, "Read a project wiki page")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

const ProjectWikiSearchTool = Tool.make("project_wiki_search", {
  description:
    "Search this project's compiled wiki pages and claims by words and meaning. A page is the project's record: it outranks project memory and Artifacts, and ranks below what the user says now and the user's decisions. Example: {query:'test setup'}.",
  parameters: ProjectWikiSearchInput,
  success: ProjectWikiSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: wikiDependencies,
})
  .annotate(Tool.Title, "Search this project's wiki")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);

export const ProjectKnowledgeToolkit = Toolkit.make(
  ProjectRecallTool,
  ProjectMemoryReadTool,
  ProjectMemorySearchTool,
  ProjectMemoryWriteTool,
  ProjectMemoryForgetTool,
  ProjectArtifactListTool,
  ProjectArtifactReadTool,
  ProjectArtifactSearchTool,
  ProjectArtifactWriteTool,
  ProjectArtifactDeleteTool,
  ProjectWikiIndexTool,
  ProjectWikiReadTool,
  ProjectWikiSearchTool,
);
