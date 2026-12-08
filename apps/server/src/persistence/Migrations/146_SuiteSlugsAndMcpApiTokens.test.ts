import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface SlugRow {
  readonly suiteId: string;
  readonly slug: string;
}

// Suite Slugs adds a column and two tables: every value any table held before it is still there
// afterwards, and each Suite gets a legible, unique slug from its title.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("146 Suite Slugs", (it) => {
  it.effect("backfills unique slugs, adds the alias and token tables, and keeps every row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 145 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at)
        VALUES
          ('00000000-0000-4000-8000-000000000001', 'Project KCode', 'Ship it',
           'thread-one', '2026-01-01T00:00:00.000Z', NULL),
          ('00000000-0000-4000-8000-000000000002', 'Project KCode', 'Ship it twice',
           'thread-two', '2026-02-01T00:00:00.000Z', NULL),
          ('00000000-0000-4000-8000-000000000003', 'Maestro', '',
           'thread-three', '2026-03-01T00:00:00.000Z', '2026-03-02T00:00:00.000Z')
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

      assert.deepStrictEqual(
        yield* sql<SlugRow>`
          SELECT suite_id AS "suiteId", slug FROM suites ORDER BY suite_id
        `,
        [
          { suiteId: "00000000-0000-4000-8000-000000000001", slug: "project-kcode" },
          { suiteId: "00000000-0000-4000-8000-000000000002", slug: "project-kcode-2" },
          { suiteId: "00000000-0000-4000-8000-000000000003", slug: "maestro-suite" },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`
          SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'suites_slug_unique'
        `,
        [{ name: "suites_slug_unique" }],
      );
      for (const table of ["suite_slug_aliases", "mcp_api_tokens"]) {
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
      }
    }),
  );
});
