/** How a thread that Maestro owns messages Maestro in the middle of a turn. */
import { OrchestratorMcpFailure, TrimmedNonEmptyString } from "@kcode/contracts";
import { KCODE_MAESTRO_SEND_TOOL } from "@kcode/shared/kcodeMcpToolPresentation";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import { MaestroThreadReports } from "../../../maestro/MaestroThreadReports.ts";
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
    "Message Maestro, the agent that gave you this work, in the middle of a turn: progress worth knowing or a question only it can answer. KCode already reports to Maestro by itself when your turn finishes or is blocked, so never send your final result with this.",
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
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToMaestroOwnedOnly);

export const MaestroSendToolkit = Toolkit.make(MaestroSendTool);
