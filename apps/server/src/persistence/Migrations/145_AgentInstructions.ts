import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// One row per environment: the instructions every agent here is given. `replace_global` says
// whether the user's own global instructions are replaced rather than extended.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE agent_instructions (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      content TEXT NOT NULL,
      replace_global INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      source_environment_id TEXT NOT NULL
    )
  `;
});
