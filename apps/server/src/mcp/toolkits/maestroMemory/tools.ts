/** The tools Maestro uses to keep short facts across chats. */
import {
  OrchestratorMcpFailure,
  SuiteId,
  TrimmedNonEmptyString,
  clampedPositiveInt,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import {
  MaestroMemory,
  MaestroMemoryEntry,
  MaestroMemoryKind,
} from "../../../maestro/MaestroMemory.ts";
import * as MaestroConsolidation from "../../../consolidation/MaestroConsolidation.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  MaestroMemory,
  MaestroConsolidation.MaestroConsolidation,
  ThreadManagementService.ThreadManagementService,
  SuiteService.SuiteService,
  SuiteMirror.SuiteMirror,
  SuiteWiki.SuiteWiki,
];

export const MaestroMemoryReadInput = Schema.Struct({
  query: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Only entries whose key or text contains this text, ignoring case.",
    }),
  ),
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
export type MaestroMemoryReadInput = typeof MaestroMemoryReadInput.Type;

export const MaestroMemoryWriteInput = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "Short slug that identifies the fact; writing the same key replaces it.",
  }),
  text: TrimmedNonEmptyString.check(Schema.isMaxLength(600)).annotate({
    description: "The fact to remember, under 600 characters.",
  }),
  kind: Schema.optional(MaestroMemoryKind).annotate({
    description: "One of preference, project, thread, or fact. Defaults to fact.",
  }),
});
export type MaestroMemoryWriteInput = typeof MaestroMemoryWriteInput.Type;

export const MaestroMemoryForgetInput = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "The key of the fact to delete.",
  }),
});
export type MaestroMemoryForgetInput = typeof MaestroMemoryForgetInput.Type;

export const MaestroRecallInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "What to look for, as a few words. Example: 'release date'.",
  }),
});
export type MaestroRecallInput = typeof MaestroRecallInput.Type;

export const MaestroRecallResult = Schema.Struct({
  text: Schema.String,
});
export type MaestroRecallResult = typeof MaestroRecallResult.Type;

export const MaestroSearchDomain = Schema.Literals([
  "memory",
  "artifact",
  "wiki",
  "kanban",
  "thread",
]);

export const MaestroSearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description: "What to look for, as a few words. Example: 'release date'.",
  }),
  domains: Schema.optional(Schema.Array(MaestroSearchDomain)).annotate({
    description: "Only these sources: memory, artifact, wiki, kanban, thread. Default: all five.",
  }),
  suite: Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
    description:
      "Only this Suite, by slug, old slug, or id. Default: every Suite, plus threads outside any Suite.",
  }),
  limit: Schema.optional(clampedPositiveInt(50)).annotate({
    description: "Most hits to return, 1-50. Default 20.",
  }),
});
export type MaestroSearchInput = typeof MaestroSearchInput.Type;

export const MaestroSearchHit = Schema.Struct({
  id: Schema.String,
  sourceType: MaestroSearchDomain,
  suite: Schema.optional(Schema.Struct({ id: SuiteId, slug: Schema.String, title: Schema.String })),
  ref: Schema.String,
  link: Schema.optional(Schema.String),
  snippet: Schema.String,
  score: Schema.Number,
});
export type MaestroSearchHit = typeof MaestroSearchHit.Type;

export const MaestroSearchResult = Schema.Struct({
  hits: Schema.Array(MaestroSearchHit),
});
export type MaestroSearchResult = typeof MaestroSearchResult.Type;

// Not capped at the entry limit: a memory an older build left over it must still read.
const total = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const MaestroMemoryReadResult = Schema.Struct({
  entries: Schema.Array(MaestroMemoryEntry),
  total,
  /** How many entries the brief left out; absent on a search or a page. */
  omitted: Schema.optional(Schema.Int),
  note: Schema.optional(Schema.String),
});
export type MaestroMemoryReadResult = typeof MaestroMemoryReadResult.Type;

export const MaestroMemoryWriteResult = Schema.Struct({
  entry: MaestroMemoryEntry,
  total,
});
export type MaestroMemoryWriteResult = typeof MaestroMemoryWriteResult.Type;

export const MaestroMemoryForgetResult = Schema.Struct({
  removed: Schema.Boolean,
  total,
});
export type MaestroMemoryForgetResult = typeof MaestroMemoryForgetResult.Type;

const MaestroMemoryReadTool = Tool.make("maestro_memory_read", {
  description:
    "Read Maestro's long-term memory: short facts saved in earlier chats (preferences, project nicknames, threads worth tracking). Read it at the start of a chat and after compaction, not every turn. With no arguments it returns a brief of about 6,000 characters, preferences first, then the newest entries, and says how many it left out. `query` searches every entry by text; `all: true` with `offset`/`limit` pages through all of them. To find something, maestro_recall (or `query`) searches instead of paging with `all: true`. Example: {query:'default model'}.",
  parameters: MaestroMemoryReadInput,
  success: MaestroMemoryReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read Maestro's memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOrExternal);

const MaestroMemoryWriteTool = Tool.make("maestro_memory_write", {
  description:
    "Save or replace one durable fact in Maestro's memory, keyed by a short slug. One fact per key, under 600 characters. Use it liberally for durable user facts, preferences and context, and never for passing task status. Example: {key:'pref-default-model', kind:'preference', text:'Use Sonnet for small fixes unless told otherwise.'}.",
  parameters: MaestroMemoryWriteInput,
  success: MaestroMemoryWriteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a Maestro memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOrExternal);

const MaestroMemoryForgetTool = Tool.make("maestro_memory_forget", {
  description:
    "Delete one fact from Maestro's memory by key, when it is wrong or no longer useful. Example: {key:'pref-default-model'}.",
  parameters: MaestroMemoryForgetInput,
  success: MaestroMemoryForgetResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Forget a Maestro memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOnly);

const MaestroRecallTool = Tool.make("maestro_recall", {
  description:
    "Search Maestro's memory, past daily checkpoints and archived memory entries at once. It also searches the compiled wiki of every Suite. Use it before asking the user to repeat something. Returns short matching snippets, not whole entries. Example: {query:'release date'}.",
  parameters: MaestroRecallInput,
  success: MaestroRecallResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  // The wiki store's search now reads the local semantic index.
  dependencies: [...dependencies, SqlClient.SqlClient],
})
  .annotate(Tool.Title, "Recall what Maestro remembers")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOrExternal);

const MaestroSearchTool = Tool.make("maestro_search", {
  description:
    "Search every Suite on this machine and all past threads at once: Suite memories, Artifacts, compiled wikis, Kanban cards, and thread titles and messages. Maestro only. Use it to find where something was decided or written without knowing which Suite or thread holds it. Returns short hits with their source, Suite, reference, and score. Example: {query:'release date', limit:10}.",
  parameters: MaestroSearchInput,
  success: MaestroSearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    ...dependencies,
    SqlClient.SqlClient,
    ThreadSearch.ThreadSearch,
    ServerEnvironment.ServerEnvironmentIdentity,
  ],
})
  .annotate(Tool.Title, "Search Suites and threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOnly);

export const MaestroMemoryToolkit = Toolkit.make(
  MaestroMemoryReadTool,
  MaestroMemoryWriteTool,
  MaestroMemoryForgetTool,
  MaestroRecallTool,
  MaestroSearchTool,
);
