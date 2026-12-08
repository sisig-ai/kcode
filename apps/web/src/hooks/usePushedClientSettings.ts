import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom } from "../state/primaryEnvironment";
import { themeServerSettingsAtom } from "../state/server";
import {
  pushedClientSettingsToApply,
  readAppliedPushedClientSettings,
  writeAppliedPushedClientSettings,
} from "./pushedClientSettings";
import { persistClientSettingsPatch } from "./useSettings";

const PUSHED_CLIENT_SETTINGS_ERROR_SCOPE = "[PUSHED_CLIENT_SETTINGS]";

/**
 * Applies the environment's published per-device settings once per set time, so a value set on
 * the server reaches this device while later local choices win.
 */
function adoptPushedClientSettings(): void {
  if (typeof window === "undefined") return;
  const environmentId = appAtomRegistry.get(localEnvironmentIdAtom);
  if (environmentId === null) return;
  const applied = readAppliedPushedClientSettings(environmentId);
  const {
    patch,
    applied: nextApplied,
    invalidKeys,
  } = pushedClientSettingsToApply({
    pushed: appAtomRegistry.get(themeServerSettingsAtom).pushedClientSettings,
    applied,
  });
  for (const key of invalidKeys) {
    console.error(`${PUSHED_CLIENT_SETTINGS_ERROR_SCOPE} ignored invalid value`, { key });
  }
  if (Object.keys(patch).length > 0) void persistClientSettingsPatch(patch);
  // Written before the queued persist so a parallel adoption cannot re-apply an older value.
  if (nextApplied !== applied) writeAppliedPushedClientSettings(environmentId, nextApplied);
}

export function startPushedClientSettingsAdoption(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(localEnvironmentIdAtom, adoptPushedClientSettings),
    appAtomRegistry.subscribe(themeServerSettingsAtom, adoptPushedClientSettings),
  ];
  adoptPushedClientSettings();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
