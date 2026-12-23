import {
  CLIENT_VIEW_STATE_KEYS,
  ClientViewStateEntry,
  ClientViewStateError,
  type ClientViewStateEvent,
  type ClientViewStateKey,
  type ClientViewStateSetInput,
  type ClientViewStateSetResult,
} from "@kcode/contracts";
import { writeFileStringAtomically } from "@kcode/shared/atomicWrite";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";

const FILE_NAME = "client-view-state.json";

const PersistedEntry = Schema.Struct({
  value: ClientViewStateEntry.fields.value,
  rev: Schema.Int,
});

const decodePersistedDocument = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const decodePersistedEntry = Schema.decodeUnknownEffect(PersistedEntry);

export class ClientViewState extends Context.Service<
  ClientViewState,
  {
    readonly set: (
      input: ClientViewStateSetInput,
    ) => Effect.Effect<ClientViewStateSetResult, ClientViewStateError>;
    readonly getEntries: () => Effect.Effect<ReadonlyMap<ClientViewStateKey, ClientViewStateEntry>>;
    readonly subscribe: () => Effect.Effect<
      Stream.Stream<ClientViewStateEvent>,
      never,
      Scope.Scope
    >;
  }
>()("kcode/clientViewState") {}

const loadEntries = Effect.fn("ClientViewState.loadEntries")(function* (statePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const empty = new Map<ClientViewStateKey, ClientViewStateEntry>();
  const raw = yield* fs.readFileString(statePath).pipe(Effect.option);
  if (Option.isNone(raw)) return empty;
  const document = yield* decodePersistedDocument(raw.value).pipe(Effect.option);
  if (Option.isNone(document)) return empty;
  const entries = new Map<ClientViewStateKey, ClientViewStateEntry>();
  for (const key of CLIENT_VIEW_STATE_KEYS) {
    const stored = document.value[key];
    if (stored === undefined) continue;
    const decoded = yield* decodePersistedEntry(stored).pipe(Effect.option);
    if (Option.isNone(decoded)) continue;
    entries.set(key, { key, value: decoded.value.value, rev: decoded.value.rev });
  }
  return entries;
});

const makeAtStatePath = Effect.fn("ClientViewState.make")(function* (statePath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entriesRef = yield* Ref.make(yield* loadEntries(statePath));
  const changes = yield* PubSub.unbounded<ClientViewStateEntry>();
  const lock = yield* Semaphore.make(1);

  const persist = (entries: ReadonlyMap<ClientViewStateKey, ClientViewStateEntry>) => {
    const document = Object.fromEntries(
      Array.from(entries.values(), (entry) => [entry.key, { value: entry.value, rev: entry.rev }]),
    );
    return writeFileStringAtomically({
      filePath: statePath,
      contents: `${JSON.stringify(document, null, 2)}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.tapError((cause) => Effect.logWarning("Failed to save client view state", { cause })),
      Effect.mapError(
        () => new ClientViewStateError({ message: "Failed to save client view state." }),
      ),
    );
  };

  const set = Effect.fn("ClientViewState.set")(function* (input: ClientViewStateSetInput) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const entries = yield* Ref.get(entriesRef);
          const existing = entries.get(input.key);
          if (
            existing !== undefined &&
            (input.onlyIfMissing === true || existing.value === input.value)
          ) {
            return { entry: existing };
          }
          let highestRev = 0;
          for (const entry of entries.values()) {
            if (entry.rev > highestRev) highestRev = entry.rev;
          }
          const entry: ClientViewStateEntry = {
            key: input.key,
            value: input.value,
            rev: highestRev + 1,
          };
          const next = new Map(entries);
          next.set(input.key, entry);
          yield* persist(next);
          yield* Ref.set(entriesRef, next);
          yield* PubSub.publish(changes, entry);
          return { entry };
        }),
      ),
    );
  });

  const subscribe = Effect.fn("ClientViewState.subscribe")(function* () {
    const subscription = yield* PubSub.subscribe(changes);
    const snapshotEntries = Array.from((yield* Ref.get(entriesRef)).values());
    const snapshotRevs = new Map(snapshotEntries.map((entry) => [entry.key, entry.rev]));
    const snapshot: ClientViewStateEvent = { type: "snapshot", entries: snapshotEntries };
    return Stream.concat(
      Stream.make(snapshot),
      Stream.fromSubscription(subscription).pipe(
        Stream.filter((entry) => entry.rev > (snapshotRevs.get(entry.key) ?? 0)),
        Stream.map((entry): ClientViewStateEvent => ({ type: "changed", entry })),
      ),
    );
  });

  const getEntries = Effect.fn("ClientViewState.getEntries")(function* () {
    return new Map(yield* Ref.get(entriesRef));
  });

  return ClientViewState.of({ set, getEntries, subscribe });
});

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  return yield* makeAtStatePath(path.join(config.stateDir, FILE_NAME));
});

export const layer = Layer.effect(ClientViewState, make);

export const layerAtStateDir = (stateDir: string) =>
  Layer.effect(
    ClientViewState,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return yield* makeAtStatePath(path.join(stateDir, FILE_NAME));
    }),
  );
