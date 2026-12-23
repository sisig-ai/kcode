import type {
  ClientViewStateEntry,
  ClientViewStateKey,
  DefaultAppearancePreference,
  EnvironmentTheme,
} from "@kcode/contracts";
import { getThemeModes } from "@kcode/shared/themeFile";
import { BUILT_IN_THEMES, type ThemeAppearance } from "@kcode/shared/themePalettes";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ClientViewState from "./clientViewState.ts";
import * as EnvironmentThemeService from "./environmentTheme.ts";
import * as ServerSettings from "./serverSettings.ts";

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
  if (
    input.changedTheme &&
    (input.settings.defaultTheme.length > 0 || input.settings.defaultThemeSetAt.length > 0)
  ) {
    writes.push({
      key: "theme",
      value: input.settings.defaultTheme.length === 0 ? null : input.settings.defaultTheme,
    });
    writes.push({ key: "themeHalves", value: null });
  }
  let appearanceMode: string | null | undefined;
  if (input.changedTheme && input.singleAppearance !== null && themeSetsOwnMode(input.settings)) {
    appearanceMode = input.singleAppearance;
  } else if (
    input.changedAppearance &&
    (input.settings.defaultAppearance.length > 0 ||
      input.settings.defaultAppearanceSetAt.length > 0)
  ) {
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

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const settings = yield* ServerSettings.ServerSettingsService;
    const clientViewState = yield* ClientViewState.ClientViewState;
    const environmentTheme = yield* EnvironmentThemeService.EnvironmentThemeService;
    const changes = yield* settings.subscribeChanges;
    let previous = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => undefined));
    yield* changes.pipe(
      Stream.runForEach((current) => {
        const before = previous;
        previous = current;
        if (before === undefined) return Effect.void;
        const changedTheme = current.defaultThemeSetAt !== before.defaultThemeSetAt;
        const changedAppearance = current.defaultAppearanceSetAt !== before.defaultAppearanceSetAt;
        if (!changedTheme && !changedAppearance) return Effect.void;
        return Effect.gen(function* () {
          yield* syncSharedThemeSelection(clientViewState, {
            settings: current,
            changedTheme,
            changedAppearance,
            singleAppearance: singleAppearanceForTheme(
              current.defaultTheme,
              yield* environmentTheme.current,
            ),
          });
        }).pipe(Effect.ignoreCause({ log: true }));
      }),
      Effect.forkScoped,
    );
  }),
);
