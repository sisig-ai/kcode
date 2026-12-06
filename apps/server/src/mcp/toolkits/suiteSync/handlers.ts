import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteFailure } from "../suite/access.ts";
import { SuiteSyncToolkit } from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteSyncToolkit, {
  kcode_suite_sync: McpToolAccess.writes(
    (input: SuiteMirror.SuiteSyncInput) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        // The other half of the link: only the environment that owns these Suites syncs them.
        const linked = scope.client?.linked === true ? scope.client : undefined;
        if (linked === undefined) {
          return yield* new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Only a linked environment syncing its own Suites can call this.",
          });
        }
        const mirror = yield* SuiteMirror.SuiteMirror;
        // The copy is the calling link's own: another link naming the same home sees nothing.
        return yield* mirror.sync(input, linked.sessionId).pipe(Effect.mapError(suiteFailure));
      }),
    { linkedCallers: "allowed" },
  ),
});
