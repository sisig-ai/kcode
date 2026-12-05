import { createDebugLogger } from "../../lib/debugLog";

/**
 * Debug logging for the mobile terminal pipeline. Prefix: `[kcode-terminal]`.
 *
 * Enabled when `__DEV__` is true, or set `globalThis.__KCODE_TERMINAL_DEBUG__`
 * (or the shared `globalThis.__KCODE_DEBUG__` filter) in a JS debugger / Metro
 * console to trace release/TestFlight builds.
 */
const logger = createDebugLogger("terminal", {
  enabledInDev: true,
  legacyGlobalFlag: "__KCODE_TERMINAL_DEBUG__",
});

export function isTerminalDebugEnabled(): boolean {
  return logger.isEnabled();
}

export function terminalDebugLog(message: string, data?: Record<string, unknown>): void {
  logger.log(message, data);
}
