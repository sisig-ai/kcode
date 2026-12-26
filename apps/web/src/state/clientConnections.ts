import {
  createClientConnectionsEnvironmentAtoms,
  offersClientConnections,
} from "../../../../packages/client-runtime/src/state/clientConnections.ts";
import type { ClientConnectionSummary, EnvironmentId } from "@kcode/contracts";

import { connectionAtomRuntime } from "../connection/runtime";
import { useEnvironments } from "./environments";
import { useEnvironmentQuery } from "./query";

export {
  sharedClientConnections,
  unshareClientConnectionRequest,
} from "../../../../packages/client-runtime/src/state/clientConnections.ts";

export const clientConnectionsEnvironment =
  createClientConnectionsEnvironmentAtoms(connectionAtomRuntime);

const EMPTY_CONNECTIONS: ReadonlyArray<ClientConnectionSummary> = [];

/**
 * The machines connected through `environmentId`'s server, subscribed only while that
 * environment is connected and advertises `clientConnections`.
 */
export function useSharedMachines(environmentId: EnvironmentId) {
  const { environments } = useEnvironments();
  const environment = environments.find((candidate) => candidate.environmentId === environmentId);
  const available =
    environment !== undefined &&
    environment.connection.phase === "connected" &&
    offersClientConnections(environment.serverConfig);
  const query = useEnvironmentQuery(
    available ? clientConnectionsEnvironment.list({ environmentId, input: {} }) : null,
  );
  return {
    available,
    connections: query.data?.connections ?? EMPTY_CONNECTIONS,
    isPending: query.isPending,
    error: query.error,
    refresh: query.refresh,
  };
}
