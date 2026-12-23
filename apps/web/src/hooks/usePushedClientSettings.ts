import type { ClientSettingsPatch } from "@kcode/contracts/settings";

import { isElectron } from "../env";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "../state/primaryEnvironment";
import { primaryServerConfigAtom, themeServerSettingsAtom } from "../state/server";
import {
  type DesktopViewSettingsApplied,
  desktopViewSettingsToApply,
  pushedClientSettingsToApply,
  readAppliedDesktopViewSettings,
  readAppliedPushedClientSettings,
  writeAppliedDesktopViewSettings,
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
  const pushedApplied = readAppliedPushedClientSettings(environmentId);
  const pushed = pushedClientSettingsToApply({
    pushed: appAtomRegistry.get(themeServerSettingsAtom).pushedClientSettings,
    applied: pushedApplied,
  });

  let desktopPatch: ClientSettingsPatch = {};
  let desktopInvalidKeys: ReadonlyArray<string> = [];
  let nextDesktopApplied: DesktopViewSettingsApplied | null = null;
  const primaryEnvironmentId = appAtomRegistry.get(primaryEnvironmentIdAtom);
  const desktopViewSettings =
    !isElectron && primaryEnvironmentId === environmentId
      ? appAtomRegistry.get(primaryServerConfigAtom)?.desktopViewSettings
      : undefined;
  if (desktopViewSettings !== undefined) {
    const desktopApplied = readAppliedDesktopViewSettings(environmentId);
    const desktop = desktopViewSettingsToApply({
      desktop: desktopViewSettings,
      applied: desktopApplied,
    });
    desktopPatch = desktop.patch;
    desktopInvalidKeys = desktop.invalidKeys;
    if (desktop.applied !== desktopApplied) nextDesktopApplied = desktop.applied;
  }

  for (const key of [...pushed.invalidKeys, ...desktopInvalidKeys]) {
    console.error(`${PUSHED_CLIENT_SETTINGS_ERROR_SCOPE} ignored invalid value`, { key });
  }
  const patch: ClientSettingsPatch = { ...desktopPatch, ...pushed.patch };
  if (Object.keys(patch).length > 0) void persistClientSettingsPatch(patch);
  // Written before the queued persist so a parallel adoption cannot re-apply an older value.
  if (nextDesktopApplied !== null) {
    writeAppliedDesktopViewSettings(environmentId, nextDesktopApplied);
  }
  if (pushed.applied !== pushedApplied) {
    writeAppliedPushedClientSettings(environmentId, pushed.applied);
  }
}

export function startPushedClientSettingsAdoption(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(localEnvironmentIdAtom, adoptPushedClientSettings),
    appAtomRegistry.subscribe(primaryEnvironmentIdAtom, adoptPushedClientSettings),
    appAtomRegistry.subscribe(themeServerSettingsAtom, adoptPushedClientSettings),
    appAtomRegistry.subscribe(primaryServerConfigAtom, adoptPushedClientSettings),
  ];
  adoptPushedClientSettings();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}
