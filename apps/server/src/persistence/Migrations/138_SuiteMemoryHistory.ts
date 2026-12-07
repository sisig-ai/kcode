import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Kept only on the Suite's own machine and never synced. `suite_memory_history` holds the last few
// replaced versions of each entry, for undo. A forget removes them and leaves a tombstone, so a
// write from a linked machine made before the forget cannot bring the fact back.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_memory_history (
      history_id INTEGER PRIMARY KEY AUTOINCREMENT,
      suite_id TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      replaced_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX suite_memory_history_key ON suite_memory_history (suite_id, key, history_id)
  `;
  yield* sql`
    CREATE TABLE suite_memory_tombstones (
      suite_id TEXT NOT NULL,
      key TEXT NOT NULL,
      forgotten_at TEXT NOT NULL,
      PRIMARY KEY (suite_id, key)
    )
  `;
});
