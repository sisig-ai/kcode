import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What a Suite does between user messages and what it notifies about, kept only on its own machine.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suites ADD COLUMN autonomy_enabled INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE suites ADD COLUMN autonomy_paused INTEGER NOT NULL DEFAULT 0`;
  yield* sql`ALTER TABLE suites ADD COLUMN autonomy_daily_limit INTEGER NOT NULL DEFAULT 12`;
  yield* sql`ALTER TABLE suites ADD COLUMN quiet_hours_json TEXT`;
  yield* sql`ALTER TABLE suites ADD COLUMN background_model_selection_json TEXT`;
  yield* sql`ALTER TABLE suites ADD COLUMN authority_preset TEXT NOT NULL DEFAULT 'conservative'`;
  yield* sql`ALTER TABLE suites ADD COLUMN notify_approvals INTEGER NOT NULL DEFAULT 1`;
  yield* sql`ALTER TABLE suites ADD COLUMN notify_failures INTEGER NOT NULL DEFAULT 1`;
});
