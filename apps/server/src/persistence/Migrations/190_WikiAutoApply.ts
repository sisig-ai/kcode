import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Auto-apply is independent of the daily schedule now. The old daily-apply value becomes daily plus
// auto_apply = 1, so a downgraded build reads it as manual review rather than auto-applying.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE suite_wiki_schedules ADD COLUMN auto_apply INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE suite_wiki_schedules SET auto_apply = 1, schedule = 'daily' WHERE schedule = 'daily-apply'
  `;
  yield* sql`ALTER TABLE project_knowledge ADD COLUMN wiki_auto_apply INTEGER NOT NULL DEFAULT 0`;
  yield* sql`
    UPDATE project_knowledge SET wiki_auto_apply = 1, wiki_schedule = 'daily'
    WHERE wiki_schedule = 'daily-apply'
  `;
});
