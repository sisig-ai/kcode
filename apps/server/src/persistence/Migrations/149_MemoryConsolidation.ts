import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// `memory_archive` is append-only: only a human erase removes a row, and the LLM wiki reads it as a raw source.
// UNIQUE(scope_id, local_date) allows one consolidation run per scope per local day.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE memory_consolidation_runs (
      run_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      suite_id TEXT,
      local_date TEXT NOT NULL,
      mode TEXT NOT NULL,
      state TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      stamp_before TEXT NOT NULL,
      stamp_after TEXT,
      snapshot_json TEXT NOT NULL,
      plan_json TEXT,
      applied_json TEXT,
      dropped_json TEXT,
      chars_before INTEGER,
      chars_after INTEGER,
      model_json TEXT,
      reason TEXT,
      created_at TEXT NOT NULL,
      applied_at TEXT,
      undone_at TEXT,
      UNIQUE (scope_id, local_date)
    )
  `;
  yield* sql`
    CREATE INDEX memory_consolidation_runs_suite ON memory_consolidation_runs (suite_id)
  `;
  yield* sql`
    CREATE TABLE memory_archive (
      archive_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      suite_id TEXT,
      run_id TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      origin TEXT,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      reason TEXT NOT NULL,
      replaced_by TEXT,
      archived_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX memory_archive_scope_key ON memory_archive (scope_id, key)
  `;
  yield* sql`
    CREATE INDEX memory_archive_suite ON memory_archive (suite_id)
  `;
  yield* sql`
    CREATE TABLE memory_proposals (
      proposal_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      suite_id TEXT,
      run_id TEXT NOT NULL,
      op_json TEXT NOT NULL,
      sources_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX memory_proposals_scope_state ON memory_proposals (scope_id, state)
  `;
  yield* sql`
    CREATE INDEX memory_proposals_scope_fingerprint
      ON memory_proposals (scope_id, fingerprint)
  `;
});
