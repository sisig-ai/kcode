import { WS_METHODS } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcGuardedQueryAtomFamily,
} from "./runtime.ts";

/**
 * Static MCP API token management for Settings → Access. The secret comes back only from
 * `create`; the list carries labels, prefixes and timestamps. Create and revoke refresh the
 * list, so the settings page never shows a token the server already removed.
 */
export function createMcpApiTokenEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const commandScheduler = createAtomCommandScheduler();
  const list = createEnvironmentRpcGuardedQueryAtomFamily(runtime, {
    label: "environment-data:mcp-api-tokens:list",
    tag: WS_METHODS.mcpApiTokensList,
  });
  const refresh = (environmentId: Parameters<typeof list>[0]["environmentId"]) =>
    list({ environmentId, input: {} });
  return {
    list,
    create: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:mcp-api-tokens:create",
      tag: WS_METHODS.mcpApiTokensCreate,
      scheduler: commandScheduler,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
    revoke: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:mcp-api-tokens:revoke",
      tag: WS_METHODS.mcpApiTokensRevoke,
      scheduler: commandScheduler,
      onSettled: (target, registry) =>
        Effect.sync(() => registry.refresh(refresh(target.environmentId))),
    }),
  };
}
