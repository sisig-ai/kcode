import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as GlobalSkillSync from "../../../globalSkills/GlobalSkillSync.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { GlobalSkillSyncToolkit, type GlobalSkillSyncInput } from "./tools.ts";

export const layer = McpToolAccess.toLayer(GlobalSkillSyncToolkit, {
  kcode_global_skill_sync: McpToolAccess.writes(
    (input: GlobalSkillSyncInput) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // The other half of the link: only a linked environment syncs its own Global Skills.
        if (scope.client?.linked !== true) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment syncing its own Global Skills can call this.",
          });
        }
        return yield* GlobalSkillSync.answerSync(input).pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: error.message,
              }),
          ),
        );
      }),
    { linkedCallers: "allowed" },
  ),
});
