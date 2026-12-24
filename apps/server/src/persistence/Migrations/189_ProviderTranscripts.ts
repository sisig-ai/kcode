import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_transcripts (
      provider_instance_id TEXT NOT NULL,
      native_thread_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (provider_instance_id, native_thread_id)
    ) WITHOUT ROWID
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_provider_transcripts_thread
    ON provider_transcripts(thread_id)
  `;
  yield* sql`
    CREATE TABLE IF NOT EXISTS provider_transcript_entries (
      provider_instance_id TEXT NOT NULL,
      native_thread_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      native_turn_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (provider_instance_id, native_thread_id, sequence)
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS idx_provider_transcript_entries_thread
    ON provider_transcript_entries(thread_id)
  `;
});
