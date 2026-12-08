import { useAtomValue } from "@effect/atom-react";
import {
  createControlPlaneEnvironmentAtoms,
  isStandby,
  isTransferUnfinished,
  scopeOfSuite,
} from "@kcode/client-runtime/state/control-plane";
import type {
  ControlPlaneLease,
  ControlPlaneScope,
  ControlPlaneSnapshot,
  EnvironmentId,
} from "@kcode/contracts";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

const controlPlaneEnvironment = createControlPlaneEnvironmentAtoms(connectionAtomRuntime, {
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  catalogValueAtom: environmentCatalog.catalogValueAtom,
});

export const controlPlaneCommands = controlPlaneEnvironment.commands;

export const controlPlaneSnapshotAtom = controlPlaneEnvironment.snapshotAtom;

export function useControlPlaneSnapshot(environmentId: EnvironmentId): ControlPlaneSnapshot {
  return useAtomValue(controlPlaneSnapshotAtom(environmentId));
}

/** This machine's scope for `suiteId`: its lease and any move into it. */
export function useSuiteScope(
  environmentId: EnvironmentId,
  suiteId: string,
): ControlPlaneScope | null {
  return scopeOfSuite(useControlPlaneSnapshot(environmentId), suiteId);
}

/** The lease deciding who may write this environment's copy of `suiteId`, if it is known. */
export function useSuiteLease(
  environmentId: EnvironmentId,
  suiteId: string,
): ControlPlaneLease | null {
  return useSuiteScope(environmentId, suiteId)?.lease ?? null;
}

export { isStandby, isTransferUnfinished, scopeOfSuite };
