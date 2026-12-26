import {
  type ClientConnectionSummary,
  type ClientConnectionUnshareInput,
  type EnvironmentId,
  type ServerConfig,
  WS_METHODS,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcGuardedQueryAtomFamily,
} from "./runtime.ts";

/** Whether a server shares the desktop app's saved client connections. */
export const offersClientConnections = (
  config: Pick<ServerConfig, "environment"> | null | undefined,
): boolean => config?.environment.capabilities.clientConnections === true;

/** Only machines the desktop app shared with the server; full-access links are listed elsewhere. */
export function sharedClientConnections(
  connections: ReadonlyArray<ClientConnectionSummary>,
): ReadonlyArray<ClientConnectionSummary> {
  return connections.filter((connection) => connection.source === "shared");
}

/** The unshare RPC target for removing one shared machine from a server. */
export function unshareClientConnectionRequest(
  environmentId: EnvironmentId,
  connectionEnvironmentId: EnvironmentId,
): { readonly environmentId: EnvironmentId; readonly input: ClientConnectionUnshareInput } {
  return { environmentId, input: { environmentId: connectionEnvironmentId } };
}

/**
 * The machines an environment's server connects to, including those its desktop app shared
 * from its saved connections. Both RPCs require `access:write`, so the list uses the guarded
 * query family and `unshare` refreshes it once settled.
 */
export function createClientConnectionsEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const list = createEnvironmentRpcGuardedQueryAtomFamily(runtime, {
    label: "environment-data:client-connections:list",
    tag: WS_METHODS.clientConnectionsList,
    // The list is not pushed, so keep an answer briefly and reread when a view mounts.
    staleTimeMs: 10_000,
  });
  return {
    list,
    unshare: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:client-connections:unshare",
      tag: WS_METHODS.clientConnectionsUnshare,
      onSettled: ({ environmentId }, registry) =>
        Effect.sync(() => registry.refresh(list({ environmentId, input: {} }))),
    }),
  };
}
