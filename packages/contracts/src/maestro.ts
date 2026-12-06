/** Reserved Maestro identity, its ensure and memory RPC schemas, and the shared agent role. */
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
export const AgentRole = Schema.Literals(["maestro", "suite"]);
export type AgentRole = typeof AgentRole.Type;

/** A chat-only thread that coordinates other threads: Maestro, or one Suite agent. */
export const isCoordinatorRole = (role: AgentRole | null | undefined): boolean =>
  role === MAESTRO_AGENT_ROLE || role === "suite";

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

/** What a remembered fact is about. */
export const MaestroMemoryKind = Schema.Literals(["preference", "project", "thread", "fact"]);
export type MaestroMemoryKind = typeof MaestroMemoryKind.Type;

export const MaestroMemoryKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64));
export type MaestroMemoryKey = typeof MaestroMemoryKey.Type;

export const MaestroMemoryText = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(600),
);
export type MaestroMemoryText = typeof MaestroMemoryText.Type;

/** One durable fact Maestro keeps across chats. */
export const MaestroMemoryEntry = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
  updatedAt: Schema.String,
});
export type MaestroMemoryEntry = typeof MaestroMemoryEntry.Type;

export const MaestroMemoryListResult = Schema.Struct({
  entries: Schema.Array(MaestroMemoryEntry),
});
export type MaestroMemoryListResult = typeof MaestroMemoryListResult.Type;

export const MaestroMemoryForgetInput = Schema.Struct({ key: MaestroMemoryKey });
export type MaestroMemoryForgetInput = typeof MaestroMemoryForgetInput.Type;

export const MaestroMemoryForgetResult = Schema.Struct({
  removed: Schema.Boolean,
  total: Schema.Number,
});
export type MaestroMemoryForgetResult = typeof MaestroMemoryForgetResult.Type;

export class MaestroMemoryError extends Schema.TaggedError<MaestroMemoryError>()(
  "MaestroMemoryError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}
