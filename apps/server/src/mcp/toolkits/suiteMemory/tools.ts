/** The tools that keep a Suite's short facts, one memory per Suite: every thread in the Suite reads and writes. */
import {
  MaestroMemoryKind,
  OrchestratorMcpFailure,
  SUITE_MEMORY_MAX_ENTRIES,
  SuiteGoal,
  SuiteMemoryEntry,
  SuiteTitle,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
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
];

export const SuiteMemoryReadInput = Schema.Struct({
  query: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(200)).annotate({
      description: "Only entries whose key or text contains this text, ignoring case.",
    }),
  ),
});
export type SuiteMemoryReadInput = typeof SuiteMemoryReadInput.Type;

export const SuiteMemoryWriteInput = Schema.Struct({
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

const total = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
  Schema.isLessThanOrEqualTo(SUITE_MEMORY_MAX_ENTRIES),
);

export const SuiteMemoryReadResult = Schema.Struct({
  suite: Schema.Struct({ title: SuiteTitle, goal: SuiteGoal }),
  entries: Schema.Array(SuiteMemoryEntry),
});
export type SuiteMemoryReadResult = typeof SuiteMemoryReadResult.Type;

export const SuiteMemoryWriteResult = Schema.Struct({ entry: SuiteMemoryEntry, total });
export type SuiteMemoryWriteResult = typeof SuiteMemoryWriteResult.Type;

export const SuiteMemoryForgetResult = Schema.Struct({ removed: Schema.Boolean, total });
export type SuiteMemoryForgetResult = typeof SuiteMemoryForgetResult.Type;

const SuiteMemoryReadTool = Tool.make("suite_memory_read", {
  description:
    "Read this Suite's long-term memory: short facts saved in earlier turns (the goal's details, decisions, threads worth tracking). Call it at the start of every turn, after compaction most of all. This is this Suite's memory, shared by every thread in the Suite; separate from Maestro's memory and from other Suites. Each entry names the thread that last wrote it. `query` filters by text. Example: {query:'release'}.",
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOnly);

const SuiteMemoryWriteTool = Tool.make("suite_memory_write", {
  description:
    "Save or replace one durable fact in this Suite's memory, keyed by a short slug. One fact per key, under 600 characters. Every thread in the Suite shares this memory and the last write to a key wins, so read first and keep keys specific. Separate from Maestro's memory and from other Suites. Example: {key:'goal-release-date', kind:'project', text:'1.0 ships on the 14th; the changelog is the gate.'}.",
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOnly);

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
  SuiteMemoryWriteTool,
  SuiteMemoryForgetTool,
);
