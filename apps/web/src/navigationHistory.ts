import { useSyncExternalStore } from "react";

export type HistoryDirection = "back" | "forward";

function navigationApi(): Navigation | null {
  return typeof window === "undefined" || window.navigation === undefined
    ? null
    : window.navigation;
}

function subscribeToNavigationHistory(onChange: () => void): () => void {
  const navigation = navigationApi();
  if (navigation === null) return () => {};
  navigation.addEventListener("currententrychange", onChange);
  return () => navigation.removeEventListener("currententrychange", onChange);
}

export function canNavigateHistory(direction: HistoryDirection): boolean {
  const navigation = navigationApi();
  if (navigation === null) return true;
  return direction === "back" ? navigation.canGoBack : navigation.canGoForward;
}

export function navigateHistory(direction: HistoryDirection) {
  if (direction === "back") window.history.back();
  else window.history.forward();
}

/** Falls back to history steps where the Navigation API is unavailable. */
export function useCanNavigateHistory(direction: HistoryDirection): boolean {
  return useSyncExternalStore(subscribeToNavigationHistory, () => canNavigateHistory(direction));
}
