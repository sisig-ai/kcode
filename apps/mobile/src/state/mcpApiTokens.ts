import { createMcpApiTokenEnvironmentAtoms } from "@kcode/client-runtime/state/mcp-api-tokens";

import { connectionAtomRuntime } from "../connection/runtime";

export const mcpApiTokenEnvironment = createMcpApiTokenEnvironmentAtoms(connectionAtomRuntime);
