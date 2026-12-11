import { describe, expect, it } from "vite-plus/test";

import { classifyPairingPeer, type PairingPeerVerdict } from "./pairingNetworkGate.ts";

type Headers = Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;

const cases: ReadonlyArray<{
  readonly name: string;
  readonly remoteAddress: string | undefined;
  readonly headers?: Headers;
  readonly expected: PairingPeerVerdict;
}> = [
  ...["8.8.8.8", "172.32.0.1", "100.128.0.1", "192.169.0.1"].map((remoteAddress) => ({
    name: `rejects public IPv4 ${remoteAddress}`,
    remoteAddress,
    expected: { allowed: false, reason: "public-address", address: remoteAddress } as const,
  })),
  {
    name: "rejects public IPv6",
    remoteAddress: "2001:4860:4860::8888",
    expected: { allowed: false, reason: "public-address", address: "2001:4860:4860::8888" },
  },
  ...[
    ["spoofed x-forwarded-for", { "x-forwarded-for": "192.168.1.5" }],
    ["spoofed forwarded", { forwarded: "for=127.0.0.1" }],
    ["spoofed host", { host: "localhost" }],
    ["spoofed x-real-ip", { "x-real-ip": "10.0.0.1" }],
  ].map(([name, headers]) => ({
    name: `rejects public peer with ${name}`,
    remoteAddress: "8.8.8.8",
    headers: headers as Headers,
    expected: { allowed: false, reason: "public-address", address: "8.8.8.8" } as const,
  })),
  ...["127.0.0.1", "127.5.5.5", "::1"].map((remoteAddress) => ({
    name: `allows loopback ${remoteAddress}`,
    remoteAddress,
    expected: { allowed: true, kind: "loopback", address: remoteAddress } as const,
  })),
  ...[
    "x-forwarded-for",
    "forwarded",
    "x-real-ip",
    "via",
    "cf-connecting-ip",
    "tailscale-user-login",
    "tailscale-funnel-request",
    "X-Forwarded-For",
  ].flatMap((header) =>
    ["::1", "127.0.0.1"].map((remoteAddress) => ({
      name: `rejects ${remoteAddress} with ${header}`,
      remoteAddress,
      headers: { [header]: "present" },
      expected: {
        allowed: false,
        reason: header.toLowerCase() === "tailscale-funnel-request" ? "funnel" : "proxied",
        address: remoteAddress,
      } as const,
    })),
  ),
  ...(
    [
      ["10.1.2.3", "lan"],
      ["172.16.0.1", "lan"],
      ["172.31.255.255", "lan"],
      ["192.168.0.10", "lan"],
      ["169.254.1.1", "link-local"],
      ["fe80::1", "link-local"],
      ["fc00::1", "unique-local"],
      ["fd12:3456::1", "unique-local"],
      ["100.64.0.1", "tailnet"],
      ["100.127.255.255", "tailnet"],
      ["fd7a:115c:a1e0::1", "tailnet"],
    ] as const
  ).map(([remoteAddress, kind]) => ({
    name: `allows ${kind} ${remoteAddress}`,
    remoteAddress,
    expected: { allowed: true, kind, address: remoteAddress } as const,
  })),
  {
    name: "allows link-local with a zone id",
    remoteAddress: "fe80::1%eth0",
    expected: { allowed: true, kind: "link-local", address: "fe80::1" },
  },
  {
    name: "allows IPv4-mapped LAN as lan",
    remoteAddress: "::ffff:192.168.1.5",
    expected: { allowed: true, kind: "lan", address: "192.168.1.5" },
  },
  {
    name: "rejects IPv4-mapped public",
    remoteAddress: "::ffff:8.8.8.8",
    expected: { allowed: false, reason: "public-address", address: "8.8.8.8" },
  },
  {
    name: "rejects IPv4-mapped loopback with x-forwarded-for",
    remoteAddress: "::ffff:127.0.0.1",
    headers: { "x-forwarded-for": "8.8.8.8" },
    expected: { allowed: false, reason: "proxied", address: "127.0.0.1" },
  },
  {
    name: "allows IPv4-mapped loopback without forwarding headers",
    remoteAddress: "::ffff:127.0.0.1",
    expected: { allowed: true, kind: "loopback", address: "127.0.0.1" },
  },
  {
    name: "rejects LAN peer with tailscale-funnel-request as funnel",
    remoteAddress: "192.168.1.5",
    headers: { "tailscale-funnel-request": "1" },
    expected: { allowed: false, reason: "funnel", address: "192.168.1.5" },
  },
  ...["x-forwarded-for", "forwarded", "via", "x-real-ip"].flatMap((header) =>
    ["192.168.1.5", "100.64.0.1", "fd12:3456::1", "169.254.1.1", "fe80::1"].map(
      (remoteAddress) => ({
        name: `rejects ${remoteAddress} with ${header} as proxied`,
        remoteAddress,
        headers: { [header]: "10.0.0.1" },
        expected: { allowed: false, reason: "proxied", address: remoteAddress } as const,
      }),
    ),
  ),
  ...([undefined, "", "garbage", "999.1.1.1"] as const).map((remoteAddress) => ({
    name: `rejects unparsable ${String(remoteAddress)}`,
    remoteAddress,
    expected: {
      allowed: false,
      reason: "unparsable-address",
      ...(remoteAddress ? { address: remoteAddress } : {}),
    } as const,
  })),
];

describe("classifyPairingPeer", () => {
  it.each(cases)("$name", ({ remoteAddress, headers, expected }) => {
    expect(classifyPairingPeer({ remoteAddress, headers: headers ?? {} })).toEqual(expected);
  });

  it("treats a present header with an undefined value as absent, and an empty value as present", () => {
    expect(
      classifyPairingPeer({
        remoteAddress: "127.0.0.1",
        headers: { "x-forwarded-for": undefined },
      }),
    ).toEqual({ allowed: true, kind: "loopback", address: "127.0.0.1" });
    expect(
      classifyPairingPeer({ remoteAddress: "127.0.0.1", headers: { "x-forwarded-for": "" } }),
    ).toEqual({ allowed: false, reason: "proxied", address: "127.0.0.1" });
  });

  it("converts the hex IPv4-mapped form", () => {
    expect(classifyPairingPeer({ remoteAddress: "::ffff:7f00:1", headers: {} })).toEqual({
      allowed: true,
      kind: "loopback",
      address: "127.0.0.1",
    });
    expect(classifyPairingPeer({ remoteAddress: "::FFFF:C0A8:105", headers: {} })).toEqual({
      allowed: true,
      kind: "lan",
      address: "192.168.1.5",
    });
  });
});
