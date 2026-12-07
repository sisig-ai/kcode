import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("134_SuiteMemoryAuthor", (it) => {
  it.effect("leaves an entry written before the column existed with no author", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 133 });
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, updated_at)
        VALUES ('suite-1', 'goal-gate', 'The changelog is the gate.', 'project', '2026-01-01T00:00:00.000Z')
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly updatedByThreadId: string | null }>`
        SELECT updated_by_thread_id AS "updatedByThreadId" FROM suite_memories WHERE suite_id = 'suite-1'
      `;
      assert.deepStrictEqual(rows, [{ updatedByThreadId: null }]);
    }),
  );
});
