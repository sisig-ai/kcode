import { MAESTRO_AGENT_ROLE, MAESTRO_PROJECT_ID, OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as ThreadAccess from "./threadAccess.ts";

const denied = () =>
  new OrchestratorMcpFailure({
    code: "capability_denied",
    message:
      "Only Maestro can read or change KCode settings or providers. Suggest to the user that you can message Maestro (kcode_maestro_send) to make this change.",
  });

/**
 * Maestro's own thread here, or a call forwarded from a linked machine by Maestro there. Discovery
 * already hides these tools from everyone else; this refuses a call that circumvents it.
 */
export const maestroOnly = Effect.fnUntraced(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.client?.linked === true) {
    if (scope.client.senderThread?.agentRole === MAESTRO_AGENT_ROLE) return;
    return yield* denied();
  }
  const caller = yield* ThreadAccess.readCaller();
  if (caller.caller?.projectId !== MAESTRO_PROJECT_ID) return yield* denied();
});
