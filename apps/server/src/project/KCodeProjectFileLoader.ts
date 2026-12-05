/**
 * KCodeProjectFileLoader - Effect service that loads the checked-in `kcode.json`
 * project file from a workspace root.
 *
 * Loading is best-effort: a missing file resolves to `Option.none`, and
 * unreadable or invalid files are logged and treated as absent so callers
 * can fall back to their defaults.
 *
 * @module KCodeProjectFileLoader
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { KCODE_PROJECT_FILE_NAME, type KCodeProjectFile } from "@kcode/contracts";
import { KCodeProjectFileFromJson } from "@kcode/shared/kcodeProjectFile";

const decodeKCodeProjectFileJson = Schema.decodeEffect(KCodeProjectFileFromJson);

export class KCodeProjectFileLoadError extends Schema.TaggedError<KCodeProjectFileLoadError>()(
  "KCodeProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${KCODE_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

/** Service tag for kcode.json project file loading. */
export class KCodeProjectFileLoader extends Context.Service<
  KCodeProjectFileLoader,
  {
    /**
     * Load and decode `kcode.json` at the workspace root.
     *
     * Never fails: missing, unreadable, or invalid files resolve to
     * `Option.none` (invalid files are logged as warnings).
     */
    readonly load: (workspaceRoot: string) => Effect.Effect<Option.Option<KCodeProjectFile>>;
  }
>()("kcode/project/KCodeProjectFileLoader") {}

const logKCodeProjectFileLoadError = (error: KCodeProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public Service construction is part of the canonical Effect module API. */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: KCodeProjectFileLoader["Service"]["load"] = Effect.fn("KCodeProjectFileLoader.load")(
    function* (workspaceRoot) {
      const filePath = path.join(workspaceRoot, KCODE_PROJECT_FILE_NAME);
      const raw = yield* fileSystem.readFileString(filePath).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) =>
            error.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : logKCodeProjectFileLoadError(
                  new KCodeProjectFileLoadError({
                    operation: "read",
                    workspaceRoot,
                    filePath,
                    cause: error,
                  }),
                ).pipe(Effect.as(Option.none<string>())),
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<KCodeProjectFile>();
      }
      return yield* decodeKCodeProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logKCodeProjectFileLoadError(
              new KCodeProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<KCodeProjectFile>())),
        }),
      );
    },
  );

  return KCodeProjectFileLoader.of({ load });
});

export const layer = Layer.effect(KCodeProjectFileLoader, make);
