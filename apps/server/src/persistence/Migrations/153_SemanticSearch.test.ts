import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

const NEW_TABLES = [
  "semantic_cursors",
  "semantic_meta",
  "semantic_passages",
  "semantic_pending",
] as const;

const allTables = (sql: SqlClient.SqlClient) =>
  sql<TableRow>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      AND name != 'effect_sql_migrations' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
    ORDER BY name
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

const rowsOf = (sql: SqlClient.SqlClient, table: string) =>
  sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);

const snapshotTables = Effect.fn("SemanticSearchTest.snapshotTables")(function* (
  sql: SqlClient.SqlClient,
  tables: ReadonlyArray<string>,
) {
  const before = new Map<string, ReadonlyArray<Record<string, unknown>>>();
  for (const table of tables) {
    before.set(table, yield* rowsOf(sql, table));
  }
  return before;
});

const seedRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
      VALUES ('suite-pk-1', 'Project KCode', 'project-kcode', 'Ship it', 'thread-one',
              '2026-01-01T00:00:00.000Z', NULL, 1)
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
      INSERT INTO wiki_pages
        (page_id, suite_id, slug, title, category, summary, body, revision, state,
         compiled_through, updated_at, updated_by, created_at)
      VALUES ('page-1', 'suite-pk-1', 'overview', 'Overview', 'guide', 'Summary.', 'Body text.',
              1, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'run-1',
              '2026-01-01T00:00:00.000Z')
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
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES ('project-1', 'Project', '/tmp/project', '[]',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, payload_json
      ) VALUES (
        'thread-1', 'project-1', 'Parser work', 'codex', 'full-access', 'default',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
      )
    `;
    yield* sql`
      INSERT INTO orchestration_v2_projection_messages (
        message_id, thread_id, role, streaming, created_at, updated_at, payload_json
      ) VALUES (
        'message-1', 'thread-1', 'user', 0,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        ${JSON.stringify({ text: "please ship the parser fix" })}
      )
    `;
  });

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("153 Semantic Search", (it) => {
  it.effect("from 152 keeps every row and adds empty derived tables with triggers", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 152 });
      yield* seedRows(sql);
      const tables = yield* allTables(sql);
      const before = yield* snapshotTables(sql, tables);
      const ledgerBefore = yield* sql<{ readonly id: number; readonly name: string }>`
        SELECT migration_id AS "id", name FROM effect_sql_migrations ORDER BY migration_id
      `;

      const executed = yield* runMigrations({ toMigrationInclusive: 153 });
      assert.deepStrictEqual(executed, [[153, "SemanticSearch"]]);

      for (const table of tables) {
        const old = before.get(table) ?? [];
        const columns = Object.keys(old[0] ?? {});
        const project = (rows: ReadonlyArray<Record<string, unknown>>) =>
          rows.map((row) => String(columns.map((column) => row[column]))).toSorted();
        const after = yield* rowsOf(sql, table);
        assert.deepStrictEqual(project(after), project(old), table);
      }

      const ledgerAfter = yield* sql<{ readonly id: number; readonly name: string }>`
        SELECT migration_id AS "id", name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(ledgerAfter.slice(0, ledgerBefore.length), ledgerBefore);
      assert.deepStrictEqual(ledgerAfter.at(-1), { id: 153, name: "SemanticSearch" });

      const names = (yield* sql<TableRow>`SELECT name FROM sqlite_master WHERE type = 'table'`).map(
        (row) => row.name,
      );
      for (const table of NEW_TABLES) assert.ok(names.includes(table), table);
      const indexes =
        (yield* sql<TableRow>`SELECT name FROM sqlite_master WHERE type = 'index'`).map(
          (row) => row.name,
        );
      assert.ok(indexes.includes("semantic_pending_queue_idx"), "pending queue index");
      assert.deepStrictEqual(yield* rowsOf(sql, "semantic_passages"), []);
      assert.deepStrictEqual(yield* rowsOf(sql, "semantic_pending"), []);
      const cursors = yield* sql<{ readonly domain: string; readonly complete: number }>`
        SELECT domain, complete FROM semantic_cursors ORDER BY domain
      `;
      assert.deepStrictEqual(
        cursors.map((row) => row.domain),
        ["artifact", "kanban", "memory", "thread", "wiki"],
      );
      assert.ok(cursors.every((row) => row.complete === 0));

      // Triggers coalesce later canonical writes without touching the rows themselves.
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
        VALUES ('suite-pk-1', 'release-day', 'Ship on Tuesday.', 'fact', 'coordinator',
                '2026-01-02T00:00:00.000Z')
      `;
      yield* sql`DELETE FROM suite_kanban_comments WHERE id = 'comment-1'`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          'message-2', 'thread-1', 'assistant', 0,
          '2026-01-01T01:00:00.000Z', '2026-01-01T01:00:00.000Z',
          ${JSON.stringify({ text: "the fix ships tuesday" })}
        )
      `;
      const pending = yield* sql<{ readonly domain: string; readonly itemId: string }>`
        SELECT domain, item_id AS "itemId" FROM semantic_pending ORDER BY domain, item_id
      `;
      assert.deepStrictEqual(pending, [
        { domain: "kanban", itemId: "card-1" },
        { domain: "memory", itemId: "release-day" },
        { domain: "thread", itemId: "thread-1" },
      ]);

      // Eligibility-only changes re-pend the touched threads; guarded fields stay quiet.
      const pendingItems = () =>
        sql<{ readonly domain: string; readonly itemId: string }>`
          SELECT domain, item_id AS "itemId" FROM semantic_pending ORDER BY domain, item_id
        `.pipe(Effect.map((rows) => rows.map((row) => `${row.domain}:${row.itemId}`)));
      const clearPending = Effect.fn("SemanticSearchTest.clearPending")(function* () {
        yield* sql`DELETE FROM semantic_pending`;
      });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          'thread-2', 'project-1', 'Second thread', 'codex', 'full-access', 'default',
          '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-cancelled', 'thread-1', 1, 'codex', 'cancelled',
                '2026-01-01T00:00:00.000Z', ${JSON.stringify({ startedAt: null })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-live', 'thread-1', 2, 'codex', 'running',
                '2026-01-01T00:00:00.000Z', ${JSON.stringify({ startedAt: null })})
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          'turn-1', 'thread-1', 'run-cancelled', 1, 'user_message', 'completed',
          '2026-01-01T00:00:00.000Z',
          ${JSON.stringify({ messageId: "message-1", inputIntent: "direct" })}
        )
      `;
      yield* clearPending();
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${JSON.stringify({ messageId: "message-2", inputIntent: "direct" })}
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1"]);
      yield* clearPending();
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${JSON.stringify({ messageId: "message-2", inputIntent: "queued_turn" })}
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1"]);
      yield* clearPending();
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET type = 'assistant_message',
          status = 'completed', payload_json = ${JSON.stringify({ messageId: "message-2", inputIntent: "queued_turn", extra: 1 })}
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1"]);
      yield* clearPending();
      // Unrelated payload and status-only edits do not re-pend.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET status = 'failed',
          payload_json = ${JSON.stringify({ messageId: "message-2", inputIntent: "queued_turn", extra: 2 })}
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), []);
      // The ProjectionStore upsert path lands as an UPDATE, so it uses the update trigger.
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items (
          turn_item_id, thread_id, run_id, ordinal, type, status, updated_at, payload_json
        ) VALUES (
          'turn-1', 'thread-1', 'run-cancelled', 1, 'assistant_message', 'completed',
          '2026-01-01T00:00:00.000Z',
          ${JSON.stringify({ messageId: "message-3", inputIntent: "queued_turn" })}
        )
        ON CONFLICT(turn_item_id) DO UPDATE SET
          thread_id = excluded.thread_id, run_id = excluded.run_id, type = excluded.type,
          status = excluded.status, updated_at = excluded.updated_at,
          payload_json = excluded.payload_json
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1"]);
      yield* clearPending();
      // Moving the item re-pends both the previous and the new thread.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET thread_id = 'thread-2'
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1", "thread:thread-2"]);
      yield* clearPending();
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET thread_id = 'thread-1',
          type = 'tool_call'
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1", "thread:thread-2"]);
      yield* clearPending();
      // Once neither side is a message item, payload edits no longer matter.
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = ${JSON.stringify({ messageId: "message-9", inputIntent: "direct" })}
        WHERE turn_item_id = 'turn-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), []);

      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = ${JSON.stringify({ startedAt: "2026-01-01T01:00:00.000Z" })}
        WHERE run_id = 'run-cancelled'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1"]);
      yield* clearPending();
      yield* sql`
        UPDATE orchestration_v2_projection_runs
        SET payload_json = ${JSON.stringify({ startedAt: "2026-01-01T01:00:00.000Z" })}
        WHERE run_id = 'run-live'
      `;
      assert.deepStrictEqual(yield* pendingItems(), []);

      yield* sql`
        UPDATE projection_projects SET deleted_at = '2026-01-02T00:00:00.000Z'
        WHERE project_id = 'project-1'
      `;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1", "thread:thread-2"]);
      yield* clearPending();
      yield* sql`UPDATE projection_projects SET deleted_at = NULL WHERE project_id = 'project-1'`;
      assert.deepStrictEqual(yield* pendingItems(), ["thread:thread-1", "thread:thread-2"]);
      yield* clearPending();
      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 153 }), []);
    }),
  );
});
