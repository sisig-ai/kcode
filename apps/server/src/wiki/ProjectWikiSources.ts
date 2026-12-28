/** SQL reads and writes for a project's non-wiki sources and project-only wiki fields. */
import { type ProjectId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as WikiStore from "./WikiStore.ts";
import { toStoredSchedule } from "./schedule.ts";

export interface WikiProjectRow {
  readonly workspaceRoot: string;
  readonly deletedAt: string | null;
  readonly wikiEnabled: number;
  readonly schedule: string;
  readonly autoApply: number | null;
}

export const readProjectRow = Effect.fn("ProjectWikiStore.readProjectRow")(function* (
  projectId: ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiProjectRow>`
      SELECT p.workspace_root AS "workspaceRoot", p.deleted_at AS "deletedAt",
             COALESCE(k.wiki_enabled, 0) AS "wikiEnabled",
             COALESCE(k.wiki_schedule, 'off') AS "schedule",
             k.wiki_auto_apply AS "autoApply"
      FROM projection_projects p
      LEFT JOIN project_knowledge k ON k.project_id = p.project_id
      WHERE p.project_id = ${projectId}
    `;
  return rows[0] ?? null;
});

export const projectIsActive = Effect.fn("ProjectWikiStore.projectIsActive")(function* (
  projectId: ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly one: number }>`
      SELECT 1 AS "one"
      FROM projection_projects
      WHERE project_id = ${projectId} AND deleted_at IS NULL
      LIMIT 1
    `;
  return rows.length > 0;
});

export const setWikiEnabled = Effect.fn("ProjectWikiStore.setWikiEnabled")(function* (input: {
  readonly projectId: ProjectId;
  readonly enabled: boolean;
  readonly updatedAt: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO project_knowledge (project_id, wiki_enabled, updated_at)
      VALUES (${input.projectId}, ${input.enabled ? 1 : 0}, ${input.updatedAt})
      ON CONFLICT (project_id) DO UPDATE SET
        wiki_enabled = excluded.wiki_enabled,
        updated_at = excluded.updated_at
    `;
});

export const setWikiSchedule = Effect.fn("ProjectWikiStore.setWikiSchedule")(function* (input: {
  readonly projectId: ProjectId;
  readonly schedule: "off" | "daily";
  readonly autoApply: boolean;
  readonly updatedAt: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const stored = toStoredSchedule(input.schedule);
  yield* sql`
      INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, wiki_auto_apply, updated_at)
      VALUES (${input.projectId}, 0, ${stored}, ${input.autoApply ? 1 : 0}, ${input.updatedAt})
      ON CONFLICT (project_id) DO UPDATE SET
        wiki_schedule = excluded.wiki_schedule,
        wiki_auto_apply = excluded.wiki_auto_apply,
        updated_at = excluded.updated_at
    `;
});

export const listMemoryRows = Effect.fn("ProjectWikiStore.listMemoryRows")(function* (
  projectId: ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiStore.WikiMemoryRow>`
      SELECT key, text, origin, updated_at AS "updatedAt"
      FROM project_memories
      WHERE project_id = ${projectId}
      ORDER BY key
    `;
});

export const listArtifactRows = Effect.fn("ProjectWikiStore.listArtifactRows")(function* (
  projectId: ProjectId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiStore.WikiArtifactRow>`
      SELECT name, content, revision, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId"
      FROM project_artifacts
      WHERE project_id = ${projectId}
      ORDER BY name
    `;
});

export const readMemoryText = Effect.fn("ProjectWikiStore.readMemoryText")(function* (
  projectId: ProjectId,
  key: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly text: string }>`
      SELECT text FROM project_memories
      WHERE project_id = ${projectId} AND key = ${key}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const readArtifactContent = Effect.fn("ProjectWikiStore.readArtifactContent")(function* (
  projectId: ProjectId,
  name: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly content: string }>`
      SELECT content FROM project_artifacts
      WHERE project_id = ${projectId} AND name = ${name}
      LIMIT 1
    `;
  return rows[0] ?? null;
});
