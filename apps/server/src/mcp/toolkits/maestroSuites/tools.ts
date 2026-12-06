/** The tools Maestro uses to list, start and read Suites. */
import {
  ModelSelection,
  OrchestratorMcpFailure,
  SuiteArtifact,
  SuiteArtifactName,
  SuiteArtifactSummary,
  SuiteGoal,
  SuiteId,
  SuiteThread,
  SuiteTitle,
  ThreadId,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as SuiteService from "../../../suite/SuiteService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  ThreadManagementService.ThreadManagementService,
];

/** A Suite as Maestro sees it: enough to choose one, not its whole record. */
export const SuiteSummary = Schema.Struct({
  suiteId: SuiteId,
  title: SuiteTitle,
  goal: SuiteGoal,
  archived: Schema.Boolean,
  coordinatorThreadId: ThreadId,
  threadCount: Schema.Number,
  artifactNames: Schema.Array(SuiteArtifactName),
});
export type SuiteSummary = typeof SuiteSummary.Type;

export const SuiteListInput = Schema.Struct({
  includeArchived: Schema.optional(
    Schema.Boolean.annotate({ description: "Also list archived Suites. Defaults to false." }),
  ),
});
export type SuiteListInput = typeof SuiteListInput.Type;

export const SuiteListResult = Schema.Struct({ suites: Schema.Array(SuiteSummary) });
export type SuiteListResult = typeof SuiteListResult.Type;

export const SuiteCreateInput = Schema.Struct({
  title: SuiteTitle.annotate({ description: "Short name the user will see, under 80 characters." }),
  goal: Schema.optional(SuiteGoal).annotate({
    description: "What this Suite is for, in the user's own terms. The Suite agent reads it.",
  }),
  modelSelection: Schema.optional(ModelSelection),
});
export type SuiteCreateInput = typeof SuiteCreateInput.Type;

export const SuiteCreateResult = SuiteSummary;
export type SuiteCreateResult = typeof SuiteCreateResult.Type;

export const SuiteReadInput = Schema.Struct({
  suiteId: SuiteId,
  artifact: Schema.optional(
    SuiteArtifactName.annotate({ description: "Also read this artifact's contents." }),
  ),
});
export type SuiteReadInput = typeof SuiteReadInput.Type;

export const SuiteReadResult = Schema.Struct({
  suite: SuiteSummary,
  members: Schema.Array(SuiteThread),
  artifacts: Schema.Array(SuiteArtifactSummary),
  memoryCount: Schema.Number,
  artifact: Schema.optional(SuiteArtifact),
});
export type SuiteReadResult = typeof SuiteReadResult.Type;

const SuiteListTool = Tool.make("kcode_suite_list", {
  description:
    "List the Suites on this environment, with each one's title, goal, coordinator chat and member count. A Suite is a goal plus one Suite agent plus its threads; talk to its agent with kcode_thread_send using coordinatorThreadId, read its chat with kcode_thread_read.",
  parameters: SuiteListInput,
  success: SuiteListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List Suites")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOnly);

const SuiteCreateTool = Tool.make("kcode_suite_create", {
  description:
    "Start a Suite: a goal, its own Suite agent, its own memory and its own Artifacts, for work with more than one thread behind one goal. The Suite agent runs when you send it its first message with kcode_thread_send using coordinatorThreadId; it reports back by itself when its turn ends.",
  parameters: SuiteCreateInput,
  success: SuiteCreateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Start a Suite")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOnly);

const SuiteReadTool = Tool.make("kcode_suite_read", {
  description:
    "Read one Suite: its goal, members, artifacts and memory count, and with `artifact` one artifact's contents. Use it instead of guessing what a Suite is doing, then message its agent with kcode_thread_send using coordinatorThreadId.",
  parameters: SuiteReadInput,
  success: SuiteReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read a Suite")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOnly);

export const MaestroSuitesToolkit = Toolkit.make(SuiteListTool, SuiteCreateTool, SuiteReadTool);
