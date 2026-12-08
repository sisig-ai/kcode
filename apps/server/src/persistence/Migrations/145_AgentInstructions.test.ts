import { EnvironmentId } from "@kcode/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as GlobalSkillService from "../../globalSkills/GlobalSkillService.ts";
import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

// Agent Instructions only adds a table: every row any table held before it is still there
// afterwards with the same values.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("145 Agent Instructions", (it) => {
  it.effect("adds its table empty, keeps every existing row and reads defaults", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 144 });
      yield* sql`
        INSERT INTO global_skills
          (slug, name, description, content, enabled, revision, created_at, updated_at,
           created_by_thread_id, updated_by_thread_id, source_environment_id, deleted_at)
        VALUES ('deploy-check', 'Deploy check', '', '# Steps', 1, 2,
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
                NULL, NULL, 'environment-a', NULL)
      `;
      yield* sql`
        INSERT INTO global_skill_usage (slug, environment_id, use_count, last_used_at)
        VALUES ('deploy-check', 'environment-a', 3, '2026-01-01T00:00:00.000Z')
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
      assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "agent_instructions"`), []);

      const service = yield* Layer.build(
        GlobalSkillService.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SqlClient.SqlClient, sql),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-a")),
              }),
            ),
          ),
        ),
      );
      assert.deepStrictEqual(
        yield* Context.get(service, GlobalSkillService.GlobalSkillService).agentInstructions(),
        { content: "", replaceGlobal: false, updatedAt: null },
      );
    }),
  );
});
