import {
  ADVISOR_TOOL_NAME,
  AdvisorConsultInput,
  AdvisorConsultResult,
  OrchestratorMcpFailure,
} from "@kcode/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as Advisor from "../../../advisor/AdvisorService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const AdvisorTool = Tool.make(ADVISOR_TOOL_NAME, {
  description:
    "Consult a stronger advisor model that sees this thread's transcript. Use after brief orientation before substantive work, when stuck or before changing direction, and before declaring done. Optional `question` or `focus`. Returns concise strategic advice; it runs no tools.",
  parameters: AdvisorConsultInput,
  success: AdvisorConsultResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [McpInvocationContext.McpInvocationContext, Advisor.AdvisorService],
})
  .annotate(Tool.Title, "Consult the advisor")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleWhenAdvisorActive);

export const AdvisorToolkit = Toolkit.make(AdvisorTool);
