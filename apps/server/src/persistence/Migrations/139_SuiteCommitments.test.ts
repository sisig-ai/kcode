import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

// Phase 2 of the Suite memory work only adds columns and tables: every row any table held before
// it, threads and chats included, is still there afterwards with the same values.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("137-139 Suite Phase 2", (it) => {
  it.effect("adds its tables empty and leaves every existing row as it was", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 136 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, color, coordinator_thread_id, created_at, archived_at, instructions)
        VALUES ('suite-1', 'Old suite', 'Ship it', 'teal', 'thread-agent', '2026-01-01T00:00:00.000Z', NULL, 'Be brief.')
      `;
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES ('suite-1', 'environment', 'thread-member', 'Fix it', 'launched', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'plan.md', '# Plan', 3, '2026-01-01T00:00:00.000Z', NULL)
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
      for (const table of [
        "suite_commitments",
        "suite_memory_history",
        "suite_memory_tombstones",
      ]) {
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
      }
    }),
  );
});
