import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// The model a background turn borrowed from the Suite, so the chat can have its own model back.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_background_turns ADD COLUMN restore_model_selection_json TEXT`;
});
