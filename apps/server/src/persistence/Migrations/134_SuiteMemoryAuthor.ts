import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The thread that last wrote a Suite memory entry; existing entries keep no author.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE suite_memories ADD COLUMN updated_by_thread_id TEXT
  `;
});
