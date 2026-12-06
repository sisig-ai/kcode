import {
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  ThreadId,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ServerConfig,
} from "@kcode/contracts";
import { useCallback } from "react";

import { buildModelOptions, resolveNewTaskModelSelection } from "../lib/modelOptions";
import { uuidv4 } from "../lib/uuid";
import { orchestrationEnvironment } from "../state/orchestration";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import type { MaestroConversation } from "./maestro-state";

/**
 * Promise-returning wrapper around the ensure RPC. Returns null when the
 * environment refuses (offline, older server, missing authorization) so callers
 * can show the sheet's unavailable state instead of throwing into render.
 */
export function useEnsureMaestro() {
  // maestro: the shared client-runtime operation (server-serialized get-or-create).
  const run = useAtomCommand(orchestrationEnvironment.ensureMaestro, { reportFailure: false });
  return useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly modelSelection?: ModelSelection | null;
    }): Promise<MaestroConversation | null> => {
      const modelSelection = input.modelSelection ?? null;
      const result = await run({
        environmentId: input.environmentId,
        input: modelSelection === null ? {} : { modelSelection },
      });
      if (result._tag !== "Success") return null;
      return {
        environmentId: input.environmentId,
        projectId: result.value.projectId,
        threadId: result.value.threadId,
      };
    },
    [run],
  );
}

/**
 * Model for a brand-new Maestro conversation: whatever the composer currently
 * shows, else the environment's default model. The server applies its own
 * fallback when this returns null.
 */
export function resolveMaestroModelSelection(input: {
  readonly serverConfig: ServerConfig | null;
  readonly current: ModelSelection | null;
}): ModelSelection | null {
  return resolveNewTaskModelSelection({
    draftSelection: input.current,
    projectDefaultSelection: null,
    stickySelection: null,
    modelOptions: buildModelOptions(input.serverConfig, input.current, undefined, null),
  });
}

/** `thread.create` input for a new Maestro conversation (no turn started). */
export function buildMaestroConversationCreateInput(input: {
  readonly projectId: ProjectId;
  readonly modelSelection: ModelSelection;
}) {
  return {
    threadId: ThreadId.make(uuidv4()),
    projectId: input.projectId,
    title: MAESTRO_THREAD_TITLE,
    modelSelection: input.modelSelection,
    runtimeMode: MAESTRO_RUNTIME_MODE,
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
  } as const;
}

/**
 * Create a fresh Maestro conversation thread. "New conversation" is the only
 * path that mints a thread client-side; the first open goes through
 * `ensureMaestro`.
 */
export function useStartMaestroConversation() {
  const create = useAtomCommand(threadEnvironment.create, "maestro:new-conversation");
  return useCallback(
    async (input: {
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
      readonly modelSelection: ModelSelection;
    }): Promise<MaestroConversation | null> => {
      const createInput = buildMaestroConversationCreateInput(input);
      const result = await create({ environmentId: input.environmentId, input: createInput });
      if (result._tag !== "Success") return null;
      return {
        environmentId: input.environmentId,
        projectId: input.projectId,
        threadId: createInput.threadId,
      };
    },
    [create],
  );
}
