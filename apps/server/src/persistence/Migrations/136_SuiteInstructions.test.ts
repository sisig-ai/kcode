import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("136_SuiteInstructions", (it) => {
  it.effect("keeps a Suite created before the column existed and gives it no instructions", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 135 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, color, coordinator_thread_id, created_at, archived_at)
        VALUES ('suite-1', 'Old suite', 'Ship it', 'teal', 'thread-1', '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* runMigrations();
      const rows = yield* sql<{
        readonly title: string;
        readonly goal: string;
        readonly color: string;
        readonly instructions: string;
      }>`
        SELECT title, goal, color, instructions FROM suites WHERE suite_id = 'suite-1'
      `;
      assert.deepStrictEqual(rows, [
        { title: "Old suite", goal: "Ship it", color: "teal", instructions: "" },
      ]);
    }),
  );
});
