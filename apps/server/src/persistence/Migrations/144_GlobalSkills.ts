import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// User-defined procedures every agent on this environment can run by slug. A row with `deleted_at`
// set is a tombstone that keeps a stale peer from resurrecting the skill; usage is per machine.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE global_skills (
      slug TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      revision INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      created_by_thread_id TEXT,
      updated_by_thread_id TEXT,
      source_environment_id TEXT NOT NULL,
      deleted_at TEXT
    )
  `;
  yield* sql`
    CREATE TABLE global_skill_usage (
      slug TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      use_count INTEGER NOT NULL,
      last_used_at TEXT NOT NULL,
      PRIMARY KEY (slug, environment_id)
    )
  `;
});
