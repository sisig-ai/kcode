import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The mirror side has a read copy of the home board and a write outbox; the home side records the
// outbox ops it already applied. All six are link-scoped caches or queues, so none is Suite state.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE suite_mirror_kanban_boards (
      home_environment_id TEXT NOT NULL,
      suite_id TEXT NOT NULL,
      link_session_id TEXT NOT NULL,
      prefix TEXT NOT NULL DEFAULT '',
      revision INTEGER,
      omitted_cards INTEGER NOT NULL DEFAULT 0,
      home_supported INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (home_environment_id, suite_id, link_session_id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_mirror_kanban_cards (
      home_environment_id TEXT NOT NULL, suite_id TEXT NOT NULL, link_session_id TEXT NOT NULL,
      id TEXT NOT NULL, card_key TEXT NOT NULL, seq INTEGER NOT NULL, title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT, comment_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      PRIMARY KEY (home_environment_id, suite_id, link_session_id, id)
    )
  `;
  yield* sql`
    CREATE TABLE suite_mirror_kanban_comments (
      home_environment_id TEXT NOT NULL, suite_id TEXT NOT NULL, link_session_id TEXT NOT NULL,
      id TEXT NOT NULL, card_id TEXT NOT NULL, body TEXT NOT NULL, author_role TEXT NOT NULL,
      author_thread_id TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY (home_environment_id, suite_id, link_session_id, id)
    )
  `;
  yield* sql`
    CREATE INDEX suite_mirror_kanban_comments_card
      ON suite_mirror_kanban_comments (home_environment_id, suite_id, link_session_id, card_id, created_at)
  `;
  yield* sql`
    CREATE TABLE suite_mirror_kanban_card_artifacts (
      home_environment_id TEXT NOT NULL, suite_id TEXT NOT NULL, link_session_id TEXT NOT NULL,
      card_id TEXT NOT NULL, artifact_name TEXT NOT NULL,
      PRIMARY KEY (home_environment_id, suite_id, link_session_id, card_id, artifact_name)
    )
  `;
  yield* sql`
    CREATE TABLE suite_kanban_outbox (
      op_id TEXT PRIMARY KEY,
      home_environment_id TEXT NOT NULL, suite_id TEXT NOT NULL, link_session_id TEXT NOT NULL,
      kind TEXT NOT NULL, card_id TEXT NOT NULL, thread_id TEXT,
      payload_json TEXT NOT NULL, created_at TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      attempts INTEGER NOT NULL DEFAULT 0, last_error TEXT
    )
  `;
  yield* sql`
    CREATE INDEX suite_kanban_outbox_queue
      ON suite_kanban_outbox (home_environment_id, suite_id, link_session_id, state, created_at)
  `;
  yield* sql`
    CREATE TABLE suite_kanban_applied_ops (
      op_id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL, source_environment_id TEXT NOT NULL,
      card_id TEXT, comment_id TEXT, error TEXT, applied_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX suite_kanban_applied_ops_suite ON suite_kanban_applied_ops (suite_id, applied_at)
  `;
});
