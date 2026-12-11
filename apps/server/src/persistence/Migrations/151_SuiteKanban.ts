import { deriveKanbanPrefix, uniqueKanbanPrefix } from "@kcode/shared/suiteKanban";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface SuiteTitleRow {
  readonly suiteId: string;
  readonly title: string;
}

// A Suite's kanban prefix is its stable card-key stem, like its slug: every Suite gets one from
// its title here, oldest first, and a rename later keeps it. The prefix index is not unique
// because collision suffixes are allocated in code under the create permit, not by the database.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suites ADD COLUMN kanban_prefix TEXT NOT NULL DEFAULT ''`;
  yield* sql`ALTER TABLE suites ADD COLUMN kanban_next_seq INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE suites ADD COLUMN kanban_revision INTEGER NOT NULL DEFAULT 0`;
  yield* sql`CREATE INDEX suites_kanban_prefix ON suites (kanban_prefix)`;

  const rows = yield* sql<SuiteTitleRow>`
    SELECT suite_id AS "suiteId", title
    FROM suites
    ORDER BY created_at ASC, suite_id ASC
  `;
  const taken = new Set<string>();
  yield* Effect.forEach(
    rows,
    (row) => {
      const prefix = uniqueKanbanPrefix(deriveKanbanPrefix(row.title), (candidate) =>
        taken.has(candidate),
      );
      taken.add(prefix);
      return sql`UPDATE suites SET kanban_prefix = ${prefix} WHERE suite_id = ${row.suiteId}`;
    },
    { discard: true },
  );

  yield* sql`
    CREATE TABLE suite_kanban_cards (
      id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      card_key TEXT NOT NULL,
      seq INTEGER NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      archived_at TEXT,
      created_by_thread_id TEXT,
      updated_by_thread_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (suite_id, card_key),
      UNIQUE (suite_id, seq)
    )
  `;
  yield* sql`
    CREATE INDEX suite_kanban_cards_lane ON suite_kanban_cards (suite_id, status, position)
  `;
  yield* sql`
    CREATE TABLE suite_kanban_comments (
      id TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      body TEXT NOT NULL,
      author_role TEXT NOT NULL,
      author_thread_id TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX suite_kanban_comments_card
    ON suite_kanban_comments (suite_id, card_id, created_at)
  `;
  yield* sql`
    CREATE TABLE suite_kanban_card_artifacts (
      suite_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      artifact_name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      created_by_thread_id TEXT,
      PRIMARY KEY (suite_id, card_id, artifact_name)
    )
  `;
  yield* sql`
    CREATE INDEX suite_kanban_card_artifacts_artifact
    ON suite_kanban_card_artifacts (suite_id, artifact_name)
  `;
});
