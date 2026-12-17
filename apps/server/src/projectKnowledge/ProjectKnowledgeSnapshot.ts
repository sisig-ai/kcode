/**
 * Portable export and import of a project's knowledge. Rows carry no project id, no workspace path
 * and no local auto-increment id, so the same bundle imports under any target project id.
 */
import {
  MaestroMemoryKey,
  MaestroMemoryKind,
  MaestroMemoryText,
  ProjectKnowledgeSnapshot as ProjectKnowledgeSnapshotSchema,
  type ProjectId,
  type ProjectKnowledgeImportMode,
  type ProjectKnowledgeSnapshot as ProjectKnowledgeSnapshotType,
  type ProjectKnowledgeSnapshotImportResult,
  type ProjectKnowledgeSnapshotInspection,
  ProjectMemoryOrigin,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  SUITE_MEMORY_MAX_ENTRIES,
} from "@kcode/contracts";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous SHA-256 over canonical JSON already in memory.
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { canonicalJson } from "../controlPlane/SuiteSnapshot.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { SUITE_MEMORY_HISTORY_VERSIONS } from "../suite/SuiteService.ts";
import {
  normalizeProjectArtifactName,
  normalizeProjectMemoryKey,
} from "./ProjectKnowledgeIdentifiers.ts";
import {
  ProjectKnowledgeNotFoundError,
  ProjectKnowledgeSnapshotError,
  ProjectKnowledgeStoreError,
} from "./ProjectKnowledge.ts";

export const PROJECT_KNOWLEDGE_SNAPSHOT_TABLES = [
  "project_knowledge",
  "project_memories",
  "project_memory_history",
  "project_memory_tombstones",
  "project_artifacts",
  "project_wiki_pages",
  "project_wiki_page_revisions",
  "project_wiki_claims",
  "project_wiki_source_state",
  "project_wiki_runs",
] as const;

type SnapshotTable = (typeof PROJECT_KNOWLEDGE_SNAPSHOT_TABLES)[number];

interface SnapshotColumn {
  readonly kind: "text" | "number";
  readonly notNull: boolean;
  readonly hasDefault: boolean;
}

type SnapshotColumns = ReadonlyMap<string, SnapshotColumn>;

const SNAPSHOT_TABLE_NAMES: ReadonlySet<string> = new Set(PROJECT_KNOWLEDGE_SNAPSHOT_TABLES);
const MEMORY_KEY_MAX_LENGTH = 64;
const MEMORY_TEXT_MAX_LENGTH = 600;

/** Primary-key columns, in name order, which keeps the digest stable. */
const ORDER_OF: Record<SnapshotTable, ReadonlyArray<string>> = {
  project_knowledge: ["project_id"],
  project_memories: ["key"],
  project_memory_history: ["key", "version"],
  project_memory_tombstones: ["key"],
  project_artifacts: ["name"],
  project_wiki_pages: ["page_id"],
  project_wiki_page_revisions: ["page_id", "revision"],
  project_wiki_claims: ["claim_id"],
  project_wiki_source_state: ["source_kind", "source_ref"],
  project_wiki_runs: ["run_id"],
};

const decodeSnapshot = Schema.decodeUnknownEffect(ProjectKnowledgeSnapshotSchema);
const isMemoryKey = Schema.is(MaestroMemoryKey);
const isMemoryText = Schema.is(MaestroMemoryText);
const isMemoryKind = Schema.is(MaestroMemoryKind);
const isMemoryOrigin = Schema.is(ProjectMemoryOrigin);

const quoted = (identifier: string): string => `"${identifier.replaceAll('"', '""')}"`;

const digestOf = (tables: ProjectKnowledgeSnapshotType["tables"]): string =>
  NodeCrypto.createHash("sha256").update(canonicalJson(tables)).digest("hex");

const decodeAndVerifySnapshot = Effect.fnUntraced(function* (snapshot: unknown) {
  const decoded = yield* decodeSnapshot(snapshot).pipe(
    Effect.mapError(
      () =>
        // oxlint-disable-next-line kcode/require-error-cause -- Snapshot error carries a fixed reason; no cause field.
        new ProjectKnowledgeSnapshotError({
          code: "malformed-snapshot",
          reason: "This project knowledge snapshot is not valid.",
        }),
    ),
  );
  if (digestOf(decoded.tables) !== decoded.digest) {
    return yield* new ProjectKnowledgeSnapshotError({
      code: "digest-mismatch",
      reason: "This project knowledge snapshot does not match its digest, so it was not imported.",
    });
  }
  return decoded;
});

const readTableColumns = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const columnsByTable = new Map<SnapshotTable, SnapshotColumns>();
  for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
    const columnRows = yield* sql.unsafe<{
      readonly name: string;
      readonly type: string;
      readonly notnull: number;
      readonly dflt_value: string | null;
    }>(`PRAGMA table_info(${quoted(table)})`);
    if (columnRows.length === 0) continue;
    columnsByTable.set(
      table,
      new Map(
        columnRows.map((row) => [
          row.name,
          {
            kind: row.type.toUpperCase().includes("INT") ? "number" : "text",
            notNull: row.notnull !== 0,
            hasDefault: row.dflt_value !== null,
          } satisfies SnapshotColumn,
        ]),
      ),
    );
  }
  return columnsByTable;
});

const validateMemoryRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Record<string, unknown>>,
) {
  if (rows.length > SUITE_MEMORY_MAX_ENTRIES) {
    return yield* new ProjectKnowledgeSnapshotError({
      code: "cap-exceeded",
      reason: `A project knowledge snapshot can hold at most ${SUITE_MEMORY_MAX_ENTRIES} memories.`,
    });
  }
  const keys = new Set<string>();
  for (const row of rows) {
    const key = row["key"];
    const text = row["text"];
    const kind = row["kind"];
    const origin = row["origin"];
    const updatedAt = row["updated_at"];
    const updatedByThreadId = row["updated_by_thread_id"];
    if (
      typeof key !== "string" ||
      typeof text !== "string" ||
      typeof kind !== "string" ||
      typeof origin !== "string" ||
      typeof updatedAt !== "string" ||
      (updatedByThreadId !== undefined &&
        updatedByThreadId !== null &&
        typeof updatedByThreadId !== "string")
    ) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot has a memory entry this server cannot read.",
      });
    }
    if (key.length > MEMORY_KEY_MAX_LENGTH || text.length > MEMORY_TEXT_MAX_LENGTH) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "cap-exceeded",
        reason: `A project memory needs a key of 1-${MEMORY_KEY_MAX_LENGTH} characters and text of 1-${MEMORY_TEXT_MAX_LENGTH} characters.`,
      });
    }
    if (
      !isMemoryKey(key) ||
      !isMemoryText(text) ||
      !isMemoryKind(kind) ||
      !isMemoryOrigin(origin)
    ) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot has a memory entry this server cannot read.",
      });
    }
    if (key !== normalizeProjectMemoryKey(key)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot has a memory key that is not in canonical form.",
      });
    }
    if (keys.has(key)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot repeats a memory key.",
      });
    }
    keys.add(key);
  }
});

const validateMemoryHistoryRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Record<string, unknown>>,
) {
  const versionsByKey = new Map<string, Set<number>>();
  for (const row of rows) {
    const key = row["key"];
    const version = row["version"];
    const text = row["text"];
    const kind = row["kind"];
    const origin = row["origin"];
    const updatedAt = row["updated_at"];
    const replacedAt = row["replaced_at"];
    const updatedByThreadId = row["updated_by_thread_id"];
    if (
      typeof key !== "string" ||
      typeof version !== "number" ||
      typeof text !== "string" ||
      typeof kind !== "string" ||
      typeof origin !== "string" ||
      typeof updatedAt !== "string" ||
      typeof replacedAt !== "string" ||
      (updatedByThreadId !== undefined &&
        updatedByThreadId !== null &&
        typeof updatedByThreadId !== "string")
    ) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason:
          "This project knowledge snapshot has a memory history entry this server cannot read.",
      });
    }
    if (key.length > MEMORY_KEY_MAX_LENGTH || text.length > MEMORY_TEXT_MAX_LENGTH) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "cap-exceeded",
        reason: `A project memory needs a key of 1-${MEMORY_KEY_MAX_LENGTH} characters and text of 1-${MEMORY_TEXT_MAX_LENGTH} characters.`,
      });
    }
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !isMemoryKey(key) ||
      !isMemoryText(text) ||
      !isMemoryKind(kind) ||
      !isMemoryOrigin(origin)
    ) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason:
          "This project knowledge snapshot has a memory history entry this server cannot read.",
      });
    }
    if (key !== normalizeProjectMemoryKey(key)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason:
          "This project knowledge snapshot has a memory history key that is not in canonical form.",
      });
    }
    const versions = versionsByKey.get(key) ?? new Set<number>();
    if (versions.has(version)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot repeats a memory history version.",
      });
    }
    versions.add(version);
    versionsByKey.set(key, versions);
    if (versions.size > SUITE_MEMORY_HISTORY_VERSIONS) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "cap-exceeded",
        reason: `A project memory keeps at most ${SUITE_MEMORY_HISTORY_VERSIONS} history versions.`,
      });
    }
  }
});

const validateMemoryTombstoneRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Record<string, unknown>>,
) {
  for (const row of rows) {
    const key = row["key"];
    const forgottenAt = row["forgotten_at"];
    if (
      typeof key !== "string" ||
      typeof forgottenAt !== "string" ||
      !isMemoryKey(key) ||
      key !== normalizeProjectMemoryKey(key)
    ) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot has a memory tombstone this server cannot read.",
      });
    }
  }
});

const validateArtifactRows = Effect.fnUntraced(function* (
  rows: ReadonlyArray<Record<string, unknown>>,
) {
  if (rows.length > SUITE_ARTIFACT_MAX_COUNT) {
    return yield* new ProjectKnowledgeSnapshotError({
      code: "cap-exceeded",
      reason: `A project knowledge snapshot can hold at most ${SUITE_ARTIFACT_MAX_COUNT} artifacts.`,
    });
  }
  const names = new Set<string>();
  for (const row of rows) {
    const name = row["name"];
    const content = row["content"];
    const revision = row["revision"];
    const updatedAt = row["updated_at"];
    const updatedByThreadId = row["updated_by_thread_id"];
    if (
      typeof name !== "string" ||
      typeof content !== "string" ||
      typeof revision !== "number" ||
      typeof updatedAt !== "string" ||
      (updatedByThreadId !== undefined &&
        updatedByThreadId !== null &&
        typeof updatedByThreadId !== "string")
    ) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot has an artifact this server cannot read.",
      });
    }
    if (name.length > SUITE_ARTIFACT_NAME_MAX_LENGTH) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "cap-exceeded",
        reason: `An artifact needs a name of 1-${SUITE_ARTIFACT_NAME_MAX_LENGTH} characters.`,
      });
    }
    if (content.length > SUITE_ARTIFACT_CONTENT_MAX_LENGTH) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "cap-exceeded",
        reason: `An artifact can hold at most ${SUITE_ARTIFACT_CONTENT_MAX_LENGTH} characters.`,
      });
    }
    if (name.trim().length === 0 || !Number.isInteger(revision) || revision < 1) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot has an artifact this server cannot read.",
      });
    }
    if (name !== normalizeProjectArtifactName(name)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason:
          "This project knowledge snapshot has an artifact name that is not in canonical form.",
      });
    }
    if (names.has(name)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot repeats an artifact name.",
      });
    }
    names.add(name);
  }
});

const validateSnapshot = Effect.fnUntraced(function* (
  decoded: ProjectKnowledgeSnapshotType,
  columnsByTable: ReadonlyMap<SnapshotTable, SnapshotColumns>,
) {
  for (const table of Object.keys(decoded.tables)) {
    if (!SNAPSHOT_TABLE_NAMES.has(table)) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason: "This project knowledge snapshot contains an unknown table name.",
      });
    }
  }
  for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
    const rows = decoded.tables[table];
    if (rows === undefined) continue;
    const columns = columnsByTable.get(table);
    if (columns === undefined) continue;
    for (const row of rows) {
      for (const [columnName, value] of Object.entries(row)) {
        const column = columns.get(columnName);
        if (column === undefined) {
          return yield* new ProjectKnowledgeSnapshotError({
            code: "malformed-snapshot",
            reason: "This project knowledge snapshot contains an unknown column name.",
          });
        }
        if (value === null) {
          if (column.notNull) {
            return yield* new ProjectKnowledgeSnapshotError({
              code: "malformed-snapshot",
              reason: "This project knowledge snapshot has a null value in a required column.",
            });
          }
          continue;
        }
        const matches =
          column.kind === "number"
            ? typeof value === "number" && Number.isInteger(value)
            : typeof value === "string";
        if (!matches) {
          return yield* new ProjectKnowledgeSnapshotError({
            code: "malformed-snapshot",
            reason: "This project knowledge snapshot has a column value this server cannot store.",
          });
        }
      }
      for (const [columnName, column] of columns) {
        if (columnName === "project_id" || !column.notNull || column.hasDefault) continue;
        if (!Object.hasOwn(row, columnName)) {
          return yield* new ProjectKnowledgeSnapshotError({
            code: "malformed-snapshot",
            reason: "This project knowledge snapshot is missing a required column value.",
          });
        }
      }
    }
  }
  const memoryRows = decoded.tables["project_memories"] ?? [];
  const historyRows = decoded.tables["project_memory_history"] ?? [];
  const tombstoneRows = decoded.tables["project_memory_tombstones"] ?? [];
  yield* validateMemoryRows(memoryRows);
  yield* validateMemoryHistoryRows(historyRows);
  yield* validateMemoryTombstoneRows(tombstoneRows);
  yield* validateArtifactRows(decoded.tables["project_artifacts"] ?? []);
  const liveKeys = new Set(memoryRows.map((row) => row["key"]));
  for (const row of tombstoneRows) {
    if (liveKeys.has(row["key"])) {
      return yield* new ProjectKnowledgeSnapshotError({
        code: "malformed-snapshot",
        reason:
          "This project knowledge snapshot holds the same key as both a memory and a tombstone.",
      });
    }
  }
});

const readMergeTargetState = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
) {
  const memoryRows = yield* sql<{ readonly key: string }>`
    SELECT key FROM project_memories WHERE project_id = ${projectId}
  `;
  const tombstoneRows = yield* sql<{ readonly key: string }>`
    SELECT key FROM project_memory_tombstones WHERE project_id = ${projectId}
  `;
  const artifactRows = yield* sql<{ readonly name: string }>`
    SELECT name FROM project_artifacts WHERE project_id = ${projectId}
  `;
  return {
    memoryKeys: new Set(memoryRows.map((row) => row.key)),
    tombstonedKeys: new Set(tombstoneRows.map((row) => row.key)),
    artifactNames: new Set(artifactRows.map((row) => row.name)),
  };
});

const planMerge = (
  tables: ProjectKnowledgeSnapshotType["tables"],
  target: {
    readonly memoryKeys: ReadonlySet<string>;
    readonly tombstonedKeys: ReadonlySet<string>;
    readonly artifactNames: ReadonlySet<string>;
  },
) => ({
  memories: (tables["project_memories"] ?? []).filter((row) => {
    const key = row["key"];
    return (
      typeof key === "string" && !target.memoryKeys.has(key) && !target.tombstonedKeys.has(key)
    );
  }),
  artifacts: (tables["project_artifacts"] ?? []).filter((row) => {
    const name = row["name"];
    return typeof name === "string" && !target.artifactNames.has(name);
  }),
});

const readExistingThreadIds = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  tables: ProjectKnowledgeSnapshotType["tables"],
) {
  const threadIds = new Set<string>();
  for (const rows of Object.values(tables)) {
    for (const row of rows) {
      const threadId = row["updated_by_thread_id"];
      if (typeof threadId === "string") threadIds.add(threadId);
    }
  }
  if (threadIds.size === 0) return new Set<string>();
  const existing = yield* sql<{ readonly threadId: string }>`
    SELECT thread_id AS "threadId"
    FROM orchestration_v2_projection_threads
    WHERE ${sql.in("thread_id", [...threadIds])}
  `;
  return new Set(existing.map((row) => row.threadId));
});

const applyFixUps = (
  table: SnapshotTable,
  columns: SnapshotColumns,
  row: Record<string, unknown>,
  existingThreadIds: ReadonlySet<string>,
) => {
  const fixed: Record<string, unknown> = { ...row };
  if (columns.has("updated_by_thread_id")) {
    const threadId = fixed["updated_by_thread_id"];
    if (typeof threadId === "string" && !existingThreadIds.has(threadId)) {
      fixed["updated_by_thread_id"] = null;
    }
  }
  if (table === "project_wiki_runs" && fixed["state"] === "claimed") {
    fixed["state"] = "failed";
    if (columns.has("summary")) fixed["summary"] = "Interrupted by a move.";
  }
  return fixed;
};

const insertRow = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  table: SnapshotTable,
  columns: SnapshotColumns,
  targetProjectId: ProjectId,
  row: Record<string, unknown>,
) {
  const present = [
    "project_id",
    ...Object.keys(row).filter((column) => column !== "project_id" && columns.has(column)),
  ];
  const values = present.map((column) =>
    column === "project_id" ? targetProjectId : (row[column] ?? null),
  );
  yield* sql.unsafe(
    `INSERT INTO ${quoted(table)} (${present.map(quoted).join(", ")}) VALUES (${present
      .map(() => "?")
      .join(", ")})`,
    values,
  );
});

export const exportProjectKnowledgeSnapshot = Effect.fn("ProjectKnowledgeSnapshot.export")(
  function* (projectId: ProjectId) {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const project = yield* projects
      .get(projectId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectKnowledgeStoreError({ operation: "export-snapshot", cause }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new ProjectKnowledgeNotFoundError({ projectId });
    }

    const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
            const rows = yield* sql.unsafe<Record<string, unknown>>(
              `SELECT * FROM ${quoted(table)} WHERE ${quoted("project_id")} = ? ORDER BY ${ORDER_OF[
                table
              ]
                .map(quoted)
                .join(", ")}`,
              [projectId],
            );
            tables[table] = rows.map((row) =>
              Object.fromEntries(Object.entries(row).filter(([column]) => column !== "project_id")),
            );
          }
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new ProjectKnowledgeStoreError({ operation: "export-snapshot", cause })),
        }),
      );

    const resolver = yield* Effect.serviceOption(
      RepositoryIdentityResolver.RepositoryIdentityResolver,
    );
    const repository = Option.isSome(resolver)
      ? yield* resolver.value.resolve(project.value.workspaceRoot).pipe(
          Effect.map((identity) =>
            identity === null ? null : { canonicalKey: identity.canonicalKey },
          ),
          Effect.orElseSucceed(() => null),
        )
      : null;

    return {
      version: 1 as const,
      kind: "project-knowledge" as const,
      // The bundle carries no local project identity, so it moves to any project id or machine.
      title: project.value.title,
      repository,
      exportedAt: DateTime.formatIso(yield* DateTime.now),
      tables,
      digest: digestOf(tables),
    } satisfies ProjectKnowledgeSnapshotType;
  },
);

export const inspectProjectKnowledgeSnapshot = Effect.fn("ProjectKnowledgeSnapshot.inspect")(
  function* (input: { readonly snapshot: unknown; readonly targetProjectId: ProjectId }) {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const decoded = yield* decodeAndVerifySnapshot(input.snapshot);
    const project = yield* projects
      .get(input.targetProjectId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectKnowledgeStoreError({ operation: "inspect-snapshot", cause }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new ProjectKnowledgeNotFoundError({ projectId: input.targetProjectId });
    }

    return yield* Effect.gen(function* () {
      const columnsByTable = yield* readTableColumns(sql);
      yield* validateSnapshot(decoded, columnsByTable);
      const state = yield* readMergeTargetState(sql, input.targetProjectId);
      const wikiRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM project_wiki_pages
        WHERE project_id = ${input.targetProjectId}
      `;
      const plan = planMerge(decoded.tables, state);
      return {
        title: decoded.title,
        repository: decoded.repository,
        exportedAt: decoded.exportedAt,
        incoming: {
          memories: decoded.tables["project_memories"]?.length ?? 0,
          artifacts: decoded.tables["project_artifacts"]?.length ?? 0,
          wikiPages: decoded.tables["project_wiki_pages"]?.length ?? 0,
        },
        current: {
          memories: state.memoryKeys.size,
          artifacts: state.artifactNames.size,
          wikiPages: wikiRows[0]?.count ?? 0,
        },
        merge: {
          memories: plan.memories.length,
          artifacts: plan.artifacts.length,
        },
      } satisfies ProjectKnowledgeSnapshotInspection;
    }).pipe(
      Effect.catchTags({
        SqlError: (cause) =>
          Effect.fail(new ProjectKnowledgeStoreError({ operation: "inspect-snapshot", cause })),
      }),
    );
  },
);

export const importProjectKnowledgeSnapshot = Effect.fn("ProjectKnowledgeSnapshot.import")(
  function* (input: {
    readonly snapshot: unknown;
    readonly targetProjectId: ProjectId;
    readonly mode?: ProjectKnowledgeImportMode;
  }) {
    const sql = yield* SqlClient.SqlClient;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const mode = input.mode ?? "replace";
    const decoded = yield* decodeAndVerifySnapshot(input.snapshot);
    const project = yield* projects
      .get(input.targetProjectId)
      .pipe(
        Effect.mapError(
          (cause) => new ProjectKnowledgeStoreError({ operation: "import-snapshot", cause }),
        ),
      );
    if (Option.isNone(project)) {
      return yield* new ProjectKnowledgeNotFoundError({ projectId: input.targetProjectId });
    }

    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const columnsByTable = yield* readTableColumns(sql);
          yield* validateSnapshot(decoded, columnsByTable);
          const claimed = yield* sql<{ readonly runId: string }>`
            SELECT run_id AS "runId" FROM project_wiki_runs
            WHERE project_id = ${input.targetProjectId} AND state = 'claimed'
            LIMIT 1
          `;
          if (claimed.length > 0) {
            return yield* new ProjectKnowledgeSnapshotError({
              code: "wiki-run-in-progress",
              reason: "A wiki run is in progress for this project. Try again when it finishes.",
            });
          }
          const existingThreadIds = yield* readExistingThreadIds(sql, decoded.tables);
          if (mode === "merge") {
            const state = yield* readMergeTargetState(sql, input.targetProjectId);
            const plan = planMerge(decoded.tables, state);
            if (state.memoryKeys.size + plan.memories.length > SUITE_MEMORY_MAX_ENTRIES) {
              return yield* new ProjectKnowledgeSnapshotError({
                code: "cap-exceeded",
                reason: `Merging would exceed the limit of ${SUITE_MEMORY_MAX_ENTRIES} memories for this project.`,
              });
            }
            if (state.artifactNames.size + plan.artifacts.length > SUITE_ARTIFACT_MAX_COUNT) {
              return yield* new ProjectKnowledgeSnapshotError({
                code: "cap-exceeded",
                reason: `Merging would exceed the limit of ${SUITE_ARTIFACT_MAX_COUNT} artifacts for this project.`,
              });
            }
            const memoryColumns = columnsByTable.get("project_memories");
            if (memoryColumns !== undefined) {
              for (const row of plan.memories) {
                const fixed = applyFixUps(
                  "project_memories",
                  memoryColumns,
                  row,
                  existingThreadIds,
                );
                yield* insertRow(
                  sql,
                  "project_memories",
                  memoryColumns,
                  input.targetProjectId,
                  fixed,
                );
              }
            }
            const artifactColumns = columnsByTable.get("project_artifacts");
            if (artifactColumns !== undefined) {
              for (const row of plan.artifacts) {
                const fixed = applyFixUps(
                  "project_artifacts",
                  artifactColumns,
                  row,
                  existingThreadIds,
                );
                yield* insertRow(
                  sql,
                  "project_artifacts",
                  artifactColumns,
                  input.targetProjectId,
                  fixed,
                );
              }
            }
            return {
              mode: "merge" as const,
              memories: plan.memories.length,
              artifacts: plan.artifacts.length,
              wikiPages: 0,
            } satisfies ProjectKnowledgeSnapshotImportResult;
          }
          for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
            const columns = columnsByTable.get(table);
            if (columns === undefined) continue;
            yield* sql.unsafe(`DELETE FROM ${quoted(table)} WHERE ${quoted("project_id")} = ?`, [
              input.targetProjectId,
            ]);
          }
          let memories = 0;
          let artifacts = 0;
          let wikiPages = 0;
          for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
            if (!Object.hasOwn(decoded.tables, table)) continue;
            const columns = columnsByTable.get(table);
            if (columns === undefined) continue;
            for (const row of decoded.tables[table] ?? []) {
              const fixed = applyFixUps(table, columns, row, existingThreadIds);
              yield* insertRow(sql, table, columns, input.targetProjectId, fixed);
              if (table === "project_memories") memories += 1;
              else if (table === "project_artifacts") artifacts += 1;
              else if (table === "project_wiki_pages") wikiPages += 1;
            }
          }
          return {
            mode: "replace" as const,
            memories,
            artifacts,
            wikiPages,
          } satisfies ProjectKnowledgeSnapshotImportResult;
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            cause.reason._tag === "UniqueViolation" || cause.reason._tag === "ConstraintError"
              ? Effect.fail(
                  new ProjectKnowledgeSnapshotError({
                    code: "malformed-snapshot",
                    reason: "This project knowledge snapshot has a row this server cannot store.",
                  }),
                )
              : Effect.fail(
                  new ProjectKnowledgeStoreError({ operation: "import-snapshot", cause }),
                ),
        }),
      );
  },
);
