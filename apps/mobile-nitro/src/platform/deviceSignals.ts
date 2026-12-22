import type { NetworkPath } from "app-kcodeplatform";

import { kcodePlatform } from "./native.ts";
import { markPerf } from "./startupTrace.ts";

// KCodePlatform takes one native listener per signal; these fan each out to every subscriber.

type Listener<A> = (value: A) => void;

const appStateListeners = new Set<Listener<string>>();
const networkPathListeners = new Set<Listener<NetworkPath>>();

export function currentAppState(): string {
  return kcodePlatform().getAppState();
}

export function lastBackgroundDurationMs(): number | undefined {
  return kcodePlatform().getLastBackgroundDurationMs();
}

export function currentNetworkPath(): NetworkPath {
  return kcodePlatform().getNetworkPath();
}

/** Calls `listener` with each new app state (`active`, `inactive`, `background`). */
export function onAppStateChange(listener: Listener<string>): () => void {
  if (appStateListeners.size === 0) {
    kcodePlatform().setAppStateListener((state) => {
      // Once per change, however many subscribers there are.
      if (state !== "inactive") markPerf(`app:${state}`);
      // Refreshing an atom can synchronously replace its listener during dispatch.
      const snapshot = [...appStateListeners];
      for (const each of snapshot) {
        if (appStateListeners.has(each)) each(state);
      }
    });
  }
  appStateListeners.add(listener);
  return () => {
    appStateListeners.delete(listener);
    if (appStateListeners.size === 0) kcodePlatform().setAppStateListener(undefined);
  };
}

/** Calls `listener` with each network path change, including moves between interfaces. */
export function onNetworkPathChange(listener: Listener<NetworkPath>): () => void {
  if (networkPathListeners.size === 0) {
    kcodePlatform().setNetworkPathListener((path) => {
      for (const each of networkPathListeners) each(path);
    });
  }
  networkPathListeners.add(listener);
  return () => {
    networkPathListeners.delete(listener);
    if (networkPathListeners.size === 0) kcodePlatform().setNetworkPathListener(undefined);
  };
}
