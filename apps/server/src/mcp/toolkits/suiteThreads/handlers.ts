import {
  type EnvironmentId,
  isCoordinatorProjectId,
  OrchestratorMcpFailure,
  type Suite,
  type ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteAgentOnly, suiteAgentOrExternal, suiteFailure } from "../suite/access.ts";
import {
  SuiteThreadsToolkit,
  type SuiteGoalUpdateInput,
  type SuiteThreadAdoptInput,
  type SuiteThreadListInput,
  type SuiteThreadRemoveInput,
  type SuiteThreadView,
} from "./tools.ts";

const viewOf = (suite: Suite, environmentId: EnvironmentId): ReadonlyArray<SuiteThreadView> =>
  suite.members.map((member) => ({
    threadId: member.threadId,
    environmentId: member.environmentId,
    title: member.title,
    source: member.source,
    addedAt: member.addedAt,
    local: member.environmentId === environmentId,
  }));

const missingThread = new OrchestratorMcpFailure({
  code: "thread_not_found",
  message: "That thread was not found.",
});

/** The title a local thread is remembered by, or a refusal. */
const localThreadOf = Effect.fn("suite.localThreadOf")(function* (threadId: ThreadId) {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const shell = yield* threads.getThreadShell(threadId).pipe(
    Effect.mapError(
      () =>
        new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: "The thread could not be read.",
        }),
    ),
  );
  if (shell === null || shell.deletedAt !== null) return yield* missingThread;
  if (isCoordinatorProjectId(shell.projectId)) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "That thread is a coordinator chat, so it cannot join a Suite.",
    });
  }
  return { title: shell.title };
});

export const layer = McpToolAccess.toLayer(SuiteThreadsToolkit, {
  suite_thread_list: McpToolAccess.readsAsCallerOrExternal((input: SuiteThreadListInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const suite = yield* suiteAgentOrExternal(input.suite);
      return { threads: [...viewOf(suite, scope.environmentId)] };
    }),
  ),
  suite_thread_adopt: McpToolAccess.actsAsCaller((input: SuiteThreadAdoptInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const suite = yield* suiteAgentOnly();
      const suites = yield* SuiteService.SuiteService;
      // The routing wrapper strips `environmentId`, so this handler decides what a missing one means.
      const target = input.environmentId;
      const linked = target !== undefined && target !== scope.environmentId;
      if (linked) {
        const links = yield* PeerLinks.PeerLinks;
        const link = yield* links
          .get(target)
          .pipe(
            Effect.mapError(
              (error) =>
                new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
            ),
          );
        if (Option.isNone(link)) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: "That environment is not linked.",
          });
        }
      }
      const title = linked
        ? (input.title ?? `Thread ${input.threadId}`)
        : (yield* localThreadOf(input.threadId)).title;
      const updated = yield* suites
        .addThread({
          suiteId: suite.id,
          threadId: input.threadId,
          title,
          source: "adopted",
          ...(target === undefined ? {} : { environmentId: target }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return { threads: [...viewOf(updated, scope.environmentId)] };
    }),
  ),
  suite_thread_remove: McpToolAccess.actsAsCaller((input: SuiteThreadRemoveInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const suites = yield* SuiteService.SuiteService;
      const suite = yield* suiteAgentOnly();
      const removed = yield* suites
        .removeThread({
          suiteId: suite.id,
          threadId: input.threadId,
          environmentId: input.environmentId ?? scope.environmentId,
        })
        .pipe(Effect.mapError(suiteFailure));
      return { removed: removed.removed };
    }),
  ),
  suite_goal_update: McpToolAccess.actsAsCaller((input: SuiteGoalUpdateInput) =>
    Effect.gen(function* () {
      const suites = yield* SuiteService.SuiteService;
      const suite = yield* suiteAgentOnly();
      const updated = yield* suites
        .update({ suiteId: suite.id, goal: input.goal })
        .pipe(Effect.mapError(suiteFailure));
      return { goal: updated.goal };
    }),
  ),
});
