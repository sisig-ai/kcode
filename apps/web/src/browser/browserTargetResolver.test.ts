import { AuthTerminalOperateScope, EnvironmentId } from "@kcode/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

type Capabilities = { readonly previewGateway?: boolean };
type Config = {
  readonly environment: { readonly capabilities: Capabilities };
  readonly settings: { readonly enablePreviewTunnel: boolean };
  readonly managedPolicy?: { readonly limits?: { readonly previewTunnel?: boolean } } | undefined;
};

const readPreparedConnection = vi.fn();
const readEnvironmentScope = vi.fn();
const env = vi.hoisted(() => ({ isElectron: false }));
const serverConfigs = vi.hoisted(() => ({ value: new Map<string, Config>() }));
const primaryAtom = vi.hoisted(() => Symbol("primaryEnvironmentIdAtom"));
const primaryEnvironment = vi.hoisted(() => ({ id: "environment-1" as string | null }));

vi.mock("~/state/session", () => ({ readPreparedConnection, readEnvironmentScope }));
vi.mock("~/env", () => env);
vi.mock("~/state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("~/state/primaryEnvironment", () => ({ primaryEnvironmentIdAtom: primaryAtom }));
vi.mock("~/rpc/atomRegistry", () => ({
  appAtomRegistry: {
    get: (atom: unknown) => (atom === primaryAtom ? primaryEnvironment.id : serverConfigs.value),
  },
}));

const setWindowOrigin = (origin: string) => {
  vi.stubGlobal("window", { location: { origin } });
};

const advertisePreviewGateway = (
  environmentId: string,
  options: {
    readonly previewGateway?: boolean;
    readonly enablePreviewTunnel?: boolean;
    readonly previewTunnelAllowed?: boolean;
  } = {},
) => {
  const {
    previewGateway = true,
    enablePreviewTunnel = true,
    previewTunnelAllowed = true,
  } = options;
  serverConfigs.value.set(environmentId, {
    environment: { capabilities: { previewGateway } },
    settings: { enablePreviewTunnel },
    managedPolicy: { limits: { previewTunnel: previewTunnelAllowed } },
  });
};

describe("browser target resolver", () => {
  beforeEach(() => {
    readPreparedConnection.mockReset();
    readEnvironmentScope.mockReset().mockReturnValue(true);
    env.isElectron = false;
    serverConfigs.value = new Map();
    primaryEnvironment.id = "environment-1";
    setWindowOrigin("https://relay.example.com");
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps discovered loopback addresses unchanged for the server browser", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "http://localhost:5173"),
    ).toBe("http://localhost:5173");
  });

  it("routes same-origin http loopback URLs through the preview gateway when advertised", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com/" });
    advertisePreviewGateway(environmentId);
    expect(resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs")).toBe(
      "https://relay.example.com/api/preview/forward/3000/docs",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toBe(
      "https://relay.example.com/api/preview/forward/8000/",
    );
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/x?y=1#z"),
    ).toBe("https://relay.example.com/api/preview/forward/5173/x?y=1#z");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://127.0.0.1:8081/config?q=1#top"),
    ).toBe("https://relay.example.com/api/preview/forward/8081/config?q=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::1]:8081/config")).toBe(
      "https://relay.example.com/api/preview/forward/8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://0.0.0.0:8081/config")).toBe(
      "https://relay.example.com/api/preview/forward/8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "https://example.com/config")).toBe(
      "https://example.com/config",
    );
  });

  it("refuses unreachable loopback URLs when the server does not advertise the preview gateway", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com/" });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow(
      "This environment's port cannot be reached from here. Open it in the in-app preview instead.",
    );
    advertisePreviewGateway(environmentId, { previewGateway: false });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
  });

  it("does not build gateway URLs under a linked environment's peer proxy path", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-b");
    setWindowOrigin("https://app.example");
    primaryEnvironment.id = "environment-b";
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "https://app.example/api/links/proxy/environment-b/",
    });
    advertisePreviewGateway(environmentId);
    expect(() => resolveReachableExternalServerUrl(environmentId, "localhost:5173")).toThrow();
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/x"),
    ).toThrow();
    expect(resolveReachableExternalServerUrl(environmentId, "https://example.com/app")).toBe(
      "https://example.com/app",
    );
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://127.0.0.1:3000"),
    ).toThrow();
  });

  it("does not use the gateway for a cross-origin hosted connection", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-hosted");
    setWindowOrigin("https://app.kcode.local");
    primaryEnvironment.id = "environment-hosted";
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://environment.example.test/" });
    advertisePreviewGateway(environmentId);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
  });

  it("does not treat a peer-link proxy hosted on localhost as this machine's environment", async () => {
    const { isLocalWebEnvironmentId, resolveReachableExternalServerUrl } =
      await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-b");
    setWindowOrigin("http://localhost:3773");
    primaryEnvironment.id = "environment-b";
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "http://localhost:3773/api/links/proxy/environment-b/",
    });
    advertisePreviewGateway(environmentId);
    expect(isLocalWebEnvironmentId(environmentId)).toBe(false);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
  });

  it("requires the preview tunnel setting and policy for the gateway", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com/" });
    advertisePreviewGateway(environmentId, { enablePreviewTunnel: false });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    advertisePreviewGateway(environmentId, { previewTunnelAllowed: false });
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
  });

  it("requires the terminal operate scope for the gateway", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com/" });
    advertisePreviewGateway(environmentId);
    readEnvironmentScope.mockReturnValue(false);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    expect(readEnvironmentScope).toHaveBeenCalledWith(environmentId, AuthTerminalOperateScope);
  });

  it("uses the gateway only on the primary environment", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com/" });
    advertisePreviewGateway(environmentId);
    primaryEnvironment.id = "environment-other";
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    primaryEnvironment.id = environmentId;
    expect(resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs")).toBe(
      "https://relay.example.com/api/preview/forward/3000/docs",
    );
  });

  it("never gateway-encodes https loopback URLs", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    setWindowOrigin("http://192.168.1.25:3773");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    advertisePreviewGateway(environmentId);
    expect(resolveReachableExternalServerUrl(environmentId, "https://localhost:8443/x")).toBe(
      "https://192.168.1.25:8443/x",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs")).toBe(
      "http://192.168.1.25:3773/api/preview/forward/3000/docs",
    );
  });

  it("returns normalized URLs directly for a server on this machine", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    setWindowOrigin("http://127.0.0.1:3773");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://127.0.0.1:3773" });
    advertisePreviewGateway(environmentId);
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://localhost:8081/config?q=1#top"),
    ).toBe("http://localhost:8081/config?q=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::1]:8081/config")).toBe(
      "http://[::1]:8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://0.0.0.0:8081/config")).toBe(
      "http://0.0.0.0:8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://app.localhost:5173/x")).toBe(
      "http://app.localhost:5173/x",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "https://example.com/config")).toBe(
      "https://example.com/config",
    );
  });

  it("maps loopback URLs to a private-network environment host without the gateway", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl, resolveReachableExternalServerUrl } =
      await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
    expect(
      resolveReachableExternalServerUrl(
        EnvironmentId.make("environment-1"),
        "http://localhost:3000/docs?x=1#top",
      ),
    ).toBe("http://192.168.1.25:3000/docs?x=1#top");
    expect(
      resolveReachableExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::]:8000/"),
    ).toBe("http://192.168.1.25:8000/");
  });

  it("recognizes every web loopback host the resolver and link interception share", async () => {
    const { isWebLoopbackHost } = await import("./browserTargetResolver");
    for (const host of [
      "localhost",
      "LOCALHOST.",
      "app.localhost",
      "a.b.localhost",
      "127.0.0.1",
      "127.4.5.6",
      "::1",
      "[::1]",
      "0.0.0.0",
      "::",
      "[::]",
    ]) {
      expect(isWebLoopbackHost(host)).toBe(true);
    }
    for (const host of [
      "example.com",
      "localhost.example.com",
      "app.localhost.example.com",
      "192.168.1.25",
      "10.0.0.1",
    ]) {
      expect(isWebLoopbackHost(host)).toBe(false);
    }
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    const { resolveDiscoveredServerUrl, resolveReachableExternalServerUrl } =
      await import("./browserTargetResolver");
    env.isElectron = true;
    try {
      for (const target of [
        { _tag: "BearerConnectionTarget", connectionId: "local:wsl:Ubuntu" },
        { _tag: "PrimaryConnectionTarget" },
      ]) {
        readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://172.24.66.27:3773", target });
        expect(
          resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
        ).toBe("http://localhost:3001/");
      }
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://192.168.1.25:3773",
        target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
      });
      // The webview's partition tunnels to the environment; the system browser has no tunnel.
      expect(
        resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
      ).toBe("http://localhost:3001/");
      expect(
        resolveReachableExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/"),
      ).toBe("http://192.168.1.25:3001/");
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123",
        target: { _tag: "SshConnectionTarget" },
      });
      expect(
        resolveReachableExternalServerUrl(
          EnvironmentId.make("environment-1"),
          "http://[::1]:8081/config",
        ),
      ).toBe("http://localhost:8081/config");
    } finally {
      env.isElectron = false;
    }
  });

  it("leaves desktop resolution unchanged even when the gateway capability is advertised", async () => {
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    env.isElectron = true;
    try {
      const environmentId = EnvironmentId.make("environment-1");
      setWindowOrigin("http://127.0.0.1:3773");
      advertisePreviewGateway(environmentId);
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:3773",
        target: { _tag: "PrimaryConnectionTarget" },
      });
      expect(resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs")).toBe(
        "http://localhost:3000/docs",
      );
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://192.168.1.25:3773",
        target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" },
      });
      expect(resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs")).toBe(
        "http://192.168.1.25:3000/docs",
      );
    } finally {
      env.isElectron = false;
    }
  });
});
