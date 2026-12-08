/** The one call two linked environments make to keep their Global Skills the same. */
import { OrchestratorMcpFailure } from "@kcode/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as Schema from "effect/Schema";

import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/** The caller's whole state, sent only while it has not seen the callee agree with it. */
export const GlobalSkillSyncInput = Schema.Struct({
  /** The caller's snapshot stamp: a callee holding another one answers with its own at once. */
  stamp: Schema.String,
  skills: Schema.optional(Schema.Array(GlobalSkillService.GlobalSkillRecord)),
  usage: Schema.optional(Schema.Array(GlobalSkillService.GlobalSkillUsageRecord)),
  /** The caller's instructions stamp: a callee holding another one answers with its own at once. */
  agentInstructionsStamp: Schema.optional(Schema.String),
  agentInstructions: Schema.optional(GlobalSkillService.AgentInstructionsRecord),
  /** 0..120000: hold the call until something changes here, so a change arrives in seconds. */
  waitMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 120_000 }))),
});
export type GlobalSkillSyncInput = typeof GlobalSkillSyncInput.Type;

export const GlobalSkillSyncResult = Schema.Struct({
  stamp: Schema.String,
  skills: Schema.optional(Schema.Array(GlobalSkillService.GlobalSkillRecord)),
  usage: Schema.optional(Schema.Array(GlobalSkillService.GlobalSkillUsageRecord)),
  /** Absent on an older build, which tells the caller to stop sending instructions to it. */
  agentInstructionsStamp: Schema.optional(Schema.String),
  agentInstructions: Schema.optional(GlobalSkillService.AgentInstructionsRecord),
});
export type GlobalSkillSyncResult = typeof GlobalSkillSyncResult.Type;

const GlobalSkillSyncTool = Tool.make("kcode_global_skill_sync", {
  description:
    "Sync Global Skills and Agent Instructions between linked environments. It merges what it is given, answers with its own when the stamps differ, and otherwise holds the call until something changes here. A linked environment calls it; nothing else is offered it.",
  parameters: GlobalSkillSyncInput,
  success: GlobalSkillSyncResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    GlobalSkillService.GlobalSkillService,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Sync Global Skills and Agent Instructions")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  // A linked environment's own loop calls this; no agent and no other client is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const GlobalSkillSyncToolkit = Toolkit.make(GlobalSkillSyncTool);
