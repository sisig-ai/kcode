import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The copy of a Suite's goal and memory that a linked environment keeps, alongside its artifacts.
// `memory_stamp` is the stamp the Suite's own environment sent with the memory this copy holds;
// NULL means it never sent one, so the memory tools refuse until a newer home shares it.
// `local_seq`, `dirty` and `deleted` mean exactly what they do on `suite_mirror_artifacts`.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_mirror_suites (
      home_environment_id TEXT NOT NULL,
      suite_id TEXT NOT NULL,
      link_session_id TEXT NOT NULL DEFAULT '',
      goal TEXT NOT NULL DEFAULT '',
      memory_stamp TEXT,
      PRIMARY KEY (home_environment_id, suite_id, link_session_id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_mirror_memories (
      home_environment_id TEXT NOT NULL,
      suite_id TEXT NOT NULL,
      key TEXT NOT NULL,
      link_session_id TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      local_seq INTEGER NOT NULL DEFAULT 0,
      dirty INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (home_environment_id, suite_id, key, link_session_id)
    )
  `;
});
