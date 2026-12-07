import { MAX_SIDEBAR_GLASS_OPACITY } from "@kcode/contracts/settings";

let requestedVibrancy: boolean | null = null;

/**
 * Paints the left sidebar as glass below full opacity. On macOS desktop the main process puts the
 * native sidebar material behind the page; everywhere else CSS paints a backdrop of its own.
 */
export function applySidebarGlass(root: HTMLElement, opacity: number): void {
  const glass = opacity < MAX_SIDEBAR_GLASS_OPACITY;
  root.style.setProperty("--sidebar-glass-opacity", `${opacity}%`);
  root.toggleAttribute("data-sidebar-glass", glass);

  const bridge = window.desktopBridge;
  if (!bridge || typeof bridge.setSidebarVibrancy !== "function" || requestedVibrancy === glass) {
    return;
  }
  requestedVibrancy = glass;
  void bridge.setSidebarVibrancy(glass).then(
    (active) => {
      if (requestedVibrancy === glass) root.classList.toggle("sidebar-vibrancy", active);
    },
    () => {
      if (requestedVibrancy === glass) requestedVibrancy = null;
    },
  );
}
