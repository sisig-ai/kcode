import { scrubSecretToolHistoryRow } from "../secrets/secretToolInput.ts";
import { ProviderTranscriptError } from "@kcode/provider-core/server/errors";
import type * as ProviderHost from "@kcode/provider-core/server/ProviderHost";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isProviderTranscriptError = Schema.is(ProviderTranscriptError);

type TranscriptOperation = "load" | "create" | "append" | "truncate";

const toTranscriptError =
  (operation: TranscriptOperation) =>
  (cause: unknown): ProviderTranscriptError =>
    isProviderTranscriptError(cause) ? cause : new ProviderTranscriptError({ operation, cause });

export const make = (sql: SqlClient.SqlClient): ProviderHost.ProviderTranscripts => {
  const load = Effect.fn("ProviderTranscripts.load")(
    function* (key: ProviderHost.ProviderTranscriptKey) {
      const rows = yield* sql<{
        readonly nativeTurnId: string | null;
        readonly payloadJson: string | null;
      }>`
        SELECT
          entries.native_turn_id AS "nativeTurnId",
          entries.payload_json AS "payloadJson"
        FROM provider_transcripts AS transcripts
        LEFT JOIN provider_transcript_entries AS entries
          ON entries.provider_instance_id = transcripts.provider_instance_id
         AND entries.native_thread_id = transcripts.native_thread_id
        WHERE transcripts.provider_instance_id = ${key.providerInstanceId}
          AND transcripts.native_thread_id = ${key.nativeThreadId}
        ORDER BY entries.sequence ASC
      `;
      if (rows.length === 0) return null;
      const result: Array<ProviderHost.ProviderTranscriptRow> = [];
      for (const row of rows) {
        if (row.nativeTurnId === null || row.payloadJson === null) continue;
        result.push({
          nativeTurnId: row.nativeTurnId,
          payload: yield* decodeJson(row.payloadJson),
        });
      }
      return result;
    },
    Effect.mapError(toTranscriptError("load")),
  );

  const create = Effect.fn("ProviderTranscripts.create")(
    function* (key: ProviderHost.ProviderTranscriptKey) {
      const createdAt = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO provider_transcripts (
          provider_instance_id, native_thread_id, thread_id, created_at
        ) VALUES (
          ${key.providerInstanceId}, ${key.nativeThreadId}, ${key.threadId}, ${createdAt}
        )
        ON CONFLICT(provider_instance_id, native_thread_id) DO NOTHING
      `;
    },
    Effect.mapError(toTranscriptError("create")),
  );

  const append = Effect.fn("ProviderTranscripts.append")(
    function* (
      key: ProviderHost.ProviderTranscriptKey,
      rows: ReadonlyArray<ProviderHost.ProviderTranscriptRow>,
    ) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const [header] = yield* sql<{ readonly thread_id: string }>`
            SELECT thread_id
            FROM provider_transcripts
            WHERE provider_instance_id = ${key.providerInstanceId}
              AND native_thread_id = ${key.nativeThreadId}
            LIMIT 1
          `;
          if (header === undefined) {
            return yield* new ProviderTranscriptError({
              operation: "append",
              cause: new Error("The provider transcript does not exist."),
            });
          }
          if (rows.length === 0) return;
          const [last] = yield* sql<{ readonly last: number }>`
            SELECT COALESCE(MAX(sequence), 0) AS last
            FROM provider_transcript_entries
            WHERE provider_instance_id = ${key.providerInstanceId}
              AND native_thread_id = ${key.nativeThreadId}
          `;
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          let sequence = last?.last ?? 0;
          for (const row of rows) {
            sequence += 1;
            const payloadJson = yield* encodeJson(scrubSecretToolHistoryRow(row.payload));
            yield* sql`
              INSERT INTO provider_transcript_entries (
                provider_instance_id, native_thread_id, thread_id, sequence, native_turn_id,
                payload_json, created_at
              ) VALUES (
                ${key.providerInstanceId}, ${key.nativeThreadId}, ${header.thread_id},
                ${sequence}, ${row.nativeTurnId}, ${payloadJson}, ${createdAt}
              )
            `;
          }
        }),
      );
    },
    Effect.mapError(toTranscriptError("append")),
  );

  const truncateAfterTurn = Effect.fn("ProviderTranscripts.truncateAfterTurn")(
    function* (key: ProviderHost.ProviderTranscriptKey, nativeTurnId: string | null) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          if (nativeTurnId === null) {
            yield* sql`
              DELETE FROM provider_transcript_entries
              WHERE provider_instance_id = ${key.providerInstanceId}
                AND native_thread_id = ${key.nativeThreadId}
            `;
            return;
          }
          const [last] = yield* sql<{ readonly last: number | null }>`
            SELECT MAX(sequence) AS last
            FROM provider_transcript_entries
            WHERE provider_instance_id = ${key.providerInstanceId}
              AND native_thread_id = ${key.nativeThreadId}
              AND native_turn_id = ${nativeTurnId}
          `;
          if (last?.last === null || last?.last === undefined) {
            return yield* new ProviderTranscriptError({
              operation: "truncate",
              cause: new Error(`The provider transcript has no turn ${nativeTurnId}.`),
            });
          }
          yield* sql`
            DELETE FROM provider_transcript_entries
            WHERE provider_instance_id = ${key.providerInstanceId}
              AND native_thread_id = ${key.nativeThreadId}
              AND sequence > ${last.last}
          `;
        }),
      );
    },
    Effect.mapError(toTranscriptError("truncate")),
  );

  return { load, create, append, truncateAfterTurn };
};
