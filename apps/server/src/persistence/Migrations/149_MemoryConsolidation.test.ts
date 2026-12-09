import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface RunRow {
  readonly runId: string;
  readonly localDate: string;
  readonly state: string;
}

// 149 only adds tables. Every row any existing table held before it is still there afterwards with
// the same bytes, and the three new tables start empty.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("149 Memory Consolidation", (it) => {
  it.effect("adds its tables, keeps every row, and keeps one run per scope and day", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 148 });
      yield* sql`
        INSERT INTO suite_memories
          (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
        VALUES ('suite-1', 'merge-policy', 'Never merge on Fridays.', 'preference',
                '2026-01-01T00:00:00.000Z', 'thread-owner', 'owner')
      `;
      yield* sql`
        INSERT INTO suite_memories
          (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
        VALUES ('suite-1', 'deploy-target', 'Ship to staging first.', 'project',
                '2026-01-02T00:00:00.000Z', 'thread-member', 'member')
      `;
      yield* sql`
        INSERT INTO suite_memory_history
          (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id, replaced_at)
        VALUES ('suite-1', 'deploy-target', 'Ship straight to production.', 'project',
                'coordinator', '2026-01-01T00:00:00.000Z', 'thread-member',
                '2026-01-02T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_memory_tombstones (suite_id, key, forgotten_at)
        VALUES ('suite-1', 'old-reviewer', '2026-01-03T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'plan.md', '# Plan', 3, '2026-01-04T00:00:00.000Z', 'thread-member')
      `;
      yield* sql`
        INSERT INTO suite_needs_you
          (suite_id, item_id, kind, title, detail, thread_environment_id, thread_id,
           commitment_id, activity_id, since, notified_at)
        VALUES ('suite-1', 'needs-1', 'needs_user', 'Approve the release', 'Waiting on you',
                'environment-a', 'thread-member', 'commitment-1', NULL,
                '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, reason, epoch, claimed_at,
          covered_from_ordinal, covered_to_ordinal, checkpoint_json, attempts, next_attempt_at,
          model_json, input_chars, consumed_by_run_id, ready_at
        ) VALUES (
          'thread-agent', '2026-01-04', 'suite:suite-1', 'applied', NULL, 1,
          '2026-01-04T04:00:00.000Z', 0, 12, '{"summary":"Yesterday"}', 1, NULL,
          '{"instanceId":"codex","model":"gpt-5.4"}', 4200, 'run-0',
          '2026-01-04T04:01:00.000Z'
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
        assert.deepStrictEqual(
          yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`),
          before.get(table) ?? [],
          table,
        );
      }
      assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "memory_consolidation_runs"`), []);
      assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "memory_archive"`), []);
      assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "memory_proposals"`), []);

      const insertRun = (state: string) => sql`
        INSERT OR IGNORE INTO memory_consolidation_runs (
          run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
          snapshot_json, created_at
        ) VALUES ('run-1', 'suite:suite-1', 'suite-1', '2026-01-05', 'shadow', ${state}, 1,
                  'stamp-1', '{}', '2026-01-05T04:00:00.000Z')
      `;
      yield* insertRun("planned");
      yield* insertRun("applied");
      const runs = yield* sql<RunRow>`
        SELECT run_id AS "runId", local_date AS "localDate", state
        FROM memory_consolidation_runs
      `;
      assert.deepStrictEqual(runs, [{ runId: "run-1", localDate: "2026-01-05", state: "planned" }]);
      const duplicate = yield* Effect.flip(sql`
        INSERT INTO memory_consolidation_runs (
          run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
          snapshot_json, created_at
        ) VALUES ('run-2', 'suite:suite-1', 'suite-1', '2026-01-05', 'manual', 'planned', 1,
                  'stamp-2', '{}', '2026-01-05T05:00:00.000Z')
      `);
      assert.strictEqual(duplicate._tag, "SqlError");

      yield* sql`
        INSERT INTO memory_archive (
          archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
          updated_by_thread_id, reason, replaced_by, archived_at
        ) VALUES (
          'archive-1', 'suite:suite-1', 'suite-1', 'run-1', 'deploy-target',
          'Ship straight to production.', 'project', 'coordinator', '2026-01-01T00:00:00.000Z',
          'thread-member', 'duplicate_of:deploy-order', 'deploy-order',
          '2026-01-05T04:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO memory_archive (
          archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
          updated_by_thread_id, reason, replaced_by, archived_at
        ) VALUES (
          'archive-maestro-1', 'maestro', NULL, 'run-maestro-1', 'deploy-target',
          'Ship straight to production.', 'project', NULL, '2026-01-01T00:00:00.000Z', NULL,
          'stale_thread:thread-old', NULL, '2026-01-05T04:00:00.000Z'
        )
      `;
      assert.deepStrictEqual(
        (yield* sql<{ readonly archiveId: string }>`
          SELECT archive_id AS "archiveId" FROM memory_archive ORDER BY archive_id
        `).map((row) => row.archiveId),
        ["archive-1", "archive-maestro-1"],
      );

      yield* sql`
        INSERT INTO memory_proposals (
          proposal_id, scope_id, suite_id, run_id, op_json, sources_json, fingerprint, state,
          created_at, resolved_at
        ) VALUES (
          'proposal-1', 'suite:suite-1', 'suite-1', 'run-1', '{"op":"merge"}', '[]',
          'fingerprint-1', 'pending', '2026-01-05T04:00:00.000Z', NULL
        )
      `;
      const proposals = yield* sql<{ readonly state: string }>`
        SELECT state FROM memory_proposals WHERE scope_id = 'suite:suite-1'
      `;
      assert.deepStrictEqual(proposals, [{ state: "pending" }]);
    }),
  );
});
