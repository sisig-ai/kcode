import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface SuiteRow {
  readonly autonomyEnabled: number;
  readonly autonomyPaused: number;
  readonly autonomyDailyLimit: number;
  readonly authorityPreset: string;
  readonly notifyApprovals: number;
  readonly notifyFailures: number;
  readonly quietHoursJson: string | null;
}

// Phase 3 only adds Suite columns and tables: every row any table held before it, mirror tables
// included, is still there afterwards with the same values.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("140-141 Suite Phase 3", (it) => {
  it.effect("adds its columns and tables and leaves every existing row as it was", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 139 });
      yield* sql`
        INSERT INTO suites
          (suite_id, title, goal, color, coordinator_thread_id, created_at, archived_at, instructions)
        VALUES ('suite-1', 'Old suite', 'Ship it', 'teal', 'thread-agent',
                '2026-01-01T00:00:00.000Z', NULL, 'Be brief.')
      `;
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES ('suite-1', 'environment', 'thread-member', 'Fix it', 'launched',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_memories
          (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'merge-policy', 'Never merge on Fridays.', 'preference', 'owner',
                '2026-01-01T00:00:00.000Z', 'thread-agent')
      `;
      yield* sql`
        INSERT INTO suite_memory_history
          (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id, replaced_at)
        VALUES ('suite-1', 'merge-policy', 'Merge on Fridays.', 'preference', 'owner',
                '2026-01-01T00:00:00.000Z', 'thread-agent', '2026-01-02T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_memory_tombstones (suite_id, key, forgotten_at)
        VALUES ('suite-1', 'old-gate', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_commitments
          (commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id,
           state, relies_on, source, created_at, updated_at)
        VALUES ('commitment-1', 'suite-1', 'Fix the login bug', 'The tests pass', 'thread',
                'environment', 'thread-member', 'open', '["merge-policy"]', 'launch',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'plan.md', '# Plan', 3, '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO suite_mirror_threads
          (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at)
        VALUES ('thread-member', 'home', 'suite-1', 'Old suite', 'link-1',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_mirror_artifacts
          (home_environment_id, suite_id, name, link_session_id, content, revision, local_seq,
           updated_at, updated_by_thread_id, dirty, deleted)
        VALUES ('home', 'suite-1', 'plan.md', 'link-1', '# Plan', 3, 2,
                '2026-01-01T00:00:00.000Z', NULL, 1, 0)
      `;
      yield* sql`
        INSERT INTO suite_mirror_suites
          (home_environment_id, suite_id, link_session_id, goal, memory_stamp)
        VALUES ('home', 'suite-1', 'link-1', 'Ship it', 'stamp-1')
      `;
      yield* sql`
        INSERT INTO suite_mirror_memories
          (home_environment_id, suite_id, key, link_session_id, text, kind, origin, updated_at,
           updated_by_thread_id, local_seq, dirty, deleted)
        VALUES ('home', 'suite-1', 'merge-policy', 'link-1', 'Never merge on Fridays.',
                'preference', 'owner', '2026-01-01T00:00:00.000Z', 'thread-agent', 1, 0, 0)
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

      const [suite] = yield* sql<SuiteRow>`
        SELECT autonomy_enabled AS "autonomyEnabled", autonomy_paused AS "autonomyPaused",
               autonomy_daily_limit AS "autonomyDailyLimit",
               authority_preset AS "authorityPreset",
               notify_approvals AS "notifyApprovals", notify_failures AS "notifyFailures",
               quiet_hours_json AS "quietHoursJson"
        FROM suites WHERE suite_id = 'suite-1'
      `;
      assert.deepEqual(suite, {
        autonomyEnabled: 1,
        autonomyPaused: 0,
        autonomyDailyLimit: 12,
        authorityPreset: "conservative",
        notifyApprovals: 1,
        notifyFailures: 1,
        quietHoursJson: null,
      });

      for (const table of ["suite_wake_conditions", "suite_background_turns", "suite_needs_you"]) {
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
      }
    }),
  );
});
