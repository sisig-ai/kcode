/** The tools that keep a Suite's short facts, one memory per Suite: every thread in the Suite reads and writes. */
import {
  MaestroMemoryKind,
  OrchestratorMcpFailure,
  SuiteGoal,
  SuiteMemoryEntry,
  SuiteTitle,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  SuiteMirror.SuiteMirror,
  ThreadManagementService.ThreadManagementService,
  SqlClient.SqlClient,
];

const SuiteRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
  description:
    "Only for clients outside KCode: the Suite's slug (e.g. project-kcode), an old slug, or its id. Omit inside a Suite thread.",
});

export const SuiteMemoryReadInput = Schema.Struct({
  suite: SuiteRef,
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
export type SuiteMemoryReadInput = typeof SuiteMemoryReadInput.Type;

export const SuiteMemorySearchInput = Schema.Struct({
  suite: SuiteRef,
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
    description:
      "Words to look for; an entry matches when any word appears in its key or text, ignoring case.",
  }),
});
export type SuiteMemorySearchInput = typeof SuiteMemorySearchInput.Type;

export const SuiteMemorySearchResult = Schema.Struct({
  entries: Schema.Array(SuiteMemoryEntry),
  note: Schema.optional(Schema.String),
});
export type SuiteMemorySearchResult = typeof SuiteMemorySearchResult.Type;

export const SuiteMemoryWriteInput = Schema.Struct({
  suite: SuiteRef,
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
export type SuiteMemoryWriteInput = typeof SuiteMemoryWriteInput.Type;

export const SuiteMemoryForgetInput = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(64)).annotate({
    description: "The key of the fact to delete.",
  }),
});
export type SuiteMemoryForgetInput = typeof SuiteMemoryForgetInput.Type;

// Not capped at the entry limit: a memory an older build left over it must still read.
const total = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

export const SuiteMemoryReadResult = Schema.Struct({
  suite: Schema.Struct({ title: SuiteTitle, goal: SuiteGoal }),
  entries: Schema.Array(SuiteMemoryEntry),
  /** How many entries the brief left out; absent on a search or a page. */
  omitted: Schema.optional(Schema.Int),
  note: Schema.optional(Schema.String),
  /** The Suite agent's open commitments, after the user's decisions; only in the brief. */
  openCommitments: Schema.optional(Schema.Array(Schema.String)),
});
export type SuiteMemoryReadResult = typeof SuiteMemoryReadResult.Type;

export const SuiteMemoryWriteResult = Schema.Struct({
  entry: SuiteMemoryEntry,
  total,
  note: Schema.optional(Schema.String),
});
export type SuiteMemoryWriteResult = typeof SuiteMemoryWriteResult.Type;

export const SuiteMemoryForgetResult = Schema.Struct({ removed: Schema.Boolean, total });
export type SuiteMemoryForgetResult = typeof SuiteMemoryForgetResult.Type;

const SuiteMemoryReadTool = Tool.make("suite_memory_read", {
  description:
    "Read this Suite's long-term memory: short facts saved in earlier turns (decisions, conventions, threads worth tracking), shared by every thread in the Suite. Read it at the start of a chat and after compaction, not every turn. With no arguments it returns a brief of about 6,000 characters, preferences first, then the newest entries, and says how many it left out. `query` searches every entry by text; `all: true` with `offset`/`limit` pages through all of them. Each entry names the thread that last wrote it. When the Suite has a wiki, search it first with suite_wiki_search or suite_recall; to find an entry, use suite_memory_search or suite_recall instead of all: true. Example: {query:'release'}.",
  parameters: SuiteMemoryReadInput,
  success: SuiteMemoryReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read this Suite's memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteMemorySearchTool = Tool.make("suite_memory_search", {
  description:
    "Search this Suite's memory by words and meaning instead of reading all of it. An entry matches when any query word appears in its key or text, or when its meaning matches the query. Returns matching entries, best first, with the user's decisions first. Archived entries and daily checkpoints are searched by suite_recall. Example: {query:'release date'}.",
  parameters: SuiteMemorySearchInput,
  success: SuiteMemorySearchResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Search this Suite's memory")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteMemoryWriteTool = Tool.make("suite_memory_write", {
  description:
    "Save or replace one durable fact in this Suite's memory, keyed by a short slug. One fact per key, under 600 characters. Every thread in the Suite shares this memory and the last write to a key wins, except that only the Suite agent or the user can change the user's decisions: another thread's change to one is saved as a proposal. Read first and keep keys specific. Use it liberally whenever a durable fact, decision, convention or gotcha comes up, by any thread in the Suite. Never save task or thread status here. Example: {key:'goal-release-date', kind:'project', text:'1.0 ships on the 14th; the changelog is the gate.'}.",
  parameters: SuiteMemoryWriteInput,
  success: SuiteMemoryWriteResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Save a Suite memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);

const SuiteMemoryForgetTool = Tool.make("suite_memory_forget", {
  description:
    "Delete one fact from this Suite's memory by key, when it is wrong or no longer useful. It is gone for every thread in the Suite. Example: {key:'goal-release-date'}.",
  parameters: SuiteMemoryForgetInput,
  success: SuiteMemoryForgetResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Forget a Suite memory")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOnly);

export const SuiteMemoryToolkit = Toolkit.make(
  SuiteMemoryReadTool,
  SuiteMemorySearchTool,
  SuiteMemoryWriteTool,
  SuiteMemoryForgetTool,
);
