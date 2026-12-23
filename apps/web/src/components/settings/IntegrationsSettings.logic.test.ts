import { describe, expect, it, vi } from "vite-plus/test";
import { type EnvironmentId } from "@kcode/contracts";

import {
  browserSettingsDesktopOnly,
  clearBrowserProfileData,
  serverBrowserEnvironmentIds,
} from "./IntegrationsSettings";

const environmentId = "environment-a" as EnvironmentId;
const secondEnvironmentId = "environment-b" as EnvironmentId;

describe("browser settings availability", () => {
  it("enables the page in a browser when a server has serverBrowser and disables it otherwise", () => {
    const environments = [{ environmentId }];
    const configsFor = (serverBrowser: boolean) =>
      new Map([[environmentId, { environment: { capabilities: { serverBrowser } } }]]);
    expect(
      browserSettingsDesktopOnly({
        desktop: false,
        serverBrowserCount: serverBrowserEnvironmentIds(environments, configsFor(true)).length,
      }),
    ).toBe(false);
    expect(
      browserSettingsDesktopOnly({
        desktop: false,
        serverBrowserCount: serverBrowserEnvironmentIds(environments, configsFor(false)).length,
      }),
    ).toBe(true);
    expect(browserSettingsDesktopOnly({ desktop: true, serverBrowserCount: 0 })).toBe(false);
  });
});

describe("clearBrowserProfileData with server browsers", () => {
  it("clears server-hosted profiles without a desktop bridge", async () => {
    const clear = vi.fn().mockResolvedValue(undefined);
    await clearBrowserProfileData(null, [environmentId, secondEnvironmentId], "profile-a", {
      environmentIds: [secondEnvironmentId],
      clear,
    });
    expect(clear).toHaveBeenCalledExactlyOnceWith(secondEnvironmentId, "profile-a");
  });

  it("clears both copies and fails when the server copy fails", async () => {
    const bridge = {
      clearCookies: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue(undefined),
    };
    const failure = new Error("server failed");
    await expect(
      clearBrowserProfileData(bridge, [environmentId], "profile-a", {
        environmentIds: [environmentId],
        clear: vi.fn().mockRejectedValue(failure),
      }),
    ).rejects.toBe(failure);
    expect(bridge.clearCookies).toHaveBeenCalledWith(environmentId, "profile-a");
  });
});
