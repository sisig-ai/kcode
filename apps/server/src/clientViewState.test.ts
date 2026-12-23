import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ClientViewState from "./clientViewState.ts";
import * as ServerConfig from "./config.ts";

const makeBaseDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(
    yield* fs.makeTempDirectoryScoped({ prefix: "kcode-client-view-state-" }),
  );
});

const stateLayer = (baseDir: string) =>
  ClientViewState.layer.pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), baseDir)));

const withService = <A, E>(
  baseDir: string,
  use: (service: ClientViewState.ClientViewState["Service"]) => Effect.Effect<A, E, Scope.Scope>,
) =>
  Effect.gen(function* () {
    const service = yield* ClientViewState.ClientViewState;
    return yield* use(service);
  }).pipe(Effect.provide(stateLayer(baseDir)), Effect.scoped);

it.layer(NodeServices.layer)("ClientViewState", (it) => {
  it.effect("subscribes with a snapshot then publishes changes", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const first = yield* service.set({ key: "theme", value: "dark" });
          const stream = yield* service.subscribe();
          const second = yield* service.set({ key: "theme", value: "light" });
          const events = yield* Stream.runCollect(Stream.take(stream, 2));
          assert.deepStrictEqual(events, [
            { type: "snapshot", entries: [first.entry] },
            { type: "changed", entry: second.entry },
          ]);
        }),
      );
    }),
  );

  it.effect("keeps the stored entry without writing or publishing an equal value", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const first = yield* service.set({ key: "theme", value: "dark" });
          const stream = yield* service.subscribe();
          const same = yield* service.set({ key: "theme", value: "dark" });
          const other = yield* service.set({ key: "projectOrder", value: '["a"]' });
          const events = yield* Stream.runCollect(Stream.take(stream, 2));
          assert.deepStrictEqual(same, first);
          assert.strictEqual(other.entry.rev, first.entry.rev + 1);
          assert.deepStrictEqual(events, [
            { type: "snapshot", entries: [first.entry] },
            { type: "changed", entry: other.entry },
          ]);
        }),
      );
    }),
  );

  it.effect("onlyIfMissing keeps an existing entry and writes a missing one", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const first = yield* service.set({ key: "theme", value: "dark" });
          const stream = yield* service.subscribe();
          const kept = yield* service.set({
            key: "theme",
            value: "light",
            onlyIfMissing: true,
          });
          const written = yield* service.set({
            key: "themeFollowSystem",
            value: "true",
            onlyIfMissing: true,
          });
          const events = yield* Stream.runCollect(Stream.take(stream, 2));
          assert.deepStrictEqual(kept, first);
          assert.strictEqual(written.entry.rev, first.entry.rev + 1);
          assert.deepStrictEqual(events, [
            { type: "snapshot", entries: [first.entry] },
            { type: "changed", entry: written.entry },
          ]);
        }),
      );
    }),
  );

  it.effect("keeps values and revisions across a restart", () =>
    Effect.gen(function* () {
      const baseDir = yield* makeBaseDir;
      const first = yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const theme = yield* service.set({ key: "theme", value: "dark" });
          const order = yield* service.set({ key: "projectOrder", value: '["a"]' });
          return [theme.entry, order.entry];
        }),
      );
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const stream = yield* service.subscribe();
          const snapshot = yield* Stream.runCollect(Stream.take(stream, 1));
          assert.deepStrictEqual(snapshot, [{ type: "snapshot", entries: first }]);
          const next = yield* service.set({ key: "sidebarProjectScopeKeys", value: '["p"]' });
          assert.strictEqual(next.entry.rev, 3);
        }),
      );
    }),
  );

  it.effect("treats a corrupt file as empty and ignores unknown keys", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* makeBaseDir;
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      );
      const statePath = path.join(config.stateDir, "client-view-state.json");

      yield* fs.writeFileString(statePath, "{ not json");
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const stream = yield* service.subscribe();
          const snapshot = yield* Stream.runCollect(Stream.take(stream, 1));
          assert.deepStrictEqual(snapshot, [{ type: "snapshot", entries: [] }]);
          const written = yield* service.set({ key: "theme", value: "dark" });
          assert.strictEqual(written.entry.rev, 1);
        }),
      );

      yield* fs.writeFileString(
        statePath,
        JSON.stringify({
          theme: { value: "light", rev: 7 },
          unknownKey: { value: "ignored", rev: 99 },
        }),
      );
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const stream = yield* service.subscribe();
          const snapshot = yield* Stream.runCollect(Stream.take(stream, 1));
          assert.deepStrictEqual(snapshot, [
            {
              type: "snapshot",
              entries: [{ key: "theme", value: "light", rev: 7 }],
            },
          ]);
          const next = yield* service.set({ key: "projectOrder", value: '["b"]' });
          assert.strictEqual(next.entry.rev, 8);
        }),
      );
    }),
  );

  it.effect("skips only the undecodable entry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* makeBaseDir;
      const config = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), baseDir)),
      );
      const statePath = path.join(config.stateDir, "client-view-state.json");
      yield* fs.writeFileString(
        statePath,
        JSON.stringify({
          theme: { value: "dark", rev: 4 },
          projectOrder: { value: "broken", rev: "not-a-number" },
        }),
      );
      yield* withService(baseDir, (service) =>
        Effect.gen(function* () {
          const stream = yield* service.subscribe();
          const snapshot = yield* Stream.runCollect(Stream.take(stream, 1));
          assert.deepStrictEqual(snapshot, [
            {
              type: "snapshot",
              entries: [{ key: "theme", value: "dark", rev: 4 }],
            },
          ]);
        }),
      );
    }),
  );
});
