import type * as Electron from "electron";

// The macOS material only shows through a window with no background of its own.
export const SIDEBAR_VIBRANCY_BACKGROUND_COLOR = "#00000000";

const sidebarVibrancyWindows = new WeakSet<Electron.BrowserWindow>();

export function isSidebarVibrancyWindow(window: Electron.BrowserWindow): boolean {
  return sidebarVibrancyWindows.has(window);
}

export function setWindowSidebarVibrancy(
  window: Electron.BrowserWindow,
  enabled: boolean,
  opaqueBackgroundColor: string,
): void {
  if (enabled) sidebarVibrancyWindows.add(window);
  else sidebarVibrancyWindows.delete(window);
  window.setVibrancy(enabled ? "sidebar" : null);
  window.setBackgroundColor(enabled ? SIDEBAR_VIBRANCY_BACKGROUND_COLOR : opaqueBackgroundColor);
}
