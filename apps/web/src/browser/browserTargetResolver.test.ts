import { EnvironmentId } from "@kcode/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const readPreparedConnection = vi.fn();
const env = vi.hoisted(() => ({ isElectron: false }));

vi.mock("~/state/session", () => ({ readPreparedConnection }));
vi.mock("~/env", () => env);

describe("browser target resolver", () => {
  beforeEach(() => {
    readPreparedConnection.mockReset();
    env.isElectron = false;
  });

  it("keeps discovered loopback addresses unchanged for the server browser", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "http://localhost:5173"),
    ).toBe("http://localhost:5173");
  });

  it("routes web system-browser loopback URLs through the preview gateway", async () => {
    const { resolveExternalServerUrl, resolveReachableExternalServerUrl } =
      await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "https://relay.example.com" });
    expect(resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs")).toBe(
      "https://relay.example.com/api/preview/forward/3000/docs",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toBe(
      "https://relay.example.com/api/preview/forward/8000/",
    );
    expect(resolveExternalServerUrl(environmentId, "http://app.localhost:5173/x?y=1#z")).toBe(
      "https://relay.example.com/api/preview/forward/5173/x?y=1#z",
    );
    readPreparedConnection.mockReturnValue(undefined);
    expect(() =>
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs"),
    ).toThrow();
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://localhost:3000/docs?x=1#top"),
    ).toBe("http://192.168.1.25:3773/api/preview/forward/3000/docs?x=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::]:8000/")).toBe(
      "http://192.168.1.25:3773/api/preview/forward/8000/",
    );
  });

  it("builds gateway URLs under a linked environment's peer proxy path", async () => {
    const { resolveExternalServerUrl, resolveReachableExternalServerUrl } =
      await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-b");
    readPreparedConnection.mockReturnValue({
      httpBaseUrl: "https://app.example/api/links/proxy/environment-b/",
    });
    expect(resolveExternalServerUrl(environmentId, "http://localhost:5173/app?x=1#top")).toBe(
      "https://app.example/api/links/proxy/environment-b/api/preview/forward/5173/app?x=1#top",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "localhost:5173")).toBe(
      "https://app.example/api/links/proxy/environment-b/api/preview/forward/5173/",
    );
    expect(resolveExternalServerUrl(environmentId, "https://example.com/app")).toBe(
      "https://example.com/app",
    );
    expect(resolveExternalServerUrl(environmentId, "http://127.0.0.1:3000")).toBe(
      "https://app.example/api/links/proxy/environment-b/api/preview/forward/3000/",
    );
  });

  it("maps discovered loopback servers onto a remote environment host", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://192.168.1.25:3773" });
    const { resolveDiscoveredServerUrl } = await import("./browserTargetResolver");
    expect(
      resolveDiscoveredServerUrl(EnvironmentId.make("environment-1"), "localhost:3000/app"),
    ).toBe("http://192.168.1.25:3000/app");
  });

  it("routes explicit loopback hosts through the preview gateway on the web", async () => {
    readPreparedConnection.mockReturnValue({ httpBaseUrl: "http://127.0.0.1:3773" });
    const { resolveReachableExternalServerUrl } = await import("./browserTargetResolver");
    const environmentId = EnvironmentId.make("environment-1");
    expect(
      resolveReachableExternalServerUrl(environmentId, "http://127.0.0.1:8081/config?q=1#top"),
    ).toBe("http://127.0.0.1:3773/api/preview/forward/8081/config?q=1#top");
    expect(resolveReachableExternalServerUrl(environmentId, "http://[::1]:8081/config")).toBe(
      "http://127.0.0.1:3773/api/preview/forward/8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "http://0.0.0.0:8081/config")).toBe(
      "http://127.0.0.1:3773/api/preview/forward/8081/config",
    );
    expect(resolveReachableExternalServerUrl(environmentId, "https://example.com/config")).toBe(
      "https://example.com/config",
    );
  });

  it("keeps localhost for servers on the desktop's own WSL or primary backend", async () => {
    // WSL NAT advertises a distro IP, but loopback-bound servers only answer on localhost.
    const { resolveDiscoveredServerUrl, resolveExternalServerUrl } =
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
      expect(resolveExternalServerUrl(EnvironmentId.make("environment-1"), "localhost:3001/")).toBe(
        "http://192.168.1.25:3001/",
      );
      readPreparedConnection.mockReturnValue({
        httpBaseUrl: "http://127.0.0.1:43123",
        target: { _tag: "SshConnectionTarget" },
      });
      expect(
        resolveExternalServerUrl(EnvironmentId.make("environment-1"), "http://[::1]:8081/config"),
      ).toBe("http://localhost:8081/config");
    } finally {
      env.isElectron = false;
    }
  });
});
