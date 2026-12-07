import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The color a Suite's sidebar dot uses; existing Suites keep the default.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    ALTER TABLE suites ADD COLUMN color TEXT NOT NULL DEFAULT 'blue'
  `;
});
