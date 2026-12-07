/**
 * Storage and coordination for Suites: the Suite rows, their member threads, per-Suite memory and
 * artifacts, all in server-owned side tables with one change stream for clients.
 */
import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EnvironmentId,
  MAESTRO_RUNTIME_MODE,
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
  type ModelSelection,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_MEMORY_MAX_ENTRIES,
  SUITES_PROJECT_ID,
  SUITES_PROJECT_TITLE,
  SUITES_WORKSPACE_DIRNAME,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  SuiteArtifactContent,
  SuiteArtifactName,
  SuiteColor,
  SuiteCreateInput,
  SuiteId,
  type Suite,
  type SuiteArtifact,
  type SuiteArtifactSummary,
  type SuiteMemoryEntry,
  type SuiteThread,
  type SuiteThreadSource,
  SuiteUpdateInput,
  type SuitesSnapshot,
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
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { memoryFullReason } from "../maestro/memoryLimit.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { makeResolveModelSelection } from "../maestro/MaestroService.ts";

export class SuiteNotFoundError extends Schema.TaggedError<SuiteNotFoundError>()(
  "SuiteNotFoundError",
  {
    suiteId: SuiteId,
  },
) {}

/** A plain sentence, safe to hand back to an agent or a person. */
export class SuiteInputError extends Schema.TaggedError<SuiteInputError>()("SuiteInputError", {
  reason: TrimmedNonEmptyString,
}) {}

export class SuiteArtifactConflictError extends Schema.TaggedError<SuiteArtifactConflictError>()(
  "SuiteArtifactConflictError",
  {
    artifactName: SuiteArtifactName,
    currentRevision: Schema.Number,
  },
) {}

export class SuiteStoreError extends Schema.TaggedError<SuiteStoreError>()("SuiteStoreError", {
  operation: Schema.Literals([
    "list",
    "read",
    "create",
    "update",
    "add-thread",
    "remove-thread",
    "read-memory",
    "write-memory",
    "forget-memory",
    "read-artifact",
    "write-artifact",
    "delete-artifact",
  ]),
  cause: Schema.Defect(),
}) {}

export interface SuiteServiceShape {
  /** Every Suite, archived ones included, newest first. */
  readonly list: Effect.Effect<ReadonlyArray<Suite>, SuiteStoreError>;
  /** The current snapshot first, then a full snapshot after every mutation. */
  readonly changes: Stream.Stream<SuitesSnapshot, SuiteStoreError>;
  readonly get: (suiteId: SuiteId) => Effect.Effect<Suite, SuiteNotFoundError | SuiteStoreError>;
  readonly create: (
    input: SuiteCreateInput,
  ) => Effect.Effect<Suite, SuiteInputError | SuiteNotFoundError | SuiteStoreError>;
  readonly update: (
    input: SuiteUpdateInput,
  ) => Effect.Effect<Suite, SuiteInputError | SuiteNotFoundError | SuiteStoreError>;
  readonly suiteOfCoordinator: (
    threadId: ThreadId,
  ) => Effect.Effect<Option.Option<Suite>, SuiteStoreError>;
  readonly suiteOfThread: (input: {
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<
    Option.Option<{ readonly suite: Suite; readonly agent: boolean }>,
    SuiteStoreError
  >;
  readonly addThread: (input: {
    readonly suiteId: SuiteId;
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
    readonly source: SuiteThreadSource;
  }) => Effect.Effect<Suite, SuiteInputError | SuiteNotFoundError | SuiteStoreError>;
  readonly removeThread: (input: {
    readonly suiteId: SuiteId;
    readonly environmentId?: EnvironmentId;
    readonly threadId: ThreadId;
  }) => Effect.Effect<
    { readonly removed: boolean; readonly suite: Suite },
    SuiteNotFoundError | SuiteStoreError
  >;
  readonly readMemories: (input: {
    readonly suiteId: SuiteId;
    readonly query?: string;
  }) => Effect.Effect<ReadonlyArray<SuiteMemoryEntry>, SuiteNotFoundError | SuiteStoreError>;
  readonly writeMemory: (input: {
    readonly suiteId: SuiteId;
    readonly key: string;
    readonly text: string;
    readonly kind?: MaestroMemoryKind;
    readonly threadId?: ThreadId;
    /** When the write was made, for one that arrives from a linked machine; now when omitted. */
    readonly updatedAt?: string;
  }) => Effect.Effect<
    { readonly entry: SuiteMemoryEntry; readonly total: number },
    SuiteInputError | SuiteNotFoundError | SuiteStoreError
  >;
  readonly forgetMemory: (input: {
    readonly suiteId: SuiteId;
    readonly key: string;
    /** The thread that asked; absent when the user forgets from the UI. */
    readonly threadId?: ThreadId;
  }) => Effect.Effect<
    { readonly removed: boolean; readonly total: number },
    SuiteInputError | SuiteNotFoundError | SuiteStoreError
  >;
  readonly listArtifacts: (
    suiteId: SuiteId,
  ) => Effect.Effect<ReadonlyArray<SuiteArtifactSummary>, SuiteNotFoundError | SuiteStoreError>;
  readonly readArtifact: (input: {
    readonly suiteId: SuiteId;
    readonly name: string;
  }) => Effect.Effect<SuiteArtifact, SuiteInputError | SuiteNotFoundError | SuiteStoreError>;
  readonly writeArtifact: (input: {
    readonly suiteId: SuiteId;
    readonly name: string;
    readonly content: string;
    readonly expectedRevision?: number;
    readonly threadId?: ThreadId;
  }) => Effect.Effect<
    SuiteArtifact,
    SuiteInputError | SuiteArtifactConflictError | SuiteNotFoundError | SuiteStoreError
  >;
  readonly deleteArtifact: (input: {
    readonly suiteId: SuiteId;
    readonly name: string;
  }) => Effect.Effect<{ readonly removed: boolean }, SuiteNotFoundError | SuiteStoreError>;
}

export class SuiteService extends Context.Service<SuiteService, SuiteServiceShape>()(
  "kcode/suite/SuiteService",
) {}

const SUITE_INPUT_REASON =
  "A Suite needs a title of 1-80 characters, a goal of at most 2000, and instructions of at most 3000.";
export const SUITE_MEMORY_INPUT_REASON =
  "A Suite memory needs a key of 1-64 characters and text of 1-600 characters.";
const SUITE_ARTIFACT_NAME_REASON = `An artifact needs a name of 1-${SUITE_ARTIFACT_NAME_MAX_LENGTH} characters.`;
const SUITE_ARTIFACT_CONTENT_REASON = `An artifact can hold at most ${SUITE_ARTIFACT_CONTENT_MAX_LENGTH} characters.`;

const decodeSuiteCreate = Schema.decodeUnknownEffect(SuiteCreateInput);
const decodeSuiteUpdate = Schema.decodeUnknownEffect(SuiteUpdateInput);
const decodeArtifactName = Schema.decodeUnknownEffect(SuiteArtifactName);
const decodeArtifactContent = Schema.decodeUnknownEffect(SuiteArtifactContent);
export const decodeMemoryWrite = Schema.decodeUnknownEffect(
  Schema.Struct({
    key: MaestroMemoryKey,
    text: MaestroMemoryText,
    kind: MaestroMemoryKind,
  }),
);

interface SuiteRow {
  readonly suiteId: string;
  readonly title: string;
  readonly goal: string;
  readonly instructions: string;
  readonly color: string;
  readonly coordinatorThreadId: string;
  readonly createdAt: string;
  readonly archivedAt: string | null;
}

interface MemberRow {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly source: string;
  readonly addedAt: string;
  readonly settled: number | null;
}

interface ArtifactSummaryRow {
  readonly name: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
  readonly size: number;
}

interface ArtifactRow extends ArtifactSummaryRow {
  readonly content: string;
}

interface MemoryRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
}

interface CountRow {
  readonly count: number;
}

interface IdRow {
  readonly id: string;
}

const toSuiteThread = (row: MemberRow): SuiteThread => ({
  environmentId: EnvironmentId.make(row.environmentId),
  threadId: ThreadId.make(row.threadId),
  title: row.title,
  source: row.source === "adopted" ? "adopted" : "launched",
  addedAt: row.addedAt,
  ...(row.settled === 1 ? { settled: true } : {}),
});

const toArtifactSummary = (row: ArtifactSummaryRow): SuiteArtifactSummary => ({
  name: row.name,
  revision: row.revision,
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
  size: row.size,
});

const toArtifact = (row: ArtifactRow): SuiteArtifact => ({
  ...toArtifactSummary(row),
  content: row.content,
});

export const toMemoryKind = (value: string): MaestroMemoryKind =>
  value === "preference" || value === "project" || value === "thread" ? value : "fact";

const isSuiteColor = Schema.is(SuiteColor);

const toSuiteColor = (value: string): SuiteColor => (isSuiteColor(value) ? value : "blue");

const toMemoryEntry = (row: MemoryRow): SuiteMemoryEntry => ({
  key: row.key,
  text: row.text,
  kind: toMemoryKind(row.kind),
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
});

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  const projects = yield* ProjectService.ProjectService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;

  const workspaceRoot = path.join(serverConfig.baseDir, SUITES_WORKSPACE_DIRNAME);
  const createPermit = yield* Semaphore.make(1);
  const memoryPermit = yield* Semaphore.make(1);
  const artifactPermit = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.unbounded<SuitesSnapshot>();
  const resolveModelSelection = makeResolveModelSelection({ serverSettings, providerRegistry });

  const storeError = (operation: SuiteStoreError["operation"]) => (cause: unknown) =>
    new SuiteStoreError({ operation, cause });

  const loadMembers = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const localEnvironmentId = yield* environment.getEnvironmentId;
    const rows = yield* sql<MemberRow>`
      SELECT st.environment_id AS "environmentId", st.thread_id AS "threadId", st.title,
             st.source, st.added_at AS "addedAt",
             json_extract(t.payload_json, '$.settledOverride') = 'settled' AS "settled"
      FROM suite_threads AS st
      LEFT JOIN orchestration_v2_projection_threads AS t
        ON t.thread_id = st.thread_id AND st.environment_id = ${localEnvironmentId}
      WHERE st.suite_id = ${suiteId}
      ORDER BY st.added_at, st.rowid
    `;
    return rows.map(toSuiteThread);
  });

  const loadArtifactSummaries = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<ArtifactSummaryRow>`
      SELECT name, revision, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", length(content) AS size
      FROM suite_artifacts
      WHERE suite_id = ${suiteId}
      ORDER BY name
    `;
    return rows.map(toArtifactSummary);
  });

  const countMemories = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<CountRow>`
      SELECT COUNT(*) AS "count" FROM suite_memories WHERE suite_id = ${suiteId}
    `;
    return rows[0]?.count ?? 0;
  });

  const toSuite = Effect.fnUntraced(function* (row: SuiteRow) {
    const suiteId = SuiteId.make(row.suiteId);
    return {
      id: suiteId,
      title: row.title,
      goal: row.goal,
      instructions: row.instructions,
      color: toSuiteColor(row.color),
      coordinatorThreadId: ThreadId.make(row.coordinatorThreadId),
      createdAt: row.createdAt,
      archivedAt: row.archivedAt,
      members: yield* loadMembers(suiteId),
      artifacts: yield* loadArtifactSummaries(suiteId),
      memoryCount: yield* countMemories(suiteId),
    } satisfies Suite;
  });

  const loadAllSuites = Effect.gen(function* () {
    const rows = yield* sql<SuiteRow>`
      SELECT suite_id AS "suiteId", title, goal, instructions, color,
             coordinator_thread_id AS "coordinatorThreadId",
             created_at AS "createdAt", archived_at AS "archivedAt"
      FROM suites
      ORDER BY created_at DESC, rowid DESC
    `;
    return yield* Effect.forEach(rows, toSuite);
  });

  const readSuite = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<SuiteRow>`
      SELECT suite_id AS "suiteId", title, goal, instructions, color,
             coordinator_thread_id AS "coordinatorThreadId",
             created_at AS "createdAt", archived_at AS "archivedAt"
      FROM suites
      WHERE suite_id = ${suiteId}
    `;
    const row = rows[0];
    return row === undefined ? Option.none<Suite>() : Option.some(yield* toSuite(row));
  });

  const publish = Effect.gen(function* () {
    const suites = yield* loadAllSuites;
    yield* PubSub.publish(changesPubSub, { suites } satisfies SuitesSnapshot);
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Publishing the Suites snapshot failed", { cause }),
    ),
    Effect.withSpan("SuiteService.publish"),
  );

  const list: SuiteServiceShape["list"] = loadAllSuites.pipe(
    Effect.mapError(storeError("list")),
    Effect.withSpan("SuiteService.list"),
  );

  const changes: SuiteServiceShape["changes"] = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the snapshot is read, so no change can fall between the two.
      const subscription = yield* PubSub.subscribe(changesPubSub);
      const suites = yield* loadAllSuites;
      return Stream.concat(Stream.succeed({ suites }), Stream.fromSubscription(subscription));
    }),
  ).pipe(Stream.mapError(storeError("list")));

  const get: SuiteServiceShape["get"] = Effect.fn("SuiteService.get")(function* (suiteId) {
    const suite = yield* readSuite(suiteId).pipe(Effect.mapError(storeError("read")));
    if (Option.isNone(suite)) {
      return yield* new SuiteNotFoundError({ suiteId });
    }
    return suite.value;
  });

  const readProject = projects
    .getById(SUITES_PROJECT_ID, { includeDeleted: true })
    .pipe(Effect.mapError(storeError("create")));

  const ensureProject = Effect.fn("SuiteService.ensureProject")(function* (
    defaultModelSelection: ModelSelection,
  ) {
    const existing = yield* readProject;
    if (Option.isSome(existing)) {
      if (existing.value.deletedAt !== null) {
        return yield* new SuiteInputError({
          reason: "The Suites project was deleted. Recreate it to use Suites again.",
        });
      }
      return;
    }

    yield* workspacePaths
      .normalizeWorkspaceRoot(workspaceRoot, { createIfMissing: true })
      .pipe(Effect.mapError(storeError("create")));

    yield* projects
      .create({
        commandId: CommandId.make(yield* randomUuidV4),
        projectId: SUITES_PROJECT_ID,
        title: SUITES_PROJECT_TITLE,
        workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection,
      })
      .pipe(
        // A concurrent create may have committed the project between the read above and this call.
        Effect.catchTags({ ProjectInvalidError: () => Effect.void }),
        Effect.mapError(storeError("create")),
      );

    const created = yield* readProject;
    if (Option.isNone(created) || created.value.deletedAt !== null) {
      return yield* new SuiteStoreError({
        operation: "create",
        cause: new Error("The Suites project could not be created."),
      });
    }
  });

  const create: SuiteServiceShape["create"] = Effect.fn("SuiteService.create")(function* (input) {
    const decoded = yield* decodeSuiteCreate(input).pipe(
      Effect.mapError(() => new SuiteInputError({ reason: SUITE_INPUT_REASON })),
    );
    const settings = yield* serverSettings.getSettings.pipe(Effect.mapError(storeError("read")));
    const modelSelection = yield* resolveModelSelection(
      decoded.modelSelection ?? settings.suiteModelSelection,
      "No provider is ready to run a Suite.",
    ).pipe(Effect.mapError((cause) => new SuiteInputError({ reason: cause.message })));

    return yield* createPermit.withPermits(1)(
      Effect.gen(function* () {
        yield* ensureProject(modelSelection);
        const suiteId = SuiteId.make(yield* randomUuidV4);
        const threadId = ThreadId.make(yield* randomUuidV4);
        yield* threads
          .dispatch({
            type: "thread.create",
            createdBy: "system",
            creationSource: "server",
            commandId: CommandId.make(yield* randomUuidV4),
            threadId,
            projectId: SUITES_PROJECT_ID,
            title: decoded.title,
            titleRenamed: true,
            modelSelection,
            runtimeMode: MAESTRO_RUNTIME_MODE,
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            branch: null,
            worktreePath: null,
          })
          .pipe(Effect.mapError(storeError("create")));

        const createdAt = yield* nowIso;
        yield* sql`
          INSERT INTO suites
            (suite_id, title, goal, color, coordinator_thread_id, created_at, archived_at)
          VALUES
            (${suiteId}, ${decoded.title}, ${decoded.goal ?? ""}, ${decoded.color ?? "blue"},
             ${threadId}, ${createdAt}, NULL)
        `.pipe(Effect.mapError(storeError("create")));

        yield* publish;
        yield* Effect.logInfo("Suite created", { suiteId, threadId });
        return yield* get(suiteId);
      }),
    );
  });

  const update: SuiteServiceShape["update"] = Effect.fn("SuiteService.update")(function* (input) {
    const decoded = yield* decodeSuiteUpdate(input).pipe(
      Effect.mapError(() => new SuiteInputError({ reason: SUITE_INPUT_REASON })),
    );
    const current = yield* get(decoded.suiteId);
    const title = decoded.title ?? current.title;
    const goal = decoded.goal ?? current.goal;
    const instructions = decoded.instructions ?? current.instructions;
    const color = decoded.color ?? current.color;
    const archivedAt =
      decoded.archived === undefined
        ? current.archivedAt
        : decoded.archived
          ? (current.archivedAt ?? (yield* nowIso))
          : null;
    if (
      title === current.title &&
      goal === current.goal &&
      instructions === current.instructions &&
      color === current.color &&
      archivedAt === current.archivedAt
    ) {
      return current;
    }

    yield* sql`
      UPDATE suites
      SET title = ${title}, goal = ${goal}, instructions = ${instructions}, color = ${color},
          archived_at = ${archivedAt}
      WHERE suite_id = ${input.suiteId}
    `.pipe(Effect.mapError(storeError("update")));

    if (title !== current.title) {
      // A Suite whose agent chat was deleted still renames: the row is what a client reads.
      yield* threads
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make(yield* randomUuidV4),
          threadId: current.coordinatorThreadId,
          title,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("renaming a Suite's agent chat failed", {
              suiteId: current.id,
              threadId: current.coordinatorThreadId,
              cause,
            }),
          ),
        );
    }

    yield* publish;
    return yield* get(decoded.suiteId);
  });

  const suiteIdOfCoordinator = Effect.fnUntraced(function* (threadId: ThreadId) {
    const rows = yield* sql<IdRow>`
      SELECT suite_id AS "id" FROM suites WHERE coordinator_thread_id = ${threadId}
    `;
    return Option.map(Option.fromUndefinedOr(rows[0]), (row) => SuiteId.make(row.id));
  });

  const suiteOfCoordinator: SuiteServiceShape["suiteOfCoordinator"] = Effect.fn(
    "SuiteService.suiteOfCoordinator",
  )(
    function* (threadId) {
      const suiteId = yield* suiteIdOfCoordinator(threadId);
      if (Option.isNone(suiteId)) return Option.none<Suite>();
      return yield* readSuite(suiteId.value);
    },
    Effect.mapError(storeError("read")),
  );

  const suiteIdOfMember = Effect.fnUntraced(function* (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) {
    const rows = yield* sql<IdRow>`
      SELECT suite_id AS "id"
      FROM suite_threads
      WHERE environment_id = ${environmentId} AND thread_id = ${threadId}
    `;
    return Option.map(Option.fromUndefinedOr(rows[0]), (row) => SuiteId.make(row.id));
  });

  const suiteOfThread: SuiteServiceShape["suiteOfThread"] = Effect.fn("SuiteService.suiteOfThread")(
    function* (input) {
      const coordinator = yield* suiteOfCoordinator(input.threadId);
      if (Option.isSome(coordinator)) {
        return Option.some({ suite: coordinator.value, agent: true });
      }
      const environmentId = input.environmentId ?? (yield* environment.getEnvironmentId);
      const suiteId = yield* suiteIdOfMember(environmentId, input.threadId).pipe(
        Effect.mapError(storeError("read")),
      );
      if (Option.isNone(suiteId)) return Option.none<{ suite: Suite; agent: boolean }>();
      const suite = yield* readSuite(suiteId.value).pipe(Effect.mapError(storeError("read")));
      return Option.map(suite, (value) => ({ suite: value, agent: false }));
    },
  );

  /** The refusal a thread already in another Suite gets, from the check or from a lost race. */
  const alreadyInSuite = Effect.fnUntraced(function* (memberSuiteId: SuiteId) {
    const other = yield* readSuite(memberSuiteId).pipe(Effect.mapError(storeError("read")));
    const otherTitle = Option.match(other, {
      onNone: () => memberSuiteId,
      onSome: (value) => value.title,
    });
    return yield* new SuiteInputError({
      reason: `That thread is already in the Suite '${otherTitle}'.`,
    });
  });

  const addThread: SuiteServiceShape["addThread"] = Effect.fn("SuiteService.addThread")(
    function* (input) {
      const suite = yield* get(input.suiteId);
      const environmentId = input.environmentId ?? (yield* environment.getEnvironmentId);
      const coordinatorSuiteId = yield* suiteIdOfCoordinator(input.threadId).pipe(
        Effect.mapError(storeError("read")),
      );
      if (Option.isSome(coordinatorSuiteId)) {
        return yield* new SuiteInputError({
          reason: "That thread is a Suite agent, so it cannot join a Suite.",
        });
      }
      const memberSuiteId = yield* suiteIdOfMember(environmentId, input.threadId).pipe(
        Effect.mapError(storeError("read")),
      );
      if (Option.isSome(memberSuiteId)) {
        if (memberSuiteId.value === input.suiteId) {
          return suite;
        }
        return yield* alreadyInSuite(memberSuiteId.value);
      }

      // Two adds of one thread race here, and the primary key decides: the loser reads where the
      // thread went and says the same sentence as the check above.
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES (
          ${input.suiteId}, ${environmentId}, ${input.threadId}, ${input.title.trim()},
          ${input.source}, ${yield* nowIso}
        )
        ON CONFLICT (environment_id, thread_id) DO NOTHING
      `.pipe(Effect.mapError(storeError("add-thread")));

      const stored = yield* suiteIdOfMember(environmentId, input.threadId).pipe(
        Effect.mapError(storeError("read")),
      );
      if (Option.isSome(stored) && stored.value !== input.suiteId) {
        return yield* alreadyInSuite(stored.value);
      }

      yield* publish;
      return yield* get(input.suiteId);
    },
  );

  const removeThread: SuiteServiceShape["removeThread"] = Effect.fn("SuiteService.removeThread")(
    function* (input) {
      const suite = yield* get(input.suiteId);
      const environmentId = input.environmentId ?? (yield* environment.getEnvironmentId);
      const removed = yield* sql<{ readonly threadId: string }>`
        DELETE FROM suite_threads
        WHERE suite_id = ${input.suiteId}
          AND environment_id = ${environmentId}
          AND thread_id = ${input.threadId}
        RETURNING thread_id AS "threadId"
      `.pipe(Effect.mapError(storeError("remove-thread")));
      if (removed.length > 0) {
        yield* publish;
        return { removed: true, suite: yield* get(input.suiteId) };
      }
      return { removed: false, suite };
    },
  );

  const readAllMemories = (suiteId: SuiteId) =>
    sql<MemoryRow>`
      SELECT key, text, kind, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId"
      FROM suite_memories
      WHERE suite_id = ${suiteId}
      ORDER BY updated_at DESC, rowid DESC
    `.pipe(Effect.map((rows) => rows.map(toMemoryEntry)));

  /**
   * A preference the Suite agent saved is the user's decision. Another thread proposes a change
   * under its own key instead of replacing or forgetting it; the user and the agent still can.
   */
  const refuseOverOwnerDecision = (
    suite: Suite,
    existing: SuiteMemoryEntry | undefined,
    threadId: ThreadId | undefined,
  ) =>
    existing !== undefined &&
    existing.kind === "preference" &&
    existing.updatedByThreadId === suite.coordinatorThreadId &&
    threadId !== undefined &&
    threadId !== suite.coordinatorThreadId
      ? Effect.fail(
          new SuiteInputError({
            reason: `"${existing.key}" is an owner decision. Do not replace it; propose a change under a new key, such as ${existing.key}-proposal.`,
          }),
        )
      : Effect.void;

  const readMemories: SuiteServiceShape["readMemories"] = Effect.fn("SuiteService.readMemories")(
    function* (input) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      const entries = yield* readAllMemories(input.suiteId).pipe(
        Effect.mapError(storeError("read-memory")),
      );
      const query = input.query?.trim().toLowerCase();
      if (query === undefined || query.length === 0) return entries;
      return entries.filter(
        (entry) =>
          entry.key.toLowerCase().includes(query) || entry.text.toLowerCase().includes(query),
      );
    },
  );

  const writeMemory: SuiteServiceShape["writeMemory"] = Effect.fn("SuiteService.writeMemory")(
    function* (input) {
      const suite = yield* get(input.suiteId);
      const decoded = yield* decodeMemoryWrite({
        key: input.key.trim().toLowerCase(),
        text: input.text.trim(),
        kind: input.kind ?? "fact",
      }).pipe(Effect.mapError(() => new SuiteInputError({ reason: SUITE_MEMORY_INPUT_REASON })));

      return yield* memoryPermit.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readAllMemories(input.suiteId).pipe(
            Effect.mapError(storeError("write-memory")),
          );
          const existing = current.find((entry) => entry.key === decoded.key);
          yield* refuseOverOwnerDecision(suite, existing, input.threadId);
          // Nothing is evicted: a new key waits until someone forgets one.
          if (existing === undefined && current.length >= SUITE_MEMORY_MAX_ENTRIES) {
            return yield* new SuiteInputError({
              reason: memoryFullReason("Suite", SUITE_MEMORY_MAX_ENTRIES, current),
            });
          }
          const entry = {
            ...decoded,
            updatedAt: input.updatedAt ?? (yield* nowIso),
            updatedByThreadId: input.threadId ?? null,
          } satisfies SuiteMemoryEntry;
          yield* sql`
            INSERT INTO suite_memories
              (suite_id, key, text, kind, updated_at, updated_by_thread_id)
            VALUES (
              ${input.suiteId}, ${entry.key}, ${entry.text}, ${entry.kind}, ${entry.updatedAt},
              ${entry.updatedByThreadId}
            )
            ON CONFLICT (suite_id, key) DO UPDATE
              SET text = excluded.text, kind = excluded.kind, updated_at = excluded.updated_at,
                  updated_by_thread_id = excluded.updated_by_thread_id
          `.pipe(Effect.mapError(storeError("write-memory")));
          const total = yield* countMemories(input.suiteId).pipe(
            Effect.mapError(storeError("write-memory")),
          );
          yield* publish;
          return { entry, total };
        }),
      );
    },
  );

  const forgetMemory: SuiteServiceShape["forgetMemory"] = Effect.fn("SuiteService.forgetMemory")(
    function* (input) {
      const suite = yield* get(input.suiteId);
      const key = input.key.trim().toLowerCase();
      return yield* memoryPermit.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readAllMemories(input.suiteId).pipe(
            Effect.mapError(storeError("forget-memory")),
          );
          yield* refuseOverOwnerDecision(
            suite,
            current.find((entry) => entry.key === key),
            input.threadId,
          );
          const removed = yield* sql<{ readonly key: string }>`
            DELETE FROM suite_memories
            WHERE suite_id = ${input.suiteId} AND key = ${key}
            RETURNING key
          `.pipe(Effect.mapError(storeError("forget-memory")));
          const total = yield* countMemories(input.suiteId).pipe(
            Effect.mapError(storeError("forget-memory")),
          );
          if (removed.length > 0) yield* publish;
          return { removed: removed.length > 0, total };
        }),
      );
    },
  );

  const listArtifacts: SuiteServiceShape["listArtifacts"] = Effect.fn("SuiteService.listArtifacts")(
    function* (suiteId) {
      yield* get(suiteId).pipe(Effect.asVoid);
      return yield* loadArtifactSummaries(suiteId).pipe(
        Effect.mapError(storeError("read-artifact")),
      );
    },
  );

  const readArtifactRow = Effect.fnUntraced(function* (suiteId: SuiteId, name: string) {
    const rows = yield* sql<ArtifactRow>`
      SELECT name, content, revision, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId", length(content) AS size
      FROM suite_artifacts
      WHERE suite_id = ${suiteId} AND name = ${name}
    `;
    return Option.fromUndefinedOr(rows[0]);
  });

  const readArtifact: SuiteServiceShape["readArtifact"] = Effect.fn("SuiteService.readArtifact")(
    function* (input) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      const name = input.name.trim();
      const row = yield* readArtifactRow(input.suiteId, name).pipe(
        Effect.mapError(storeError("read-artifact")),
      );
      if (Option.isNone(row)) {
        return yield* new SuiteInputError({ reason: `No artifact named '${name}'.` });
      }
      return toArtifact(row.value);
    },
  );

  const writeArtifact: SuiteServiceShape["writeArtifact"] = Effect.fn("SuiteService.writeArtifact")(
    function* (input) {
      yield* get(input.suiteId).pipe(Effect.asVoid);
      const name = yield* decodeArtifactName(input.name.trim()).pipe(
        Effect.mapError(() => new SuiteInputError({ reason: SUITE_ARTIFACT_NAME_REASON })),
      );
      const content = yield* decodeArtifactContent(input.content).pipe(
        Effect.mapError(() => new SuiteInputError({ reason: SUITE_ARTIFACT_CONTENT_REASON })),
      );

      return yield* artifactPermit.withPermits(1)(
        Effect.gen(function* () {
          const existing = yield* readArtifactRow(input.suiteId, name).pipe(
            Effect.mapError(storeError("write-artifact")),
          );
          const currentRevision = Option.match(existing, {
            onNone: () => 0,
            onSome: (row) => row.revision,
          });
          if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
            return yield* new SuiteArtifactConflictError({ artifactName: name, currentRevision });
          }

          const updatedAt = yield* nowIso;
          const threadId = input.threadId ?? null;
          if (Option.isNone(existing)) {
            const rows = yield* sql<CountRow>`
              SELECT COUNT(*) AS "count" FROM suite_artifacts WHERE suite_id = ${input.suiteId}
            `.pipe(Effect.mapError(storeError("write-artifact")));
            if ((rows[0]?.count ?? 0) >= SUITE_ARTIFACT_MAX_COUNT) {
              return yield* new SuiteInputError({
                reason: `This Suite already has ${SUITE_ARTIFACT_MAX_COUNT} artifacts, so '${name}' was not added. Delete one first.`,
              });
            }
            yield* sql`
              INSERT INTO suite_artifacts
                (suite_id, name, content, revision, updated_at, updated_by_thread_id)
              VALUES (${input.suiteId}, ${name}, ${content}, 1, ${updatedAt}, ${threadId})
            `.pipe(Effect.mapError(storeError("write-artifact")));
          } else {
            yield* sql`
              UPDATE suite_artifacts
              SET content = ${content}, revision = ${currentRevision + 1},
                  updated_at = ${updatedAt}, updated_by_thread_id = ${threadId}
              WHERE suite_id = ${input.suiteId} AND name = ${name}
            `.pipe(Effect.mapError(storeError("write-artifact")));
          }

          yield* publish;
          return yield* readArtifact({ suiteId: input.suiteId, name });
        }),
      );
    },
  );

  const deleteArtifact: SuiteServiceShape["deleteArtifact"] = Effect.fn(
    "SuiteService.deleteArtifact",
  )(function* (input) {
    yield* get(input.suiteId).pipe(Effect.asVoid);
    // The same permit as a write, so a delete cannot land between a caller's read and its save.
    return yield* artifactPermit.withPermits(1)(
      Effect.gen(function* () {
        const removed = yield* sql<{ readonly name: string }>`
          DELETE FROM suite_artifacts
          WHERE suite_id = ${input.suiteId} AND name = ${input.name.trim()}
          RETURNING name
        `.pipe(Effect.mapError(storeError("delete-artifact")));
        if (removed.length === 0) return { removed: false };
        yield* publish;
        return { removed: true };
      }),
    );
  });

  return {
    list,
    changes,
    get,
    create,
    update,
    suiteOfCoordinator,
    suiteOfThread,
    addThread,
    removeThread,
    readMemories,
    writeMemory,
    forgetMemory,
    listArtifacts,
    readArtifact,
    writeArtifact,
    deleteArtifact,
  } satisfies SuiteServiceShape;
});

export const layer = Layer.effect(SuiteService, make);
