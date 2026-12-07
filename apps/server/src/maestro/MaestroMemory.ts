/** Durable short facts Maestro keeps across chats, in one JSON file under the server's state directory. */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  MaestroMemoryEntry,
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
} from "@kcode/contracts";
import { writeFileStringAtomically } from "@kcode/shared/atomicWrite";
import * as ServerConfig from "../config.ts";
import { memoryFullReason } from "./memoryLimit.ts";

export { MaestroMemoryEntry, MaestroMemoryKind };

export const MAESTRO_MEMORY_FILENAME = "maestro-memory.json";
export const MAESTRO_MEMORY_MAX_ENTRIES = 200;

const MemoryFile = Schema.Array(MaestroMemoryEntry);
const MemoryWrite = Schema.Struct({
  key: MaestroMemoryKey,
  text: MaestroMemoryText,
  kind: MaestroMemoryKind,
});

const decodeMemoryFile = Schema.decodeUnknownEffect(Schema.fromJsonString(MemoryFile));
const decodeMemoryWrite = Schema.decodeUnknownEffect(MemoryWrite);

export class MaestroMemoryInputError extends Schema.TaggedError<MaestroMemoryInputError>()(
  "MaestroMemoryInputError",
  { reason: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return (
      this.reason ?? "Maestro memory needs a key of 1-64 characters and text of 1-600 characters."
    );
  }
}

export class MaestroMemoryStoreError extends Schema.TaggedError<MaestroMemoryStoreError>()(
  "MaestroMemoryStoreError",
  {
    operation: Schema.Literals(["read", "write"]),
    memoryPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} Maestro's memory at ${this.memoryPath}.`;
  }
}

export class MaestroMemory extends Context.Service<
  MaestroMemory,
  {
    readonly read: (input?: {
      readonly query?: string;
    }) => Effect.Effect<ReadonlyArray<MaestroMemoryEntry>, MaestroMemoryStoreError>;
    readonly write: (input: {
      readonly key: string;
      readonly text: string;
      readonly kind?: MaestroMemoryKind;
    }) => Effect.Effect<
      { readonly entry: MaestroMemoryEntry; readonly total: number },
      MaestroMemoryInputError | MaestroMemoryStoreError
    >;
    readonly forget: (input: {
      readonly key: string;
    }) => Effect.Effect<
      { readonly removed: boolean; readonly total: number },
      MaestroMemoryStoreError
    >;
  }
>()("kcode/maestro/MaestroMemory") {}

const updatedAtMillis = (entry: MaestroMemoryEntry): number =>
  Option.match(DateTime.make(entry.updatedAt), {
    onNone: () => 0,
    onSome: DateTime.toEpochMillis,
  });

const newestFirst = (entries: ReadonlyArray<MaestroMemoryEntry>) =>
  [...entries].sort((left, right) => updatedAtMillis(right) - updatedAtMillis(left));

const make = Effect.gen(function* () {
  const serverConfig = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const memoryPath = path.join(serverConfig.stateDir, MAESTRO_MEMORY_FILENAME);
  const writePermit = yield* Semaphore.make(1);

  const load = Effect.fnUntraced(function* (operation: "read" | "write") {
    const raw = yield* fileSystem.readFileString(memoryPath).pipe(
      Effect.matchEffect({
        onFailure: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(new MaestroMemoryStoreError({ operation, memoryPath, cause })),
        onSuccess: (contents) => Effect.succeedSome(contents),
      }),
    );
    if (Option.isNone(raw) || raw.value.trim().length === 0) return [];

    const decoded = yield* decodeMemoryFile(raw.value).pipe(
      Effect.exit,
      Effect.map((result) => (Exit.isSuccess(result) ? Option.some(result.value) : Option.none())),
    );
    if (Option.isNone(decoded)) {
      // A hand-edited or truncated file must not brick memory; the next write replaces it.
      yield* Effect.logWarning("Maestro memory file is unreadable; treating it as empty.", {
        memoryPath,
      });
      return [];
    }
    return decoded.value;
  });

  const save = (entries: ReadonlyArray<MaestroMemoryEntry>) =>
    writeFileStringAtomically({
      filePath: memoryPath,
      contents: `${JSON.stringify(entries, null, 2)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new MaestroMemoryStoreError({ operation: "write", memoryPath, cause }),
      ),
    );

  const read: MaestroMemory["Service"]["read"] = Effect.fn("MaestroMemory.read")(function* (input) {
    const entries = newestFirst(yield* load("read"));
    const query = input?.query?.trim().toLowerCase();
    if (query === undefined || query.length === 0) return entries;
    return entries.filter(
      (entry) =>
        entry.key.toLowerCase().includes(query) || entry.text.toLowerCase().includes(query),
    );
  });

  const write: MaestroMemory["Service"]["write"] = Effect.fn("MaestroMemory.write")(
    function* (input) {
      const decoded = yield* decodeMemoryWrite({
        key: input.key.trim().toLowerCase(),
        text: input.text.trim(),
        kind: input.kind ?? "fact",
      }).pipe(Effect.mapError(() => new MaestroMemoryInputError()));

      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* load("write");
          // Nothing is evicted: a new key waits until the user or Maestro forgets one.
          const isNewKey = !existing.some((candidate) => candidate.key === decoded.key);
          if (isNewKey && existing.length >= MAESTRO_MEMORY_MAX_ENTRIES) {
            return yield* new MaestroMemoryInputError({
              reason: memoryFullReason("Maestro", MAESTRO_MEMORY_MAX_ENTRIES, existing),
            });
          }
          const now = yield* DateTime.now;
          const entry = {
            ...decoded,
            updatedAt: DateTime.formatIso(now),
          } satisfies MaestroMemoryEntry;
          const next = newestFirst([
            entry,
            ...existing.filter((candidate) => candidate.key !== decoded.key),
          ]);
          yield* save(next);
          return { entry, total: next.length } as const;
        }),
      );
    },
  );

  const forget: MaestroMemory["Service"]["forget"] = Effect.fn("MaestroMemory.forget")(
    function* (input) {
      const key = input.key.trim().toLowerCase();
      return yield* writePermit.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* load("write");
          const next = existing.filter((entry) => entry.key !== key);
          const removed = next.length !== existing.length;
          if (removed) yield* save(next);
          return { removed, total: next.length } as const;
        }),
      );
    },
  );

  return MaestroMemory.of({ read, write, forget });
});

export const layer = Layer.effect(MaestroMemory, make);
