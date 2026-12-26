import { EnvironmentId, type ClientConnectionSummary } from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  offersClientConnections,
  sharedClientConnections,
  unshareClientConnectionRequest,
} from "./clientConnections.ts";

const connection = (
  environmentId: string,
  source: ClientConnectionSummary["source"],
): ClientConnectionSummary => ({
  environmentId: EnvironmentId.make(environmentId),
  label: environmentId,
  source,
  expiresAt: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
});

describe("offersClientConnections", () => {
  it.each([
    ["a server advertising the capability", { capabilities: { clientConnections: true } }, true],
    ["a server omitting the capability", { capabilities: {} }, false],
    ["no server config", null, false],
  ])("%s", (_, config, expected) => {
    expect(offersClientConnections(config ? { environment: config as never } : null)).toBe(
      expected,
    );
  });
});

describe("sharedClientConnections", () => {
  it("keeps only shared entries", () => {
    const entries = [connection("shared-a", "shared"), connection("link-b", "link")];
    expect(sharedClientConnections(entries).map((entry) => entry.environmentId)).toEqual([
      EnvironmentId.make("shared-a"),
    ]);
  });
});

describe("unshareClientConnectionRequest", () => {
  it("targets the environment that holds the shared connection", () => {
    expect(
      unshareClientConnectionRequest(
        EnvironmentId.make("desktop-server"),
        EnvironmentId.make("shared-box"),
      ),
    ).toEqual({
      environmentId: EnvironmentId.make("desktop-server"),
      input: { environmentId: EnvironmentId.make("shared-box") },
    });
  });
});
