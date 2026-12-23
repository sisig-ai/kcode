import {
  type ClientSettings,
  DEFAULT_CLIENT_SETTINGS,
  SHARED_VIEW_CLIENT_SETTING_KEYS,
} from "@kcode/contracts/settings";
import {
  CLIENT_SETTINGS_FILE_NAME,
  decodeClientSettingsJson,
} from "@kcode/shared/clientSettingsFile";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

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

type DesktopViewSettings = Readonly<Record<string, unknown>>;
type WatchDesktopViewSettings = Effect.Effect<
  Stream.Stream<DesktopViewSettings>,
  never,
  FileSystem.FileSystem | Path.Path
>;

const watchDesktopViewSettingsSource = (
  config: Pick<ServerConfig.ServerConfig["Service"], "mode" | "stateDir">,
): Stream.Stream<DesktopViewSettings, never, FileSystem.FileSystem | Path.Path> =>
  config.mode !== "desktop"
    ? Stream.empty
    : Stream.unwrap(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const directory = config.stateDir;
          const settingsPath = path.join(directory, CLIENT_SETTINGS_FILE_NAME);
          const resolvedSettingsPath = path.resolve(settingsPath);
          yield* fs
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.ignore({ log: true }));
          const queue = yield* Queue.sliding<DesktopViewSettings>(1);
          const ready = yield* Deferred.make<void>();
          const markReady = () => Deferred.doneUnsafe(ready, Exit.void);
          const readViewSettings = fs.readFileString(settingsPath).pipe(
            Effect.flatMap(decodeClientSettingsJson),
            Effect.map(desktopViewSettingsFromClientSettings),
            Effect.orElseSucceed(() => null),
          );
          yield* fs.watch(directory, { onReady: markReady }).pipe(
            Stream.filter(
              (event) =>
                event.path === CLIENT_SETTINGS_FILE_NAME ||
                event.path === settingsPath ||
                path.resolve(directory, event.path) === resolvedSettingsPath,
            ),
            Stream.debounce(Duration.millis(100)),
            Stream.mapEffect(() => readViewSettings),
            Stream.filter(
              (viewSettings): viewSettings is DesktopViewSettings => viewSettings !== null,
            ),
            Stream.runForEach((viewSettings) => Queue.offer(queue, viewSettings)),
            Effect.ignoreCause({ log: true }),
            Effect.ensuring(Effect.sync(markReady)),
            Effect.forkScoped,
          );
          yield* Deferred.await(ready);
          return Stream.concat(
            Stream.fromEffect(readViewSettings).pipe(
              Stream.filter(
                (viewSettings): viewSettings is DesktopViewSettings => viewSettings !== null,
              ),
            ),
            Stream.fromQueue(queue),
          );
        }),
      );

const watcherScope = Scope.makeUnsafe();
const sharedWatchers = new Map<string, Effect.Effect<WatchDesktopViewSettings>>();

export const watchDesktopViewSettings = Effect.fn("desktopViewSettings.watch")(function* (
  config: Pick<ServerConfig.ServerConfig["Service"], "mode" | "stateDir">,
): Effect.fn.Return<Stream.Stream<DesktopViewSettings>, never, FileSystem.FileSystem | Path.Path> {
  if (config.mode !== "desktop") return Stream.empty;
  let shared = sharedWatchers.get(config.stateDir);
  if (shared === undefined) {
    shared = Effect.cached(
      Stream.share(watchDesktopViewSettingsSource(config), {
        capacity: 1,
        strategy: "sliding",
        replay: 1,
      }).pipe(Effect.provideService(Scope.Scope, watcherScope)),
    );
    sharedWatchers.set(config.stateDir, shared);
  }
  return yield* yield* shared;
});
