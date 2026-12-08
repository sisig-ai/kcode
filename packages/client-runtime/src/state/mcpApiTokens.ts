import { WS_METHODS } from "@kcode/contracts";
import { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

/**
 * Static MCP API token management for Settings → Access. The secret comes back only from
 * `create`; the list carries labels, prefixes and timestamps.
 */
export function createMcpApiTokenEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    commands: {
      list: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:mcp-api-tokens:list",
        tag: WS_METHODS.mcpApiTokensList,
      }),
      create: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:mcp-api-tokens:create",
        tag: WS_METHODS.mcpApiTokensCreate,
      }),
      revoke: createEnvironmentRpcCommand(runtime, {
        label: "environment-data:mcp-api-tokens:revoke",
        tag: WS_METHODS.mcpApiTokensRevoke,
      }),
    },
  };
}
