import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Five tables hold a Suite's compiled wiki: pages, their five newest earlier revisions, extracted
// claims with verbatim quotes, per-source watermarks, and runs. `suites.wiki_enabled` is the
// per-Suite opt-in, off by default.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suites ADD COLUMN wiki_enabled INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    CREATE TABLE wiki_pages (
      page_id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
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
      UNIQUE (suite_id, slug)
    )
  `;
  yield* sql`
    CREATE TABLE wiki_page_revisions (
      page_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      suite_id TEXT NOT NULL,
      run_id TEXT,
      title TEXT NOT NULL,
      category TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      author TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (page_id, revision)
    )
  `;
  yield* sql`CREATE INDEX wiki_page_revisions_suite ON wiki_page_revisions(suite_id)`;
  yield* sql`
    CREATE TABLE wiki_claims (
      claim_id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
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
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`CREATE INDEX wiki_claims_suite_state ON wiki_claims(suite_id, state)`;
  yield* sql`CREATE INDEX wiki_claims_page ON wiki_claims(page_id)`;
  yield* sql`
    CREATE TABLE wiki_source_state (
      suite_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      version TEXT NOT NULL,
      units_json TEXT,
      extracted_run_id TEXT NOT NULL,
      extracted_at TEXT NOT NULL,
      PRIMARY KEY (suite_id, source_kind, source_ref)
    )
  `;
  yield* sql`
    CREATE TABLE wiki_runs (
      run_id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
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
      applied_at TEXT
    )
  `;
  yield* sql`CREATE INDEX wiki_runs_suite_date ON wiki_runs(suite_id, local_date)`;
  yield* sql`
    CREATE UNIQUE INDEX wiki_runs_one_active ON wiki_runs(suite_id) WHERE state = 'claimed'
  `;
  yield* sql`
    CREATE UNIQUE INDEX wiki_runs_daily ON wiki_runs(suite_id, kind, local_date)
    WHERE trigger = 'daily'
  `;
});
