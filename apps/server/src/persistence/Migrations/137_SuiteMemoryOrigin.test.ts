import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("137_SuiteMemoryOrigin", (it) => {
  it.effect("keeps every entry and makes old preferences the user's, the rest the agent's", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 136 });
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id)
        VALUES
          ('suite-1', 'never-friday', 'Never merge on Fridays.', 'preference', '2026-01-01T00:00:00.000Z', 'thread-agent'),
          ('suite-1', 'gate', 'The changelog is the gate.', 'project', '2026-01-02T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO suite_mirror_memories
          (home_environment_id, suite_id, key, text, kind, updated_at)
        VALUES
          ('home', 'suite-1', 'never-friday', 'Never merge on Fridays.', 'preference', '2026-01-01T00:00:00.000Z'),
          ('home', 'suite-1', 'status', 'Thread A merged.', 'thread', '2026-01-02T00:00:00.000Z')
      `;
      yield* runMigrations({ toMigrationInclusive: 137 });
      assert.deepStrictEqual(
        yield* sql`SELECT key, text, kind, origin, updated_by_thread_id AS "author" FROM suite_memories ORDER BY key`,
        [
          {
            key: "gate",
            text: "The changelog is the gate.",
            kind: "project",
            origin: "coordinator",
            author: null,
          },
          {
            key: "never-friday",
            text: "Never merge on Fridays.",
            kind: "preference",
            origin: "owner",
            author: "thread-agent",
          },
        ],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT key, origin FROM suite_mirror_memories ORDER BY key`,
        [
          { key: "never-friday", origin: "owner" },
          { key: "status", origin: "coordinator" },
        ],
      );
    }),
  );
});
