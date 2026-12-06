import { WS_METHODS, type EnvironmentId, type Suite, type SuitesSnapshot } from "@kcode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import { scopeThreadRef, scopedThreadKey } from "../environment/scoped.ts";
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
      forgetSuiteMemory: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:suites:forget-suite-memory",
        tag: WS_METHODS.suitesForgetMemory,
      }),
    },
  };
}
