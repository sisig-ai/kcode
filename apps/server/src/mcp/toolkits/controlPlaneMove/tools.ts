/** The steps one linked machine drives here to move a Suite from this machine to itself. */
import {
  ControlPlaneMoveToolInput,
  ControlPlaneMoveToolResult,
  KCODE_CONTROL_PLANE_MOVE_TOOL,
  OrchestratorMcpFailure,
} from "@kcode/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ControlPlaneSource from "../../../controlPlane/ControlPlaneSource.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const ControlPlaneMoveTool = Tool.make(KCODE_CONTROL_PLANE_MOVE_TOOL, {
  description:
    "Move a Suite between linked machines, one step per action. The machine that owns the Suite answers `describe`, `prepare`, `seal`, `export`, `commit`, `abort`, `move_now` and `announce`; the machine taking the Suite drives them over its link. Only a full-access linked machine is offered it, and only its commit moves the Suite.",
  parameters: ControlPlaneMoveToolInput,
  success: ControlPlaneMoveToolResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    ControlPlaneSource.ControlPlaneSource,
    // Every write here first reads the calling client, which the access layer resolves by link.
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Move a Suite between machines")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  // The other half of a link calls this; no agent and no other client is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const ControlPlaneMoveToolkit = Toolkit.make(ControlPlaneMoveTool);
