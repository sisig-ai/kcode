import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface PrefixRow {
  readonly suiteId: string;
  readonly prefix: string;
  readonly nextSeq: number;
  readonly revision: number;
}

const NEW_TABLES = [
  "suite_kanban_applied_ops",
  "suite_kanban_outbox",
  "suite_mirror_kanban_boards",
  "suite_mirror_kanban_card_artifacts",
  "suite_mirror_kanban_cards",
  "suite_mirror_kanban_comments",
] as const;

const allTables = (sql: SqlClient.SqlClient) =>
  sql<TableRow>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      AND name != 'effect_sql_migrations' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
    ORDER BY name
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

const rowsOf = (sql: SqlClient.SqlClient, table: string) =>
  sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);

const snapshotTables = Effect.fnUntraced(function* (
  sql: SqlClient.SqlClient,
  tables: ReadonlyArray<string>,
) {
  const before = new Map<string, ReadonlyArray<Record<string, unknown>>>();
  for (const table of tables) {
    before.set(table, yield* rowsOf(sql, table));
  }
  return before;
});

const seedSuiteRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at)
      VALUES
        ('suite-pk-1', 'Project KCode', 'project-kcode', 'Ship it', 'thread-one', '2026-01-01T00:00:00.000Z', NULL),
        ('suite-kco', 'KCode', 'kcode', 'All of it', 'thread-four', '2026-04-01T00:00:00.000Z', NULL)
    `;
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES ('suite-pk-1', 'environment-a', 'member-1', 'Fix the parser', 'launched',
              '2026-01-02T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
      VALUES ('suite-pk-1', 'merge-policy', 'Never merge on Fridays.', 'preference', 'owner',
              '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO suite_artifacts
        (suite_id, name, content, revision, updated_at, updated_by_thread_id)
      VALUES ('suite-pk-1', 'plan.md', '# Plan', 3, '2026-01-01T00:00:00.000Z', NULL)
    `;
    yield* sql`
      INSERT INTO suite_mirror_threads
        (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at)
      VALUES ('member-1', 'environment-home', 'suite-pk-1', 'Project KCode', 'link-1',
              '2026-01-02T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO suite_mirror_artifacts
        (home_environment_id, suite_id, name, link_session_id, content, revision, local_seq,
         updated_at, updated_by_thread_id, dirty, deleted)
      VALUES ('environment-home', 'suite-pk-1', 'plan.md', 'link-1', '# Plan', 3, 0,
              '2026-01-01T00:00:00.000Z', NULL, 0, 0)
    `;
    yield* sql`
      INSERT INTO suite_mirror_suites
        (home_environment_id, suite_id, link_session_id, goal, memory_stamp)
      VALUES ('environment-home', 'suite-pk-1', 'link-1', 'Ship it', 'stamp-1')
    `;
    yield* sql`
      INSERT INTO suite_mirror_memories
        (home_environment_id, suite_id, key, link_session_id, text, kind, origin, updated_at,
         updated_by_thread_id, local_seq, dirty, deleted)
      VALUES ('environment-home', 'suite-pk-1', 'merge-policy', 'link-1',
              'Never merge on Fridays.', 'preference', 'owner', '2026-01-01T00:00:00.000Z',
              'thread-one', 0, 0, 0)
    `;
  });

const assertNewTablesEmpty = Effect.fnUntraced(function* (sql: SqlClient.SqlClient) {
  const names = (yield* sql<TableRow>`SELECT name FROM sqlite_master WHERE type = 'table'`).map(
    (row) => row.name,
  );
  for (const table of NEW_TABLES) {
    assert.ok(names.includes(table), table);
    assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
  }
});

// 152 only creates tables, so no row written at 150 or 151 may change. The 150 case also
// proves 151 still runs, because the kanban prefixes are backfilled from the Suite titles.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("152 Suite Kanban Mirror", (it) => {
  it.effect("from 150 keeps every row, backfills prefixes, and adds six empty tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 150 });
      yield* seedSuiteRows(sql);
      const tables = yield* allTables(sql);
      const before = yield* snapshotTables(sql, tables);

      const executed = yield* runMigrations({ toMigrationInclusive: 152 });
      assert.ok(
        executed.some(([id]) => id === 152),
        "migration 152 ran",
      );

      for (const table of tables) {
        const old = before.get(table) ?? [];
        const columns = Object.keys(old[0] ?? {});
        // 151 adds columns to suites; every column that existed keeps its value.
        const project = (rows: ReadonlyArray<Record<string, unknown>>) =>
          rows.map((row) => String(columns.map((column) => row[column]))).toSorted();
        const after = yield* rowsOf(sql, table);
        assert.deepStrictEqual(project(after), project(old), table);
      }

      const prefixes = yield* sql<PrefixRow>`
        SELECT suite_id AS "suiteId", kanban_prefix AS "prefix",
               kanban_next_seq AS "nextSeq", kanban_revision AS "revision"
        FROM suites
        ORDER BY created_at, suite_id
      `;
      assert.deepStrictEqual(prefixes, [
        { suiteId: "suite-pk-1", prefix: "PK", nextSeq: 1, revision: 0 },
        { suiteId: "suite-kco", prefix: "KCO", nextSeq: 1, revision: 0 },
      ]);
      yield* assertNewTablesEmpty(sql);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 152 }), []);
    }),
  );
});

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("152 Suite Kanban Mirror", (it) => {
  it.effect("from 151 keeps every seeded row including cards, and adds six empty tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 151 });
      yield* seedSuiteRows(sql);
      yield* sql`
        UPDATE suites SET kanban_next_seq = 7, kanban_revision = 3 WHERE suite_id = 'suite-pk-1'
      `;
      yield* sql`
        INSERT INTO suite_kanban_cards (
          id, suite_id, card_key, seq, title, description, status, position, archived_at,
          created_by_thread_id, updated_by_thread_id, created_at, updated_at
        ) VALUES (
          'card-1', 'suite-pk-1', 'PK-003', 3, 'Fix the parser', 'It drops lines.', 'todo', 2, NULL,
          'member-1', 'thread-one', '2026-01-03T00:00:00.000Z', '2026-01-04T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO suite_kanban_comments (
          id, suite_id, card_id, body, author_role, author_thread_id, created_at
        ) VALUES (
          'comment-1', 'suite-pk-1', 'card-1', 'Reproduced locally.', 'member', 'member-1',
          '2026-01-03T01:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO suite_kanban_card_artifacts (
          suite_id, card_id, artifact_name, created_at, created_by_thread_id
        ) VALUES (
          'suite-pk-1', 'card-1', 'plan.md', '2026-01-03T02:00:00.000Z', 'member-1'
        )
      `;
      const seededTables = [
        "suite_artifacts",
        "suite_kanban_card_artifacts",
        "suite_kanban_cards",
        "suite_kanban_comments",
        "suite_memories",
        "suite_mirror_artifacts",
        "suite_mirror_memories",
        "suite_mirror_suites",
        "suite_mirror_threads",
        "suite_threads",
        "suites",
      ] as const;
      const before = yield* snapshotTables(sql, seededTables);

      const executed = yield* runMigrations({ toMigrationInclusive: 152 });
      assert.deepStrictEqual(executed, [[152, "SuiteKanbanMirror"]]);

      for (const table of seededTables) {
        assert.deepStrictEqual(
          JSON.parse(JSON.stringify(yield* rowsOf(sql, table))) as unknown,
          JSON.parse(JSON.stringify(before.get(table) ?? [])) as unknown,
          table,
        );
      }
      yield* assertNewTablesEmpty(sql);
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 152 }), []);
    }),
  );
});
