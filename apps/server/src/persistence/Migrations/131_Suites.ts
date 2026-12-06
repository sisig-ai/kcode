import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Suites are side tables, not orchestration events: they need no replay, and PendingSettleScripts
// is the precedent for small server-owned state living next to the event log.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suites (
      suite_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      coordinator_thread_id TEXT NOT NULL UNIQUE,
      created_at TEXT NOT NULL,
      archived_at TEXT
    )
  `;
  // The primary key is what keeps a thread in at most one Suite.
  yield* sql`
    CREATE TABLE suite_threads (
      suite_id TEXT NOT NULL,
      environment_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      title TEXT NOT NULL,
      source TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (environment_id, thread_id)
    )
  `;
  yield* sql`
    CREATE INDEX suite_threads_suite_id ON suite_threads (suite_id)
  `;
  yield* sql`
    CREATE TABLE suite_memories (
      suite_id TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (suite_id, key)
    )
  `;
  yield* sql`
    CREATE TABLE suite_artifacts (
      suite_id TEXT NOT NULL,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      PRIMARY KEY (suite_id, name)
    )
  `;
  // A Suite's member threads on a linked environment read and write this copy of its artifacts, so
  // they work while the Suite's own environment is asleep (`SuiteMirror` and `SuiteRemoteSync`).
  // `link_session_id` is the peer link that owns the copy: only that link's calls reach its rows.
  yield* sql`
    CREATE TABLE suite_mirror_threads (
      thread_id TEXT PRIMARY KEY,
      home_environment_id TEXT NOT NULL,
      suite_id TEXT NOT NULL,
      suite_title TEXT NOT NULL,
      link_session_id TEXT NOT NULL DEFAULT '',
      joined_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX suite_mirror_threads_suite
      ON suite_mirror_threads (home_environment_id, suite_id, link_session_id)
  `;
  // `revision` is the home revision this copy is based on (0 = created here); `dirty` marks a local
  // change the home environment has not applied yet, and `deleted` a local delete until it is acked.
  // `local_seq` rises with every local change, so an acknowledgement only clears the one it saw.
  yield* sql`
    CREATE TABLE suite_mirror_artifacts (
      home_environment_id TEXT NOT NULL,
      suite_id TEXT NOT NULL,
      name TEXT NOT NULL,
      link_session_id TEXT NOT NULL DEFAULT '',
      content TEXT NOT NULL,
      revision INTEGER NOT NULL,
      local_seq INTEGER NOT NULL DEFAULT 0,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      dirty INTEGER NOT NULL DEFAULT 0,
      deleted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (home_environment_id, suite_id, name, link_session_id)
    )
  `;
});
