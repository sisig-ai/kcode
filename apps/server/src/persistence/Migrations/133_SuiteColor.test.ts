import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("133_SuiteColor", (it) => {
  it.effect("gives a Suite created before the column existed the blue default", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 132 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at)
        VALUES ('suite-1', 'Old suite', '', 'thread-1', '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* runMigrations();
      const rows = yield* sql<{ readonly color: string }>`
        SELECT color FROM suites WHERE suite_id = 'suite-1'
      `;
      assert.deepStrictEqual(rows, [{ color: "blue" }]);
    }),
  );
});
