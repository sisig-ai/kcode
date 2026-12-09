import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// One daily checkpoint per coordinator chat and local day. `state` drives the lifecycle
// (generating | ready | applied | stale | skipped | failed); `epoch` fences a row claimed under a
// control-plane lease so a standby never writes another machine's checkpoint.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE coordinator_rollovers (
      thread_id TEXT NOT NULL,
      local_date TEXT NOT NULL,
      scope_id TEXT NOT NULL,
      state TEXT NOT NULL,
      reason TEXT,
      epoch INTEGER NOT NULL,
      claimed_at TEXT NOT NULL,
      covered_from_ordinal INTEGER,
      covered_to_ordinal INTEGER,
      checkpoint_json TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      model_json TEXT,
      input_chars INTEGER,
      consumed_by_run_id TEXT,
      ready_at TEXT,
      PRIMARY KEY (thread_id, local_date)
    )
  `;
});
