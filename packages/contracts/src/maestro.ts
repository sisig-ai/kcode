/**
 * Maestro — KCode's long-lived orchestrator agent.
 *
 * Maestro is an ordinary orchestration thread that lives in a reserved project
 * on every environment. Everything special about it (MCP toolkit, runtime mode,
 * system prompt) is derived from that project membership, so the only shared
 * facts are the identity constants below. Entity ids are free-form trimmed
 * strings, so the reserved id needs no schema or migration change.
 *
 * @module Maestro
 */
import { ProjectId } from "./baseSchemas.ts";

/** Reserved project id that hosts every Maestro conversation on this environment. */
export const MAESTRO_PROJECT_ID = ProjectId.make("maestro");

/** Title shown for the Maestro project in the UI. */
export const MAESTRO_PROJECT_TITLE = "Maestro";

/** Title used for a freshly created Maestro conversation thread. */
export const MAESTRO_THREAD_TITLE = "Maestro";

/** Directory (under the server base dir) used as the Maestro project workspace root. */
export const MAESTRO_WORKSPACE_DIRNAME = "maestro";

/**
 * Runtime mode for Maestro conversations. `approval-required` keeps file edits
 * behind an approval card: Maestro orchestrates, it never edits.
 */
export const MAESTRO_RUNTIME_MODE = "approval-required" as const;
