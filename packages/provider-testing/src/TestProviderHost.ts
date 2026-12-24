import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@kcode/contracts";
import {
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@kcode/provider-core/server/compatibility";
import { ProviderTranscriptError } from "@kcode/provider-core/server/errors";
import * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

export interface TestProviderHostOptions {
  readonly cwd?: string;
  readonly settings?: ServerSettings;
  readonly runBackgroundWork?: boolean;
  readonly compatibility?: ProviderCompatibilityLookup;
}

export class TestProviderHostSettings extends Context.Service<
  TestProviderHostSettings,
  { readonly set: (settings: ServerSettings) => Effect.Effect<void> }
>()("@kcode/provider-testing/TestProviderHost/TestProviderHostSettings") {}

export const layer = (
  options: TestProviderHostOptions = {},
): Layer.Layer<
  ProviderHost.ProviderHost | TestProviderHostSettings,
  never,
  FileSystem.FileSystem | Path.Path
> =>
  Layer.effectContext(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "kcode-provider-host-" })
        .pipe(Effect.orDie);
      const stateDir = path.join(baseDir, "userdata");
      const providerStatusCacheDir = path.join(baseDir, "caches");
      const attachmentsDir = path.join(stateDir, "attachments");
      for (const directory of [stateDir, providerStatusCacheDir, attachmentsDir]) {
        yield* fileSystem.makeDirectory(directory, { recursive: true }).pipe(Effect.orDie);
      }
      const settings = yield* Ref.make(options.settings ?? DEFAULT_SERVER_SETTINGS);
      const credentials = new Map<string, Uint8Array>();
      const transcripts = new Map<string, Array<ProviderHost.ProviderTranscriptRow>>();
      const transcriptKey = (key: ProviderHost.ProviderTranscriptKey) =>
        `${key.providerInstanceId}\0${key.nativeThreadId}`;
      const host = ProviderHost.ProviderHost.of({
        compatibility: options.compatibility ?? noCompatibilityPolicy,
        paths: {
          cwd: options.cwd ?? process.cwd(),
          baseDir,
          stateDir,
          providerStatusCacheDir,
          attachmentsDir,
        },
        settings: {
          get: Ref.get(settings),
          withSnapshot: (use) => Ref.get(settings).pipe(Effect.flatMap(use)),
          changes: Stream.empty,
          subscribe: Effect.succeed(Stream.empty),
        },
        shouldRunBackgroundWork: Effect.fn("ProviderHost.shouldRunBackgroundWork")(function () {
          return Effect.succeed(options.runBackgroundWork ?? true);
        }),
        resolveAttachmentPath: (attachment) => path.join(attachmentsDir, attachment.id),
        credentials: Effect.fn("ProviderHost.credentials")(function (namespace, bindingId) {
          return Effect.sync(() => {
            const key = `${namespace}:${bindingId}`;
            return {
              binding: { owner: "kcode" as const, key },
              get: Effect.sync(() => Option.fromUndefinedOr(credentials.get(key))),
              set: (value: Uint8Array) => Effect.sync(() => void credentials.set(key, value)),
              remove: Effect.sync(() => void credentials.delete(key)),
            };
          });
        }),
        transcripts: {
          load: Effect.fn("ProviderHost.transcripts.load")(function (key) {
            return Effect.sync(() => {
              const rows = transcripts.get(transcriptKey(key));
              return rows === undefined ? null : [...rows];
            });
          }),
          create: Effect.fn("ProviderHost.transcripts.create")(function (key) {
            return Effect.sync(() => {
              const id = transcriptKey(key);
              if (!transcripts.has(id)) transcripts.set(id, []);
            });
          }),
          append: Effect.fn("ProviderHost.transcripts.append")(function (key, rows) {
            return Effect.gen(function* () {
              const id = transcriptKey(key);
              const current = transcripts.get(id);
              if (current === undefined) {
                return yield* new ProviderTranscriptError({
                  operation: "append",
                  cause: new Error("The provider transcript does not exist."),
                });
              }
              transcripts.set(id, [...current, ...rows]);
            });
          }),
          truncateAfterTurn: Effect.fn("ProviderHost.transcripts.truncateAfterTurn")(
            function (key, nativeTurnId) {
              return Effect.gen(function* () {
                const id = transcriptKey(key);
                const current = transcripts.get(id);
                if (nativeTurnId === null) {
                  if (current !== undefined) transcripts.set(id, []);
                  return;
                }
                if (current === undefined) {
                  return yield* new ProviderTranscriptError({
                    operation: "truncate",
                    cause: new Error(`The provider transcript has no turn ${nativeTurnId}.`),
                  });
                }
                let last = -1;
                for (let index = current.length - 1; index >= 0; index -= 1) {
                  if (current[index]?.nativeTurnId === nativeTurnId) {
                    last = index;
                    break;
                  }
                }
                if (last === -1) {
                  return yield* new ProviderTranscriptError({
                    operation: "truncate",
                    cause: new Error(`The provider transcript has no turn ${nativeTurnId}.`),
                  });
                }
                transcripts.set(id, current.slice(0, last + 1));
              });
            },
          ),
        },
      });
      return Context.make(ProviderHost.ProviderHost, host).pipe(
        Context.add(TestProviderHostSettings, {
          set: (next) => Ref.set(settings, next),
        }),
      );
    }),
  );
