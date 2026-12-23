import { EnvironmentThemeFile } from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ClientViewState from "./clientViewState.ts";
import * as ServerConfig from "./config.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import { ServerSettingsService } from "./serverSettings.ts";
import * as SharedThemeSelection from "./sharedThemeSelection.ts";

const encodeThemeFile = Schema.encodeSync(Schema.fromJsonString(EnvironmentThemeFile));

const NIGHTFALL_THEME: EnvironmentThemeFile = {
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
};

const SHARED_THEME: EnvironmentThemeFile = {
  version: 1,
  name: "Shared Light",
  appearance: "light",
  colors: { canvas: "#eff1f5", accent: "#1e66f5" },
};

const withEnvironmentThemes = <A, E>(
  seeds: Readonly<Record<string, string>>,
  body: Effect.Effect<
    A,
    E,
    | EnvironmentTheme.EnvironmentThemeService
    | ClientViewState.ClientViewState
    | ServerConfig.ServerConfig
    | ServerSettingsService
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
  options: {
    /** Receives each theme and appearance the service makes the environment default. */
    selected?: Array<{ readonly theme?: string; readonly appearance?: string }>;
    sharedThemeSelection?: boolean;
    onEntriesRead?: () => void;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-environment-theme-" });
    const themesDir = path.join(baseDir, "userdata", "themes");
    yield* fs.makeDirectory(themesDir, { recursive: true });
    for (const [filename, contents] of Object.entries(seeds)) {
      yield* fs.writeFileString(path.join(themesDir, filename), contents);
    }

    const layerSettings =
      options.selected === undefined
        ? ServerSettingsService.layerTest()
        : Layer.effect(
            ServerSettingsService,
            Effect.map(ServerSettingsService, (settings) =>
              ServerSettingsService.of({
                ...settings,
                updateSettings: (patch) =>
                  settings.updateSettings(patch).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        options.selected?.push({
                          ...(patch.defaultTheme === undefined
                            ? {}
                            : { theme: patch.defaultTheme }),
                          ...(patch.defaultAppearance === undefined
                            ? {}
                            : { appearance: patch.defaultAppearance }),
                        });
                      }),
                    ),
                  ),
              }),
            ),
          ).pipe(Layer.provide(ServerSettingsService.layerTest()));

    const layerEnvironmentTheme = EnvironmentTheme.layer.pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
      Layer.provideMerge(layerSettings),
      Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
    );
    const layerClientViewState = ClientViewState.layer.pipe(
      Layer.provideMerge(layerEnvironmentTheme),
      Layer.provide(Layer.succeed(FileSystem.FileSystem, fs)),
    );
    const layer =
      options.sharedThemeSelection === true
        ? Layer.unwrap(
            Effect.gen(function* () {
              const base = yield* ClientViewState.ClientViewState;
              const onEntriesRead = options.onEntriesRead;
              const clientViewState =
                onEntriesRead === undefined
                  ? base
                  : ClientViewState.ClientViewState.of({
                      set: base.set,
                      subscribe: base.subscribe,
                      getEntries: () =>
                        base
                          .getEntries()
                          .pipe(Effect.tap(() => Effect.sync(() => onEntriesRead()))),
                    });
              return SharedThemeSelection.layer.pipe(
                Layer.provide(Layer.succeed(ClientViewState.ClientViewState, clientViewState)),
              );
            }),
          ).pipe(Layer.provideMerge(layerClientViewState))
        : layerClientViewState;

    return yield* body.pipe(Effect.provide(layer));
  }).pipe(Effect.provide(NodeServices.layer));

const currentThemes = Effect.gen(function* () {
  const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
  return yield* environmentTheme.current;
});

describe("environment theme", () => {
  it.effect("follows the directory rather than the set read at start", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );
        assert.equal((yield* currentThemes).length, 2);

        yield* fs.remove(path.join(environmentThemesDir, "nightfall.json"));
        assert.deepEqual(
          (yield* currentThemes).map((theme) => theme.id),
          ["shared-light"],
        );
      }),
    ),
  );

  it.effect("never replays a set older than the snapshot it started from", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );
        const seen = yield* Queue.unbounded<ReadonlyArray<{ readonly id: string }>>();
        yield* Stream.runForEach(environmentTheme.streamChanges, (themes) =>
          Queue.offer(seen, themes),
        ).pipe(Effect.forkScoped);
        assert.deepEqual(
          (yield* Queue.take(seen)).map((theme) => theme.id),
          ["nightfall", "shared-light"],
        );
        yield* fs.remove(path.join(environmentThemesDir, "nightfall.json"));
        yield* currentThemes;
        assert.deepEqual(
          (yield* Queue.take(seen)).map((theme) => theme.id),
          ["shared-light"],
        );
      }),
    ),
  );

  it.effect("skips invalid files while keeping valid ones", () =>
    withEnvironmentThemes(
      {
        "nightfall.json": encodeThemeFile(NIGHTFALL_THEME),
        "notepad.json": `\uFEFF${encodeThemeFile(SHARED_THEME)}`,
        "unresolved.json":
          '{ "name": "X", "appearance": "dark", "canvas": "{{ background }}", "accent": "#7aa2f7" }',
        "malformed.json": "{ not json",
        "no-colors.json": '{ "name": "Empty", "appearance": "dark" }',
        "Bad Name.json": encodeThemeFile(SHARED_THEME),
        "ocean.json": encodeThemeFile(SHARED_THEME),
        "dark.json": encodeThemeFile(SHARED_THEME),
        "notes.txt": "not a theme",
      },
      Effect.gen(function* () {
        assert.deepEqual(
          (yield* currentThemes).map((theme) => theme.id),
          ["nightfall", "notepad"],
        );
      }),
    ),
  );

  it.effect("publishes and selects a theme, and refuses unsafe CSS and unknown ids", () => {
    const selected: Array<{ readonly theme?: string; readonly appearance?: string }> = [];
    return withEnvironmentThemes(
      {},
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        // A comment may name an address. Only a rule that loads one is refused.
        const css =
          "/* from url(https://example.com/guide) */ [data-chat-header] { border-bottom: 1px solid red; }";
        yield* themes.apply({ themeId: "agent-look", theme: { ...NIGHTFALL_THEME, css } });
        assert.deepEqual(yield* themes.current, [{ id: "agent-look", ...NIGHTFALL_THEME, css }]);

        const leaky = yield* themes
          .apply({
            themeId: "leaky",
            theme: {
              ...NIGHTFALL_THEME,
              css: 'input[value^="a"] { background: url(https://example.com/a); }',
            },
          })
          .pipe(Effect.flip);
        assert.match(leaky.message, /loads files/);
        const reserved = yield* themes
          .apply({ themeId: "dark", theme: NIGHTFALL_THEME })
          .pipe(Effect.flip);
        assert.match(reserved.message, /not a valid theme id/);
        const unknown = yield* themes.apply({ themeId: "missing" }).pipe(Effect.flip);
        assert.match(unknown.message, /not a built-in or published theme/);
        yield* themes.apply({ themeId: "grove" });
        yield* themes.apply({ themeId: "grove", appearance: "dark" });
        yield* themes.apply({ appearance: "light" });

        assert.deepEqual(
          (yield* themes.current).map((theme) => theme.id),
          ["agent-look"],
        );
        // Only a theme that was published or already exists becomes the environment theme.
        assert.deepEqual(selected, [
          { theme: "agent-look" },
          { theme: "grove" },
          { theme: "grove", appearance: "dark" },
          { appearance: "light" },
        ]);
      }),
      { selected },
    );
  });

  it.effect("syncs new defaults into existing shared theme entries", () =>
    withEnvironmentThemes(
      { "shared-light.json": encodeThemeFile(SHARED_THEME) },
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        const clientViewState = yield* ClientViewState.ClientViewState;
        const settings = yield* ServerSettingsService;
        yield* clientViewState.set({ key: "theme", value: "grove" });
        yield* clientViewState.set({ key: "themeHalves", value: '{"light":"grove"}' });
        yield* clientViewState.set({ key: "themeAppearanceMode", value: "system" });
        const changes = yield* clientViewState.subscribe();
        yield* themes.apply({ themeId: "shared-light" });
        yield* TestClock.adjust("1 second");
        yield* themes.apply({ appearance: "system" });
        yield* TestClock.adjust("1 second");
        yield* themes.apply({ themeId: "kcode" });
        yield* TestClock.adjust("1 second");
        yield* themes.apply({ themeId: "ocean" });
        yield* settings.updateSettings({ defaultTheme: "", defaultThemeSetAt: "" });
        yield* TestClock.adjust("1 second");
        yield* themes.apply({ appearance: "dark" });
        const changed = yield* Stream.runCollect(
          changes.pipe(
            Stream.flatMap((event) =>
              event.type === "changed" ? Stream.make(event.entry) : Stream.empty,
            ),
            Stream.take(7),
          ),
        );
        assert.deepEqual(
          changed.map((entry) => [entry.key, entry.value]),
          [
            ["theme", "shared-light"],
            ["themeHalves", null],
            ["themeAppearanceMode", "light"],
            ["themeAppearanceMode", "system"],
            ["theme", null],
            ["theme", "ocean"],
            ["themeAppearanceMode", "dark"],
          ],
        );
        const entries = yield* clientViewState.getEntries();
        assert.equal(entries.get("theme")?.value, "ocean");
        assert.equal(entries.get("themeHalves")?.value, null);
        assert.equal(entries.get("themeAppearanceMode")?.value, "dark");
        assert.deepEqual(
          SharedThemeSelection.sharedThemeSelectionWrites({
            settings: {
              defaultTheme: "",
              defaultThemeSetAt: "",
              defaultAppearance: "",
              defaultAppearanceSetAt: "",
            },
            changedTheme: true,
            changedAppearance: true,
            singleAppearance: null,
          }),
          [],
        );
      }),
      { sharedThemeSelection: true },
    ),
  );

  it.effect("leaves missing shared theme entries for the first desktop seed", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<void>();
      yield* withEnvironmentThemes(
        {},
        Effect.gen(function* () {
          const themes = yield* EnvironmentTheme.EnvironmentThemeService;
          const clientViewState = yield* ClientViewState.ClientViewState;
          const changes = yield* clientViewState.subscribe();
          const snapshot = yield* Stream.runCollect(Stream.take(changes, 1));
          assert.deepEqual(snapshot, [{ type: "snapshot", entries: [] }]);
          yield* themes.apply({ themeId: "grove" });
          yield* Queue.take(reads);
          yield* TestClock.adjust("1 second");
          yield* themes.apply({ themeId: "ocean" });
          yield* Queue.take(reads);
          const entries = yield* clientViewState.getEntries();
          assert.equal(entries.size, 0);
        }),
        { sharedThemeSelection: true, onEntriesRead: () => Queue.offerUnsafe(reads, undefined) },
      );
    }),
  );

  it.effect("switches back to the stock theme after selecting another", () => {
    const selected: Array<{ readonly theme?: string; readonly appearance?: string }> = [];
    return withEnvironmentThemes(
      {},
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        yield* themes.apply({ themeId: "agent-look", theme: NIGHTFALL_THEME });
        yield* themes.apply({ themeId: "kcode" });
        assert.deepEqual(selected, [{ theme: "agent-look" }, { theme: "" }]);
      }),
      { selected },
    );
  });
});
