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
      const sent =
        scope.thread !== undefined && (yield* reports.send(scope.thread.threadId, input.message));
      if (!sent) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This turn does not report to a Suite agent: no Suite agent created this thread or sent the message that started this turn.",
        });
      }
      return { delivery: "sent" as const };
    }),
  ),
});
