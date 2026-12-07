import { useAtomValue } from "@effect/atom-react";
import { enabledEnvironmentIds } from "@kcode/client-runtime/state/connections";
import {
  createSuiteEnvironmentAtoms,
  listScopedSuites,
  type ScopedSuite,
} from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId, SuitesSnapshot } from "@kcode/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

const suiteEnvironment = createSuiteEnvironmentAtoms(connectionAtomRuntime, {
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
});

export const suiteCommands = suiteEnvironment.commands;

const suitesAtom = Atom.make((get): ReadonlyArray<ScopedSuite> => {
  const snapshots = new Map<EnvironmentId, SuitesSnapshot>();
  for (const environmentId of enabledEnvironmentIds(get(environmentCatalog.catalogValueAtom))) {
    snapshots.set(environmentId, get(suiteEnvironment.snapshotAtom(environmentId)));
  }
  return listScopedSuites(snapshots);
}).pipe(Atom.withLabel("mobile-suites"));

const keyOf = (suite: ScopedSuite) => `${suite.environmentId}:${suite.id}`;
const keyFor = (environmentId: EnvironmentId, suiteId: SuiteId) => `${environmentId}:${suiteId}`;

const suiteAtom = Atom.family((key: string) =>
  Atom.make((get) => get(suitesAtom).find((suite) => keyOf(suite) === key) ?? null).pipe(
    Atom.withLabel(`mobile-suite:${key}`),
  ),
);

export function useSuites(): ReadonlyArray<ScopedSuite> {
  return useAtomValue(suitesAtom);
}

export function useSuite(environmentId: EnvironmentId, suiteId: SuiteId): ScopedSuite | null {
  return useAtomValue(suiteAtom(keyFor(environmentId, suiteId)));
}

/** False until the environment's snapshot arrives, so a missing Suite is not a loading one. */
export function useSuiteSnapshotReceived(environmentId: EnvironmentId): boolean {
  return useAtomValue(suiteEnvironment.snapshotReceivedAtom(environmentId));
}
