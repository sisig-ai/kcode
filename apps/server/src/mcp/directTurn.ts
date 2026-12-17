import type { ThreadId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { isDirectUserPrompt } from "../suite/authority.ts";

/**
 * True when the thread's current turn started from a message the user typed directly. Background
 * checks run silently, so the shell alone cannot tell whose turn this is.
 */
export const isDirectTurn = (threadId: ThreadId): Effect.Effect<boolean> =>
  Effect.serviceOption(ProjectionStore.ProjectionStoreV2).pipe(
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeed(false),
        onSome: Effect.fnUntraced(function* (
          projections: ProjectionStore.ProjectionStoreV2["Service"],
        ) {
          const runs = yield* projections.getThreadRecords(threadId, ["runs"]);
          const run = ThreadManagementService.latestActiveRun(runs);
          if (run === undefined) return false;
          const messages = yield* projections.getThreadRecords(threadId, ["messages"], {
            messageRoles: ["user"],
            recentMessageLimit: 50,
          });
          const prompt = messages.messages.find((message) => message.id === run.userMessageId);
          return prompt !== undefined && isDirectUserPrompt(prompt);
        }),
      }),
    ),
    Effect.catchCause(() => Effect.succeed(false)),
  );
