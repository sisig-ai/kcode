import type { OrchestrationV2ThreadHandoff } from "@kcode/contracts";
import { EventId, OrchestrationV2AppThreadJson, SuiteId, ThreadId } from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Base64 from "effect/encoding/Base64";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as KanbanStore from "../kanban/KanbanStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";

/** A BLOB column, carried as base64 so the snapshot survives JSON. */
const BLOB_TAG = "$base64";

const SuiteSnapshotRow = Schema.Record(Schema.String, Schema.Unknown);

/** One Suite's rows, table by table, as plain column values. */
export const SuiteSnapshotPayload = Schema.Struct({
  version: Schema.Literal(1),
  suiteId: SuiteId,
  coordinatorThreadId: ThreadId,
  tables: Schema.Record(Schema.String, Schema.Array(SuiteSnapshotRow)),
  /** Covers the tables as transported; it proves transport integrity, not a consistent read. */
  digest: Schema.String,
});
export type SuiteSnapshotPayload = typeof SuiteSnapshotPayload.Type;

/** The Suite this snapshot names is not in this database. */
export class SuiteSnapshotMissingError extends Schema.TaggedError<SuiteSnapshotMissingError>()(
  "SuiteSnapshotMissingError",
  { suiteId: Schema.String },
) {
  override get message(): string {
    return "That Suite is not in this environment.";
  }
}

/** A snapshot table could not be read. */
export class SuiteSnapshotReadError extends Schema.TaggedError<SuiteSnapshotReadError>()(
  "SuiteSnapshotReadError",
  { suiteId: Schema.String, table: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to read ${this.table} for the Suite snapshot.`;
  }
}

/** A snapshot table could not be written. */
export class SuiteSnapshotWriteError extends Schema.TaggedError<SuiteSnapshotWriteError>()(
  "SuiteSnapshotWriteError",
  { suiteId: Schema.String, table: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Failed to write ${this.table} for the Suite snapshot.`;
  }
}

/** The rows changed after the snapshot was taken; nothing was written. */
export class SuiteSnapshotDigestMismatchError extends Schema.TaggedError<SuiteSnapshotDigestMismatchError>()(
  "SuiteSnapshotDigestMismatchError",
  { suiteId: Schema.String },
) {
  override get message(): string {
    return "This Suite snapshot does not match its digest, so it was not imported.";
  }
}

/** The snapshot's Suite row does not name the Suite and chat the payload claims; nothing was written. */
export class SuiteSnapshotSuiteMismatchError extends Schema.TaggedError<SuiteSnapshotSuiteMismatchError>()(
  "SuiteSnapshotSuiteMismatchError",
  { suiteId: Schema.String },
) {
  override get message(): string {
    return "This Suite snapshot does not name its own Suite and chat, so it was not imported.";
  }
}

export const SuiteSnapshotError = Schema.Union([
  SuiteSnapshotMissingError,
  SuiteSnapshotReadError,
  SuiteSnapshotWriteError,
  SuiteSnapshotDigestMismatchError,
  SuiteSnapshotSuiteMismatchError,
]);
export type SuiteSnapshotError = typeof SuiteSnapshotError.Type;

interface SnapshotTable {
  readonly table: string;
  /** Whether the rows belong to the Suite row or to its coordinator chat. */
  readonly scope: "suite" | "thread";
  /** Primary-key columns, in name order, which keeps the digest stable. */
  readonly order: ReadonlyArray<string>;
}

// The Suite's own state plus its coordinator chat, and nothing that belongs to this machine:
// no provider sessions, no mirror tables, no coordinator report queue. Table names only ever come
// from this list, never from a payload.
const SNAPSHOT_TABLES: ReadonlyArray<SnapshotTable> = [
  { table: "suites", scope: "suite", order: ["suite_id"] },
  { table: "suite_threads", scope: "suite", order: ["environment_id", "thread_id"] },
  { table: "suite_memories", scope: "suite", order: ["key"] },
  { table: "suite_memory_history", scope: "suite", order: ["history_id"] },
  { table: "suite_memory_tombstones", scope: "suite", order: ["key"] },
  { table: "suite_artifacts", scope: "suite", order: ["name"] },
  { table: "suite_commitments", scope: "suite", order: ["commitment_id"] },
  { table: "suite_wake_conditions", scope: "suite", order: ["condition_key"] },
  { table: "suite_background_turns", scope: "suite", order: ["turn_id"] },
  { table: "suite_needs_you", scope: "suite", order: ["item_id"] },
  { table: "memory_consolidation_runs", scope: "suite", order: ["run_id"] },
  { table: "memory_archive", scope: "suite", order: ["archive_id"] },
  { table: "memory_proposals", scope: "suite", order: ["proposal_id"] },
  { table: "wiki_pages", scope: "suite", order: ["page_id"] },
  { table: "wiki_page_revisions", scope: "suite", order: ["page_id", "revision"] },
  { table: "wiki_claims", scope: "suite", order: ["claim_id"] },
  { table: "wiki_source_state", scope: "suite", order: ["source_kind", "source_ref"] },
  { table: "wiki_runs", scope: "suite", order: ["run_id"] },
  { table: "suite_kanban_cards", scope: "suite", order: ["id"] },
  { table: "suite_kanban_comments", scope: "suite", order: ["id"] },
  { table: "suite_kanban_card_artifacts", scope: "suite", order: ["card_id", "artifact_name"] },
  { table: "coordinator_rollovers", scope: "thread", order: ["thread_id", "local_date"] },
  { table: "orchestration_v2_projection_threads", scope: "thread", order: ["thread_id"] },
  { table: "orchestration_v2_projection_runs", scope: "thread", order: ["run_id"] },
  { table: "orchestration_v2_projection_messages", scope: "thread", order: ["message_id"] },
  { table: "orchestration_v2_projection_turn_items", scope: "thread", order: ["turn_item_id"] },
  { table: "orchestration_v2_turn_item_positions", scope: "thread", order: ["turn_item_id"] },
  { table: "orchestration_v2_projection_plans", scope: "thread", order: ["plan_id"] },
  { table: "scheduled_tasks", scope: "thread", order: ["task_id"] },
];

const keyColumnOf = (spec: SnapshotTable) => (spec.scope === "suite" ? "suite_id" : "thread_id");

const quoted = (identifier: string) => `"${identifier}"`;

/** JSON with object keys sorted, so the same rows always hash the same. */
export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(",")}}`;
};

const encodeRow = (row: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(row).map(([column, value]) => [
      column,
      value instanceof Uint8Array ? { [BLOB_TAG]: Base64.encode(value) } : value,
    ]),
  );

const decodeValue = (value: unknown): unknown => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
  const encoded = (value as Record<string, unknown>)[BLOB_TAG];
  if (typeof encoded !== "string") return value;
  const bytes = Base64.decode(encoded);
  return Result.isSuccess(bytes) ? bytes.success : value;
};

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeAppThread = Schema.decodeEffect(Schema.fromJsonString(OrchestrationV2AppThreadJson));

export class SuiteSnapshot extends Context.Service<
  SuiteSnapshot,
  {
    /** Every row this Suite owns, plus its coordinator chat and the tasks bound to it. */
    readonly exportSuite: (
      suiteId: SuiteId,
    ) => Effect.Effect<SuiteSnapshotPayload, SuiteSnapshotError>;
    /**
     * Replaces this Suite's rows with the snapshot's, keeping every id, then tells clients the
     * chat arrived. `chatHandoff` is where the thread came from; null means it did not move.
     */
    readonly importSuite: (
      payload: SuiteSnapshotPayload,
      options: { readonly chatHandoff: OrchestrationV2ThreadHandoff | null },
    ) => Effect.Effect<void, SuiteSnapshotError>;
  }
>()("kcode/controlPlane/SuiteSnapshot") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digests = yield* Digest.Digest;
  const sink = yield* EventSink.EventSinkV2;

  const digestOf = (tables: SuiteSnapshotPayload["tables"]) =>
    digests
      .digestHex(Digest.sha256, new TextEncoder().encode(canonicalJson(tables)))
      .pipe(Effect.orDie);

  const readRows = Effect.fnUntraced(function* (
    spec: SnapshotTable,
    suiteId: SuiteId,
    value: string,
  ) {
    return yield* sql
      .unsafe<Record<string, unknown>>(
        `SELECT * FROM ${quoted(spec.table)} WHERE ${quoted(keyColumnOf(spec))} = ? ORDER BY ${spec.order
          .map(quoted)
          .join(", ")}`,
        [value],
      )
      .pipe(
        Effect.map((rows) => rows.map(encodeRow)),
        Effect.mapError(
          (cause) => new SuiteSnapshotReadError({ suiteId, table: spec.table, cause }),
        ),
      );
  });

  const coordinatorThreadIdOf = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const rows = yield* sql<{ coordinator_thread_id: string }>`
      SELECT coordinator_thread_id FROM suites WHERE suite_id = ${suiteId}
    `.pipe(
      Effect.mapError((cause) => new SuiteSnapshotReadError({ suiteId, table: "suites", cause })),
    );
    const row = rows[0];
    if (row === undefined) return yield* new SuiteSnapshotMissingError({ suiteId });
    return ThreadId.make(row.coordinator_thread_id);
  });

  const exportSuite: SuiteSnapshot["Service"]["exportSuite"] = Effect.fn(
    "SuiteSnapshot.exportSuite",
  )(function* (suiteId) {
    // One read transaction: the lease freezes writers a move knows about, and this keeps a writer it
    // does not know about from landing between two table reads and tearing the snapshot.
    const exported = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const coordinatorThreadId = yield* coordinatorThreadIdOf(suiteId);
          const tables: Record<string, ReadonlyArray<Record<string, unknown>>> = {};
          for (const spec of SNAPSHOT_TABLES) {
            const value = spec.scope === "suite" ? suiteId : coordinatorThreadId;
            tables[spec.table] = yield* readRows(spec, suiteId, value);
          }
          return { coordinatorThreadId, tables };
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new SuiteSnapshotReadError({ suiteId, table: "transaction", cause })),
        }),
      );
    return {
      version: 1,
      suiteId,
      coordinatorThreadId: exported.coordinatorThreadId,
      tables: exported.tables,
      digest: yield* digestOf(exported.tables),
    };
  });

  /** Columns this database's copy of the table has; a snapshot from another version may differ. */
  const targetColumnsOf = Effect.fnUntraced(function* (suiteId: SuiteId, table: string) {
    const rows = yield* sql
      .unsafe<{ name: string }>(`PRAGMA table_info(${quoted(table)})`)
      .pipe(Effect.mapError((cause) => new SuiteSnapshotWriteError({ suiteId, table, cause })));
    return new Set(rows.map((row) => row.name));
  });

  const insertRows = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    table: string,
    columns: ReadonlySet<string>,
    rows: ReadonlyArray<Record<string, unknown>>,
  ) {
    yield* Effect.forEach(
      rows,
      (row) => {
        const present = Object.keys(row).filter((column) => columns.has(column));
        if (present.length === 0) return Effect.void;
        return sql
          .unsafe(
            `INSERT INTO ${quoted(table)} (${present.map(quoted).join(", ")}) VALUES (${present
              .map(() => "?")
              .join(", ")})`,
            present.map((column) => decodeValue(row[column])),
          )
          .pipe(
            Effect.asVoid,
            Effect.mapError((cause) => new SuiteSnapshotWriteError({ suiteId, table, cause })),
          );
      },
      { concurrency: 1, discard: true },
    );
  });

  /** Where the coordinator chat came from, on the imported row itself, for shells and the thread view. */
  const setChatHandoff = Effect.fnUntraced(
    function* (
      suiteId: SuiteId,
      coordinatorThreadId: ThreadId,
      chatHandoff: OrchestrationV2ThreadHandoff | null,
    ) {
      const rows = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${coordinatorThreadId}
      `;
      const stored = rows[0]?.payload_json;
      if (stored === undefined) return;
      const decoded = yield* decodeJson(stored);
      if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return;
      const thread = { ...(decoded as Record<string, unknown>) };
      if (chatHandoff === null) delete thread.handoff;
      else thread.handoff = chatHandoff;
      const payloadJson = yield* encodeJson(thread);
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET payload_json = ${payloadJson}
        WHERE thread_id = ${coordinatorThreadId}
      `;
    },
    (effect, suiteId) =>
      effect.pipe(
        Effect.mapError(
          (cause) =>
            new SuiteSnapshotWriteError({
              suiteId,
              table: "orchestration_v2_projection_threads",
              cause,
            }),
        ),
      ),
  );

  /**
   * A projection row written behind the event log leaves live clients and the projection store's
   * timeline index (keyed on this thread's newest event) unaware of it. One metadata event for the
   * imported chat republishes its shell and clears that index; the id derives from the snapshot so
   * a repeated import announces nothing new.
   */
  const announceChat = Effect.fn("SuiteSnapshot.announceChat")(
    function* (suiteId: SuiteId, coordinatorThreadId: ThreadId, digest: string) {
      const eventId = EventId.make(`suite-snapshot:v1:thread:${coordinatorThreadId}:${digest}`);
      const existing = yield* sql`
        SELECT 1 FROM orchestration_events WHERE event_id = ${eventId}
      `;
      if (existing.length > 0) return;
      const rows = yield* sql<{ payload_json: string }>`
        SELECT payload_json FROM orchestration_v2_projection_threads
        WHERE thread_id = ${coordinatorThreadId}
      `;
      const payloadJson = rows[0]?.payload_json;
      if (payloadJson === undefined) return;
      const thread = yield* decodeAppThread(payloadJson);
      yield* sink.write({
        events: [
          {
            id: eventId,
            type: "thread.metadata-updated",
            threadId: coordinatorThreadId,
            occurredAt: yield* DateTime.now,
            payload: thread,
          },
        ],
      });
    },
    // The rows are already committed, so a failed announcement must not fail the import.
    (effect, suiteId, coordinatorThreadId) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("suite-snapshot.announce-failed", {
            suiteId,
            coordinatorThreadId,
            cause,
          }),
        ),
      ),
  );

  const importSuite: SuiteSnapshot["Service"]["importSuite"] = Effect.fn(
    "SuiteSnapshot.importSuite",
  )(function* (payload, options) {
    const { suiteId, coordinatorThreadId } = payload;
    const digest = yield* digestOf(payload.tables);
    if (digest !== payload.digest) {
      return yield* new SuiteSnapshotDigestMismatchError({ suiteId });
    }
    // The digest covers the tables, not the ids the payload names, so those must agree with them.
    const suiteRow = payload.tables["suites"]?.find((row) => row["suite_id"] === suiteId);
    if (suiteRow?.["coordinator_thread_id"] !== coordinatorThreadId) {
      return yield* new SuiteSnapshotSuiteMismatchError({ suiteId });
    }
    yield* sql
      .withTransaction(
        Effect.gen(function* () {
          for (const spec of SNAPSHOT_TABLES) {
            const keyColumn = keyColumnOf(spec);
            const value = spec.scope === "suite" ? suiteId : coordinatorThreadId;
            yield* sql
              .unsafe(`DELETE FROM ${quoted(spec.table)} WHERE ${quoted(keyColumn)} = ?`, [value])
              .pipe(
                Effect.asVoid,
                Effect.mapError(
                  (cause) => new SuiteSnapshotWriteError({ suiteId, table: spec.table, cause }),
                ),
              );
            const rows = payload.tables[spec.table] ?? [];
            if (rows.length === 0) continue;
            const columns = yield* targetColumnsOf(suiteId, spec.table);
            yield* insertRows(suiteId, spec.table, columns, rows);
          }
          yield* KanbanStore.ensureKanbanPrefix(suiteId).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.mapError(
              (cause) => new SuiteSnapshotWriteError({ suiteId, table: "suites", cause }),
            ),
          );
          // Written last, so the chat row exists whatever order the payload lists its tables in.
          yield* setChatHandoff(suiteId, coordinatorThreadId, options.chatHandoff);
        }),
      )
      .pipe(
        Effect.catchTags({
          SqlError: (cause) =>
            Effect.fail(new SuiteSnapshotWriteError({ suiteId, table: "transaction", cause })),
        }),
      );
    yield* announceChat(suiteId, coordinatorThreadId, payload.digest);
  });

  return SuiteSnapshot.of({ exportSuite, importSuite });
});

export const layer = Layer.effect(SuiteSnapshot, make);
