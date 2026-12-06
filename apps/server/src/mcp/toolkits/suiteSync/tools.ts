/** The one call a Suite's own environment makes here to sync its artifact mirror. */
import { OrchestratorMcpFailure } from "@kcode/contracts";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const SuiteSyncTool = Tool.make("kcode_suite_sync", {
  description:
    "Sync a Suite whose member threads live on this machine. It records the members, stores the artifacts pushed to it and answers with the artifacts it needs and the changes its members made. A linked environment calls it; nothing else is offered it.",
  parameters: SuiteMirror.SuiteSyncInput,
  success: SuiteMirror.SuiteSyncResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    SuiteMirror.SuiteMirror,
    ThreadManagementService.ThreadManagementService,
  ],
})
  .annotate(Tool.Title, "Sync a Suite's mirror")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  // A Suite's own environment calls this; no agent and no other client is offered it.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.linkedCallersOnly);

export const SuiteSyncToolkit = Toolkit.make(SuiteSyncTool);
