/** The tools a Suite agent keeps its set of member threads and its goal with. */
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  SUITE_TITLE_MAX_LENGTH,
  SuiteGoal,
  SuiteThreadSource,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  SuiteService.SuiteService,
  ThreadManagementService.ThreadManagementService,
  PeerLinks.PeerLinks,
];

const SuiteRef = Schema.optional(TrimmedNonEmptyString.check(Schema.isMaxLength(64))).annotate({
  description:
    "Only for clients outside KCode: the Suite's slug (e.g. project-kcode), an old slug, or its id. Omit inside a Suite thread.",
});

/** A member as an agent sees it: `local` says whether it runs on this environment. */
export const SuiteThreadView = Schema.Struct({
  threadId: ThreadId,
  environmentId: EnvironmentId,
  title: Schema.String,
  source: SuiteThreadSource,
  addedAt: Schema.String,
  local: Schema.Boolean,
});
export type SuiteThreadView = typeof SuiteThreadView.Type;

export const SuiteThreadListResult = Schema.Struct({ threads: Schema.Array(SuiteThreadView) });
export type SuiteThreadListResult = typeof SuiteThreadListResult.Type;

export const SuiteThreadAdoptInput = Schema.Struct({
  threadId: ThreadId.annotate({ description: "The thread to take into this Suite." }),
  // Plain rather than OrchestratorMcpEnvironmentTarget: this handler needs the id itself, and
  // the routing wrapper forwards every call that carries that exact schema.
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description: "Linked environment the thread lives on. Omit for this one.",
    }),
  ),
  title: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(SUITE_TITLE_MAX_LENGTH)).annotate({
      description:
        "Name to remember a linked environment's thread by. A thread here keeps its own title.",
    }),
  ),
});
export type SuiteThreadAdoptInput = typeof SuiteThreadAdoptInput.Type;

export const SuiteThreadAdoptResult = SuiteThreadListResult;
export type SuiteThreadAdoptResult = typeof SuiteThreadAdoptResult.Type;

export const SuiteThreadRemoveInput = Schema.Struct({
  threadId: ThreadId.annotate({ description: "The thread to take out of this Suite." }),
  environmentId: Schema.optional(
    EnvironmentId.annotate({
      description: "Linked environment the thread lives on. Omit for this one.",
    }),
  ),
});
export type SuiteThreadRemoveInput = typeof SuiteThreadRemoveInput.Type;

export const SuiteThreadRemoveResult = Schema.Struct({ removed: Schema.Boolean });
export type SuiteThreadRemoveResult = typeof SuiteThreadRemoveResult.Type;

export const SuiteThreadListInput = Schema.Struct({ suite: SuiteRef });
export type SuiteThreadListInput = typeof SuiteThreadListInput.Type;

const SuiteThreadListTool = Tool.make("suite_thread_list", {
  description:
    "List the threads in this Suite, on this environment and on linked ones. Each has `local` telling you where it runs; open one with kcode_thread_read.",
  parameters: SuiteThreadListInput,
  success: SuiteThreadListResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "List this Suite's threads")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOrExternal);

const SuiteThreadAdoptTool = Tool.make("suite_thread_adopt", {
  description:
    "Take a thread that already exists into this Suite, when the user asks for it. A thread here must exist and must not be another coordinator chat; a thread on a linked environment is remembered by the id you give it.",
  parameters: SuiteThreadAdoptInput,
  success: SuiteThreadAdoptResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Add a thread to this Suite")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOnly);

const SuiteThreadRemoveTool = Tool.make("suite_thread_remove", {
  description:
    "Take a thread out of this Suite. The thread itself is not changed or archived; it only stops belonging here.",
  parameters: SuiteThreadRemoveInput,
  success: SuiteThreadRemoveResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Remove a thread from this Suite")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOnly);

export const SuiteGoalUpdateInput = Schema.Struct({
  goal: SuiteGoal.annotate({ description: "The Suite's whole new goal, at most 2000 characters." }),
});
export type SuiteGoalUpdateInput = typeof SuiteGoalUpdateInput.Type;

export const SuiteGoalUpdateResult = Schema.Struct({ goal: SuiteGoal });
export type SuiteGoalUpdateResult = typeof SuiteGoalUpdateResult.Type;

const SuiteGoalUpdateTool = Tool.make("suite_goal_update", {
  description:
    "Replace this Suite's goal when the user states or changes it. The goal shows in the Suite header and in your instructions. Example: {goal:'Ship 1.0 by the 14th; the changelog is the gate.'}.",
  parameters: SuiteGoalUpdateInput,
  success: SuiteGoalUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Update this Suite's goal")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteAgentOnly);

export const SuiteThreadsToolkit = Toolkit.make(
  SuiteThreadListTool,
  SuiteThreadAdoptTool,
  SuiteThreadRemoveTool,
  SuiteGoalUpdateTool,
);
