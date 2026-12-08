import { ADVISOR_TOOL_NAME, OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as Advisor from "../../../advisor/AdvisorService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { AdvisorToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(AdvisorToolkit, {
  [ADVISOR_TOOL_NAME]: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const thread = yield* McpInvocationContext.requireThreadScope(scope, ADVISOR_TOOL_NAME);
      if (thread.thread.subagent === true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "A delegated subagent cannot consult this thread's advisor.",
        });
      }
      const advisor = yield* Advisor.AdvisorService;
      return yield* advisor.consult(thread.thread.threadId, input);
    }),
  ),
});
