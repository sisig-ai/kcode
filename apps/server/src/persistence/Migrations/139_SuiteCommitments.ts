import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What a Suite promised to deliver, kept only on the Suite's own machine. `relies_on` is a JSON
// array of the owner decision keys the work was briefed with.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_commitments (
      commitment_id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      outcome TEXT NOT NULL,
      done_when TEXT NOT NULL,
      owner TEXT NOT NULL,
      thread_environment_id TEXT,
      thread_id TEXT,
      run_id TEXT,
      state TEXT NOT NULL,
      due_at TEXT,
      retry_at TEXT,
      resolution TEXT,
      evidence TEXT,
      relies_on TEXT NOT NULL DEFAULT '[]',
      flag TEXT,
      source TEXT NOT NULL,
      source_ref TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      closed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX suite_commitments_suite ON suite_commitments (suite_id, state)
  `;
  yield* sql`
    CREATE INDEX suite_commitments_thread ON suite_commitments (thread_id, state)
  `;
});
