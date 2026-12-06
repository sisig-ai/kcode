import { isElectron } from "~/env";

export const MAESTRO_WINDOW_PATH = "/maestro";
export const MAESTRO_WINDOW_NAME = "kcode-maestro";
const MAESTRO_WINDOW_CHANNEL = "kcode:maestro-window";

export interface MaestroWindowMessage {
  readonly type: "opened" | "closed" | "dock";
}

let maestroWindow: Window | null = null;

/** Desktop routes with hash history, so the window path belongs after the `#`. */
export function resolveMaestroWindowUrl(electron: boolean): string {
  return electron ? `/#${MAESTRO_WINDOW_PATH}` : MAESTRO_WINDOW_PATH;
}

/**
 * Opens the Maestro window, or focuses it when it is already open. Callers
 * treat `false` as a blocked popup and can tell the user to allow them.
 */
export function openMaestroWindow(): boolean {
  if (maestroWindow !== null && !maestroWindow.closed) {
    maestroWindow.focus();
    return true;
  }
  // No `noopener`: this is our own same-origin page, and desktop's main
  // process turns this exact window.open into a dedicated BrowserWindow.
  const opened = window.open(
    resolveMaestroWindowUrl(isElectron),
    MAESTRO_WINDOW_NAME,
    "popup,width=480,height=760",
  );
  if (opened === null) return false;
  maestroWindow = opened;
  opened.focus();
  return true;
}

let channel: BroadcastChannel | null = null;

function maestroChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel === "undefined") return null;
  channel ??= new BroadcastChannel(MAESTRO_WINDOW_CHANNEL);
  return channel;
}

export function postMaestroWindowMessage(message: MaestroWindowMessage): void {
  maestroChannel()?.postMessage(message);
}

export function subscribeMaestroWindowMessages(
  listener: (message: MaestroWindowMessage) => void,
): () => void {
  const activeChannel = maestroChannel();
  if (activeChannel === null) return () => {};
  const onMessage = (event: MessageEvent) => {
    const data = event.data as Partial<MaestroWindowMessage> | null;
    if (data?.type === "opened" || data?.type === "closed" || data?.type === "dock") {
      listener({ type: data.type });
    }
  };
  activeChannel.addEventListener("message", onMessage);
  return () => activeChannel.removeEventListener("message", onMessage);
}
