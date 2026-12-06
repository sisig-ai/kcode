import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What this environment queues for a coordinator on a linked environment to collect.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE remote_coordinator_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      origin_environment_id TEXT NOT NULL,
      coordinator_thread_id TEXT NOT NULL,
      coordinator_role TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      thread_title TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX remote_coordinator_reports_origin_id
    ON remote_coordinator_reports (origin_environment_id, id)
  `;
});
