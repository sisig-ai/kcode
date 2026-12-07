import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Who stands behind a Suite memory entry: `owner`, `coordinator` or `member`. Entries saved before
// the column existed keep working: a preference was the user's decision, the rest the agent's.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE suite_memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'coordinator'
  `;
  yield* sql`
    UPDATE suite_memories SET origin = 'owner' WHERE kind = 'preference'
  `;
  yield* sql`
    ALTER TABLE suite_mirror_memories ADD COLUMN origin TEXT NOT NULL DEFAULT 'coordinator'
  `;
  yield* sql`
    UPDATE suite_mirror_memories SET origin = 'owner' WHERE kind = 'preference'
  `;
});
