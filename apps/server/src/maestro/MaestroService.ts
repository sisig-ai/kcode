/** Get-or-create the reserved Maestro project and its latest conversation. Ensures converge. */
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAESTRO_PROJECT_ID,
  MAESTRO_PROJECT_TITLE,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  MAESTRO_WORKSPACE_DIRNAME,
  type MaestroEnsureInput,
  type MaestroEnsureResult,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

export class MaestroServiceError extends Schema.TaggedError<MaestroServiceError>()(
  "MaestroServiceError",
  {
    message: TrimmedNonEmptyString,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export interface MaestroServiceShape {
  /** Ensure the Maestro project exists and return its latest conversation thread. */
  readonly ensure: (
    input?: MaestroEnsureInput,
  ) => Effect.Effect<MaestroEnsureResult, MaestroServiceError>;

  /** Reserved workspace root of the Maestro project on this environment. */
  readonly workspaceRoot: string;

  /** Latest active Maestro conversation, for callers that only need the id. */
  readonly latestThreadId: Effect.Effect<Option.Option<ThreadId>, MaestroServiceError>;
}

export class MaestroService extends Context.Service<MaestroService, MaestroServiceShape>()(
  "kcode/maestro/MaestroService",
) {}

const isMaestroServiceError = Schema.is(MaestroServiceError);

/**
 * Coordinator model chain: the caller's own setting first, then the general default, then the
 * first ready provider's first model. Shared by Maestro and Suite agents.
 */
export const makeResolveModelSelection = (services: {
  readonly serverSettings: ServerSettings.ServerSettingsService["Service"];
  readonly providerRegistry: ProviderRegistry.ProviderRegistry["Service"];
}) =>
  Effect.fn("resolveCoordinatorModelSelection")(function* (
    preferred: ModelSelection | null,
    unavailableMessage: string,
  ): Effect.fn.Return<ModelSelection, MaestroServiceError> {
    const settings = yield* services.serverSettings.getSettings.pipe(
      Effect.mapError(
        (cause) =>
          new MaestroServiceError({
            message: "Failed to read server settings for the coordinator model.",
            cause,
          }),
      ),
    );
    if (preferred !== null) {
      return preferred;
    }
    if (settings.defaultModelSelection !== null) {
      return settings.defaultModelSelection;
    }
    const providers = yield* services.providerRegistry.getProviders;
    for (const provider of providers) {
      if (!provider.enabled || !provider.installed || provider.status !== "ready") continue;
      const model = provider.models[0];
      if (model === undefined) continue;
      return {
        instanceId: provider.instanceId,
        model: model.slug,
      } satisfies ModelSelection;
    }
    return yield* new MaestroServiceError({
      message: unavailableMessage,
    });
  });

/** Latest conversation in the Maestro project by `updatedAt`, then `createdAt`. */
export const latestConversationOf = (
  threads: ReadonlyArray<OrchestrationV2ThreadShell>,
): Option.Option<OrchestrationV2ThreadShell> => {
  let latest: OrchestrationV2ThreadShell | undefined;
  for (const thread of threads) {
    // Delegated children live in the Maestro project too; only top-level conversations count.
    if (thread.lineage.relationshipToParent === "subagent") continue;
    if (latest === undefined) {
      latest = thread;
      continue;
    }
    const updatedDelta =
      DateTime.toEpochMillis(thread.updatedAt) - DateTime.toEpochMillis(latest.updatedAt);
    const createdDelta =
      DateTime.toEpochMillis(thread.createdAt) - DateTime.toEpochMillis(latest.createdAt);
    if (updatedDelta > 0 || (updatedDelta === 0 && createdDelta >= 0)) {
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
    const projects = yield* ProjectService.ProjectService;
    const threads = yield* ThreadManagementService.ThreadManagementService;
    const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    const providerRegistry = yield* ProviderRegistry.ProviderRegistry;

    const workspaceRoot = path.join(serverConfig.baseDir, MAESTRO_WORKSPACE_DIRNAME);
    const ensurePermit = yield* Semaphore.make(1);

    const readProject = projects.getById(MAESTRO_PROJECT_ID, { includeDeleted: true }).pipe(
      Effect.mapError(
        (cause) =>
          new MaestroServiceError({
            message: "Failed to read the Maestro project.",
            cause,
          }),
      ),
    );

    const resolveModelSelection = makeResolveModelSelection({ serverSettings, providerRegistry });

    const latestThread = Effect.gen(function* () {
      const snapshot = yield* threads
        .getShellSnapshot({ location: "active", projectId: MAESTRO_PROJECT_ID })
        .pipe(
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to read the Maestro conversation.",
                cause,
              }),
          ),
        );
      return latestConversationOf(snapshot.threads);
    }).pipe(Effect.withSpan("MaestroService.latestThread"));

    const resolveDefaultModelSelection = Effect.fn("MaestroService.resolveDefaultModelSelection")(
      function* (): Effect.fn.Return<ModelSelection, MaestroServiceError> {
        const settings = yield* serverSettings.getSettings.pipe(
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to read server settings for the Maestro conversation.",
                cause,
              }),
          ),
        );
        return yield* resolveModelSelection(
          settings.maestroModelSelection,
          "No provider is ready to run Maestro.",
        );
      },
    );

    const ensureProject = Effect.gen(function* () {
      const existing = yield* readProject;
      if (Option.isSome(existing)) {
        if (existing.value.deletedAt !== null) {
          return yield* new MaestroServiceError({
            message: "The Maestro project was deleted. Recreate it to use Maestro again.",
          });
        }
        return;
      }

      // Create the folder and the project in one step; ProjectService normalizes and checks it.
      yield* workspacePaths.normalizeWorkspaceRoot(workspaceRoot, { createIfMissing: true }).pipe(
        Effect.mapError(
          (cause) =>
            new MaestroServiceError({
              message: `Failed to prepare the Maestro workspace root '${workspaceRoot}'.`,
              cause,
            }),
        ),
      );

      yield* projects
        .create({
          commandId: CommandId.make(yield* randomUuidV4),
          projectId: MAESTRO_PROJECT_ID,
          title: MAESTRO_PROJECT_TITLE,
          workspaceRoot,
          createWorkspaceRootIfMissing: true,
          defaultModelSelection: yield* resolveDefaultModelSelection(),
        })
        .pipe(
          // A concurrent ensure (another client, a startup bootstrap) may have committed the
          // project between the read above and this call. Losing that race is not an error as
          // long as the project exists afterwards.
          Effect.catchTags({ ProjectInvalidError: () => Effect.void }),
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to create the Maestro project.",
                cause,
              }),
          ),
        );

      const created = yield* readProject;
      if (Option.isNone(created) || created.value.deletedAt !== null) {
        return yield* new MaestroServiceError({
          message: "The Maestro project could not be created.",
        });
      }
    }).pipe(Effect.withSpan("MaestroService.ensureProject"));

    const ensureConversation = Effect.fn("MaestroService.ensureConversation")(function* (
      requested: MaestroEnsureInput | undefined,
    ) {
      const existing = yield* latestThread;
      if (Option.isSome(existing)) {
        return existing.value.id;
      }

      const threadId = ThreadId.make(yield* randomUuidV4);
      yield* threads
        .dispatch({
          type: "thread.create",
          createdBy: "system",
          creationSource: "server",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId,
          projectId: MAESTRO_PROJECT_ID,
          title: MAESTRO_THREAD_TITLE,
          modelSelection: requested?.modelSelection ?? (yield* resolveDefaultModelSelection()),
          runtimeMode: MAESTRO_RUNTIME_MODE,
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: null,
          worktreePath: null,
        })
        .pipe(
          Effect.mapError(
            (cause) =>
              new MaestroServiceError({
                message: "Failed to create the Maestro conversation.",
                cause,
              }),
          ),
        );

      yield* Effect.logInfo("Maestro conversation created", { threadId });
      return threadId;
    });

    const ensure: MaestroServiceShape["ensure"] = (input) =>
      ensurePermit
        .withPermits(1)(
          Effect.gen(function* () {
            yield* ensureProject;
            const threadId = yield* ensureConversation(input);
            return {
              projectId: MAESTRO_PROJECT_ID,
              threadId,
            } satisfies MaestroEnsureResult;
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
          Effect.withSpan("MaestroService.ensure"),
        );

    return {
      ensure,
      workspaceRoot,
      get latestThreadId() {
        return latestThread.pipe(Effect.map(Option.map((thread) => thread.id)));
      },
    } satisfies MaestroServiceShape;
  }),
);
