/**
 * MaestroService - get-or-create the reserved Maestro project and conversation.
 *
 * Maestro is KCode's long-lived orchestrator agent. It is an ordinary
 * orchestration thread in a reserved project (`MAESTRO_PROJECT_ID`), so
 * everything it needs from the server is a stable home:
 *
 * - the project exists (reserved id, title "Maestro", workspace root
 *   `${baseDir}/maestro`, created on demand), and
 * - there is a conversation thread to talk to (title "Maestro", runtime mode
 *   `approval-required` so any attempted edit surfaces as an approval card).
 *
 * Both the WebSocket RPC (`orchestration.ensureMaestro`) and server-side
 * callers share this one service instance, so concurrent ensures collapse onto
 * a single conversation: the work is serialized by an in-process permit and
 * every mutation still goes through the orchestration engine's command queue
 * (never raw SQL) so the decider's invariants stay authoritative.
 *
 * @module MaestroService
 */
import {
  CommandId,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAESTRO_PROJECT_ID,
  MAESTRO_PROJECT_TITLE,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  MAESTRO_WORKSPACE_DIRNAME,
  ProviderInstanceId,
  ThreadId,
  TrimmedNonEmptyString,
  type ModelSelection,
  type OrchestrationEnsureMaestroInput,
  type OrchestrationEnsureMaestroResult,
  type OrchestrationThreadShell,
} from "@kcode/contracts";
import { compareDateTimeStrings } from "@kcode/shared/dateTime";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import * as OrchestrationEngine from "./OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "./ProjectionSnapshotQuery.ts";

export {
  MAESTRO_PROJECT_ID,
  MAESTRO_PROJECT_TITLE,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  MAESTRO_WORKSPACE_DIRNAME,
} from "@kcode/contracts";

export class MaestroServiceError extends Schema.TaggedError<MaestroServiceError>()(
  "MaestroServiceError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface MaestroServiceShape {
  /**
   * Ensure the Maestro project exists and return its latest conversation
   * thread, creating one when the project has no active conversation.
   */
  readonly ensureMaestro: (
    input?: OrchestrationEnsureMaestroInput,
  ) => Effect.Effect<OrchestrationEnsureMaestroResult, MaestroServiceError>;

  /** Read the latest active Maestro conversation thread, if any. */
  readonly latestThreadId: Effect.Effect<Option.Option<ThreadId>, MaestroServiceError>;

  /** Reserved workspace root of the Maestro project on this environment. */
  readonly workspaceRoot: string;
}

export class MaestroService extends Context.Service<MaestroService, MaestroServiceShape>()(
  "kcode/orchestration/Services/MaestroService",
) {}

const isMaestroServiceError = Schema.is(MaestroServiceError);

const fallbackModelSelection = (): ModelSelection => ({
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_MODEL,
});

/** Latest active conversation in the Maestro project by `updatedAt`. */
const latestThreadOf = (
  threads: ReadonlyArray<OrchestrationThreadShell>,
): Option.Option<OrchestrationThreadShell> => {
  let latest: OrchestrationThreadShell | undefined;
  for (const thread of threads) {
    if (thread.projectId !== MAESTRO_PROJECT_ID) {
      continue;
    }
    if (latest === undefined) {
      latest = thread;
      continue;
    }
    const updatedAtOrder = compareDateTimeStrings(thread.updatedAt, latest.updatedAt);
    const createdAtOrder = compareDateTimeStrings(thread.createdAt, latest.createdAt);
    if (updatedAtOrder > 0 || (updatedAtOrder === 0 && createdAtOrder >= 0)) {
      latest = thread;
    }
  }
  return Option.fromUndefinedOr(latest);
};

export const layer = Layer.effect(
  MaestroService,
  Effect.gen(function* () {
    const serverConfig = yield* ServerConfig.ServerConfig;
    const path = yield* Path.Path;
    const crypto = yield* Crypto.Crypto;
    const orchestrationEngine = yield* OrchestrationEngine.OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;

    const workspaceRoot = path.join(serverConfig.baseDir, MAESTRO_WORKSPACE_DIRNAME);
    const ensurePermit = yield* Semaphore.make(1);

    const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

    const readProject = projectionSnapshotQuery.getProjectShellById(MAESTRO_PROJECT_ID).pipe(
      Effect.mapError(
        (cause) =>
          new MaestroServiceError({
            message: "Failed to read the Maestro project.",
            cause,
          }),
      ),
    );

    const latestThread = Effect.gen(function* () {
      const snapshot = yield* projectionSnapshotQuery.getShellSnapshot().pipe(
        Effect.mapError(
          (cause) =>
            new MaestroServiceError({
              message: "Failed to read the Maestro conversation.",
              cause,
            }),
        ),
      );
      return latestThreadOf(snapshot.threads);
    }).pipe(Effect.withSpan("MaestroService.latestThread"));

    const ensureProject = Effect.gen(function* () {
      const existing = yield* readProject;
      if (Option.isSome(existing)) {
        return;
      }

      const normalizedWorkspaceRoot = yield* workspacePaths
        .normalizeWorkspaceRoot(workspaceRoot, { createIfMissing: true })
        .pipe(
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: `Failed to prepare the Maestro workspace root '${workspaceRoot}'.`,
                cause,
              }),
          ),
        );

      yield* orchestrationEngine
        .dispatch({
          type: "project.create",
          commandId: CommandId.make(yield* crypto.randomUUIDv4),
          projectId: MAESTRO_PROJECT_ID,
          title: MAESTRO_PROJECT_TITLE,
          workspaceRoot: normalizedWorkspaceRoot,
          createdAt: yield* nowIso,
        })
        .pipe(
          // A concurrent ensure (another client, a startup bootstrap) may have
          // created the project between the read above and this dispatch. The
          // engine serializes commands, so losing that race is not an error as
          // long as the project exists afterwards.
          Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void),
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to create the Maestro project.",
                cause,
              }),
          ),
        );

      const created = yield* readProject;
      if (Option.isNone(created)) {
        return yield* new MaestroServiceError({
          message: "The Maestro project could not be created.",
        });
      }
    }).pipe(Effect.withSpan("MaestroService.ensureProject"));

    const resolveModelSelection = (requested: ModelSelection | undefined) =>
      Effect.gen(function* () {
        if (requested !== undefined) {
          return requested;
        }
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to read server settings for the Maestro conversation.",
                cause,
              }),
          ),
        );
        return settings.defaultModelSelection ?? fallbackModelSelection();
      });

    const ensureConversation = Effect.fn("MaestroService.ensureConversation")(function* (
      modelSelection: ModelSelection | undefined,
    ) {
      const existing = yield* latestThread;
      if (Option.isSome(existing)) {
        return existing.value.id;
      }

      const createdThreadId = ThreadId.make(yield* crypto.randomUUIDv4);
      yield* orchestrationEngine
        .dispatch({
          type: "thread.create",
          commandId: CommandId.make(yield* crypto.randomUUIDv4),
          threadId: createdThreadId,
          projectId: MAESTRO_PROJECT_ID,
          title: MAESTRO_THREAD_TITLE,
          modelSelection: yield* resolveModelSelection(modelSelection),
          runtimeMode: MAESTRO_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
          createdAt: yield* nowIso,
        })
        .pipe(
          Effect.catchTag("OrchestrationCommandInvariantError", () => Effect.void),
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to create the Maestro conversation.",
                cause,
              }),
          ),
        );

      const created = yield* latestThread;
      if (Option.isNone(created)) {
        return yield* new MaestroServiceError({
          message: "The Maestro conversation could not be created.",
        });
      }
      return created.value.id;
    });

    const ensureMaestro: MaestroServiceShape["ensureMaestro"] = (input) =>
      ensurePermit
        .withPermits(1)(
          Effect.gen(function* () {
            yield* ensureProject;
            const threadId = yield* ensureConversation(input?.modelSelection);
            return {
              projectId: MAESTRO_PROJECT_ID,
              threadId,
            } satisfies OrchestrationEnsureMaestroResult;
          }),
        )
        .pipe(
          Effect.mapError((cause) =>
            isMaestroServiceError(cause)
              ? cause
              : new MaestroServiceError({
                  message: "Failed to prepare the Maestro conversation.",
                  cause,
                }),
          ),
          Effect.withSpan("MaestroService.ensureMaestro"),
        );

    return {
      ensureMaestro,
      get latestThreadId() {
        return latestThread.pipe(Effect.map(Option.map((thread) => thread.id)));
      },
      workspaceRoot,
    } satisfies MaestroServiceShape;
  }),
);

/** Convenience accessor for callers that only need the service method. */
export const ensureMaestro = (
  input?: OrchestrationEnsureMaestroInput,
): Effect.Effect<OrchestrationEnsureMaestroResult, MaestroServiceError, MaestroService> =>
  Effect.gen(function* () {
    const service = yield* MaestroService;
    return yield* service.ensureMaestro(input);
  });
