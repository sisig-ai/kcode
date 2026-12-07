/**
 * Whether a local sender thread is a coordinator, read from the thread's own project: only KCode
 * creates threads in the Maestro and Suites projects, so an agent cannot claim the role.
 */
import {
  type AgentRole,
  MAESTRO_PROJECT_ID,
  SUITES_PROJECT_ID,
  type ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";

import type * as ProjectionStore from "./ProjectionStore.ts";

export const localSenderRole = (
  projections: ProjectionStore.ProjectionStoreV2["Service"],
  senderThreadId: ThreadId | undefined,
): Effect.Effect<{ readonly agentRole: AgentRole; readonly title: string } | undefined> =>
  senderThreadId === undefined
    ? Effect.undefined
    : projections.getThreadShell(senderThreadId).pipe(
        Effect.map((shell) =>
          shell === null || shell.deletedAt !== null
            ? undefined
            : shell.projectId === MAESTRO_PROJECT_ID
              ? { agentRole: "maestro" as const, title: shell.title }
              : shell.projectId === SUITES_PROJECT_ID
                ? { agentRole: "suite" as const, title: shell.title }
                : undefined,
        ),
        // An unreadable sender is treated as an ordinary agent, never as a coordinator.
        Effect.orElseSucceed(() => undefined),
      );
