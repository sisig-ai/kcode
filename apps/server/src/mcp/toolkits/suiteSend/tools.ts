/** How a thread that a Suite agent owns messages that Suite agent in the middle of a turn. */
import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@kcode/contracts";
import { KCODE_SUITE_SEND_TOOL } from "@kcode/shared/kcodeMcpToolPresentation";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { MaestroThreadReports } from "../../../maestro/MaestroThreadReports.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const SuiteSendInput = Schema.Struct({
  message: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)).annotate({
    description: "What the Suite agent needs to know, under 4000 characters.",
  }),
});
export type SuiteSendInput = typeof SuiteSendInput.Type;

export const SuiteSendResult = Schema.Struct({ delivery: Schema.Literal("sent") });

const SuiteSendTool = Tool.make(KCODE_SUITE_SEND_TOOL, {
  description:
    "Message the Suite agent that gave you this work, only when you are blocked or need a decision only it can make, never for routine progress or status updates. KCode reports to the Suite agent by itself when you are blocked, or when your turn finishes with no background work left, so never send your final result with this.",
  parameters: SuiteSendInput,
  success: SuiteSendResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    MaestroThreadReports,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Message the Suite agent")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteOwnedOnly);

export const SuiteSendToolkit = Toolkit.make(SuiteSendTool);
