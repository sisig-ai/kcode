import {
  WS_METHODS,
  type EnvironmentId,
  type Suite,
  type SuiteThread,
  type SuitesSnapshot,
} from "@kcode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { resolveThreadActivityTimestamp, toSortableTimestamp } from "./threadSort.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const EMPTY_SUITES_SNAPSHOT: SuitesSnapshot = Object.freeze({ suites: [] });

/** A Suite tagged with the environment that owns it, since ids are only unique per server. */
export type ScopedSuite = Suite & { environmentId: EnvironmentId };

export function listScopedSuites(
  snapshotsByEnvironment: ReadonlyMap<EnvironmentId, SuitesSnapshot>,
): ReadonlyArray<ScopedSuite> {
  const suites: Array<ScopedSuite> = [];
  for (const [environmentId, snapshot] of snapshotsByEnvironment) {
    for (const suite of snapshot.suites) {
      suites.push({ ...suite, environmentId });
    }
  }
  return suites.sort((left, right) => {
    const byTitle = left.title.localeCompare(right.title, undefined, { sensitivity: "base" });
    if (byTitle !== 0) return byTitle;
    if (left.createdAt === right.createdAt) return 0;
    return left.createdAt < right.createdAt ? -1 : 1;
  });
}

export function visibleSuites(
  suites: ReadonlyArray<ScopedSuite>,
  options: { readonly showArchived: boolean },
): ReadonlyArray<ScopedSuite> {
  const active: Array<ScopedSuite> = [];
  const archived: Array<ScopedSuite> = [];
  for (const suite of suites) {
    (suite.archivedAt === null ? active : archived).push(suite);
  }
  return options.showArchived ? [...active, ...archived] : active;
}

/** Members also live on linked environments, so the key carries the member's own environment. */
export function suiteMemberThreadKeys(suites: ReadonlyArray<ScopedSuite>): ReadonlySet<string> {
  const keys = new Set<string>();
  for (const suite of suites) {
    for (const member of suite.members) {
      keys.add(scopedThreadKey(scopeThreadRef(member.environmentId, member.threadId)));
    }
  }
  return keys;
}

type SuiteMemberShell = Pick<
  EnvironmentThreadShell,
  "settledOverride" | "latestUserMessageAt" | "latestRun" | "updatedAt"
>;

/**
 * A Suite's members as one list shows them: newest activity first, settled ones only when asked
 * for. A member this client cannot read yet stays listed and keeps its place by `addedAt`.
 */
export function orderSuiteMembers<T extends SuiteMemberShell>(
  members: ReadonlyArray<SuiteThread>,
  threadByKey: ReadonlyMap<string, T>,
  options: { readonly showSettled: boolean },
): ReadonlyArray<SuiteThread> {
  const rows: Array<{ member: SuiteThread; activityMs: number; addedMs: number; key: string }> = [];
  for (const member of members) {
    const key = scopedThreadKey(scopeThreadRef(member.environmentId, member.threadId));
    const shell = threadByKey.get(key);
    const settled =
      shell === undefined ? member.settled === true : shell.settledOverride === "settled";
    if (settled && !options.showSettled) continue;
    const addedMs = toSortableTimestamp(member.addedAt) ?? Number.NEGATIVE_INFINITY;
    const activity = shell === undefined ? null : resolveThreadActivityTimestamp(shell);
    const activityMs = toSortableTimestamp(activity ?? undefined) ?? addedMs;
    rows.push({ member, activityMs, addedMs, key });
  }
  rows.sort(
    (left, right) =>
      right.activityMs - left.activityMs ||
      right.addedMs - left.addedMs ||
      (left.key < right.key ? -1 : left.key > right.key ? 1 : 0),
  );
  return rows.map((row) => row.member);
}

export function suiteOfThreadKey(
  suites: ReadonlyArray<ScopedSuite>,
  key: string,
): ScopedSuite | undefined {
  return suites.find((suite) =>
    suite.members.some(
      (member) => scopedThreadKey(scopeThreadRef(member.environmentId, member.threadId)) === key,
    ),
  );
}

function isEnabledEnvironment(
  catalog: EnvironmentCatalogState,
  environmentId: EnvironmentId,
): boolean {
  for (const id of enabledEnvironmentIds(catalog)) {
    if (id === environmentId) return true;
  }
  return false;
}

export function createSuiteEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
    readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  },
) {
  const snapshotSubscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:suites:snapshot",
    tag: WS_METHODS.suitesSubscribe,
  });
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): SuitesSnapshot => {
      // A reconnect keeps the last snapshot, as thread lists do, so Suite members stay under
      // their Suite instead of flooding the sidebar. Only a gone environment reads as empty.
      if (get(input.connectionPhaseAtom(environmentId)) === undefined) {
        return EMPTY_SUITES_SNAPSHOT;
      }
      if (!isEnabledEnvironment(get(input.catalogValueAtom), environmentId)) {
        return EMPTY_SUITES_SNAPSHOT;
      }
      return AsyncResult.getOrElse(
        get(snapshotSubscription({ environmentId, input: {} })),
        () => EMPTY_SUITES_SNAPSHOT,
      );
    }).pipe(Atom.withLabel(`environment-suites-snapshot:${environmentId}`)),
  );
  // An empty snapshot means "no Suites" only once the server answered, so screens can tell a
  // missing Suite apart from one that has not arrived yet.
  const snapshotReceivedAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): boolean => {
      if (get(input.connectionPhaseAtom(environmentId)) === undefined) return false;
      if (!isEnabledEnvironment(get(input.catalogValueAtom), environmentId)) return false;
      const result = get(snapshotSubscription({ environmentId, input: {} }));
      return AsyncResult.isSuccess(result) || AsyncResult.isFailure(result);
    }).pipe(Atom.withLabel(`environment-suites-snapshot-received:${environmentId}`)),
  );
  return {
    snapshotAtom,
    snapshotReceivedAtom,
    commands: {
      createSuite: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:create-suite",
        tag: WS_METHODS.suitesCreate,
      }),
      updateSuite: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:update-suite",
        tag: WS_METHODS.suitesUpdate,
      }),
      removeSuiteThread: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:remove-suite-thread",
        tag: WS_METHODS.suitesRemoveThread,
      }),
      readSuiteArtifact: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:read-suite-artifact",
        tag: WS_METHODS.suitesReadArtifact,
      }),
      writeSuiteArtifact: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:write-suite-artifact",
        tag: WS_METHODS.suitesWriteArtifact,
      }),
      deleteSuiteArtifact: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:delete-suite-artifact",
        tag: WS_METHODS.suitesDeleteArtifact,
      }),
      listSuiteMemories: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:list-suite-memories",
        tag: WS_METHODS.suitesListMemories,
      }),
      wikiIndex: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-index",
        tag: WS_METHODS.suitesWikiIndex,
      }),
      wikiReadPage: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-read-page",
        tag: WS_METHODS.suitesWikiReadPage,
      }),
      wikiSearch: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-search",
        tag: WS_METHODS.suitesWikiSearch,
      }),
      wikiListRuns: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-list-runs",
        tag: WS_METHODS.suitesWikiListRuns,
      }),
      wikiReadRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-read-run",
        tag: WS_METHODS.suitesWikiReadRun,
      }),
      wikiSetEnabled: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-set-enabled",
        tag: WS_METHODS.suitesWikiSetEnabled,
      }),
      wikiSetSchedule: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-set-schedule",
        tag: WS_METHODS.suitesWikiSetSchedule,
      }),
      wikiSynthesize: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-synthesize",
        tag: WS_METHODS.suitesWikiSynthesize,
      }),
      wikiLint: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-lint",
        tag: WS_METHODS.suitesWikiLint,
      }),
      wikiApplyRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-apply-run",
        tag: WS_METHODS.suitesWikiApplyRun,
      }),
      wikiRejectRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-reject-run",
        tag: WS_METHODS.suitesWikiRejectRun,
      }),
      wikiUndoRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:wiki-undo-run",
        tag: WS_METHODS.suitesWikiUndoRun,
      }),
      kanbanList: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:kanban-list",
        tag: WS_METHODS.suitesKanbanList,
      }),
      kanbanReadCard: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:kanban-read-card",
        tag: WS_METHODS.suitesKanbanReadCard,
      }),
      kanbanCreateCard: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:kanban-create-card",
        tag: WS_METHODS.suitesKanbanCreateCard,
      }),
      kanbanUpdateCard: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:kanban-update-card",
        tag: WS_METHODS.suitesKanbanUpdateCard,
      }),
      kanbanAddComment: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:kanban-add-comment",
        tag: WS_METHODS.suitesKanbanAddComment,
      }),
      kanbanSetArtifactLink: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:kanban-set-artifact-link",
        tag: WS_METHODS.suitesKanbanSetArtifactLink,
      }),
      forgetSuiteMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:forget-suite-memory",
        tag: WS_METHODS.suitesForgetMemory,
      }),
      writeSuiteMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:write-suite-memory",
        tag: WS_METHODS.suitesWriteMemory,
      }),
      undoSuiteMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:undo-suite-memory",
        tag: WS_METHODS.suitesUndoMemory,
      }),
      updateSuiteCommitment: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:update-suite-commitment",
        tag: WS_METHODS.suitesUpdateCommitment,
      }),
      dismissSuiteNeedsYou: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:dismiss-suite-needs-you",
        tag: WS_METHODS.suitesDismissNeedsYou,
      }),
      listMemoryConsolidationRuns: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:list-memory-consolidation-runs",
        tag: WS_METHODS.memoryConsolidationListRuns,
      }),
      getMemoryConsolidationRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:get-memory-consolidation-run",
        tag: WS_METHODS.memoryConsolidationGetRun,
      }),
      listMemoryConsolidationProposals: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:list-memory-consolidation-proposals",
        tag: WS_METHODS.memoryConsolidationListProposals,
      }),
      undoMemoryConsolidationRun: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:undo-memory-consolidation-run",
        tag: WS_METHODS.memoryConsolidationUndoRun,
      }),
      applyMemoryConsolidationLosslessSet: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:apply-memory-consolidation-lossless-set",
        tag: WS_METHODS.memoryConsolidationApplyLosslessSet,
      }),
      approveMemoryConsolidationProposal: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:approve-memory-consolidation-proposal",
        tag: WS_METHODS.memoryConsolidationApproveProposal,
      }),
      dismissMemoryConsolidationProposal: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:dismiss-memory-consolidation-proposal",
        tag: WS_METHODS.memoryConsolidationDismissProposal,
      }),
      approveAllMemoryConsolidationProposals: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:approve-all-memory-consolidation-proposals",
        tag: WS_METHODS.memoryConsolidationApproveAllProposals,
      }),
      listMemoryConsolidationJournal: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:list-memory-consolidation-journal",
        tag: WS_METHODS.memoryConsolidationListJournal,
      }),
      eraseMemoryConsolidationJournalEntry: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:erase-memory-consolidation-journal-entry",
        tag: WS_METHODS.memoryConsolidationEraseJournalEntry,
      }),
      runMemoryConsolidationNow: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:run-memory-consolidation-now",
        tag: WS_METHODS.memoryConsolidationRunNow,
      }),
    },
  };
}
