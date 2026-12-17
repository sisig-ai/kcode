import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Every table is keyed by project_id first with natural or UUID keys and no autoincrement, so a
// project's rows move to another project id or machine by rewriting project_id only.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`
    CREATE TABLE project_knowledge (
      project_id TEXT PRIMARY KEY,
      wiki_enabled INTEGER NOT NULL DEFAULT 0,
      wiki_schedule TEXT NOT NULL DEFAULT 'off',
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE project_memories (
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'member',
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      PRIMARY KEY (project_id, key)
    )
  `;
  yield* sql`
    CREATE TABLE project_memory_history (
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      version INTEGER NOT NULL,
      text TEXT NOT NULL,
      kind TEXT NOT NULL,
      origin TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      replaced_at TEXT NOT NULL,
      PRIMARY KEY (project_id, key, version)
    )
  `;
  yield* sql`
    CREATE TABLE project_memory_tombstones (
      project_id TEXT NOT NULL,
      key TEXT NOT NULL,
      forgotten_at TEXT NOT NULL,
      PRIMARY KEY (project_id, key)
    )
  `;
  yield* sql`
    CREATE TABLE project_artifacts (
      project_id TEXT NOT NULL,
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      revision INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by_thread_id TEXT,
      PRIMARY KEY (project_id, name)
    )
  `;
  yield* sql`
    CREATE TABLE suite_wiki_schedules (
      suite_id TEXT PRIMARY KEY,
      schedule TEXT NOT NULL DEFAULT 'off',
      updated_at TEXT NOT NULL
    )
  `;

  yield* sql`
    CREATE TABLE project_wiki_pages (
      project_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      slug TEXT NOT NULL,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      revision INTEGER NOT NULL,
      state TEXT NOT NULL,
      compiled_through TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, page_id),
      UNIQUE (project_id, slug)
    )
  `;
  yield* sql`
    CREATE TABLE project_wiki_page_revisions (
      project_id TEXT NOT NULL,
      page_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      run_id TEXT,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, page_id, revision)
    )
  `;
  yield* sql`
    CREATE INDEX project_wiki_page_revisions_project
      ON project_wiki_page_revisions(project_id)
  `;
  yield* sql`
    CREATE TABLE project_wiki_claims (
      project_id TEXT NOT NULL,
      claim_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      source_version TEXT NOT NULL,
      source_origin TEXT NOT NULL,
      source_at TEXT NOT NULL,
      unit TEXT,
      unit_hash TEXT NOT NULL,
      quote TEXT NOT NULL,
      text TEXT NOT NULL,
      target_slug TEXT NOT NULL,
      target_title TEXT,
      target_category TEXT,
      state TEXT NOT NULL,
      page_id TEXT,
      marker TEXT,
      drop_reason TEXT,
      quote_state TEXT NOT NULL DEFAULT 'valid',
      created_at TEXT NOT NULL,
      PRIMARY KEY (project_id, claim_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_wiki_claims_state
      ON project_wiki_claims(project_id, state)
  `;
  yield* sql`
    CREATE INDEX project_wiki_claims_page
      ON project_wiki_claims(project_id, page_id)
  `;
  yield* sql`
    CREATE TABLE project_wiki_source_state (
      project_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      version TEXT NOT NULL,
      units_json TEXT,
      extracted_run_id TEXT NOT NULL,
      extracted_at TEXT NOT NULL,
      PRIMARY KEY (project_id, source_kind, source_ref)
    )
  `;
  yield* sql`
    CREATE TABLE project_wiki_runs (
      project_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      trigger TEXT NOT NULL,
      local_date TEXT NOT NULL,
      state TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      claimed_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      next_attempt_at TEXT,
      model_json TEXT,
      calls INTEGER NOT NULL DEFAULT 0,
      input_chars INTEGER NOT NULL DEFAULT 0,
      plan_json TEXT,
      result_json TEXT,
      summary TEXT,
      undoes_run_id TEXT,
      created_at TEXT NOT NULL,
      applied_at TEXT,
      PRIMARY KEY (project_id, run_id)
    )
  `;
  yield* sql`
    CREATE INDEX project_wiki_runs_project_date
      ON project_wiki_runs(project_id, local_date)
  `;
  yield* sql`
    CREATE UNIQUE INDEX project_wiki_runs_one_active
      ON project_wiki_runs(project_id) WHERE state = 'claimed'
  `;
  yield* sql`
    CREATE UNIQUE INDEX project_wiki_runs_daily
      ON project_wiki_runs(project_id, kind, local_date) WHERE trigger = 'daily'
  `;

  yield* sql`
    INSERT INTO semantic_cursors (domain) VALUES
      ('project_memory'), ('project_artifact'), ('project_wiki')
  `;

  yield* sql`
    CREATE TRIGGER semantic_project_memory_insert AFTER INSERT ON project_memories BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_memory', new.project_id, new.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_memory_update AFTER UPDATE ON project_memories BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_memory', new.project_id, new.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_memory', old.project_id, old.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_memory_delete AFTER DELETE ON project_memories BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_memory', old.project_id, old.key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_artifact_insert AFTER INSERT ON project_artifacts BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_artifact', new.project_id, new.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_artifact_update AFTER UPDATE ON project_artifacts BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_artifact', new.project_id, new.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_artifact', old.project_id, old.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_artifact_delete AFTER DELETE ON project_artifacts BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_artifact', old.project_id, old.name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_wiki_insert AFTER INSERT ON project_wiki_pages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_wiki', new.project_id, new.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_wiki_update AFTER UPDATE ON project_wiki_pages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_wiki', new.project_id, new.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_wiki', old.project_id, old.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_wiki_delete AFTER DELETE ON project_wiki_pages BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      VALUES ('project_wiki', old.project_id, old.slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_knowledge_insert AFTER INSERT ON project_knowledge BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'project_wiki', project_id, slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM project_wiki_pages WHERE project_id = new.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_knowledge_update AFTER UPDATE ON project_knowledge
    WHEN old.wiki_enabled IS NOT new.wiki_enabled
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'project_wiki', project_id, slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM project_wiki_pages WHERE project_id = new.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
  yield* sql`
    CREATE TRIGGER semantic_project_knowledge_project_update AFTER UPDATE ON projection_projects
    WHEN old.deleted_at IS NOT new.deleted_at
    BEGIN
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'project_memory', project_id, key, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM project_memories WHERE project_id = new.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'project_artifact', project_id, name, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM project_artifacts WHERE project_id = new.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
      INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
      SELECT 'project_wiki', project_id, slug, 0, strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      FROM project_wiki_pages WHERE project_id = new.project_id
      ON CONFLICT (domain, suite_id, item_id) DO UPDATE SET
        version = semantic_pending.version + 1, enqueued_at = excluded.enqueued_at;
    END
  `;
});
