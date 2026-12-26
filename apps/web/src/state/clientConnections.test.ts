import type { ServerConfig } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { canListSharedMachines, sharedMachinesAvailable } from "./clientConnections";

const environment = (
  overrides: {
    readonly phase?: string;
    readonly capabilities?: Readonly<Record<string, boolean>>;
  } = {},
) => ({
  connection: { phase: overrides.phase ?? "connected" },
  serverConfig: {
    environment: { capabilities: overrides.capabilities ?? { clientConnections: true } },
  } as unknown as Pick<ServerConfig, "environment">,
});

describe("sharedMachinesAvailable", () => {
  it("requires a connected server that offers client connections", () => {
    expect(sharedMachinesAvailable(environment())).toBe(true);
    expect(sharedMachinesAvailable(undefined)).toBe(false);
    expect(sharedMachinesAvailable(environment({ phase: "connecting" }))).toBe(false);
    expect(sharedMachinesAvailable(environment({ capabilities: {} }))).toBe(false);
  });
});

describe("canListSharedMachines", () => {
  it("does not request the list without write access", () => {
    expect(canListSharedMachines(environment(), false)).toBe(false);
    expect(canListSharedMachines(environment(), true)).toBe(true);
    expect(canListSharedMachines(environment({ phase: "connecting" }), true)).toBe(false);
  });
});
