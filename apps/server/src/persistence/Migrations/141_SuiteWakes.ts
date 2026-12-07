import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Why a Suite wanted to wake, each background turn it started, and the decisions it waits on. All
// of it is home-only: a linked machine never sees these rows.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_wake_conditions (
      suite_id TEXT NOT NULL,
      condition_key TEXT NOT NULL,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      woken_at TEXT,
      resolved_at TEXT,
      PRIMARY KEY (suite_id, condition_key)
    )
  `;
  yield* sql`
    CREATE TABLE suite_background_turns (
      turn_id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      reasons_json TEXT NOT NULL DEFAULT '[]',
      catch_up INTEGER NOT NULL DEFAULT 0,
      dispatched_at TEXT NOT NULL,
      outcome TEXT,
      summary TEXT,
      checked_json TEXT NOT NULL DEFAULT '[]',
      recorded_at TEXT,
      dismissed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX suite_background_turns_suite
      ON suite_background_turns (suite_id, dispatched_at)
  `;
  yield* sql`
    CREATE TABLE suite_needs_you (
      suite_id TEXT NOT NULL,
      item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      detail TEXT,
      thread_environment_id TEXT,
      thread_id TEXT,
      commitment_id TEXT,
      activity_id TEXT,
      since TEXT NOT NULL,
      notified_at TEXT,
      PRIMARY KEY (suite_id, item_id)
    )
  `;
});
