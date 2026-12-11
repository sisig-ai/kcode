import * as NodeNet from "node:net";

export type PairingPeerVerdict =
  | {
      readonly allowed: true;
      readonly kind: "loopback" | "lan" | "link-local" | "unique-local" | "tailnet";
      readonly address: string;
    }
  | {
      readonly allowed: false;
      readonly reason: "unparsable-address" | "public-address" | "proxied-loopback" | "funnel";
      readonly address?: string;
    };

const blockList = (family: "ipv4" | "ipv6", subnets: ReadonlyArray<readonly [string, number]>) => {
  const list = new NodeNet.BlockList();
  for (const [network, prefix] of subnets) list.addSubnet(network, prefix, family);
  return list;
};

const ipv4Loopback = blockList("ipv4", [["127.0.0.0", 8]]);
const ipv4Lan = blockList("ipv4", [
  ["10.0.0.0", 8],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
]);
const ipv4LinkLocal = blockList("ipv4", [["169.254.0.0", 16]]);
const ipv4Tailnet = blockList("ipv4", [["100.64.0.0", 10]]);

const ipv6Loopback = blockList("ipv6", [["::1", 128]]);
const ipv6LinkLocal = blockList("ipv6", [["fe80::", 10]]);
const ipv6Tailnet = blockList("ipv6", [["fd7a:115c:a1e0::", 48]]);
const ipv6UniqueLocal = blockList("ipv6", [["fc00::", 7]]);

// Tailscale Serve, Tailscale Funnel and the KCode Connect relay all arrive on loopback with
// forwarding headers, and Funnel is the public internet, so a proxied loopback request is refused.
const PROXY_HEADERS = new Set([
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-forwarded-server",
  "forwarded",
  "x-real-ip",
  "x-client-ip",
  "true-client-ip",
  "via",
  "cf-connecting-ip",
  "cf-connecting-ipv6",
  "cf-ray",
  "cdn-loop",
  "fly-client-ip",
  "x-original-forwarded-for",
]);

const ipv4MappedToIpv4 = (address: string): string => {
  const mapped = /^::ffff:(.+)$/i.exec(address)?.[1];
  if (mapped === undefined) return address;
  if (NodeNet.isIPv4(mapped)) return mapped;
  const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(mapped);
  if (hex === null) return address;
  const high = Number.parseInt(hex[1]!, 16);
  const low = Number.parseInt(hex[2]!, 16);
  return `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;
};

const normalizeAddress = (remoteAddress: string | undefined): string | undefined => {
  if (remoteAddress === undefined) return undefined;
  const trimmed = remoteAddress.trim().split("%")[0]!.trim();
  return trimmed.length === 0 ? undefined : ipv4MappedToIpv4(trimmed);
};

type AllowedKind = Extract<PairingPeerVerdict, { readonly allowed: true }>["kind"];

const classifyAddress = (address: string): AllowedKind | undefined => {
  if (NodeNet.isIPv4(address)) {
    if (ipv4Loopback.check(address, "ipv4")) return "loopback";
    if (ipv4Lan.check(address, "ipv4")) return "lan";
    if (ipv4LinkLocal.check(address, "ipv4")) return "link-local";
    if (ipv4Tailnet.check(address, "ipv4")) return "tailnet";
    return undefined;
  }
  if (ipv6Loopback.check(address, "ipv6")) return "loopback";
  if (ipv6LinkLocal.check(address, "ipv6")) return "link-local";
  if (ipv6Tailnet.check(address, "ipv6")) return "tailnet";
  if (ipv6UniqueLocal.check(address, "ipv6")) return "unique-local";
  return undefined;
};

export function classifyPairingPeer(input: {
  readonly remoteAddress: string | undefined;
  readonly headers: Readonly<Record<string, string | ReadonlyArray<string> | undefined>>;
}): PairingPeerVerdict {
  const address = normalizeAddress(input.remoteAddress);
  if (address === undefined || NodeNet.isIP(address) === 0) {
    return {
      allowed: false,
      reason: "unparsable-address",
      ...(address === undefined ? {} : { address }),
    };
  }

  const headerNames = new Set(
    Object.entries(input.headers)
      .filter(([, value]) => value !== undefined)
      .map(([name]) => name.toLowerCase()),
  );

  if (headerNames.has("tailscale-funnel-request")) {
    return { allowed: false, reason: "funnel", address };
  }

  const kind = classifyAddress(address);
  if (kind === undefined) {
    return { allowed: false, reason: "public-address", address };
  }

  if (kind === "loopback") {
    const proxied = [...headerNames].some(
      (name) => PROXY_HEADERS.has(name) || name.startsWith("tailscale-"),
    );
    if (proxied) return { allowed: false, reason: "proxied-loopback", address };
  }

  return { allowed: true, kind, address };
}
