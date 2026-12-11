import { managedCapabilityDenial } from "@kcode/client-runtime/contract-labels";
import { PERMANENT_PAIRING_CODE_SUBJECT, type AdvertisedEndpoint } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  MASKED_PERMANENT_PAIRING_CODE,
  isServerNetworkAccessible,
  pairedClientSessionTitle,
  resolveCurrentOriginPairingUrl,
  resolvePermanentCodePairingUrl,
  selectQrEndpointOption,
  togglePairingScopeSelection,
} from "./ConnectionsSettings.logic";

describe("togglePairingScopeSelection", () => {
  it.each([
    {
      label: "adds terminal:read when terminal:operate is selected",
      current: ["orchestration:read"],
      scope: "terminal:operate",
      checked: true,
      expected: ["orchestration:read", "terminal:operate", "terminal:read"],
    },
    {
      label: "drops terminal:operate when terminal:read is cleared",
      current: ["terminal:read", "terminal:operate", "relay:read"],
      scope: "terminal:read",
      checked: false,
      expected: ["relay:read"],
    },
    {
      label: "toggles unrelated scopes on their own",
      current: ["terminal:read"],
      scope: "filesystem:read",
      checked: true,
      expected: ["terminal:read", "filesystem:read"],
    },
  ] as const)("$label", ({ current, scope, checked, expected }) => {
    expect(togglePairingScopeSelection(current, scope, checked)).toEqual(expected);
  });
});

describe("resolveCurrentOriginPairingUrl", () => {
  it.each([
    ["kcode://app/settings/connections", null],
    ["http://127.0.0.1:3774/settings", null],
    ["https://host.example.ts.net/settings", "https://host.example.ts.net/pair#token=abc"],
  ])("from %s", (href, expected) => {
    expect(resolveCurrentOriginPairingUrl("abc", href)).toBe(expected);
  });
});

describe("selectQrEndpointOption", () => {
  const options = [
    {
      id: "desktop-loopback:4780",
      preferenceKey: "desktop-core:loopback:http",
      qrShareable: false,
    },
    {
      id: "tailscale-ip:http://100.84.12.7:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "tailscale-ip:http://100.84.12.8:4780",
      preferenceKey: "tailscale:ip:http",
      qrShareable: true,
    },
    {
      id: "desktop-lan:http://192.168.1.42:4780",
      preferenceKey: "desktop-core:lan:http",
      qrShareable: true,
    },
  ];

  it("skips non-QR-shareable options in the fallback so the panel never opens on loopback", () => {
    expect(selectQrEndpointOption(options, "tailscale-ip:gone", "nope")?.id).toBe(
      "tailscale-ip:http://100.84.12.7:4780",
    );
  });
});

describe("MASKED_PERMANENT_PAIRING_CODE", () => {
  it("masks every body character of a formatted code", () => {
    expect(MASKED_PERMANENT_PAIRING_CODE).toBe("KCP-••••-••••-••••-••••-••••-••••-••••-••••");
    expect(MASKED_PERMANENT_PAIRING_CODE.replaceAll("-", "").length).toBe(35);
  });
});

describe("pairedClientSessionTitle", () => {
  const client = (overrides: object = {}) =>
    ({
      deviceType: "unknown",
      ...overrides,
    }) as never;

  it("falls back to Paired device for a permanent-code session with no label or platform", () => {
    expect(
      pairedClientSessionTitle({ subject: PERMANENT_PAIRING_CODE_SUBJECT, client: client() }),
    ).toBe("Paired device");
  });

  it("keeps the label and platform ahead of the fallback", () => {
    expect(
      pairedClientSessionTitle({
        subject: PERMANENT_PAIRING_CODE_SUBJECT,
        client: client({ label: "Phone" }),
      }),
    ).toBe("Phone");
    expect(
      pairedClientSessionTitle({
        subject: PERMANENT_PAIRING_CODE_SUBJECT,
        client: client({ os: "iOS", browser: "Safari" }),
      }),
    ).toBe("iOS · Safari");
  });

  it("keeps the raw subject for other sessions", () => {
    expect(pairedClientSessionTitle({ subject: "pairing-link", client: client() })).toBe(
      "pairing-link",
    );
  });
});

describe("managedCapabilityDenial for permanentPairingCode", () => {
  it("denies only when the limit is false", () => {
    const denied = {
      organization: "Example Corp",
      lockedSettings: [],
      limits: { permanentPairingCode: false },
    } as const;
    expect(managedCapabilityDenial(denied, "permanentPairingCode")).toBe(
      "Example Corp's policy does not allow a permanent pairing code.",
    );
    expect(
      managedCapabilityDenial(
        { ...denied, limits: { permanentPairingCode: true } },
        "permanentPairingCode",
      ),
    ).toBeUndefined();
    expect(
      managedCapabilityDenial({ ...denied, limits: {} }, "permanentPairingCode"),
    ).toBeUndefined();
  });
});

describe("resolvePermanentCodePairingUrl", () => {
  const endpoint = (httpBaseUrl: string, overrides: Partial<AdvertisedEndpoint> = {}) =>
    ({
      id: "desktop-lan:http://192.168.1.10:3773",
      label: "LAN",
      provider: { id: "desktop-core", label: "Desktop", kind: "core", isAddon: false },
      httpBaseUrl,
      wsBaseUrl: httpBaseUrl,
      reachability: "lan",
      compatibility: { hostedHttpsApp: "unknown", desktopApp: "compatible" },
      source: "server",
      status: "available",
      ...overrides,
    }) as AdvertisedEndpoint;
  const resolve = (overrides: Partial<Parameters<typeof resolvePermanentCodePairingUrl>[0]>) =>
    resolvePermanentCodePairingUrl(
      {
        endpoints: overrides.endpoints ?? [],
        defaultEndpointKey: overrides.defaultEndpointKey ?? null,
        endpointUrl: overrides.endpointUrl ?? null,
        servedByEnvironment: overrides.servedByEnvironment ?? false,
        currentHref: overrides.currentHref ?? "http://127.0.0.1:3773/settings",
      },
      "abc",
    );

  it("accepts a LAN http endpointUrl and a Tailnet IP endpointUrl", () => {
    expect(resolve({ endpointUrl: "http://192.168.1.10:3773" })).toBe(
      "http://192.168.1.10:3773/pair#token=abc",
    );
    expect(resolve({ endpointUrl: "http://100.101.102.103:3773" })).toBe(
      "http://100.101.102.103:3773/pair#token=abc",
    );
  });

  it.each([
    "https://box.tailnet.ts.net",
    "https://anything.example.com",
    "http://127.0.0.1:3773",
    "http://box.tailnet.ts.net:3773",
    "http://8.8.8.8:3773",
  ])("rejects %s", (endpointUrl) => {
    expect(resolve({ endpointUrl })).toBeNull();
  });

  it("prefers the default endpoint, then other available endpoints, then endpointUrl", () => {
    const lan = endpoint("http://192.168.1.20:3773");
    const tailnet = endpoint("http://100.101.102.103:3773", {
      id: "tailscale-ip:http://100.101.102.103:3773",
    });
    expect(
      resolve({
        endpoints: [tailnet, lan],
        defaultEndpointKey: "desktop-core:lan:http",
        endpointUrl: "http://192.168.1.30:3773",
      }),
    ).toBe("http://192.168.1.20:3773/pair#token=abc");
    expect(
      resolve({
        endpoints: [endpoint("https://box.tailnet.ts.net"), tailnet],
        defaultEndpointKey: "desktop-core:lan:http",
      }),
    ).toBe("http://100.101.102.103:3773/pair#token=abc");
    expect(
      resolve({
        endpoints: [endpoint("http://192.168.1.20:3773", { status: "unavailable" })],
        endpointUrl: "http://192.168.1.30:3773",
      }),
    ).toBe("http://192.168.1.30:3773/pair#token=abc");
  });

  it("uses the current origin only when served by the environment", () => {
    expect(
      resolve({
        servedByEnvironment: true,
        currentHref: "http://192.168.1.40:3773/settings/access",
      }),
    ).toBe("http://192.168.1.40:3773/pair#token=abc");
    expect(resolve({ currentHref: "http://192.168.1.40:3773/settings/access" })).toBeNull();
  });
});

describe("isServerNetworkAccessible", () => {
  const served = [{ kind: "tailnet", httpBaseUrl: "https://host.example.ts.net:8443/" }] as const;
  it.each([
    { authPolicy: "remote-reachable", directEndpoints: undefined, expected: true },
    { authPolicy: "loopback-browser", directEndpoints: undefined, expected: false },
    { authPolicy: "loopback-browser", directEndpoints: served, expected: true },
  ] as const)("$authPolicy with $directEndpoints.length endpoints", (row) => {
    expect(isServerNetworkAccessible(row)).toBe(row.expected);
  });
});
