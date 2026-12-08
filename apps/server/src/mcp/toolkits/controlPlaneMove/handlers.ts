import {
  type ControlPlaneMoveToolInput,
  KCODE_CONTROL_PLANE_MOVE_TOOL,
  OrchestratorMcpFailure,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as ControlPlaneSource from "../../../controlPlane/ControlPlaneSource.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ControlPlaneMoveToolkit } from "./tools.ts";

const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });

export const layer = McpToolAccess.toLayer(ControlPlaneMoveToolkit, {
  [KCODE_CONTROL_PLANE_MOVE_TOOL]: McpToolAccess.writes(
    (input: ControlPlaneMoveToolInput) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const linked = scope.client?.linked === true ? scope.client : undefined;
        // A move takes everything the Suite owns, so only an unfenced link may drive one.
        if (linked === undefined || linked.access !== "full-access") {
          return yield* denied("Only a full-access linked machine can move a Suite it takes over.");
        }
        const source = yield* ControlPlaneSource.ControlPlaneSource;
        switch (input.action) {
          case "describe":
            return yield* source.describe();
          case "prepare":
            return yield* source.prepare(input);
          case "seal":
            return yield* source.seal(input);
          case "export":
            return yield* source.exportSnapshot(input);
          case "commit":
            return yield* source.commit(input);
          case "abort":
            return yield* source.abort(input);
          case "move_now":
            return yield* source.moveNow(input);
          case "announce":
            return yield* source.announce(input);
        }
      }),
    { linkedCallers: "allowed" },
  ),
});
