import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as MaestroMemory from "./MaestroMemory.ts";

const layer = MaestroMemory.layer.pipe(
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "kcode-maestro-memory-test-",
    }).pipe(Layer.provideMerge(NodeServices.layer)),
  ),
);

const memoryFile = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return path.join(config.stateDir, MaestroMemory.MAESTRO_MEMORY_FILENAME);
});

const decodeEntries = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Array(MaestroMemory.MaestroMemoryEntry)),
);

it.effect("upsert replaces an entry with the same key", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    yield* memory.write({ key: "  Pref-Default-Model ", text: " Use Sonnet ", kind: "preference" });
    const saved = yield* memory.write({
      key: "pref-default-model",
      text: "Use Opus for Maestro.",
    });

    const entries = yield* memory.read();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      key: "pref-default-model",
      text: "Use Opus for Maestro.",
      kind: "fact",
    });
    expect(typeof entries[0]?.updatedAt).toBe("string");
    expect(entries[0]?.updatedAt).not.toBe("");
    expect(saved.total).toBe(1);
  }).pipe(Effect.provide(layer)),
);

it.effect("filters by key or text, case-insensitively", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    yield* memory.write({ key: "project-api", text: "The api workspace lives in apps/api." });
    yield* memory.write({ key: "pref-tone", text: "Keep replies terse.", kind: "preference" });

    expect((yield* memory.read({ query: "API" })).map((entry) => entry.key)).toEqual([
      "project-api",
    ]);
    expect((yield* memory.read({ query: "terse" })).map((entry) => entry.key)).toEqual([
      "pref-tone",
    ]);
    expect(yield* memory.read({ query: "missing" })).toEqual([]);
  }).pipe(Effect.provide(layer)),
);

it.effect("forgets an entry and reports whether it removed one", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    yield* memory.write({ key: "fact-one", text: "One." });

    expect(yield* memory.forget({ key: "fact-one" })).toEqual({ removed: true, total: 0 });
    expect(yield* memory.forget({ key: "fact-one" })).toEqual({ removed: false, total: 0 });
  }).pipe(Effect.provide(layer)),
);

it.effect("drops the least recently updated entries at the cap", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    for (let index = 0; index <= MaestroMemory.MAESTRO_MEMORY_MAX_ENTRIES; index += 1) {
      yield* memory.write({ key: `fact-${index}`, text: `Fact ${index}.` });
    }

    const entries = yield* memory.read();
    expect(entries).toHaveLength(MaestroMemory.MAESTRO_MEMORY_MAX_ENTRIES);
    expect(entries.some((entry) => entry.key === "fact-0")).toBe(false);
    expect(
      entries.some((entry) => entry.key === `fact-${MaestroMemory.MAESTRO_MEMORY_MAX_ENTRIES}`),
    ).toBe(true);
  }).pipe(Effect.provide(layer)),
);

it.effect("reads a corrupt file as empty and replaces it on the next write", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* memoryFile;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, "{ not json");

    const memory = yield* MaestroMemory.MaestroMemory;
    expect(yield* memory.read()).toEqual([]);
    yield* memory.write({ key: "recovered", text: "Back in business." });

    const entries = yield* decodeEntries(yield* fileSystem.readFileString(file));
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.key, "recovered");
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps both entries when two writes race", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    yield* Effect.all(
      [memory.write({ key: "fact-a", text: "A." }), memory.write({ key: "fact-b", text: "B." })],
      { concurrency: 2 },
    );

    const entries = yield* memory.read();
    assert.deepEqual(entries.map((entry) => entry.key).sort(), ["fact-a", "fact-b"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("rejects a write without usable text", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    const error = yield* memory.write({ key: "empty", text: "   " }).pipe(Effect.flip);
    assert.equal(error._tag, "MaestroMemoryInputError");
  }).pipe(Effect.provide(layer)),
);
