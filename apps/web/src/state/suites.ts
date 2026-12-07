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
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentPresentations, environmentUnreachableAtom } from "./presentation";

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
}).pipe(Atom.withLabel("web-suites"));

/** Browser tests seed Suites without a connected environment; null restores the live snapshots. */
const suitesForTestsAtom = Atom.make<ReadonlyArray<ScopedSuite> | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-suites-for-tests"),
);

/** The Suite list as a value, for code that runs outside React, like the notification coordinator. */
export const suitesValueAtom = Atom.make((get): ReadonlyArray<ScopedSuite> => {
  const override = get(suitesForTestsAtom);
  return override === null ? get(suitesAtom) : override;
}).pipe(Atom.withLabel("web-suites-value"));

const keyOf = (suite: ScopedSuite) => `${suite.environmentId}:${suite.id}`;
const keyFor = (environmentId: EnvironmentId, suiteId: SuiteId) => `${environmentId}:${suiteId}`;

const suiteAtom = Atom.family((key: string) =>
  Atom.make((get) => get(suitesValueAtom).find((suite) => keyOf(suite) === key) ?? null).pipe(
    Atom.withLabel(`web-suite:${key}`),
  ),
);

export function useSuites(): ReadonlyArray<ScopedSuite> {
  return useAtomValue(suitesValueAtom);
}

export function useSuite(environmentId: EnvironmentId, suiteId: SuiteId): ScopedSuite | null {
  return useAtomValue(suiteAtom(keyFor(environmentId, suiteId)));
}

/** False until the environment's snapshot arrives, so a missing Suite is not a loading one. */
export function useSuiteSnapshotReceived(environmentId: EnvironmentId): boolean {
  return useAtomValue(suiteEnvironment.snapshotReceivedAtom(environmentId));
}

/** The environment is disabled, unsupported or unknown, so its Suites can never arrive. */
export function useSuiteEnvironmentUnreachable(environmentId: EnvironmentId): boolean {
  return useAtomValue(environmentUnreachableAtom(environmentId));
}

export function __setSuitesForTests(suites: ReadonlyArray<ScopedSuite> | null): void {
  appAtomRegistry.set(suitesForTestsAtom, suites);
}
