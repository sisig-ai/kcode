import {
  isBenchmarkingAddressHost,
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isPublicFaviconHost,
  normalizeHostname,
} from "@kcode/shared/hostClassification";

export interface AddressPolicy {
  readonly allowLoopback?: boolean;
}

export type WebUrlCheck =
  | { readonly ok: true; readonly url: URL; readonly host: string }
  | {
      readonly ok: false;
      readonly kind: "invalid-url" | "blocked-address";
      readonly detail: string;
    };

export const hostOfUrl = (url: URL): string => normalizeHostname(url.hostname);

export function checkWebUrl(input: string, policy: AddressPolicy = {}): WebUrlCheck {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return { ok: false, kind: "invalid-url", detail: "The URL is not valid." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, kind: "invalid-url", detail: "Only http and https URLs are allowed." };
  }
  if (url.username.length > 0 || url.password.length > 0) {
    return {
      ok: false,
      kind: "invalid-url",
      detail: "URLs with a username or password are not allowed.",
    };
  }
  const host = hostOfUrl(url);
  if (host.length === 0) {
    return { ok: false, kind: "invalid-url", detail: "The URL has no host name." };
  }
  if (policy.allowLoopback === true && isLocalLoopbackHost(host)) {
    return { ok: true, url, host };
  }
  if (isPrivateNetworkHost(host) || !isPublicFaviconHost(host)) {
    return {
      ok: false,
      kind: "blocked-address",
      detail: "The address is local or private, so it cannot be reached.",
    };
  }
  return { ok: true, url, host };
}

export function isAllowedWebAddress(
  address: string,
  options: AddressPolicy & { readonly source: "literal" | "dns" },
): boolean {
  const host = normalizeHostname(address);
  if (options.allowLoopback === true && isLocalLoopbackHost(host)) return true;
  // DNS answers in 198.18.0.0/15 stay allowed for public hosts: VPN and proxy adapters
  // use them for fake-IP routing.
  if (options.source === "dns" && isBenchmarkingAddressHost(host)) return true;
  return !isPrivateNetworkHost(host) && isPublicFaviconHost(host);
}
