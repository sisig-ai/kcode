import {
  MAESTRO_PROJECT_ID,
  OrchestratorMcpFailure,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type Suite,
  type SuiteCommitment,
  type ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";

import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as ThreadAccess from "../../threadAccess.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteFailure } from "../suite/access.ts";
import {
  MaestroSuitesToolkit,
  type SuiteCreateInput,
  type SuiteListInput,
  type SuiteNextDue,
  type SuiteReadInput,
  type SuiteSummary,
} from "./tools.ts";

type PendingRequestKind = OrchestrationV2PendingRuntimeRequestSummary["kind"];

/** What a Suite's status adds up to. Facts only: nothing here is remembered between calls. */
export interface SuiteStatus {
  readonly openApprovals: number;
  readonly openQuestions: number;
  readonly waitingOnUser: number;
  readonly openCommitments: number;
  readonly nextDue: SuiteNextDue | null;
  readonly unknownMembers: number;
}

const CLOSED_COMMITMENT_STATES: ReadonlySet<SuiteCommitment["state"]> = new Set([
  "done",
  "dropped",
]);

/**
 * A Suite's status from the values it is made of: its unclosed commitments, the pending requests of
 * the chats this machine can read, and how many of its members live on linked machines.
 */
const statusOf = (input: {
  readonly commitments: ReadonlyArray<SuiteCommitment>;
  readonly pendingRequestKinds: ReadonlyArray<PendingRequestKind | null>;
  readonly unknownMembers: number;
}): SuiteStatus => {
  const openCommitments = input.commitments.filter(
    (commitment) => !CLOSED_COMMITMENT_STATES.has(commitment.state),
  );
  const openApprovals = input.pendingRequestKinds.filter(
    (kind) => kind !== null && kind !== "user_input",
  ).length;
  const openQuestions = input.pendingRequestKinds.filter((kind) => kind === "user_input").length;
  let nextDue: SuiteNextDue | null = null;
  let nextDueMs = Number.POSITIVE_INFINITY;
  for (const commitment of openCommitments) {
    if (commitment.dueAt === null) continue;
    const dueMs = Date.parse(commitment.dueAt);
    if (Number.isNaN(dueMs) || dueMs >= nextDueMs) continue;
    nextDueMs = dueMs;
    nextDue = { id: commitment.id, outcome: commitment.outcome, dueAt: commitment.dueAt };
  }
  return {
    openApprovals,
    openQuestions,
    waitingOnUser:
      openCommitments.filter((commitment) => commitment.state === "waiting_user").length +
      openApprovals +
      openQuestions,
    openCommitments: openCommitments.length,
    nextDue,
    unknownMembers: input.unknownMembers,
  };
};

/**
 * Every listed Suite's live status, from one shell read for all their local chats. A member whose
 * `environmentId` is another machine has no shell here, so it counts as unknown instead.
 */
export const statusesOf = Effect.fnUntraced(function* (listed: ReadonlyArray<Suite>) {
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironmentIdentity)
    .getEnvironmentId;
  const local = listed.map((suite) => {
    const localMembers = suite.members.filter((member) => member.environmentId === environmentId);
    return {
      suite,
      localThreadIds: [suite.coordinatorThreadId, ...localMembers.map((member) => member.threadId)],
      unknownMembers: suite.members.length - localMembers.length,
    };
  });
  const threadIds = [...new Set(local.flatMap((entry) => entry.localThreadIds))];
  const pendingKinds = new Map<ThreadId, PendingRequestKind | null>();
  if (threadIds.length > 0) {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    // Status is extra: a chat read that fails leaves the counts at zero, never the list unread.
    const snapshot = yield* threads
      .getShellSnapshot({ threadIds })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Reading the Suites' chats for their status failed", { cause }).pipe(
            Effect.as({ threads: [], archivedThreads: [] }),
          ),
        ),
      );
    for (const shell of [...snapshot.threads, ...snapshot.archivedThreads]) {
      pendingKinds.set(shell.id, shell.pendingRuntimeRequest?.kind ?? null);
    }
  }
  return new Map(
    local.map((entry) => [
      entry.suite.id,
      statusOf({
        commitments: entry.suite.commitments,
        pendingRequestKinds: entry.localThreadIds.map(
          (threadId) => pendingKinds.get(threadId) ?? null,
        ),
        unknownMembers: entry.unknownMembers,
      }),
    ]),
  );
});

// Suites belong to Maestro: a Suite agent has its own, and an ordinary thread has none to start.
const maestroThreadOnly = Effect.fnUntraced(function* () {
  const caller = yield* ThreadAccess.readCaller();
  if (caller.caller?.projectId !== MAESTRO_PROJECT_ID) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This tool is only available to Maestro, in the Maestro project.",
    });
  }
});

export const summaryOf = (suite: Suite, status: SuiteStatus): SuiteSummary => ({
  suiteId: suite.id,
  title: suite.title,
  goal: suite.goal,
  archived: suite.archivedAt !== null,
  coordinatorThreadId: suite.coordinatorThreadId,
  threadCount: suite.members.length,
  artifactNames: suite.artifacts.map((artifact) => artifact.name),
  ...status,
});

export const layer = McpToolAccess.toLayer(MaestroSuitesToolkit, {
  kcode_suite_list: McpToolAccess.readsAsCaller((input: SuiteListInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const listed = (yield* suites.list.pipe(Effect.mapError(suiteFailure))).filter(
        (suite) => input.includeArchived === true || suite.archivedAt === null,
      );
      const statuses = yield* statusesOf(listed);
      return { suites: listed.map((suite) => summaryOf(suite, statuses.get(suite.id)!)) };
    }),
  ),
  kcode_suite_create: McpToolAccess.actsAsCaller((input: SuiteCreateInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const created = yield* suites
        .create({
          title: input.title,
          ...(input.goal === undefined ? {} : { goal: input.goal }),
          ...(input.modelSelection === undefined ? {} : { modelSelection: input.modelSelection }),
        })
        .pipe(Effect.mapError(suiteFailure));
      const statuses = yield* statusesOf([created]);
      return summaryOf(created, statuses.get(created.id)!);
    }),
  ),
  kcode_suite_read: McpToolAccess.readsAsCaller((input: SuiteReadInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const suite = yield* suites.get(input.suiteId).pipe(Effect.mapError(suiteFailure));
      const artifact =
        input.artifact === undefined
          ? undefined
          : yield* suites
              .readArtifact({ suiteId: suite.id, name: input.artifact })
              .pipe(Effect.mapError(suiteFailure));
      const statuses = yield* statusesOf([suite]);
      return {
        suite: summaryOf(suite, statuses.get(suite.id)!),
        members: [...suite.members],
        artifacts: [...suite.artifacts],
        memoryCount: suite.memoryCount,
        ...(artifact === undefined ? {} : { artifact }),
      };
    }),
  ),
});
