import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import { MaestroThreadReports } from "../../../maestro/MaestroThreadReports.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { SuiteSendToolkit, type SuiteSendInput } from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteSendToolkit, {
  kcode_suite_send: McpToolAccess.actsAsCaller((input: SuiteSendInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const reports = yield* MaestroThreadReports;
      const outcome =
        scope.thread === undefined
          ? ({ status: "not_owned" } as const)
          : yield* reports.send(scope.thread.threadId, input.message);
      if (outcome.status === "not_owned") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This turn does not report to a Suite agent: no Suite agent created this thread or sent the message that started this turn.",
        });
      }
      if (outcome.status === "unreachable") {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `The Suite agent's machine (environment ${outcome.environmentId}) is not connected right now, so the message was not delivered. Try again later.`,
        });
      }
      return { delivery: "sent" as const };
    }),
  ),
});
