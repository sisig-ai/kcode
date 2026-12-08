import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Which linked machine owns a Suite (and later Maestro), fenced by a rising epoch. There is no
// backfill here: the migration cannot know this machine's environment id, so `ControlPlane` adopts
// local Suites when its layer is built.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE control_plane_leases (
      scope_id TEXT PRIMARY KEY,
      epoch INTEGER NOT NULL,
      owner_environment_id TEXT NOT NULL,
      state TEXT NOT NULL,
      transfer_id TEXT,
      transfer_peer_environment_id TEXT,
      transfer_contact_at TEXT,
      updated_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE control_plane_epochs (
      scope_id TEXT NOT NULL,
      epoch INTEGER NOT NULL,
      owner_environment_id TEXT NOT NULL,
      forced INTEGER NOT NULL DEFAULT 0,
      started_at TEXT NOT NULL,
      PRIMARY KEY (scope_id, epoch)
    )
  `;
  // The target's durable intent for a move in flight, so a restart resumes or aborts it.
  yield* sql`
    CREATE TABLE control_plane_transfers (
      transfer_id TEXT PRIMARY KEY,
      scope_id TEXT NOT NULL,
      source_environment_id TEXT NOT NULL,
      expected_epoch INTEGER NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )
  `;
  // How far each machine has read a peer's coordinator reports, so a re-link resumes where it was.
  yield* sql`
    CREATE TABLE coordinator_report_cursors (
      member_environment_id TEXT NOT NULL,
      addressee_environment_id TEXT NOT NULL,
      last_id INTEGER NOT NULL,
      PRIMARY KEY (member_environment_id, addressee_environment_id)
    )
  `;
});
