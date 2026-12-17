import {
  type ProjectArtifact,
  type ProjectArtifactSummary,
  type ProjectId,
  type ProjectMemoryEntry,
  SUITE_ARTIFACT_MAX_COUNT,
  ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import type * as SqlError from "effect/sql/SqlError";
import type * as SqlClient from "effect/sql/SqlClient";

import { toMemoryKind, toMemoryOrigin } from "../suite/SuiteService.ts";

interface MemoryRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin: string;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
}

interface HistoryRow extends MemoryRow {
  readonly version: number;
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

interface ProjectKnowledgeSettings {
  readonly wikiEnabled: boolean;
  readonly wikiSchedule: "off" | "daily";
}

const toMemoryEntry = (row: MemoryRow): ProjectMemoryEntry => ({
  key: row.key,
  text: row.text,
  kind: toMemoryKind(row.kind),
  origin: toMemoryOrigin(row.origin),
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
});

const toArtifactSummary = (row: ArtifactSummaryRow): ProjectArtifactSummary => ({
  name: row.name,
  revision: row.revision,
  updatedAt: row.updatedAt,
  updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
  size: row.size,
});

const toArtifact = (row: ArtifactRow): ProjectArtifact => ({
  ...toArtifactSummary(row),
  content: row.content,
});

export const readMemoryEntries = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<ProjectMemoryEntry>, SqlError.SqlError> =>
  sql<MemoryRow>`
    SELECT key, text, kind, origin, updated_at AS "updatedAt",
           updated_by_thread_id AS "updatedByThreadId"
    FROM project_memories
    WHERE project_id = ${projectId}
    ORDER BY updated_at DESC, rowid DESC
  `.pipe(Effect.map((rows) => rows.map(toMemoryEntry)));

export const countMemories = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
): Effect.Effect<number, SqlError.SqlError> =>
  sql<{ readonly count: number }>`
    SELECT COUNT(*) AS "count" FROM project_memories WHERE project_id = ${projectId}
  `.pipe(Effect.map((rows) => rows[0]?.count ?? 0));

export const readHistoryCounts = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  keys: ReadonlyArray<string>,
): Effect.Effect<ReadonlyMap<string, number>, SqlError.SqlError> => {
  if (keys.length === 0) return Effect.succeed(new Map());
  return sql<{ readonly key: string; readonly count: number }>`
    SELECT key, COUNT(*) AS "count"
    FROM project_memory_history
    WHERE project_id = ${projectId} AND key IN ${sql.in(keys)}
    GROUP BY key
  `.pipe(Effect.map((rows) => new Map(rows.map((row) => [row.key, row.count] as const))));
};

export const archiveMemoryVersion = Effect.fn("ProjectKnowledgeStore.archiveMemoryVersion")(
  function* (
    sql: SqlClient.SqlClient,
    projectId: ProjectId,
    entry: ProjectMemoryEntry,
    replacedAt: string,
  ) {
    const rows = yield* sql<{ readonly version: number }>`
      SELECT COALESCE(MAX(version), 0) + 1 AS "version"
      FROM project_memory_history
      WHERE project_id = ${projectId} AND key = ${entry.key}
    `;
    const version = rows[0]?.version ?? 1;
    yield* sql`
      INSERT INTO project_memory_history
        (project_id, key, version, text, kind, origin, updated_at, updated_by_thread_id,
         replaced_at)
      VALUES (
        ${projectId}, ${entry.key}, ${version}, ${entry.text}, ${entry.kind},
        ${entry.origin ?? "member"}, ${entry.updatedAt}, ${entry.updatedByThreadId ?? null},
        ${replacedAt}
      )
    `;
    yield* sql`
      DELETE FROM project_memory_history
      WHERE project_id = ${projectId} AND key = ${entry.key} AND version NOT IN (
        SELECT version FROM project_memory_history
        WHERE project_id = ${projectId} AND key = ${entry.key}
        ORDER BY version DESC
        LIMIT 5
      )
    `;
  },
);

export const upsertMemoryEntry = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  entry: ProjectMemoryEntry,
): Effect.Effect<void, SqlError.SqlError> =>
  sql`
    INSERT INTO project_memories
      (project_id, key, text, kind, origin, updated_at, updated_by_thread_id)
    VALUES (
      ${projectId}, ${entry.key}, ${entry.text}, ${entry.kind}, ${entry.origin ?? "member"},
      ${entry.updatedAt}, ${entry.updatedByThreadId ?? null}
    )
    ON CONFLICT (project_id, key) DO UPDATE
      SET text = excluded.text, kind = excluded.kind, origin = excluded.origin,
          updated_at = excluded.updated_at,
          updated_by_thread_id = excluded.updated_by_thread_id
  `.pipe(Effect.asVoid);

export const deleteMemoryTombstone = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  key: string,
): Effect.Effect<void, SqlError.SqlError> =>
  sql`
    DELETE FROM project_memory_tombstones WHERE project_id = ${projectId} AND key = ${key}
  `.pipe(Effect.asVoid);

export const deleteMemoryEntry = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  key: string,
): Effect.Effect<boolean, SqlError.SqlError> =>
  sql<{ readonly key: string }>`
    DELETE FROM project_memories
    WHERE project_id = ${projectId} AND key = ${key}
    RETURNING key
  `.pipe(Effect.map((rows) => rows.length > 0));

export const deleteMemoryHistory = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  key: string,
): Effect.Effect<void, SqlError.SqlError> =>
  sql`
    DELETE FROM project_memory_history WHERE project_id = ${projectId} AND key = ${key}
  `.pipe(Effect.asVoid);

export const upsertMemoryTombstone = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  key: string,
  forgottenAt: string,
): Effect.Effect<void, SqlError.SqlError> =>
  sql`
    INSERT INTO project_memory_tombstones (project_id, key, forgotten_at)
    VALUES (${projectId}, ${key}, ${forgottenAt})
    ON CONFLICT (project_id, key) DO UPDATE SET forgotten_at = excluded.forgotten_at
  `.pipe(Effect.asVoid);

export const restoreLatestMemoryVersion = Effect.fn(
  "ProjectKnowledgeStore.restoreLatestMemoryVersion",
)(function* (sql: SqlClient.SqlClient, projectId: ProjectId, key: string) {
  const rows = yield* sql<HistoryRow>`
      SELECT version, key, text, kind, origin, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId"
      FROM project_memory_history
      WHERE project_id = ${projectId} AND key = ${key}
      ORDER BY version DESC
      LIMIT 1
    `;
  const previous = rows[0];
  if (previous === undefined) return null;
  yield* sql`
      DELETE FROM project_memory_history
      WHERE project_id = ${projectId} AND key = ${key} AND version = ${previous.version}
    `;
  const entry = toMemoryEntry(previous);
  yield* upsertMemoryEntry(sql, projectId, entry);
  return entry;
});

export const listArtifactSummaries = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
): Effect.Effect<ReadonlyArray<ProjectArtifactSummary>, SqlError.SqlError> =>
  sql<ArtifactSummaryRow>`
    SELECT name, revision, updated_at AS "updatedAt",
           updated_by_thread_id AS "updatedByThreadId", length(content) AS size
    FROM project_artifacts
    WHERE project_id = ${projectId}
    ORDER BY name
  `.pipe(Effect.map((rows) => rows.map(toArtifactSummary)));

export const readArtifactEntry = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  name: string,
): Effect.Effect<ProjectArtifact | undefined, SqlError.SqlError> =>
  sql<ArtifactRow>`
    SELECT name, content, revision, updated_at AS "updatedAt",
           updated_by_thread_id AS "updatedByThreadId", length(content) AS size
    FROM project_artifacts
    WHERE project_id = ${projectId} AND name = ${name}
  `.pipe(Effect.map((rows) => (rows[0] === undefined ? undefined : toArtifact(rows[0]))));

export const writeArtifactEntry = Effect.fn("ProjectKnowledgeStore.writeArtifactEntry")(function* (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  input: {
    readonly name: string;
    readonly content: string;
    readonly threadId: ThreadId | null;
    readonly updatedAt: string;
    readonly expectedRevision?: number;
  },
) {
  const rows = yield* sql<{ readonly revision: number }>`
      SELECT revision FROM project_artifacts
      WHERE project_id = ${projectId} AND name = ${input.name}
    `;
  const existing = rows[0];
  const currentRevision = existing?.revision ?? 0;
  if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
    return { outcome: "conflict" as const, currentRevision };
  }
  if (existing === undefined) {
    const counts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM project_artifacts WHERE project_id = ${projectId}
      `;
    if ((counts[0]?.count ?? 0) >= SUITE_ARTIFACT_MAX_COUNT) {
      return { outcome: "full" as const };
    }
    yield* sql`
        INSERT INTO project_artifacts
          (project_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES (${projectId}, ${input.name}, ${input.content}, 1, ${input.updatedAt}, ${input.threadId})
      `;
  } else {
    yield* sql`
        UPDATE project_artifacts
        SET content = ${input.content}, revision = ${currentRevision + 1},
            updated_at = ${input.updatedAt}, updated_by_thread_id = ${input.threadId}
        WHERE project_id = ${projectId} AND name = ${input.name}
      `;
  }
  return { outcome: "written" as const };
});

export const deleteArtifactEntry = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  name: string,
): Effect.Effect<boolean, SqlError.SqlError> =>
  sql<{ readonly name: string }>`
    DELETE FROM project_artifacts
    WHERE project_id = ${projectId} AND name = ${name}
    RETURNING name
  `.pipe(Effect.map((rows) => rows.length > 0));

export const readProjectKnowledgeSettings = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
): Effect.Effect<ProjectKnowledgeSettings, SqlError.SqlError> =>
  sql<{ readonly wikiEnabled: number; readonly wikiSchedule: string }>`
    SELECT wiki_enabled AS "wikiEnabled", wiki_schedule AS "wikiSchedule"
    FROM project_knowledge
    WHERE project_id = ${projectId}
  `.pipe(
    Effect.map((rows) => {
      const row = rows[0];
      return {
        wikiEnabled: row?.wikiEnabled === 1,
        wikiSchedule: row?.wikiSchedule === "daily" ? ("daily" as const) : ("off" as const),
      };
    }),
  );

export const upsertWikiSchedule = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  schedule: "off" | "daily",
  updatedAt: string,
): Effect.Effect<void, SqlError.SqlError> =>
  sql`
    INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
    VALUES (${projectId}, 0, ${schedule}, ${updatedAt})
    ON CONFLICT (project_id) DO UPDATE
      SET wiki_schedule = excluded.wiki_schedule, updated_at = excluded.updated_at
  `.pipe(Effect.asVoid);
