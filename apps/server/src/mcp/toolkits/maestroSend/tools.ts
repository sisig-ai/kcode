/** How a thread that Maestro owns messages it, and what a linked environment collects from here. */
import {
  KCODE_COORDINATOR_REPORTS_WAIT_TOOL,
  OrchestratorMcpFailure,
  RemoteCoordinatorReportsWaitInput,
  RemoteCoordinatorReportsWaitResult,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import { KCODE_MAESTRO_SEND_TOOL } from "@kcode/shared/kcodeMcpToolPresentation";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { MaestroThreadReports } from "../../../maestro/MaestroThreadReports.ts";
import { RemoteCoordinatorOutbox } from "../../../maestro/RemoteCoordinatorOutbox.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const MaestroSendInput = Schema.Struct({
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)).annotate({
    description: "What Maestro needs to know, under 4000 characters.",
  }),
});
export type MaestroSendInput = typeof MaestroSendInput.Type;

export const MaestroSendResult = Schema.Struct({ delivery: Schema.Literal("sent") });

const MaestroSendTool = Tool.make(KCODE_MAESTRO_SEND_TOOL, {
  description:
    "Message Maestro, the agent that gave you this work, only when you are blocked or need a decision only it can make, never for routine progress or status updates. KCode reports to Maestro by itself when you are blocked, or when your turn finishes with no background work left, so never send your final result with this.",
  parameters: MaestroSendInput,
  success: MaestroSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    MaestroThreadReports,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Message Maestro")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOwnedOrSuiteAgent);

const CoordinatorReportsWaitTool = Tool.make(KCODE_COORDINATOR_REPORTS_WAIT_TOOL, {
  description:
    "Internal: a linked KCode environment collects reports and messages its coordinator threads have queued here.",
  parameters: RemoteCoordinatorReportsWaitInput,
  success: RemoteCoordinatorReportsWaitResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    RemoteCoordinatorOutbox,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Collect coordinator reports")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const MaestroSendToolkit = Toolkit.make(MaestroSendTool, CoordinatorReportsWaitTool);
