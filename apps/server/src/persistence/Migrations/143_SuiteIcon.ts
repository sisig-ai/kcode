import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// A Suite's chosen Lucide icon; existing Suites keep the plain dot.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE suites ADD COLUMN icon TEXT DEFAULT NULL
  `;
});
