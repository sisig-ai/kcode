import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Derived semantic passages live outside Suite snapshots and sync: they are a local cache of
// canonical text, rebuilt by the search indexer. Triggers only coalesce invalidations into
// `semantic_pending` (one row per item, version bumped per change); embedding happens in the
// indexer loop, never inside a canonical write. Cursors make the first backfill resumable.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE semantic_passages (
      domain TEXT NOT NULL,
      suite_id TEXT NOT NULL DEFAULT '',
      item_id TEXT NOT NULL,
      passage_key TEXT NOT NULL,
      message_id TEXT,
      project_id TEXT,
      source_hash TEXT NOT NULL,
      body_offset INTEGER NOT NULL DEFAULT 0,
      vector BLOB,
      model_id TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (domain, suite_id, item_id, passage_key)
    )
  `;
  yield* sql`
    CREATE TABLE semantic_pending (
      domain TEXT NOT NULL,
      suite_id TEXT NOT NULL DEFAULT '',
      item_id TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 0,
      enqueued_at TEXT NOT NULL,
      PRIMARY KEY (domain, suite_id, item_id)
    )
  `;
  // The drain loop seeks pending rows in this order; the passages primary key already
  // serves the query keyset (domain, suite_id, item_id, passage_key) and pending anti-joins.
  yield* sql`
    CREATE INDEX semantic_pending_queue_idx
    ON semantic_pending (enqueued_at, domain, suite_id, item_id)
  `;
  yield* sql`
    CREATE TABLE semantic_cursors (
      domain TEXT PRIMARY KEY,
      cursor_suite_id TEXT NOT NULL DEFAULT '',
      cursor_item_id TEXT NOT NULL DEFAULT '',
      complete INTEGER NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE semantic_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `;
  yield* sql`
    INSERT INTO semantic_cursors (domain) VALUES
      ('memory'), ('artifact'), ('wiki'), ('kanban'), ('thread')
  `;
  yield* sql`INSERT INTO semantic_meta (key, value) VALUES ('model_id', '')`;

  yield* sql`
    CREATE TRIGGER semantic_memory_insert AFTER INSERT ON suite_memories BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('memory', new.suite_id, new.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_memory_update AFTER UPDATE ON suite_memories BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('memory', new.suite_id, new.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('memory', old.suite_id, old.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_memory_delete AFTER DELETE ON suite_memories BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('memory', old.suite_id, old.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_artifact_insert AFTER INSERT ON suite_artifacts BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('artifact', new.suite_id, new.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_artifact_update AFTER UPDATE ON suite_artifacts BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('artifact', new.suite_id, new.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('artifact', old.suite_id, old.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_artifact_delete AFTER DELETE ON suite_artifacts BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('artifact', old.suite_id, old.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_wiki_insert AFTER INSERT ON wiki_pages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('wiki', new.suite_id, new.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_wiki_update AFTER UPDATE ON wiki_pages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('wiki', new.suite_id, new.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('wiki', old.suite_id, old.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_wiki_delete AFTER DELETE ON wiki_pages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('wiki', old.suite_id, old.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_kanban_card_insert AFTER INSERT ON suite_kanban_cards BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', new.suite_id, new.id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_kanban_card_update AFTER UPDATE ON suite_kanban_cards BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', new.suite_id, new.id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', old.suite_id, old.id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_kanban_card_delete AFTER DELETE ON suite_kanban_cards BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', old.suite_id, old.id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_kanban_comment_insert AFTER INSERT ON suite_kanban_comments BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', new.suite_id, new.card_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_kanban_comment_update AFTER UPDATE ON suite_kanban_comments BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', new.suite_id, new.card_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', old.suite_id, old.card_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_kanban_comment_delete AFTER DELETE ON suite_kanban_comments BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('kanban', old.suite_id, old.card_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  // A Suite going away or its wiki switching off changes eligibility without touching content.
  yield* sql`
    CREATE TRIGGER semantic_suite_update AFTER UPDATE ON suites
    WHEN old.wiki_enabled IS NOT new.wiki_enabled OR old.archived_at IS NOT new.archived_at
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'memory', suite_id, key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM suite_memories WHERE suite_id = new.suite_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'artifact', suite_id, name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM suite_artifacts WHERE suite_id = new.suite_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'wiki', suite_id, slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM wiki_pages WHERE suite_id = new.suite_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'kanban', suite_id, id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM suite_kanban_cards WHERE suite_id = new.suite_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_thread_insert AFTER INSERT ON orchestration_v2_projection_threads BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_thread_update AFTER UPDATE ON orchestration_v2_projection_threads
    WHEN new.title IS NOT old.title
      OR new.project_id IS NOT old.project_id
      OR new.archived_at IS NOT old.archived_at
      OR new.deleted_at IS NOT old.deleted_at
      OR (CASE WHEN json_valid(new.payload_json) AND json_valid(old.payload_json) THEN
            json_extract(new.payload_json, '$.title')
              IS NOT json_extract(old.payload_json, '$.title')
            OR json_extract(new.payload_json, '$.lineage.relationshipToParent')
              IS NOT json_extract(old.payload_json, '$.lineage.relationshipToParent')
            OR json_extract(new.payload_json, '$.lineage.sideChat')
              IS NOT json_extract(old.payload_json, '$.lineage.sideChat')
            OR json_extract(new.payload_json, '$.lineage.workflowStep')
              IS NOT json_extract(old.payload_json, '$.lineage.workflowStep')
            OR json_type(new.payload_json, '$.delegatedFrom')
              IS NOT json_type(old.payload_json, '$.delegatedFrom')
            OR json_extract(new.payload_json, '$.handoff.state')
              IS NOT json_extract(old.payload_json, '$.handoff.state')
          ELSE 1 END)
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_thread_delete AFTER DELETE ON orchestration_v2_projection_threads BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  // Deleting or restoring a project changes every member thread's eligibility at once.
  yield* sql`
    CREATE TRIGGER semantic_project_update AFTER UPDATE ON projection_projects
    WHEN old.deleted_at IS NOT new.deleted_at OR old.project_id IS NOT new.project_id
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'thread', '', thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM orchestration_v2_projection_threads WHERE project_id = new.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'thread', '', thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM orchestration_v2_projection_threads WHERE project_id = old.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_message_insert AFTER INSERT ON orchestration_v2_projection_messages
    WHEN new.streaming = 0
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_message_update AFTER UPDATE ON orchestration_v2_projection_messages
    WHEN old.streaming IS NOT new.streaming
      OR old.role IS NOT new.role
      OR old.thread_id IS NOT new.thread_id
      OR new.search_text IS NOT old.search_text
      OR (new.streaming = 0 AND (CASE
            WHEN json_valid(new.payload_json) AND json_valid(old.payload_json) THEN
              json_extract(new.payload_json, '$.text')
                IS NOT json_extract(old.payload_json, '$.text')
              OR json_extract(new.payload_json, '$.createdBy')
                IS NOT json_extract(old.payload_json, '$.createdBy')
            ELSE 1 END))
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_message_delete AFTER DELETE ON orchestration_v2_projection_messages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  // A run leaving or entering rolled_back/cancelled changes which messages may be shown.
  yield* sql`
    CREATE TRIGGER semantic_run_insert AFTER INSERT ON orchestration_v2_projection_runs BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_run_update AFTER UPDATE ON orchestration_v2_projection_runs
    WHEN old.status IS NOT new.status OR old.thread_id IS NOT new.thread_id
      OR ((old.status = 'cancelled' OR new.status = 'cancelled')
        AND (CASE WHEN json_valid(new.payload_json) AND json_valid(old.payload_json) THEN
              json_extract(new.payload_json, '$.startedAt')
                IS NOT json_extract(old.payload_json, '$.startedAt')
            ELSE 1 END))
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_run_delete AFTER DELETE ON orchestration_v2_projection_runs BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  // A cancelled run's messages show only where a shown turn item carries them.
  yield* sql`
    CREATE TRIGGER semantic_turn_item_insert AFTER INSERT ON orchestration_v2_projection_turn_items
    WHEN new.type IN ('user_message', 'assistant_message')
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  // Turn-item writes upsert (INSERT ... ON CONFLICT DO UPDATE), so eligibility changes land as UPDATEs.
  yield* sql`
    CREATE TRIGGER semantic_turn_item_update AFTER UPDATE ON orchestration_v2_projection_turn_items
    WHEN (old.type IN ('user_message', 'assistant_message')
        OR new.type IN ('user_message', 'assistant_message'))
      AND (
        old.thread_id IS NOT new.thread_id
        OR old.run_id IS NOT new.run_id
        OR old.type IS NOT new.type
        OR (CASE WHEN json_valid(new.payload_json) AND json_valid(old.payload_json) THEN
              json_extract(new.payload_json, '$.messageId')
                IS NOT json_extract(old.payload_json, '$.messageId')
              OR json_extract(new.payload_json, '$.inputIntent')
                IS NOT json_extract(old.payload_json, '$.inputIntent')
            ELSE 1 END)
      )
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', new.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_turn_item_delete AFTER DELETE ON orchestration_v2_projection_turn_items
    WHEN old.type IN ('user_message', 'assistant_message')
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('thread', '', old.thread_id, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
});
