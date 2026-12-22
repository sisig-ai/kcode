import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface WikiRunRow {
  readonly runId: string;
  readonly state: string;
}

const WIKI_TABLES = [
  "wiki_claims",
  "wiki_page_revisions",
  "wiki_pages",
  "wiki_runs",
  "wiki_source_state",
] as const;

// 150 adds one column and five tables. Every row any table held before it keeps every value, the
// opt-in starts off, and a Suite can hold only one claimed run at a time.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("150 Suite Wiki", (it) => {
  it.effect("adds its tables, keeps every row, and keeps one claimed run per Suite", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 148 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at)
        VALUES ('suite-1', 'Old suite', 'Ship it', 'thread-agent', '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
        VALUES ('suite-1', 'merge-policy', 'Never merge on Fridays.', 'preference', 'owner',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
        VALUES ('suite-1', 'parser-plan', 'Land the parser first.', 'fact', 'coordinator',
                '2026-01-02T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'plan.md', '# Plan', 3, '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, epoch, claimed_at
        ) VALUES ('thread-agent', '2026-01-05', 'suite:suite-1', 'ready', 1,
                  '2026-01-05T04:00:00.000Z')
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

      yield* runMigrations({ toMigrationInclusive: 150 });

      // The only changes to an existing row are the new columns, and wiki_enabled starts at 0.
      const stripNewColumn = (row: Record<string, unknown>) =>
        Object.fromEntries(
          Object.entries(row).filter(
            ([column]: [string, unknown]) =>
              column !== "wiki_enabled" &&
              column !== "kanban_prefix" &&
              column !== "kanban_next_seq" &&
              column !== "kanban_revision",
          ),
        );
      for (const [table, old] of before) {
        const after = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);
        assert.deepStrictEqual(after.map(stripNewColumn), old, table);
      }
      assert.deepStrictEqual(
        yield* sql<{ readonly wikiEnabled: number }>`
          SELECT wiki_enabled AS "wikiEnabled" FROM suites
        `,
        [{ wikiEnabled: 0 }],
      );

      const names = (yield* sql<TableRow>`
        SELECT name FROM sqlite_master WHERE type = 'table'
      `).map((row) => row.name);
      for (const table of WIKI_TABLES) {
        assert.ok(names.includes(table), table);
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
      }

      const insertRun = (runId: string, state: string, trigger = "user") => sql`
        INSERT INTO wiki_runs (
          run_id, suite_id, kind, trigger, local_date, state, epoch, claimed_at, created_at
        ) VALUES (${runId}, 'suite-1', 'ingest', ${trigger}, '2026-01-05', ${state}, 1,
                  '2026-01-05T04:00:00.000Z', '2026-01-05T04:00:00.000Z')
      `;
      yield* insertRun("run-1", "claimed");
      yield* insertRun("run-2", "applied");
      yield* insertRun("run-3", "applied", "daily");
      const secondClaim = yield* Effect.flip(insertRun("run-4", "claimed"));
      assert.strictEqual(secondClaim._tag, "SqlError");
      const runs = yield* sql<WikiRunRow>`
        SELECT run_id AS "runId", state FROM wiki_runs ORDER BY run_id
      `;
      assert.deepStrictEqual(runs, [
        { runId: "run-1", state: "claimed" },
        { runId: "run-2", state: "applied" },
        { runId: "run-3", state: "applied" },
      ]);

      const wikiRows = yield* Effect.forEach(
        WIKI_TABLES,
        (table) =>
          sql
            .unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`)
            .pipe(Effect.map((rows) => [table, rows] as const)),
        { concurrency: 1 },
      );
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 150 }), []);
      for (const [table, rows] of wikiRows) {
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), rows, table);
      }
    }),
  );
});
