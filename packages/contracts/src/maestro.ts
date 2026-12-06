/** Reserved Maestro identity, its ensure RPC schemas, and the shared agent role. */
import { ProjectId, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import * as Schema from "effect/Schema";

/** Reserved project id that hosts every Maestro conversation on this environment. */
export const MAESTRO_PROJECT_ID = ProjectId.make("maestro");

/** Title shown for the Maestro project in the UI. */
export const MAESTRO_PROJECT_TITLE = "Maestro";

/** Title used for a freshly created Maestro conversation thread. */
export const MAESTRO_THREAD_TITLE = "Maestro";

/** Directory (under the server base dir) used as the Maestro project workspace root. */
export const MAESTRO_WORKSPACE_DIRNAME = "maestro";

/**
 * Runtime mode for Maestro conversations. `full-access` keeps Maestro's own MCP calls from
 * asking for approval; the chat-only guarantee comes from each adapter's tool restrictions.
 */
export const MAESTRO_RUNTIME_MODE = "full-access" as const;

/** Marks a thread's provider session as the orchestrator for adapters. */
export const MAESTRO_AGENT_ROLE = "maestro" as const;

/** `agentRole` shared by runtime policy and adapters. */
export const AgentRole = Schema.Literals(["maestro"]);
export type AgentRole = typeof AgentRole.Type;

export const MaestroEnsureInput = Schema.Struct({
  /** Only used when the server has to create a conversation. */
  modelSelection: Schema.optionalKey(ModelSelection),
});
export type MaestroEnsureInput = typeof MaestroEnsureInput.Type;

export const MaestroEnsureResult = Schema.Struct({
  projectId: ProjectId,
  threadId: ThreadId,
});
export type MaestroEnsureResult = typeof MaestroEnsureResult.Type;

export class MaestroEnsureError extends Schema.TaggedError<MaestroEnsureError>()(
  "MaestroEnsureError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
