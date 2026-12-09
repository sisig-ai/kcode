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

it.effect("keeps a full memory from an older version and refuses only a new key", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* memoryFile;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    // An older build could leave more than the limit behind; every entry must survive the upgrade.
    const seeded = Array.from({ length: 205 }, (_, index) => ({
      key: `fact-${index}`,
      text: `Fact ${index}.`,
      kind: index < 2 ? "preference" : "fact",
      updatedAt: `2026-01-01T${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}:00.000Z`,
    }));
    yield* fileSystem.writeFileString(file, JSON.stringify(seeded));

    const memory = yield* MaestroMemory.MaestroMemory;
    const refused = yield* memory
      .write({ key: "brand-new", text: "One too many." })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "MaestroMemoryInputError");
    assert.equal(
      refused.message,
      "Maestro memory is full (200 entries). Forget an entry or update an existing key instead. Oldest entries that are not preferences: fact-2, fact-3, fact-4, fact-5, fact-6.",
    );

    const updated = yield* memory.write({
      key: "fact-0",
      text: "Still allowed.",
      kind: "preference",
    });
    assert.equal(updated.total, 205);
    expect(yield* memory.read()).toHaveLength(205);

    yield* memory.forget({ key: "fact-10" });
    yield* memory.forget({ key: "fact-11" });
    yield* memory.forget({ key: "fact-12" });
    yield* memory.forget({ key: "fact-13" });
    yield* memory.forget({ key: "fact-14" });
    yield* memory.forget({ key: "fact-15" });
    assert.equal((yield* memory.write({ key: "brand-new", text: "Room now." })).total, 200);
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

it.effect("applyBatch skips a key whose version changed and applies the rest in one save", () =>
  Effect.gen(function* () {
    const memory = yield* MaestroMemory.MaestroMemory;
    const saved = yield* memory.write({ key: "a", text: "A fact." });
    yield* memory.write({ key: "b", text: "B fact." });

    const stale = yield* memory.applyBatch({
      ops: [{ kind: "remove", key: "a", expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }],
    });
    assert.deepEqual(stale.applied, []);
    assert.deepEqual(stale.skipped, ["a"]);
    assert.equal(stale.hashAfter, stale.hashBefore);
    assert.equal((yield* memory.read()).length, 2);

    const applied = yield* memory.applyBatch({
      ops: [
        { kind: "remove", key: "a", expectedUpdatedAt: saved.entry.updatedAt },
        {
          kind: "upsert",
          entry: {
            key: "c",
            text: "C fact.",
            kind: "fact",
            updatedAt: "2026-01-01T00:00:00.000Z",
          },
          expectedUpdatedAt: null,
        },
      ],
    });
    assert.deepEqual([...applied.applied].sort(), ["a", "c"]);
    assert.deepEqual(applied.skipped, []);
    assert.notEqual(applied.hashAfter, applied.hashBefore);
    assert.deepEqual((yield* memory.read()).map((entry) => entry.key).sort(), ["b", "c"]);
  }).pipe(Effect.provide(layer)),
);

it.effect("applyBatch fails closed on an unreadable file and leaves it byte-identical", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = yield* memoryFile;
    yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
    yield* fileSystem.writeFileString(file, "{ not json");
    const before = yield* fileSystem.readFileString(file);

    const memory = yield* MaestroMemory.MaestroMemory;
    const error = yield* memory
      .applyBatch({
        ops: [{ kind: "remove", key: "a", expectedUpdatedAt: "2026-01-01T00:00:00.000Z" }],
      })
      .pipe(Effect.flip);

    assert.equal(error._tag, "MaestroMemoryStoreError");
    assert.equal(yield* fileSystem.readFileString(file), before);
  }).pipe(Effect.provide(layer)),
);
