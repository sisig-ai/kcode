import type {
  ClientViewStateEntry,
  ClientViewStateKey,
  DefaultAppearancePreference,
  EnvironmentTheme,
} from "@kcode/contracts";
import { getThemeModes } from "@kcode/shared/themeFile";
import { BUILT_IN_THEMES, type ThemeAppearance } from "@kcode/shared/themePalettes";
import * as Effect from "effect/Effect";

import type * as ClientViewState from "./clientViewState.ts";

const THEME_SELECTION_KEYS = [
  "theme",
  "themeAppearanceMode",
  "themeFollowSystem",
  "themeHalves",
] as const satisfies ReadonlyArray<ClientViewStateKey>;

export interface SharedThemeSelectionSettings {
  readonly defaultTheme: string;
  readonly defaultThemeSetAt: string;
  readonly defaultAppearance: DefaultAppearancePreference;
  readonly defaultAppearanceSetAt: string;
}

export interface SharedThemeSelectionWrite {
  readonly key: ClientViewStateKey;
  readonly value: string | null;
}

/** A single-appearance theme sets its own mode unless a mode was set with it or after it. */
function themeSetsOwnMode(input: SharedThemeSelectionSettings): boolean {
  return input.defaultAppearance === "" || input.defaultAppearanceSetAt < input.defaultThemeSetAt;
}

export function singleAppearanceForTheme(
  themeId: string,
  published: ReadonlyArray<EnvironmentTheme>,
): ThemeAppearance | null {
  if (themeId.length === 0) return null;
  const builtIn = BUILT_IN_THEMES.find((theme) => theme.id === themeId);
  if (builtIn !== undefined) {
    const modes = getThemeModes(builtIn);
    return modes.length === 1 ? modes[0]! : null;
  }
  const theme = published.find((candidate) => candidate.id === themeId);
  if (theme === undefined) return null;
  const modes = new Set<ThemeAppearance>([theme.appearance]);
  for (const mode of ["light", "dark"] as const) {
    if (theme.variants?.[mode] !== undefined) modes.add(mode);
  }
  return modes.size === 1 ? theme.appearance : null;
}

export function sharedThemeSelectionWrites(input: {
  readonly settings: SharedThemeSelectionSettings;
  readonly changedTheme: boolean;
  readonly changedAppearance: boolean;
  readonly singleAppearance: ThemeAppearance | null;
}): ReadonlyArray<SharedThemeSelectionWrite> {
  const writes: SharedThemeSelectionWrite[] = [];
  if (input.changedTheme) {
    writes.push({
      key: "theme",
      value: input.settings.defaultTheme.length === 0 ? null : input.settings.defaultTheme,
    });
    writes.push({ key: "themeHalves", value: null });
  }
  let appearanceMode: string | null | undefined;
  if (input.changedTheme && input.singleAppearance !== null && themeSetsOwnMode(input.settings)) {
    appearanceMode = input.singleAppearance;
  } else if (input.changedAppearance) {
    appearanceMode =
      input.settings.defaultAppearance.length === 0 ? null : input.settings.defaultAppearance;
  }
  if (appearanceMode !== undefined) {
    writes.push({ key: "themeAppearanceMode", value: appearanceMode });
  }
  return writes;
}

export function hasSharedThemeSelectionEntries(
  entries: ReadonlyMap<ClientViewStateKey, ClientViewStateEntry>,
): boolean {
  return THEME_SELECTION_KEYS.some((key) => entries.has(key));
}

export const syncSharedThemeSelection = Effect.fn("syncSharedThemeSelection")(function* (
  clientViewState: ClientViewState.ClientViewState["Service"],
  input: Parameters<typeof sharedThemeSelectionWrites>[0],
) {
  const entries = yield* clientViewState.getEntries();
  if (!hasSharedThemeSelectionEntries(entries)) return;
  yield* Effect.forEach(
    sharedThemeSelectionWrites(input),
    (write) => clientViewState.set({ key: write.key, value: write.value }).pipe(Effect.asVoid),
    { discard: true },
  );
});
