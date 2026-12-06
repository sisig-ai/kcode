import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import { MaestroThreadReports } from "../../../maestro/MaestroThreadReports.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MaestroSendToolkit, type MaestroSendInput } from "./tools.ts";

export const layer = McpToolAccess.toLayer(MaestroSendToolkit, {
  kcode_maestro_send: McpToolAccess.actsAsCaller((input: MaestroSendInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const reports = yield* MaestroThreadReports;
      const sent =
        scope.thread !== undefined &&
        (yield* reports.sendToMaestro(scope.thread.threadId, input.message));
      if (!sent) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This turn does not report to Maestro: Maestro did not create this thread or send the message that started this turn.",
        });
      }
      return { delivery: "sent" as const };
    }),
  ),
});
