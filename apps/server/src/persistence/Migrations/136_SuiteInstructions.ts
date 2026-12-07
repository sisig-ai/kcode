import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A Suite's standing instructions from the user; existing Suites start with none.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE suites ADD COLUMN instructions TEXT NOT NULL DEFAULT ''
  `;
});
