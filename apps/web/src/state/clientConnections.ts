import {
  createClientConnectionsEnvironmentAtoms,
  offersClientConnections,
} from "@kcode/client-runtime/state/clientConnections";
import type { ClientConnectionSummary, EnvironmentId } from "@kcode/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import { useEnvironmentQuery } from "./query";

export {
  sharedClientConnections,
  unshareClientConnectionRequest,
} from "@kcode/client-runtime/state/clientConnections";

export const clientConnectionsEnvironment =
  createClientConnectionsEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_CONNECTIONS: ReadonlyArray<ClientConnectionSummary> = [];

type SharedMachinesEnvironment = {
  readonly connection: { readonly phase: string };
  readonly serverConfig: Parameters<typeof offersClientConnections>[0];
};

/** Whether the environment is connected and its server advertises `clientConnections`. */
export function sharedMachinesAvailable(
  environment: SharedMachinesEnvironment | undefined,
): boolean {
  return (
    environment !== undefined &&
    environment.connection.phase === "connected" &&
    offersClientConnections(environment.serverConfig)
  );
}

/** The list requires `access:write`, so a read-only session must not request it. */
export function canListSharedMachines(
  environment: SharedMachinesEnvironment | undefined,
  enabled: boolean,
): boolean {
  return enabled && sharedMachinesAvailable(environment);
}

/**
 * The machines connected through `environmentId`'s server, subscribed only while that
 * environment is connected and advertises `clientConnections` and the caller is allowed
 * to run the write-scoped list query.
 */
export function useSharedMachines(
  environmentId: EnvironmentId,
  { enabled = true }: { readonly enabled?: boolean } = {},
) {
  const { environments } = useEnvironments();
  const environment = environments.find((candidate) => candidate.environmentId === environmentId);
  const available = sharedMachinesAvailable(environment);
  const query = useEnvironmentQuery(
    canListSharedMachines(environment, enabled)
      ? clientConnectionsEnvironment.list({ environmentId, input: {} })
      : null,
  );
  return {
    available,
    connections: query.data?.connections ?? EMPTY_CONNECTIONS,
    isPending: query.isPending,
    error: query.error,
    refresh: query.refresh,
  };
}
