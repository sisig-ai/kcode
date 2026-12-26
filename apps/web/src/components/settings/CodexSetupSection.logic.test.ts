import type { ProviderAuthState, ProviderInstallState } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  isManualCallbackInteraction,
  settleAuthorizationPage,
  settleAuthorizationStep,
  settleProviderInstall,
} from "./CodexSetupSection.logic";

const install = (overrides: Partial<ProviderInstallState>) =>
  ({
    driver: "codex",
    operationId: "op-1",
    phase: "downloading",
    downloadedBytes: 0,
    totalBytes: null,
    version: "0.2.0",
    installedVersion: "0.1.0",
    canRemove: true,
    message: null,
    ...overrides,
  }) as ProviderInstallState;

const auth = (overrides: Partial<ProviderAuthState>) =>
  ({
    instanceId: "codex",
    phase: "starting",
    flowId: "flow-1",
    authorizationUrl: null,
    expiresAt: null,
    message: null,
    ...overrides,
  }) as ProviderAuthState;

describe("settleProviderInstall", () => {
  it("settles on the started operation's terminal phase", () => {
    const started = install({ operationId: "op-2" });
    expect(
      settleProviderInstall(
        started,
        install({ operationId: "op-2", phase: "succeeded", installedVersion: "0.2.0" }),
      ),
    ).toBe(true);
    expect(settleProviderInstall(started, install({ operationId: "op-2", phase: "failed" }))).toBe(
      false,
    );
    expect(
      settleProviderInstall(started, install({ operationId: "op-2", phase: "cancelled" })),
    ).toBe(false);
  });

  it("settles immediately when start reused an existing runtime", () => {
    expect(settleProviderInstall(install({ operationId: null, phase: "succeeded" }), null)).toBe(
      true,
    );
    expect(
      settleProviderInstall(
        install({ operationId: null, phase: "idle", installedVersion: null }),
        null,
      ),
    ).toBe(false);
  });
});

describe("settleAuthorizationPage", () => {
  it("waits for its own flow to reach the browser step", () => {
    expect(settleAuthorizationPage(null, "flow-1")).toBeUndefined();
    expect(settleAuthorizationPage(auth({ phase: "starting" }), "flow-1")).toBeUndefined();
    expect(
      settleAuthorizationPage(auth({ phase: "waiting", authorizationUrl: "https://a" }), "flow-1"),
    ).toBe("https://a");
    expect(
      settleAuthorizationPage(
        auth({
          phase: "waiting",
          authorizationUrl: "https://a",
          interaction: {
            type: "browser",
            id: "interaction-1",
            url: "https://b",
            requiresConsent: false,
          } as ProviderAuthState["interaction"],
        }),
        "flow-1",
      ),
    ).toBe("https://b");
  });

  it("returns the device-code step without treating it as a browser callback", () => {
    const step = settleAuthorizationStep(
      auth({
        phase: "waiting",
        interaction: {
          type: "deviceCode",
          id: "deviceCode",
          url: "https://auth.openai.com/codex/device",
          userCode: "ABCD-1234",
        },
      }),
      "flow-1",
    );
    expect(step?.url).toBe("https://auth.openai.com/codex/device");
    expect(step?.interaction?.type).toBe("deviceCode");
    expect(
      settleAuthorizationPage(
        auth({
          phase: "waiting",
          interaction: {
            type: "deviceCode",
            id: "deviceCode",
            url: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
          },
        }),
        "flow-1",
      ),
    ).toBe("https://auth.openai.com/codex/device");
  });
});

describe("isManualCallbackInteraction", () => {
  it("allows a pasted callback for browser interactions and legacy URL-only states", () => {
    expect(isManualCallbackInteraction(null)).toBe(true);
    expect(isManualCallbackInteraction(undefined)).toBe(true);
    expect(
      isManualCallbackInteraction({
        type: "browser",
        id: "browser",
        url: "https://auth.openai.com/api/accounts/authorize",
        requiresConsent: false,
        acceptsCallback: true,
      }),
    ).toBe(true);
    expect(
      isManualCallbackInteraction({
        type: "browser",
        id: "browser",
        url: "https://auth.openai.com/oauth/authorize",
        requiresConsent: false,
        acceptsCallback: false,
      }),
    ).toBe(false);
    expect(
      isManualCallbackInteraction({
        type: "browser",
        id: "browser",
        url: "https://auth.openai.com/oauth/authorize",
        requiresConsent: false,
      }),
    ).toBe(true);
    expect(
      isManualCallbackInteraction({
        type: "deviceCode",
        id: "deviceCode",
        url: "https://auth.openai.com/codex/device",
        userCode: "ABCD-1234",
      }),
    ).toBe(false);
    expect(isManualCallbackInteraction({ type: "terminal", id: "terminal", output: "" })).toBe(
      false,
    );
    expect(
      isManualCallbackInteraction({ type: "credentials", id: "credentials", fields: [] }),
    ).toBe(false);
  });
});
