/** The compiled Suite wiki every thread in a Suite may read: its index, one page, and a search over pages and claims. */
import {
  OrchestratorMcpFailure,
  TrimmedNonEmptyString,
  WikiCitation,
  WikiPageSummary,
  WikiSourceKind,
  WikiSourceOrigin,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  SuiteMirror.SuiteMirror,
  ThreadManagementService.ThreadManagementService,
  SuiteWiki.SuiteWiki,
];

const SuiteRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
  description:
    "Only for clients outside KCode: the Suite's slug (e.g. project-kcode), an old slug, or its id. Omit inside a Suite thread.",
});

export const SuiteWikiIndexInput = Schema.Struct({
  suite: SuiteRef,
  category: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
    description:
      "Only pages in this category, such as decisions or runbooks. Omit for every category.",
  }),
});
export type SuiteWikiIndexInput = typeof SuiteWikiIndexInput.Type;

export const SuiteWikiIndexResult = Schema.Struct({
  enabled: Schema.Boolean,
  compiledThrough: Schema.NullOr(Schema.String),
  pendingClaims: Schema.Number,
  openConflicts: Schema.Number,
  categories: Schema.Array(Schema.Struct({ category: Schema.String, count: Schema.Number })),
  pages: Schema.Array(WikiPageSummary),
  omittedPages: Schema.Number,
  note: Schema.optional(Schema.String),
});
export type SuiteWikiIndexResult = typeof SuiteWikiIndexResult.Type;

export const SuiteWikiReadInput = Schema.Struct({
  suite: SuiteRef,
  slug: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "The page slug, as listed, such as merge-policy.",
  }),
});
export type SuiteWikiReadInput = typeof SuiteWikiReadInput.Type;

export const SuiteWikiReadResult = Schema.Struct({
  ...WikiPageSummary.fields,
  body: Schema.String,
  compiledThrough: Schema.String,
  citations: Schema.Array(WikiCitation),
  conflicts: Schema.Array(Schema.String),
  linksTo: Schema.Array(Schema.String),
  linkedFrom: Schema.Array(Schema.String),
});
export type SuiteWikiReadResult = typeof SuiteWikiReadResult.Type;

export const SuiteWikiSearchInput = Schema.Struct({
  suite: SuiteRef,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "What to look for, as a few words. Example: 'release date'.",
  }),
});
export type SuiteWikiSearchInput = typeof SuiteWikiSearchInput.Type;

export const SuiteWikiSearchCitation = Schema.Struct({
  marker: Schema.String,
  quote: Schema.String,
  sourceKind: WikiSourceKind,
  sourceRef: Schema.String,
  sourceOrigin: WikiSourceOrigin,
  sourceAt: Schema.String,
});
export type SuiteWikiSearchCitation = typeof SuiteWikiSearchCitation.Type;

export const SuiteWikiSearchHit = Schema.Struct({
  slug: Schema.String,
  title: Schema.String,
  category: Schema.String,
  excerpt: Schema.String,
  updatedAt: Schema.String,
  generated: Schema.optional(Schema.Boolean),
  citations: Schema.Array(SuiteWikiSearchCitation),
});
export type SuiteWikiSearchHit = typeof SuiteWikiSearchHit.Type;

export const SuiteWikiSearchResult = Schema.Struct({
  enabled: Schema.Boolean,
  results: Schema.Array(SuiteWikiSearchHit),
  note: Schema.optional(Schema.String),
});
export type SuiteWikiSearchResult = typeof SuiteWikiSearchResult.Type;

const SuiteWikiIndexTool = Tool.make("suite_wiki_index", {
  description:
    "List this Suite's compiled wiki pages and its overview. This is the wiki inventory; to find something, use suite_wiki_search. The wiki is KCode's compiled record of what was decided and how things work, built from memory, Artifacts and thread reports. Its pages outrank other memory and Artifacts, but a newer user decision in memory and a claim's verbatim quote outrank a page sentence. Example: {category:'decisions'}.",
  parameters: SuiteWikiIndexInput,
  success: SuiteWikiIndexResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List this Suite's wiki pages")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteWikiReadTool = Tool.make("suite_wiki_read", {
  description:
    "Read one compiled Suite wiki page in full: its markdown, its citations with the verbatim quote behind each claim, its open conflicts, and its links. The wiki is KCode's compiled record, built from memory, Artifacts and thread reports; search or read it first for context. Its pages outrank other memory and Artifacts, but a newer user decision in memory and a claim's verbatim quote outrank a page sentence. Example: {slug:'merge-policy'}.",
  parameters: SuiteWikiReadInput,
  success: SuiteWikiReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a Suite wiki page")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteWikiSearchTool = Tool.make("suite_wiki_search", {
  description:
    "Search this Suite's compiled wiki pages and their claims, by words in titles, summaries, page text, claim text and quotes. Use it first, before memory and Artifacts, to find something. The wiki is KCode's compiled record, built from memory, Artifacts and thread reports. Its pages outrank other memory and Artifacts, but a newer user decision in memory and a claim's verbatim quote outrank a page sentence. Example: {query:'release date'}.",
  parameters: SuiteWikiSearchInput,
  success: SuiteWikiSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Search this Suite's wiki")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

export const SuiteWikiToolkit = Toolkit.make(
  SuiteWikiIndexTool,
  SuiteWikiReadTool,
  SuiteWikiSearchTool,
);
