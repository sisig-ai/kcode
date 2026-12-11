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

const KANBAN_TABLES = [
  "suite_kanban_card_artifacts",
  "suite_kanban_cards",
  "suite_kanban_comments",
] as const;

// 151 adds three columns and three tables. Every row any table held before it keeps every value,
// each Suite gets its kanban prefix from its title (archived Suites included), the first
// card sequence of every Suite starts at 1, and its kanban revision starts at 0.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("151 Suite Kanban", (it) => {
  it.effect("backfills unique prefixes, adds the kanban tables, and keeps every row", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 150 });
      yield* sql`
        INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at)
        VALUES
          ('suite-pk-1', 'Project KCode', 'project-kcode', 'Ship it', 'thread-one', '2026-01-01T00:00:00.000Z', NULL),
          ('suite-pk-2', 'Project KCode', 'project-kcode-2', 'Ship it twice', 'thread-two', '2026-02-01T00:00:00.000Z', NULL),
          ('suite-vci', 'Village Caregiving Integration', 'village-caregiving-integration', 'Care', 'thread-three', '2026-03-01T00:00:00.000Z', NULL),
          ('suite-kco', 'KCode', 'kcode', 'All of it', 'thread-four', '2026-04-01T00:00:00.000Z', NULL),
          ('suite-sk', '!!!', 'suite', 'Nothing named', 'thread-five', '2026-05-01T00:00:00.000Z', '2026-05-02T00:00:00.000Z')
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
        INSERT INTO wiki_pages (
          page_id, suite_id, slug, title, category, summary, body, revision, state,
          compiled_through, updated_at, updated_by, created_at
        ) VALUES (
          'page-1', 'suite-pk-1', 'release-policy', 'Release policy', 'Preference', 'Fridays only',
          '# Release policy', 1, 'active', '2026-01-01T00:00:00.000Z',
          '2026-01-01T00:00:00.000Z', 'run-1', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO wiki_claims (
          claim_id, suite_id, run_id, source_kind, source_ref, source_version, source_origin,
          source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category,
          state, page_id, marker, drop_reason, quote_state, created_at
        ) VALUES (
          'claim-1', 'suite-pk-1', 'run-1', 'memory', 'merge-policy', 'v1', 'owner',
          '2026-01-01T00:00:00.000Z', NULL, 'hash-1', 'Never merge on Fridays.',
          'Never merge on Fridays.', 'release-policy', 'Release policy', 'Preference',
          'applied', 'page-1', 'c1', NULL, 'valid', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO wiki_source_state (
          suite_id, source_kind, source_ref, version, units_json, extracted_run_id, extracted_at
        ) VALUES (
          'suite-pk-1', 'memory', 'merge-policy', 'v1', NULL, 'run-1', '2026-01-01T00:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO wiki_runs (
          run_id, suite_id, kind, trigger, local_date, state, epoch, claimed_at, created_at
        ) VALUES (
          'run-1', 'suite-pk-1', 'ingest', 'user', '2026-01-05', 'applied', 1,
          '2026-01-05T04:00:00.000Z', '2026-01-05T04:00:00.000Z'
        )
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (
          'thread-one', 'project-1', 'Agent chat', 'codex', 'full-access', 'default',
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

      const prefixes = yield* sql<PrefixRow>`
        SELECT suite_id AS "suiteId", kanban_prefix AS "prefix",
               kanban_next_seq AS "nextSeq", kanban_revision AS "revision"
        FROM suites
        ORDER BY created_at, suite_id
      `;
      assert.deepStrictEqual(prefixes, [
        { suiteId: "suite-pk-1", prefix: "PK", nextSeq: 1, revision: 0 },
        { suiteId: "suite-pk-2", prefix: "PK2", nextSeq: 1, revision: 0 },
        { suiteId: "suite-vci", prefix: "VCI", nextSeq: 1, revision: 0 },
        { suiteId: "suite-kco", prefix: "KCO", nextSeq: 1, revision: 0 },
        { suiteId: "suite-sk", prefix: "SK", nextSeq: 1, revision: 0 },
      ]);
      assert.strictEqual(
        new Set(prefixes.map((row) => row.prefix)).size,
        prefixes.length,
        "prefixes are distinct",
      );
      for (const table of KANBAN_TABLES) {
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
      }
      assert.deepStrictEqual(yield* runMigrations(), []);
    }),
  );
});
