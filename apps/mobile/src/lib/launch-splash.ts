import { useSyncExternalStore } from "react";

const state = { hidden: false };
const listeners = new Set<() => void>();

function update(next: Partial<typeof state>) {
  if (Object.entries(next).every(([key, value]) => state[key as keyof typeof state] === value)) {
    return;
  }
  Object.assign(state, next);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function markLaunchSplashHidden() {
  update({ hidden: true });
}

/** Whether the native launch splash is gone, so animations behind it are visible. */
export function useLaunchSplashHidden() {
  return useSyncExternalStore(subscribe, () => state.hidden);
}
