import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";
import ProviderTranscripts from "./189_ProviderTranscripts.ts";

const memoryLayer = NodeSqliteClient.layer({ filename: ":memory:" });

describe("189_ProviderTranscripts", () => {
  it.effect("adds the transcript tables at 188 and reruns without changing rows", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 188 });
      yield* sql`
        INSERT INTO orchestration_v2_legacy_imports (
          thread_id, source_updated_at, shell_imported_at, transcript_imported_at,
          imported_message_count
        ) VALUES (
          'existing-thread', '2026-09-15', '2026-09-15', '2026-09-16', 42
        )
      `;
      const before = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;

      assert.deepStrictEqual(yield* runMigrations({ toMigrationInclusive: 189 }), [
        [189, "ProviderTranscripts"],
      ]);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, before);

      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'provider_transcript%'
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((table) => table.name),
        ["provider_transcript_entries", "provider_transcripts"],
      );
      const indexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'provider_transcripts'
      `;
      assert.include(
        indexes.map((index) => index.name),
        "idx_provider_transcripts_thread",
      );
      const entryIndexes = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'index' AND tbl_name = 'provider_transcript_entries'
      `;
      assert.include(
        entryIndexes.map((index) => index.name),
        "idx_provider_transcript_entries_thread",
      );

      yield* sql`
        INSERT INTO provider_transcripts (
          provider_instance_id, native_thread_id, thread_id, created_at
        ) VALUES ('openai', 'native-1', 'thread-1', '2026-12-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO provider_transcript_entries (
          provider_instance_id, native_thread_id, thread_id, sequence, native_turn_id, payload_json,
          created_at
        ) VALUES (
          'openai', 'native-1', 'thread-1', 1, 'turn-1', '{"role":"user","text":"hi"}',
          '2026-12-01T00:00:00.000Z'
        )
      `;
      yield* ProviderTranscripts;
      yield* ProviderTranscripts;
      assert.deepStrictEqual(yield* sql`SELECT * FROM provider_transcripts`, [
        {
          provider_instance_id: "openai",
          native_thread_id: "native-1",
          thread_id: "thread-1",
          created_at: "2026-12-01T00:00:00.000Z",
        },
      ]);
      assert.strictEqual((yield* sql`SELECT * FROM provider_transcript_entries`).length, 1);
    }).pipe(Effect.provide(memoryLayer)),
  );

  it.effect("migrates a fresh database from 1 through 189", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const executed = yield* runMigrations();
      assert.deepStrictEqual(executed.at(-1), [189, "ProviderTranscripts"]);
      assert.deepStrictEqual(executed[0], [1, "OrchestrationEvents"]);
      const tables = yield* sql<{ readonly name: string }>`
        SELECT name FROM sqlite_master
        WHERE type = 'table' AND name LIKE 'provider_transcript%'
        ORDER BY name
      `;
      assert.deepStrictEqual(
        tables.map((table) => table.name),
        ["provider_transcript_entries", "provider_transcripts"],
      );
    }).pipe(Effect.provide(memoryLayer)),
  );
});
