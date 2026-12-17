import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface MasterRow {
  readonly type: string;
  readonly name: string;
  readonly tbl_name: string;
  readonly sql: string | null;
}

interface ColumnInfo {
  readonly name: string;
  readonly type: string;
  readonly notnull: number;
  readonly dflt_value: string | null;
  readonly pk: number;
}

const NEW_TABLES = [
  "project_artifacts",
  "project_knowledge",
  "project_memories",
  "project_memory_history",
  "project_memory_tombstones",
  "project_wiki_claims",
  "project_wiki_page_revisions",
  "project_wiki_pages",
  "project_wiki_runs",
  "project_wiki_source_state",
  "suite_wiki_schedules",
] as const;

const PROJECT_TABLES = NEW_TABLES.filter((table) => table.startsWith("project_"));

const WIKI_PAIRS = [
  ["wiki_pages", "project_wiki_pages"],
  ["wiki_page_revisions", "project_wiki_page_revisions"],
  ["wiki_claims", "project_wiki_claims"],
  ["wiki_source_state", "project_wiki_source_state"],
  ["wiki_runs", "project_wiki_runs"],
] as const;

const allTables = (sql: SqlClient.SqlClient) =>
  sql<TableRow>`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
      AND name != 'effect_sql_migrations' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
    ORDER BY name
  `.pipe(Effect.map((rows) => rows.map((row) => row.name)));

const rowsOf = (sql: SqlClient.SqlClient, table: string) =>
  sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);

const sortedRows = (rows: ReadonlyArray<Record<string, unknown>>) =>
  rows.map((row) => JSON.stringify(row)).toSorted();

const masterRows = (sql: SqlClient.SqlClient) =>
  sql<MasterRow>`
    SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name
  `;

const seedRows = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
      VALUES ('suite-pk-1', 'Project KCode', 'project-kcode', 'Ship it', 'thread-one',
              '2026-01-01T00:00:00.000Z', NULL, 1)
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id)
      VALUES ('suite-pk-1', 'merge-policy', 'Never merge on Fridays.', 'preference', 'owner',
              '2026-01-01T00:00:00.000Z', 'thread-one')
    `;
    yield* sql`
      INSERT INTO suite_memory_history
        (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id, replaced_at)
      VALUES ('suite-pk-1', 'merge-policy', 'Never merge on Fridays.', 'preference', 'owner',
              '2026-01-01T00:00:00.000Z', 'thread-one', '2026-01-02T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO suite_memory_tombstones (suite_id, key, forgotten_at)
      VALUES ('suite-pk-1', 'old-policy', '2026-01-02T00:00:00.000Z')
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
      INSERT INTO wiki_page_revisions
        (page_id, revision, suite_id, run_id, title, category, summary, body, author, created_at)
      VALUES ('page-1', 1, 'suite-pk-1', 'run-1', 'Overview', 'guide', 'Summary.', 'Body text.',
              'agent', '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO wiki_claims
        (claim_id, suite_id, run_id, source_kind, source_ref, source_version, source_origin,
         source_at, unit_hash, quote, text, target_slug, state, created_at)
      VALUES ('claim-1', 'suite-pk-1', 'run-1', 'thread', 'thread-one', 'v1', 'member',
              '2026-01-01T00:00:00.000Z', 'hash-1', 'Quote', 'Claim text', 'overview', 'active',
              '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO wiki_source_state
        (suite_id, source_kind, source_ref, version, units_json, extracted_run_id, extracted_at)
      VALUES ('suite-pk-1', 'thread', 'thread-one', 'v1', '[]', 'run-1',
              '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO wiki_runs
        (run_id, suite_id, kind, trigger, local_date, state, epoch, claimed_at, created_at)
      VALUES ('run-1', 'suite-pk-1', 'ingest', 'manual', '2026-01-01', 'applied', 1,
              '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO semantic_passages
        (domain, suite_id, item_id, passage_key, source_hash, model_id, updated_at)
      VALUES ('memory', 'suite-pk-1', 'merge-policy', 'k0', 'hash-1', 'model-1',
              '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('memory', 'suite-pk-1', 'pending-only', 2, '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES ('project-seed', 'Project', '/tmp/project', '[]',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `;
  });

const insertWikiPage = (
  sql: SqlClient.SqlClient,
  projectId: string,
  pageId: string,
  slug: string,
) => sql`
  INSERT INTO project_wiki_pages
    (project_id, page_id, slug, title, category, summary, body, revision, state,
     compiled_through, updated_at, updated_by, created_at)
  VALUES (${projectId}, ${pageId}, ${slug}, 'Overview', 'guide', 'Summary.', 'Body text.',
          1, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent',
          '2026-01-01T00:00:00.000Z')
`;

const pendingKeys = (sql: SqlClient.SqlClient) =>
  sql<{ readonly key: string }>`
    SELECT domain || ':' || suite_id || ':' || item_id AS key
    FROM semantic_pending ORDER BY domain, suite_id, item_id
  `.pipe(Effect.map((rows) => rows.map((row) => row.key)));

describe("159 Project Knowledge", () => {
  it.effect("from 158 keeps every pre-existing row and schema entry and adds only its tables", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 158 });
      yield* seedRows(sql);

      const tables = yield* allTables(sql);
      const rowsBefore = new Map<string, ReadonlyArray<Record<string, unknown>>>();
      for (const table of tables) rowsBefore.set(table, yield* rowsOf(sql, table));
      const masterBefore = yield* masterRows(sql);

      const executed = yield* runMigrations({ toMigrationInclusive: 159 });
      assert.deepStrictEqual(executed, [[159, "ProjectKnowledge"]]);

      for (const table of tables) {
        const before = rowsBefore.get(table) ?? [];
        const after = yield* rowsOf(sql, table);
        if (table === "semantic_cursors") continue;
        assert.deepStrictEqual(sortedRows(after), sortedRows(before), table);
      }
      const cursorRows = yield* sql<{ readonly domain: string }>`
        SELECT domain FROM semantic_cursors ORDER BY domain
      `;
      assert.deepStrictEqual(
        cursorRows.map((row) => row.domain),
        [
          "artifact",
          "kanban",
          "memory",
          "project_artifact",
          "project_memory",
          "project_wiki",
          "thread",
          "wiki",
        ],
      );

      const masterAfter = yield* masterRows(sql);
      const key = (row: MasterRow) => `${row.type}:${row.name}`;
      const afterByKey = new Map(masterAfter.map((row) => [key(row), row]));
      for (const row of masterBefore) {
        assert.deepStrictEqual(afterByKey.get(key(row)), row, key(row));
      }

      const beforeTableNames = new Set(tables);
      const addedTables = (yield* allTables(sql))
        .filter((name) => !beforeTableNames.has(name))
        .toSorted();
      assert.deepStrictEqual(addedTables, [...NEW_TABLES].toSorted());
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("fresh through 159 has every new table and semantic cursor domain", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      const tables = yield* allTables(sql);
      for (const table of NEW_TABLES) assert.ok(tables.includes(table), table);
      const domains = yield* sql<{ readonly domain: string }>`
        SELECT domain FROM semantic_cursors
        WHERE domain IN ('project_memory', 'project_artifact', 'project_wiki')
        ORDER BY domain
      `;
      assert.deepStrictEqual(
        domains.map((row) => row.domain),
        ["project_artifact", "project_memory", "project_wiki"],
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("project wiki tables keep column parity with their Suite twins", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      for (const [suiteTable, projectTable] of WIKI_PAIRS) {
        const suiteColumns = yield* sql.unsafe<ColumnInfo>(`PRAGMA table_info("${suiteTable}")`);
        const projectColumns = yield* sql.unsafe<ColumnInfo>(
          `PRAGMA table_info("${projectTable}")`,
        );
        // These composite-key ids are NOT NULL here, while the Suite twin's single-key id is nullable.
        const notnullSkipped = new Set([
          "project_wiki_pages.page_id",
          "project_wiki_claims.claim_id",
          "project_wiki_runs.run_id",
        ]);
        const shape = (columns: ReadonlyArray<ColumnInfo>, renameSuite: boolean) =>
          columns
            .map((column) => {
              const name = renameSuite && column.name === "suite_id" ? "project_id" : column.name;
              return {
                name,
                type: column.type,
                ...(notnullSkipped.has(`${projectTable}.${name}`)
                  ? {}
                  : { notnull: column.notnull }),
                dflt_value: column.dflt_value,
              };
            })
            .toSorted((a, b) => a.name.localeCompare(b.name));
        assert.deepStrictEqual(
          shape(projectColumns, false),
          shape(suiteColumns, true),
          projectTable,
        );
      }
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("new tables are keyed by project_id first without autoincrement", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      for (const table of PROJECT_TABLES) {
        const columns = yield* sql.unsafe<ColumnInfo>(`PRAGMA table_info("${table}")`);
        const firstPk = columns.find((column) => column.pk === 1);
        assert.strictEqual(firstPk?.name, "project_id", table);
      }
      for (const table of NEW_TABLES) {
        const [row] = yield* sql<{ readonly sql: string | null }>`
          SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${table}
        `;
        assert.ok(!(row?.sql ?? "").toUpperCase().includes("AUTOINCREMENT"), table);
      }

      yield* insertWikiPage(sql, "project-a", "shared-page", "overview");
      yield* insertWikiPage(sql, "project-b", "shared-page", "overview");
      for (const projectId of ["project-a", "project-b"]) {
        yield* sql`
          INSERT INTO project_wiki_claims
            (project_id, claim_id, run_id, source_kind, source_ref, source_version,
             source_origin, source_at, unit_hash, quote, text, target_slug, state, created_at)
          VALUES (${projectId}, 'shared-claim', 'run-shared', 'thread', 'thread-one', 'v1',
                  'member', '2026-01-01T00:00:00.000Z', 'hash-1', 'Quote', 'Claim text',
                  'overview', 'active', '2026-01-01T00:00:00.000Z')
        `;
        yield* sql`
          INSERT INTO project_wiki_runs
            (project_id, run_id, kind, trigger, local_date, state, epoch, claimed_at, created_at)
          VALUES (${projectId}, 'shared-run', 'ingest', 'manual', '2026-01-01', 'applied', 1,
                  '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
        `;
      }

      const duplicate = yield* Effect.flip(
        insertWikiPage(sql, "project-a", "other-page", "overview"),
      );
      assert.strictEqual(duplicate._tag, "SqlError");

      const nullPage = yield* Effect.flip(
        sql`
          INSERT INTO project_wiki_pages
            (project_id, page_id, slug, title, category, summary, body, revision, state,
             compiled_through, updated_at, updated_by, created_at)
          VALUES ('project-null-page', NULL, 'null-page', 'Overview', 'guide', 'Summary.', 'Body.',
                  1, 'active', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'agent',
                  '2026-01-01T00:00:00.000Z')
        `,
      );
      assert.strictEqual(nullPage._tag, "SqlError");
      const nullClaim = yield* Effect.flip(
        sql`
          INSERT INTO project_wiki_claims
            (project_id, claim_id, run_id, source_kind, source_ref, source_version,
             source_origin, source_at, unit_hash, quote, text, target_slug, state, created_at)
          VALUES ('project-null-claim', NULL, 'run-1', 'memory', 'key-1', 'v1', 'owner',
                  '2026-01-01T00:00:00.000Z', 'hash-1', 'Quote', 'Claim text', 'overview',
                  'active', '2026-01-01T00:00:00.000Z')
        `,
      );
      assert.strictEqual(nullClaim._tag, "SqlError");
      const nullRun = yield* Effect.flip(
        sql`
          INSERT INTO project_wiki_runs
            (project_id, run_id, kind, trigger, local_date, state, epoch, claimed_at, created_at)
          VALUES ('project-null-run', NULL, 'ingest', 'manual', '2026-01-01', 'applied', 1,
                  '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
        `,
      );
      assert.strictEqual(nullRun._tag, "SqlError");
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect(
    "triggers enqueue project rows under the project id and re-enqueue on wiki toggle",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations();
        const clearPending = () => sql`DELETE FROM semantic_pending`;

        yield* sql`
        INSERT INTO project_memories (project_id, key, text, kind, updated_at)
        VALUES ('project-a', 'merge-policy', 'Never merge on Fridays.', 'preference',
                '2026-01-01T00:00:00.000Z')
      `;
        assert.deepStrictEqual(yield* pendingKeys(sql), ["project_memory:project-a:merge-policy"]);
        yield* clearPending();

        yield* sql`
        INSERT INTO project_artifacts (project_id, name, content, revision, updated_at)
        VALUES ('project-a', 'plan.md', '# Plan', 1, '2026-01-01T00:00:00.000Z')
      `;
        assert.deepStrictEqual(yield* pendingKeys(sql), ["project_artifact:project-a:plan.md"]);
        yield* clearPending();

        yield* insertWikiPage(sql, "project-a", "page-a", "overview");
        assert.deepStrictEqual(yield* pendingKeys(sql), ["project_wiki:project-a:overview"]);
        yield* clearPending();

        yield* sql`
        INSERT INTO project_knowledge (project_id, updated_at)
        VALUES ('project-a', '2026-01-01T00:00:00.000Z')
      `;
        assert.deepStrictEqual(yield* pendingKeys(sql), ["project_wiki:project-a:overview"]);
        yield* clearPending();

        yield* insertWikiPage(sql, "project-b", "page-b", "overview");
        yield* sql`
        INSERT INTO project_knowledge (project_id, updated_at)
        VALUES ('project-b', '2026-01-01T00:00:00.000Z')
      `;
        yield* clearPending();

        yield* sql`
        UPDATE project_knowledge SET wiki_enabled = 1 WHERE project_id = 'project-a'
      `;
        assert.deepStrictEqual(yield* pendingKeys(sql), ["project_wiki:project-a:overview"]);
        yield* clearPending();

        yield* sql`
        UPDATE project_knowledge SET wiki_schedule = 'daily' WHERE project_id = 'project-a'
      `;
        assert.deepStrictEqual(yield* pendingKeys(sql), []);

        yield* sql`
        INSERT INTO project_memories (project_id, key, text, kind, updated_at)
        VALUES ('project-b', 'b-memory', 'B fact.', 'fact', '2026-01-01T00:00:00.000Z')
      `;
        yield* sql`
        INSERT INTO project_artifacts (project_id, name, content, revision, updated_at)
        VALUES ('project-b', 'b.md', '# B', 1, '2026-01-01T00:00:00.000Z')
      `;
        yield* sql`
        INSERT INTO projection_projects (
          project_id, title, workspace_root, scripts_json, created_at, updated_at
        ) VALUES
          ('project-a', 'Project A', '/tmp/a', '[]', '2026-01-01T00:00:00.000Z',
           '2026-01-01T00:00:00.000Z'),
          ('project-b', 'Project B', '/tmp/b', '[]', '2026-01-01T00:00:00.000Z',
           '2026-01-01T00:00:00.000Z')
      `;
        yield* clearPending();

        yield* sql`
        UPDATE projection_projects SET deleted_at = '2026-01-02T00:00:00.000Z'
        WHERE project_id = 'project-a'
      `;
        assert.deepStrictEqual(yield* pendingKeys(sql), [
          "project_artifact:project-a:plan.md",
          "project_memory:project-a:merge-policy",
          "project_wiki:project-a:overview",
        ]);
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
