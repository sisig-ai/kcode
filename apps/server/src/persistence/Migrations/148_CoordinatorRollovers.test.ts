import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface RolloverRow {
  readonly threadId: string;
  readonly localDate: string;
  readonly state: string;
}

// 148 only adds one table. Every row any table held before it is still there afterwards with the
// same values, and the new table starts empty.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("148 Coordinator Rollovers", (it) => {
  it.effect("adds its table, keeps every row, and keeps one row per chat and day", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 147 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at)
        VALUES ('suite-1', 'Old suite', 'Ship it', 'thread-agent', '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES ('suite-1', 'environment', 'thread-member', 'Fix it', 'launched',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
        VALUES ('suite-1', 'merge-policy', 'Never merge on Fridays.', 'preference', 'owner',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'plan.md', '# Plan', 3, '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO suite_commitments
          (commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id,
           state, relies_on, source, created_at, updated_at)
        VALUES ('commitment-1', 'suite-1', 'Fix the login bug', 'The tests pass', 'thread',
                NULL, 'thread-member', 'open', '[]', 'launch',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO control_plane_leases
          (scope_id, epoch, owner_environment_id, state, transfer_id,
           transfer_peer_environment_id, transfer_contact_at, updated_at)
        VALUES ('suite:suite-1', 1, 'environment-a', 'active', NULL, NULL, NULL,
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          'thread-agent', 'project-1', 'Agent chat', 'codex', 'full-access', 'default',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
          payload_json
        ) VALUES (
          'message-1', 'thread-agent', NULL, NULL, 'user', 0,
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
        )
      `;
      const tables = (yield* sql<TableRow>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          AND name != 'effect_sql_migrations' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
        ORDER BY name
      `).map((row) => row.name);
      const before = new Map<string, ReadonlyArray<Record<string, unknown>>>();
      for (const table of tables) {
        before.set(table, yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`));
      }

      yield* runMigrations();

      for (const table of tables) {
        const old = before.get(table) ?? [];
        const columns = Object.keys(old[0] ?? {});
        // New columns are allowed; every old column of every row keeps its value.
        const project = (rows: ReadonlyArray<Record<string, unknown>>) =>
          rows.map((row) => String(columns.map((column) => row[column]))).toSorted();
        const after = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);
        assert.deepStrictEqual(project(after), project(old), table);
      }
      assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "coordinator_rollovers"`), []);

      const insert = (state: string) => sql`
        INSERT OR IGNORE INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, epoch, claimed_at
        ) VALUES ('thread-agent', '2026-01-05', 'suite:suite-1', ${state}, 1,
                  '2026-01-05T04:00:00.000Z')
      `;
      yield* insert("generating");
      yield* insert("ready");
      const rows = yield* sql<RolloverRow>`
        SELECT thread_id AS "threadId", local_date AS "localDate", state
        FROM coordinator_rollovers
      `;
      assert.deepStrictEqual(rows, [
        { threadId: "thread-agent", localDate: "2026-01-05", state: "generating" },
      ]);
    }),
  );
});
