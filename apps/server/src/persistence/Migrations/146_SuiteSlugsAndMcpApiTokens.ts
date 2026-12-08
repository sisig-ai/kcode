import { slugifySuiteTitle, uniqueSuiteSlug } from "@kcode/shared/suiteSlug";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

interface SuiteTitleRow {
  readonly suiteId: string;
  readonly title: string;
}

// A Suite's slug is its stable, legible handle. Old servers never wrote one, so every Suite gets a
// slug from its title here: oldest first keeps the bare slug, and collisions count up. A rename
// later keeps the old slug in `suite_slug_aliases`. `mcp_api_tokens` stores hashed tokens for the
// external control plane; the plaintext token never reaches this table.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suites ADD COLUMN slug TEXT NOT NULL DEFAULT ''`;

  const rows = yield* sql<SuiteTitleRow>`
    SELECT suite_id AS "suiteId", title
    FROM suites
    ORDER BY created_at ASC, suite_id ASC
  `;
  const taken = new Set<string>();
  yield* Effect.forEach(
    rows,
    (row) => {
      const slug = uniqueSuiteSlug(slugifySuiteTitle(row.title), (candidate) =>
        taken.has(candidate),
      );
      taken.add(slug);
      return sql`UPDATE suites SET slug = ${slug} WHERE suite_id = ${row.suiteId}`;
    },
    { discard: true },
  );

  yield* sql`CREATE UNIQUE INDEX suites_slug_unique ON suites(slug)`;
  yield* sql`
    CREATE TABLE suite_slug_aliases (
      alias TEXT PRIMARY KEY,
      suite_id TEXT NOT NULL,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE mcp_api_tokens (
      token_id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      token_prefix TEXT NOT NULL,
      authority_mode TEXT NOT NULL CHECK (authority_mode IN ('delegated','unattended')),
      created_at TEXT NOT NULL,
      expires_at TEXT,
      last_used_at TEXT,
      revoked_at TEXT
    )
  `;
});
