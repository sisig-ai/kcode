import { useAtomValue } from "@effect/atom-react";
import { AuthTerminalOperateScope, type EnvironmentId } from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { msg, useGT, useMessages } from "gt-react";

import { stackedThreadToast, toastManager } from "~/components/ui/toast";
import { isElectron } from "~/env";
import { useLocalStorage } from "~/hooks/useLocalStorage";

import { readLocalApi } from "~/localApi";
import { environmentPresentations } from "~/state/presentation";
import {
  canForwardPorts,
  forwardedUrl,
  forwardPort,
  useForwardLocality,
} from "~/state/portForwards";
import { useEnvironmentScope } from "~/state/session";

import {
  isPreviewGatewayUrl,
  isWebLoopbackHost,
  resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "./browserTargetResolver";

export { isPreviewGatewayUrl };

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isWebLoopbackHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

/**
 * Whether a link opens in the in-app preview before the system browser: only an unmodified click
 * on a loopback link from a remote environment in a browser client with a previewable thread.
 */
export function prefersInAppPreviewForLoopbackLink(input: {
  readonly isElectron: boolean;
  readonly isLocalEnvironment: boolean;
  readonly href: string | undefined;
  readonly hasThread: boolean;
  readonly canOperatePreview: boolean;
  readonly previewAvailable: boolean;
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
}): boolean {
  return (
    !input.isElectron &&
    !input.isLocalEnvironment &&
    input.button === 0 &&
    !input.metaKey &&
    !input.ctrlKey &&
    !input.shiftKey &&
    !input.altKey &&
    input.hasThread &&
    input.canOperatePreview &&
    input.previewAvailable &&
    input.href !== undefined &&
    loopbackWebPort(input.href) !== null
  );
}

const PREVIEW_GATEWAY_HINT_KEY = "kcode:preview-gateway-hint-seen";

/** Tells the user once that gateway-opened pages may lack root-relative files. */
export function usePreviewGatewayHint(): (url: string) => void {
  const gt = useGT();
  const [seen, setSeen] = useLocalStorage(PREVIEW_GATEWAY_HINT_KEY, false, Schema.Boolean);
  return (url) => {
    if (seen || !isPreviewGatewayUrl(url)) return;
    setSeen(true);
    toastManager.add(
      stackedThreadToast({
        type: "info",
        title: gt`Opened through the KCode gateway`,
        description: gt`Pages that load root-relative files may not display here. Use the in-app preview for those.`,
      }),
    );
  };
}

/**
 * Opens a URL from an environment's output in the system browser. That browser reaches another
 * machine's loopback only through a desktop forward or the environment's private address, so
 * those URLs open through one or not at all.
 */
export function useOpenInSystemBrowser(
  environmentId: EnvironmentId | null,
): (url: string) => Promise<void> {
  const m = useMessages();
  const showGatewayHint = usePreviewGatewayHint();
  // Select flags, not the presentation: its server config changes on every provider or settings push.
  const connectedForwardable = useAtomValue(environmentPresentations.presentationsAtom, (all) => {
    const environment = environmentId === null ? undefined : all.get(environmentId);
    return environment?.connection.phase === "connected" && canForwardPorts(environment);
  });
  const tunnelsLoopback = useAtomValue(environmentPresentations.presentationsAtom, (all) =>
    tunnelsEnvironmentLoopback(
      environmentId === null ? undefined : all.get(environmentId)?.entry.target,
    ),
  );
  const forwardable =
    useEnvironmentScope(environmentId, AuthTerminalOperateScope) && connectedForwardable;
  const locality = useForwardLocality(forwardable ? environmentId : null);
  return async (url) => {
    const api = readLocalApi();
    if (!api) throw new Error(m(msg("Link opening is unavailable.")));
    const port = loopbackWebPort(url);
    if (environmentId === null || port === null) {
      await api.shell.openExternal(url);
      return;
    }
    const unreachable = () =>
      new Error(
        m(
          msg`localhost:${{ port }} runs on another machine, and port forwarding isn't available for it right now.`,
        ),
      );
    if (!isElectron) {
      // No forward on the web: use the environment's preview gateway or private address, or refuse.
      let reachable: string;
      try {
        reachable = resolveReachableExternalServerUrl(environmentId, url);
      } catch {
        throw unreachable();
      }
      showGatewayHint(reachable);
      await api.shell.openExternal(reachable);
      return;
    }
    if (locality === "local" || !tunnelsLoopback) {
      await api.shell.openExternal(url);
      return;
    }
    if (!forwardable) throw unreachable();
    // Starting a forward runs the probe; only a confirmed local environment opens directly.
    const forward = await forwardPort(environmentId, port, m);
    await api.shell.openExternal(forwardedUrl(forward, url));
  };
}
