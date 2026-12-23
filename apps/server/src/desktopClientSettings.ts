import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  SHARED_VIEW_CLIENT_SETTING_KEYS,
} from "@kcode/contracts/settings";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@kcode/shared/clientSettingsFile";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import type * as ServerConfig from "./config.ts";

export const readDesktopClientSettings = Effect.fn("desktopClientSettings.read")(function* (
  config: Pick<ServerConfig.ServerConfig["Service"], "mode" | "stateDir">,
) {
  if (config.mode !== "desktop") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fs.readFileString(path.join(config.stateDir, CLIENT_SETTINGS_FILE_NAME)).pipe(
    Effect.flatMap(decodeClientSettingsJson),
    Effect.orElseSucceed(() => undefined),
  );
});

export function desktopViewSettingsFromClientSettings(
  settings: ClientSettings,
): Record<string, unknown> {
  const viewSettings: Record<string, unknown> = {};
  for (const key of SHARED_VIEW_CLIENT_SETTING_KEYS) {
    if (JSON.stringify(settings[key]) !== JSON.stringify(DEFAULT_CLIENT_SETTINGS[key])) {
      viewSettings[key] = settings[key];
    }
  }
  return viewSettings;
}
