/**
 * Per-project knowledge: memory, Artifacts and wiki settings stored per machine, with one change
 * stream and a portable snapshot export/import for teleporting a project's knowledge.
 */
import {
  type MaestroMemoryKind,
  type ProjectArtifact,
  type ProjectArtifactSummary,
  ProjectId,
  ProjectKnowledgeErrorCode,
  type ProjectKnowledgeImportMode,
  type ProjectKnowledgeSnapshot,
  type ProjectKnowledgeSnapshotImportResult,
  type ProjectKnowledgeSnapshotInspection,
  type ProjectKnowledgeSummary,
  type ProjectKnowledgeWikiSchedule,
  type ProjectMemoryEntry,
  type ProjectMemoryOrigin,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  SUITE_MEMORY_MAX_ENTRIES,
  SuiteArtifactContent,
  SuiteArtifactName,
  ThreadId,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { decodeMemoryWrite, ownerForgetRefusal, proposalKeyOf } from "../suite/SuiteService.ts";
import {
  normalizeProjectArtifactName,
  normalizeProjectMemoryKey,
} from "./ProjectKnowledgeIdentifiers.ts";
import {
  exportProjectKnowledgeSnapshot,
  importProjectKnowledgeSnapshot,
  inspectProjectKnowledgeSnapshot,
} from "./ProjectKnowledgeSnapshot.ts";
import * as Store from "./ProjectKnowledgeStore.ts";

export class ProjectKnowledgeNotFoundError extends Schema.TaggedError<ProjectKnowledgeNotFoundError>()(
  "ProjectKnowledgeNotFoundError",
  {
    projectId: ProjectId,
  },
) {
  override get message(): string {
    return "That project no longer exists.";
  }
}

/** A plain sentence, safe to hand back to an agent or a person. */
export class ProjectKnowledgeInputError extends Schema.TaggedError<ProjectKnowledgeInputError>()(
  "ProjectKnowledgeInputError",
  {
    reason: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

export class ProjectKnowledgeStoreError extends Schema.TaggedError<ProjectKnowledgeStoreError>()(
  "ProjectKnowledgeStoreError",
  {
    operation: Schema.Literals([
      "project",
      "read-memory",
      "write-memory",
      "forget-memory",
      "read-artifact",
      "write-artifact",
      "delete-artifact",
      "list-artifact",
      "read-settings",
      "write-settings",
      "export-snapshot",
      "inspect-snapshot",
      "import-snapshot",
    ]),
    cause: Schema.Defect(),
  },
) {}

export class ProjectKnowledgeSnapshotError extends Schema.TaggedError<ProjectKnowledgeSnapshotError>()(
  "ProjectKnowledgeSnapshotError",
  {
    code: ProjectKnowledgeErrorCode,
    reason: TrimmedNonEmptyString,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

type ProjectWikiSchedule = ProjectKnowledgeWikiSchedule;

interface ProjectKnowledgeSettings {
  readonly wikiEnabled: boolean;
  readonly wikiSchedule: ProjectWikiSchedule;
  readonly wikiAutoApply?: boolean;
}

const PROJECT_MEMORY_INPUT_REASON =
  "A project memory needs a key of 1-64 characters and text of 1-600 characters.";
const PROJECT_ARTIFACT_NAME_REASON = `An artifact needs a name of 1-${SUITE_ARTIFACT_NAME_MAX_LENGTH} characters.`;
const PROJECT_ARTIFACT_CONTENT_REASON = `An artifact can hold at most ${SUITE_ARTIFACT_CONTENT_MAX_LENGTH} characters.`;
const ARTIFACT_CHANGED_PREFIX = "The artifact changed";

const decodeArtifactName = Schema.decodeUnknownEffect(SuiteArtifactName);
const decodeArtifactContent = Schema.decodeUnknownEffect(SuiteArtifactContent);

const projectMemoryFullReason = (
  limit: number,
  entries: ReadonlyArray<ProjectMemoryEntry>,
): string => {
  const oldest = entries
    .filter((entry) => entry.kind !== "preference")
    .toSorted((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .slice(0, 5)
    .map((entry) => entry.key);
  const candidates =
    oldest.length === 0 ? "" : ` Oldest entries that are not preferences: ${oldest.join(", ")}.`;
  return `Project memory is full (${limit} entries). Forget an entry or update an existing key instead.${candidates}`;
};

const artifactConflictReason = (currentRevision: number): string =>
  `${ARTIFACT_CHANGED_PREFIX} (now revision ${currentRevision}). Read it again, merge, then write with expectedRevision ${currentRevision}.`;

export class ProjectKnowledge extends Context.Service<
  ProjectKnowledge,
  {
    readonly readMemories: (input: {
      readonly projectId: ProjectId;
      readonly query?: string;
    }) => Effect.Effect<
      ReadonlyArray<ProjectMemoryEntry>,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly listMemories: (input: {
      readonly projectId: ProjectId;
      readonly limit?: number;
      readonly offset?: number;
      readonly query?: string;
    }) => Effect.Effect<
      {
        readonly entries: ReadonlyArray<ProjectMemoryEntry>;
        readonly total: number;
        readonly hasMore: boolean;
      },
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly writeMemory: (input: {
      readonly projectId: ProjectId;
      readonly key: string;
      readonly text: string;
      readonly kind?: MaestroMemoryKind;
      readonly origin: ProjectMemoryOrigin;
      readonly threadId?: ThreadId;
    }) => Effect.Effect<
      {
        readonly entry: ProjectMemoryEntry;
        readonly total: number;
        /** Set when a member's change to an owner entry was kept as a proposal instead. */
        readonly proposalFor?: string;
      },
      ProjectKnowledgeInputError | ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly forgetMemory: (input: {
      readonly projectId: ProjectId;
      readonly key: string;
      readonly origin: ProjectMemoryOrigin;
      readonly threadId?: ThreadId;
    }) => Effect.Effect<
      { readonly removed: boolean; readonly total: number },
      ProjectKnowledgeInputError | ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly undoMemory: (input: {
      readonly projectId: ProjectId;
      readonly key: string;
    }) => Effect.Effect<
      { readonly entry: ProjectMemoryEntry | null },
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly listArtifacts: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ReadonlyArray<ProjectArtifactSummary>,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly readArtifact: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
    }) => Effect.Effect<
      ProjectArtifact,
      ProjectKnowledgeInputError | ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly writeArtifact: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
      readonly content: string;
      readonly expectedRevision?: number;
      readonly threadId?: ThreadId;
    }) => Effect.Effect<
      ProjectArtifact,
      ProjectKnowledgeInputError | ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly deleteArtifact: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
    }) => Effect.Effect<
      { readonly removed: boolean },
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly readSettings: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ProjectKnowledgeSettings,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly readSummary: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ProjectKnowledgeSummary,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeStoreError
    >;
    readonly changes: Stream.Stream<{ readonly projectId: ProjectId }>;
    readonly notify: (projectId: ProjectId) => Effect.Effect<void>;
    readonly exportSnapshot: (
      projectId: ProjectId,
    ) => Effect.Effect<
      ProjectKnowledgeSnapshot,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeSnapshotError | ProjectKnowledgeStoreError
    >;
    readonly inspectSnapshot: (input: {
      readonly snapshot: unknown;
      readonly targetProjectId: ProjectId;
    }) => Effect.Effect<
      ProjectKnowledgeSnapshotInspection,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeSnapshotError | ProjectKnowledgeStoreError
    >;
    readonly importSnapshot: (input: {
      readonly snapshot: unknown;
      readonly targetProjectId: ProjectId;
      readonly mode?: ProjectKnowledgeImportMode;
    }) => Effect.Effect<
      ProjectKnowledgeSnapshotImportResult,
      ProjectKnowledgeNotFoundError | ProjectKnowledgeSnapshotError | ProjectKnowledgeStoreError
    >;
  }
>()("kcode/projectKnowledge/ProjectKnowledge") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const changesPubSub = yield* PubSub.unbounded<{ readonly projectId: ProjectId }>();
  const revision = yield* Ref.make(0);
  const memoryPermit = yield* Semaphore.make(1);
  const artifactPermit = yield* Semaphore.make(1);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const storeError = (operation: ProjectKnowledgeStoreError["operation"]) => (cause: unknown) =>
    new ProjectKnowledgeStoreError({ operation, cause });

  const requireProject = Effect.fnUntraced(function* (projectId: ProjectId) {
    const project = yield* projects
      .get(projectId, { includeDeleted: true })
      .pipe(Effect.mapError(storeError("project")));
    if (Option.isNone(project) || project.value.deletedAt !== null) {
      return yield* new ProjectKnowledgeNotFoundError({ projectId });
    }
    return project.value;
  });

  const notify = Effect.fn("ProjectKnowledge.notify")(function* (projectId: ProjectId) {
    yield* Ref.update(revision, (value) => value + 1);
    yield* PubSub.publish(changesPubSub, { projectId });
  });

  const withSqlClient = <A, E>(
    effect: Effect.Effect<A, E, SqlClient.SqlClient | ProjectStore.ProjectStoreV2>,
  ) =>
    effect.pipe(
      Effect.provideService(SqlClient.SqlClient, sql),
      Effect.provideService(ProjectStore.ProjectStoreV2, projects),
    );

  const readMemories: ProjectKnowledge["Service"]["readMemories"] = Effect.fn(
    "ProjectKnowledge.readMemories",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    const entries = yield* Store.readMemoryEntries(sql, input.projectId).pipe(
      Effect.mapError(storeError("read-memory")),
    );
    const query = input.query?.trim().toLowerCase();
    if (query === undefined || query.length === 0) return entries;
    return entries.filter(
      (entry) =>
        entry.key.toLowerCase().includes(query) || entry.text.toLowerCase().includes(query),
    );
  });

  const listMemories: ProjectKnowledge["Service"]["listMemories"] = Effect.fn(
    "ProjectKnowledge.listMemories",
  )(function* (input) {
    const matching = yield* readMemories({
      projectId: input.projectId,
      ...(input.query === undefined ? {} : { query: input.query }),
    });
    const offset = Math.max(0, input.offset ?? 0);
    const page =
      input.limit === undefined
        ? matching.slice(offset)
        : matching.slice(offset, offset + input.limit);
    const keys = page.map((entry) => entry.key);
    const counts = yield* Store.readHistoryCounts(sql, input.projectId, keys).pipe(
      Effect.mapError(storeError("read-memory")),
    );
    return {
      entries: page.map((entry) => ({ ...entry, versions: counts.get(entry.key) ?? 0 })),
      total: matching.length,
      hasMore: offset + page.length < matching.length,
    };
  });

  const writeMemory: ProjectKnowledge["Service"]["writeMemory"] = Effect.fn(
    "ProjectKnowledge.writeMemory",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    const decoded = yield* decodeMemoryWrite({
      key: normalizeProjectMemoryKey(input.key),
      text: input.text.trim(),
      kind: input.kind ?? "fact",
    }).pipe(
      Effect.mapError(
        // oxlint-disable-next-line kcode/require-error-cause -- Input error carries a fixed reason for agents; no cause field.
        () => new ProjectKnowledgeInputError({ reason: PROJECT_MEMORY_INPUT_REASON }),
      ),
    );
    const origin = input.origin;

    return yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Store.readMemoryEntries(sql, input.projectId).pipe(
          Effect.mapError(storeError("write-memory")),
        );
        const existing = current.find((entry) => entry.key === decoded.key);
        // A member's change to the user's decision waits as a proposal under the proposal key.
        const proposal = existing?.origin === "owner" && origin === "member";
        const key = proposal ? proposalKeyOf(decoded.key) : decoded.key;
        const replaced = proposal ? current.find((entry) => entry.key === key) : existing;
        if (replaced === undefined && current.length >= SUITE_MEMORY_MAX_ENTRIES) {
          return yield* new ProjectKnowledgeInputError({
            reason: projectMemoryFullReason(SUITE_MEMORY_MAX_ENTRIES, current),
          });
        }
        const updatedAt = yield* nowIso;
        const entry = {
          key,
          text: decoded.text,
          kind: proposal ? "fact" : decoded.kind,
          origin,
          updatedAt,
          updatedByThreadId: input.threadId ?? null,
        } satisfies ProjectMemoryEntry;
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              if (replaced !== undefined) {
                yield* Store.archiveMemoryVersion(sql, input.projectId, replaced, updatedAt);
              }
              yield* Store.upsertMemoryEntry(sql, input.projectId, entry);
              yield* Store.deleteMemoryTombstone(sql, input.projectId, key);
            }),
          )
          .pipe(Effect.mapError(storeError("write-memory")));
        const total = yield* Store.countMemories(sql, input.projectId).pipe(
          Effect.mapError(storeError("write-memory")),
        );
        yield* notify(input.projectId);
        return proposal ? { entry, total, proposalFor: decoded.key } : { entry, total };
      }),
    );
  });

  const forgetMemory: ProjectKnowledge["Service"]["forgetMemory"] = Effect.fn(
    "ProjectKnowledge.forgetMemory",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    const key = normalizeProjectMemoryKey(input.key);
    const origin = input.origin;
    return yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Store.readMemoryEntries(sql, input.projectId).pipe(
          Effect.mapError(storeError("forget-memory")),
        );
        const existing = current.find((entry) => entry.key === key);
        if (existing?.origin === "owner" && origin === "member") {
          return yield* new ProjectKnowledgeInputError({ reason: ownerForgetRefusal(key) });
        }
        const at = yield* nowIso;
        const removed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const deleted = yield* Store.deleteMemoryEntry(sql, input.projectId, key);
              yield* Store.deleteMemoryHistory(sql, input.projectId, key);
              yield* Store.upsertMemoryTombstone(sql, input.projectId, key, at);
              return deleted;
            }),
          )
          .pipe(Effect.mapError(storeError("forget-memory")));
        const total = yield* Store.countMemories(sql, input.projectId).pipe(
          Effect.mapError(storeError("forget-memory")),
        );
        yield* notify(input.projectId);
        return { removed, total };
      }),
    );
  });

  const undoMemory: ProjectKnowledge["Service"]["undoMemory"] = Effect.fn(
    "ProjectKnowledge.undoMemory",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    const key = normalizeProjectMemoryKey(input.key);
    return yield* memoryPermit.withPermits(1)(
      Effect.gen(function* () {
        const restored = yield* sql
          .withTransaction(Store.restoreLatestMemoryVersion(sql, input.projectId, key))
          .pipe(Effect.mapError(storeError("write-memory")));
        yield* notify(input.projectId);
        return { entry: restored };
      }),
    );
  });

  const listArtifacts: ProjectKnowledge["Service"]["listArtifacts"] = Effect.fn(
    "ProjectKnowledge.listArtifacts",
  )(function* (projectId) {
    yield* requireProject(projectId).pipe(Effect.asVoid);
    return yield* Store.listArtifactSummaries(sql, projectId).pipe(
      Effect.mapError(storeError("list-artifact")),
    );
  });

  const readArtifact: ProjectKnowledge["Service"]["readArtifact"] = Effect.fn(
    "ProjectKnowledge.readArtifact",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    const name = normalizeProjectArtifactName(input.name);
    const artifact = yield* Store.readArtifactEntry(sql, input.projectId, name).pipe(
      Effect.mapError(storeError("read-artifact")),
    );
    if (artifact === undefined) {
      return yield* new ProjectKnowledgeInputError({ reason: `No artifact named '${name}'.` });
    }
    return artifact;
  });

  const writeArtifact: ProjectKnowledge["Service"]["writeArtifact"] = Effect.fn(
    "ProjectKnowledge.writeArtifact",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    const name = yield* decodeArtifactName(normalizeProjectArtifactName(input.name)).pipe(
      Effect.mapError(
        // oxlint-disable-next-line kcode/require-error-cause -- Input error carries a fixed reason for agents; no cause field.
        () => new ProjectKnowledgeInputError({ reason: PROJECT_ARTIFACT_NAME_REASON }),
      ),
    );
    const content = yield* decodeArtifactContent(input.content).pipe(
      Effect.mapError(
        // oxlint-disable-next-line kcode/require-error-cause -- Input error carries a fixed reason for agents; no cause field.
        () => new ProjectKnowledgeInputError({ reason: PROJECT_ARTIFACT_CONTENT_REASON }),
      ),
    );
    return yield* artifactPermit.withPermits(1)(
      Effect.gen(function* () {
        const updatedAt = yield* nowIso;
        const outcome = yield* sql
          .withTransaction(
            Store.writeArtifactEntry(sql, input.projectId, {
              name,
              content,
              threadId: input.threadId ?? null,
              updatedAt,
              ...(input.expectedRevision === undefined
                ? {}
                : { expectedRevision: input.expectedRevision }),
            }),
          )
          .pipe(Effect.mapError(storeError("write-artifact")));
        if (outcome.outcome === "conflict") {
          return yield* new ProjectKnowledgeInputError({
            reason: artifactConflictReason(outcome.currentRevision),
          });
        }
        if (outcome.outcome === "full") {
          return yield* new ProjectKnowledgeInputError({
            reason: `This project already has ${SUITE_ARTIFACT_MAX_COUNT} artifacts, so '${name}' was not added. Delete one first.`,
          });
        }
        yield* notify(input.projectId);
        return yield* readArtifact({ projectId: input.projectId, name });
      }),
    );
  });

  const deleteArtifact: ProjectKnowledge["Service"]["deleteArtifact"] = Effect.fn(
    "ProjectKnowledge.deleteArtifact",
  )(function* (input) {
    yield* requireProject(input.projectId).pipe(Effect.asVoid);
    return yield* artifactPermit.withPermits(1)(
      Effect.gen(function* () {
        const name = normalizeProjectArtifactName(input.name);
        const removed = yield* sql
          .withTransaction(Store.deleteArtifactEntry(sql, input.projectId, name))
          .pipe(Effect.mapError(storeError("delete-artifact")));
        yield* notify(input.projectId);
        return { removed };
      }),
    );
  });

  const readSettings: ProjectKnowledge["Service"]["readSettings"] = Effect.fn(
    "ProjectKnowledge.readSettings",
  )(function* (projectId) {
    yield* requireProject(projectId).pipe(Effect.asVoid);
    return yield* Store.readProjectKnowledgeSettings(sql, projectId).pipe(
      Effect.mapError(storeError("read-settings")),
    );
  });

  const readSummary: ProjectKnowledge["Service"]["readSummary"] = Effect.fn(
    "ProjectKnowledge.readSummary",
  )(function* (projectId) {
    yield* requireProject(projectId).pipe(Effect.asVoid);
    const settings = yield* Store.readProjectKnowledgeSettings(sql, projectId).pipe(
      Effect.mapError(storeError("read-settings")),
    );
    const memoryCount = yield* Store.countMemories(sql, projectId).pipe(
      Effect.mapError(storeError("read-memory")),
    );
    const artifacts = yield* Store.listArtifactSummaries(sql, projectId).pipe(
      Effect.mapError(storeError("list-artifact")),
    );
    return {
      projectId,
      memoryCount,
      artifacts,
      wikiEnabled: settings.wikiEnabled,
      wikiSchedule: settings.wikiSchedule,
      wikiAutoApply: settings.wikiAutoApply ?? false,
      revision: yield* Ref.get(revision),
    };
  });

  const exportSnapshot: ProjectKnowledge["Service"]["exportSnapshot"] = Effect.fn(
    "ProjectKnowledge.exportSnapshot",
  )(function* (projectId) {
    yield* requireProject(projectId).pipe(Effect.asVoid);
    return yield* withSqlClient(exportProjectKnowledgeSnapshot(projectId));
  });

  const inspectSnapshot: ProjectKnowledge["Service"]["inspectSnapshot"] = Effect.fn(
    "ProjectKnowledge.inspectSnapshot",
  )(function* (input) {
    yield* requireProject(input.targetProjectId).pipe(Effect.asVoid);
    return yield* withSqlClient(inspectProjectKnowledgeSnapshot(input));
  });

  const importSnapshot: ProjectKnowledge["Service"]["importSnapshot"] = Effect.fn(
    "ProjectKnowledge.importSnapshot",
  )(function* (input) {
    yield* requireProject(input.targetProjectId).pipe(Effect.asVoid);
    return yield* memoryPermit.withPermits(1)(
      artifactPermit.withPermits(1)(
        Effect.gen(function* () {
          const result = yield* withSqlClient(
            importProjectKnowledgeSnapshot({
              snapshot: input.snapshot,
              targetProjectId: input.targetProjectId,
              ...(input.mode === undefined ? {} : { mode: input.mode }),
            }),
          );
          yield* notify(input.targetProjectId);
          return result;
        }),
      ),
    );
  });

  return {
    readMemories,
    listMemories,
    writeMemory,
    forgetMemory,
    undoMemory,
    listArtifacts,
    readArtifact,
    writeArtifact,
    deleteArtifact,
    readSettings,
    readSummary,
    changes: Stream.fromPubSub(changesPubSub),
    notify,
    exportSnapshot,
    inspectSnapshot,
    importSnapshot,
  } satisfies ProjectKnowledge["Service"];
});

export const layer = Layer.effect(ProjectKnowledge, make);
