import {
  allowsPreviewTunnel,
  AuthTerminalOperateScope,
  type BrowserNavigationTarget,
  type EnvironmentId,
  type PreviewUrlResolution,
} from "@kcode/contracts";
import { isLoopbackHost, normalizePreviewUrl } from "@kcode/shared/preview";
import {
  isLocalLoopbackHost,
  isPrivateNetworkHost,
  isWildcardHost,
  normalizeHostname,
} from "@kcode/shared/hostClassification";

import { isPeerLinkProxyUrl, type ConnectionTarget } from "@kcode/client-runtime/connection";
import { resolveEnvironmentUrl } from "@kcode/client-runtime/environment";
import { translatableError } from "@kcode/client-runtime/errors";
import { msg } from "gt-react";

import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isElectron } from "~/env";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { primaryEnvironmentIdAtom } from "~/state/primaryEnvironment";
import { environmentServerConfigsAtom } from "~/state/server";
import { readEnvironmentScope, readPreparedConnection } from "~/state/session";

export { normalizeHostname, isLocalLoopbackHost } from "@kcode/shared/hostClassification";

const PREVIEW_GATEWAY_ROUTE_PREFIX = "/api/preview/forward";

/** Whether a URL targets the loopback preview gateway, which forwards only HTTP paths. */
export const isPreviewGatewayUrl = (url: string): boolean => {
  try {
    return new URL(url).pathname.includes(`${PREVIEW_GATEWAY_ROUTE_PREFIX}/`);
  } catch {
    return false;
  }
};

const readEnvironmentUrl = (environmentId: EnvironmentId): URL => {
  const connection = readPreparedConnection(environmentId);
  if (!connection) throw new Error(`Environment ${environmentId} is not connected.`);
  return new URL(connection.httpBaseUrl);
};

/** Loopback hosts a browser resolves to its own machine: `localhost`, `*.localhost`, loopback IPs and wildcard binds. */
export const isWebLoopbackHost = (host: string): boolean => {
  const normalized = normalizeHostname(host);
  return (
    isLocalLoopbackHost(normalized) ||
    isWildcardHost(normalized) ||
    normalized.endsWith(".localhost")
  );
};

// The gateway is served by the page's own server, authenticates with the terminal operate scope,
// and reuses the preview tunnel, which the setting and managed policy gate.
const supportsPreviewGateway = (environmentId: EnvironmentId): boolean => {
  const config = appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId);
  return (
    config !== undefined &&
    config.environment.capabilities.previewGateway === true &&
    allowsPreviewTunnel(config) &&
    readEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    environmentId === appAtomRegistry.get(primaryEnvironmentIdAtom)
  );
};

// A browser reaches a same-origin server's gateway with its own session cookie. A peer-link proxy
// strips that cookie and forwards no credential for the linked environment, and a cross-origin
// hosted connection has no cookie to send.
const previewGatewayUrl = (environmentId: EnvironmentId, parsed: URL): string | null => {
  if (isElectron || parsed.protocol !== "http:" || !isWebLoopbackHost(parsed.hostname)) return null;
  const connection = readPreparedConnection(environmentId);
  if (!connection) return null;
  let environmentUrl: URL;
  try {
    environmentUrl = new URL(connection.httpBaseUrl);
  } catch {
    return null;
  }
  if (isPeerLinkProxyUrl(connection.httpBaseUrl)) return null;
  if (isLocalWebEnvironment(connection.httpBaseUrl)) return null;
  if (typeof window === "undefined" || environmentUrl.origin !== window.location.origin)
    return null;
  if (!supportsPreviewGateway(environmentId)) return null;
  const port = Number(parsed.port || 80);
  const gatewayPath = `${PREVIEW_GATEWAY_ROUTE_PREFIX}/${port}${
    parsed.pathname.startsWith("/") ? parsed.pathname : `/${parsed.pathname}`
  }${parsed.search}${parsed.hash}`;
  return resolveEnvironmentUrl(environmentUrl.toString(), gatewayPath);
};

// A peer-link proxy is a route through another server even when it is hosted on localhost.
const isLocalWebEnvironment = (httpBaseUrl: string): boolean => {
  if (isPeerLinkProxyUrl(httpBaseUrl)) return false;
  try {
    return isWebLoopbackHost(new URL(httpBaseUrl).hostname);
  } catch {
    return false;
  }
};

export const isLocalWebEnvironmentId = (environmentId: EnvironmentId): boolean => {
  const connection = readPreparedConnection(environmentId);
  return connection !== null && isLocalWebEnvironment(connection.httpBaseUrl);
};

const resolveEnvironmentPortTarget = (
  environmentId: EnvironmentId,
  target: Extract<BrowserNavigationTarget, { readonly kind: "environment-port" }>,
  environmentUrl: URL,
  requestedUrl?: string,
  sourceUrl?: URL,
): PreviewUrlResolution => {
  if (isPeerLinkProxyUrl(environmentUrl.href) || !isPrivateNetworkHost(environmentUrl.hostname)) {
    throw translatableError(
      msg(
        "This environment's port cannot be reached from here. Open it in the in-app preview instead.",
      ),
    );
  }
  const protocol = target.protocol ?? "http";
  const path = target.path?.startsWith("/") ? target.path : `/${target.path ?? ""}`;
  const normalizedEnvironmentHost = environmentUrl.hostname.replace(/^\[|\]$/g, "");
  // Keep explicit loopback hosts on web; fall back to localhost so Chromium reaches IPv4 or IPv6.
  const resolvedHost = isLocalLoopbackHost(normalizedEnvironmentHost)
    ? !isElectron && sourceUrl && isLocalLoopbackHost(sourceUrl.hostname)
      ? sourceUrl.hostname
      : "localhost"
    : normalizedEnvironmentHost.includes(":")
      ? `[${normalizedEnvironmentHost}]`
      : normalizedEnvironmentHost;
  const resolved = sourceUrl
    ? new URL(sourceUrl)
    : new URL(path, `${protocol}://${resolvedHost}:${target.port}`);
  if (sourceUrl) {
    resolved.hostname = resolvedHost;
    resolved.port = String(target.port);
  }
  return {
    requestedUrl: requestedUrl ?? `${protocol}://localhost:${target.port}${path}`,
    resolvedUrl: resolved.toString(),
    resolutionKind: isLocalLoopbackHost(normalizedEnvironmentHost)
      ? "direct"
      : "direct-private-network",
    environmentId,
  };
};

// Loopback servers on the desktop's own primary and WSL backends answer on this machine's localhost.
const reachesEnvironmentLoopback = (target: ConnectionTarget): boolean =>
  isElectron &&
  (target._tag === "PrimaryConnectionTarget" || isDesktopLocalConnectionTarget(target));

/** Desktop carries every other environment's loopback traffic through the preview tunnel. */
export const tunnelsEnvironmentLoopback = (target: ConnectionTarget | undefined): boolean =>
  isElectron && !(target !== undefined && reachesEnvironmentLoopback(target));

const resolveLoopbackUrlOrThrow = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
  webGateway: boolean,
): string => {
  const normalizedUrl = normalizePreviewUrl(rawUrl);
  const parsed = new URL(normalizedUrl);
  const host = parsed.hostname;
  if (tunnelled) return normalizedUrl;
  if (webGateway && !isElectron) {
    if (!isWebLoopbackHost(host)) return normalizedUrl;
    // A server on this machine answers the browser's own loopback directly.
    const connection = readPreparedConnection(environmentId);
    if (connection && isLocalWebEnvironment(connection.httpBaseUrl)) return normalizedUrl;
    const gatewayUrl = previewGatewayUrl(environmentId, parsed);
    if (gatewayUrl !== null) return gatewayUrl;
  } else if (!isLoopbackHost(host) && !isWildcardHost(host)) {
    return normalizedUrl;
  }
  const target = readPreparedConnection(environmentId)?.target;
  if (target && reachesEnvironmentLoopback(target)) return normalizedUrl;
  return resolveEnvironmentPortTarget(
    environmentId,
    {
      kind: "environment-port",
      port: Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80)),
      protocol: parsed.protocol === "https:" ? "https" : "http",
      path: `${parsed.pathname}${parsed.search}${parsed.hash}`,
    },
    readEnvironmentUrl(environmentId),
    rawUrl,
    parsed,
  ).resolvedUrl;
};

const resolveLoopbackUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
  tunnelled: boolean,
  webGateway: boolean,
): string => {
  try {
    return resolveLoopbackUrlOrThrow(environmentId, rawUrl, tunnelled, webGateway);
  } catch {
    return rawUrl;
  }
};

/** The URL an in-app tab loads. A desktop webview keeps localhost; its partition reaches the environment. */
export const resolveDiscoveredServerUrl = (environmentId: EnvironmentId, rawUrl: string): string =>
  resolveLoopbackUrl(environmentId, rawUrl, isElectron, false);

/**
 * The URL for the system browser. On the web, loopback URLs go through the environment's preview
 * gateway when eligible; throws when this machine has no route to the environment's loopback.
 */
export const resolveReachableExternalServerUrl = (
  environmentId: EnvironmentId,
  rawUrl: string,
): string => resolveLoopbackUrlOrThrow(environmentId, rawUrl, false, true);
