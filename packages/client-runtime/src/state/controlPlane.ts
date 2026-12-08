import {
  type ControlPlaneLease,
  type ControlPlaneScope,
  type ControlPlaneSnapshot,
  type ControlPlaneTransfer,
  type EnvironmentId,
  WS_METHODS,
  suiteIdOfScope,
} from "@kcode/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { enabledEnvironmentIds, type EnvironmentCatalogState } from "./connections.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

const emptySnapshot = (environmentId: EnvironmentId): ControlPlaneSnapshot => ({
  environmentId,
  scopes: [],
  machines: [],
});

/** This machine's scope for `suiteId`, if the snapshot knows it. */
export function scopeOfSuite(
  snapshot: ControlPlaneSnapshot,
  suiteId: string,
): ControlPlaneScope | null {
  for (const scope of snapshot.scopes) {
    if (suiteIdOfScope(scope.scopeId) === suiteId) return scope;
  }
  return null;
}

/**
 * A move into this machine that has not settled: it still holds the Suite read-only here, and only
 * a finished one leaves the previous owner's copy free to transplant back.
 */
export function isTransferUnfinished(transfer: ControlPlaneTransfer | null): boolean {
  return (
    transfer !== null &&
    transfer.status !== "done" &&
    transfer.status !== "failed" &&
    transfer.status !== "aborted"
  );
}

/** Another machine owns the scope, or this one froze it for a move that has not committed. */
export function isStandby(lease: ControlPlaneLease): boolean {
  return lease.state === "standby" || lease.state === "sealed";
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

export function createControlPlaneEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  input: {
    readonly connectionPhaseAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<EnvironmentConnectionPhase | undefined>;
    readonly catalogValueAtom: Atom.Atom<EnvironmentCatalogState>;
  },
) {
  const snapshotSubscription = createEnvironmentRpcSubscriptionAtomFamily(runtime, {
    label: "environment-data:control-plane:snapshot",
    tag: WS_METHODS.controlPlaneSubscribe,
  });
  const snapshotAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ControlPlaneSnapshot => {
      // A reconnect keeps the last snapshot, as thread lists do, so leases do not flicker back to
      // "unknown" while the stream restarts. Only a gone environment reads as empty.
      if (get(input.connectionPhaseAtom(environmentId)) === undefined) {
        return emptySnapshot(environmentId);
      }
      if (!isEnabledEnvironment(get(input.catalogValueAtom), environmentId)) {
        return emptySnapshot(environmentId);
      }
      return AsyncResult.getOrElse(get(snapshotSubscription({ environmentId, input: {} })), () =>
        emptySnapshot(environmentId),
      );
    }).pipe(Atom.withLabel(`environment-control-plane-snapshot:${environmentId}`)),
  );
  return {
    snapshotAtom,
    commands: {
      describePeers: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:control-plane:describe-peers",
        tag: WS_METHODS.controlPlaneDescribePeers,
      }),
      preflight: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:control-plane:preflight",
        tag: WS_METHODS.controlPlanePreflight,
      }),
      transplantHere: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:control-plane:transplant-here",
        tag: WS_METHODS.controlPlaneTransplantHere,
      }),
      resolveWait: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:control-plane:resolve-wait",
        tag: WS_METHODS.controlPlaneResolveWait,
      }),
      forceUnlock: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:control-plane:force-unlock",
        tag: WS_METHODS.controlPlaneForceUnlock,
      }),
    },
  };
}
