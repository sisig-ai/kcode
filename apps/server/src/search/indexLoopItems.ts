import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { readableSearchText } from "../orchestration-v2/messageSearchIndex.ts";
import { MODEL_ID, quantize, type Encoder } from "./encoder.ts";
import { loadSnapshot, loadThreadHead, threadMessagePage } from "./indexSources.ts";
import { hashOf, passagesOf, type DesiredPassage, type Domain } from "./indexText.ts";

const DIMS = 256;
const MESSAGE_PAGE = 50;
// One transaction per batch keeps a long document from holding a single write transaction.
const WRITE_BATCH = 25;

export const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export interface PendingRow {
  readonly domain: Domain;
  readonly suiteId: string;
  readonly itemId: string;
  readonly version: number;
}

interface ExistingRow {
  readonly key: string;
  readonly hash: string;
  readonly modelId: string;
  readonly offset: number;
  readonly messageId: string | null;
  readonly projectId: string | null;
  readonly usable: number;
}

type EmbedOutcome =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "empty" }
  | { readonly kind: "error" };

const embedPassage = (encoder: Encoder, text: string): EmbedOutcome => {
  try {
    const vector = encoder.embed(text);
    if (vector.length !== DIMS) return { kind: "empty" };
    const bytes = quantize(vector);
    return bytes.byteLength === DIMS && bytes.some((byte) => byte !== 0)
      ? { kind: "ok", bytes }
      : { kind: "empty" };
  } catch {
    return { kind: "error" };
  }
};

interface ProcessState {
  readonly sql: SqlClient.SqlClient;
  readonly encoder: Encoder;
  readonly pending: PendingRow;
  readonly existingByKey: Map<string, ExistingRow>;
  readonly seen: Set<string>;
  hadError: boolean;
}

const fetchExistingPassages = Effect.fn("SemanticIndex.fetchExistingPassages")(function* (
  sql: SqlClient.SqlClient,
  pending: PendingRow,
) {
  return yield* sql<ExistingRow>`
    SELECT passage_key AS "key", source_hash AS "hash", model_id AS "modelId",
           body_offset AS "offset", message_id AS "messageId", project_id AS "projectId",
           CASE WHEN vector IS NOT NULL AND length(vector) = ${DIMS}
             AND vector <> zeroblob(${DIMS}) THEN 1 ELSE 0 END AS "usable"
    FROM semantic_passages
    WHERE domain = ${pending.domain} AND suite_id = ${pending.suiteId} AND item_id = ${pending.itemId}
  `;
});

interface PassageWrite {
  readonly passage: DesiredPassage;
  readonly hash: string;
  readonly vector: Uint8Array;
}

/**
 * Embeds in bounded write batches, skipping unchanged passages with a usable stored vector.
 * The item stays pending until a full pass finishes, so batches stay invisible and failures retry.
 */
const applyPassages = Effect.fn("SemanticIndex.applyPassages")(function* (
  state: ProcessState,
  passages: ReadonlyArray<DesiredPassage>,
) {
  let writes: PassageWrite[] = [];
  let emptyKeys: string[] = [];
  const flush = Effect.fn("SemanticIndex.flushPassageBatch")(function* () {
    if (writes.length === 0 && emptyKeys.length === 0) return true;
    const batchWrites = writes;
    const batchEmpty = emptyKeys;
    writes = [];
    emptyKeys = [];
    const updatedAt = yield* nowIso;
    const { pending } = state;
    return yield* state.sql.withTransaction(
      Effect.gen(function* () {
        const sql = state.sql;
        const current = yield* sql<{ readonly version: number }>`
          SELECT version FROM semantic_pending
          WHERE domain = ${pending.domain} AND suite_id = ${pending.suiteId} AND item_id = ${pending.itemId}
        `;
        if (current[0]?.version !== pending.version) return false;
        for (const key of batchEmpty) {
          yield* sql`
            DELETE FROM semantic_passages
            WHERE domain = ${pending.domain} AND suite_id = ${pending.suiteId}
              AND item_id = ${pending.itemId} AND passage_key = ${key}
          `;
        }
        for (const { passage, hash, vector } of batchWrites) {
          yield* sql`
            INSERT INTO semantic_passages
              (domain, suite_id, item_id, passage_key, message_id, project_id, source_hash,
               body_offset, vector, model_id, updated_at)
            VALUES (
              ${pending.domain}, ${pending.suiteId}, ${pending.itemId}, ${passage.key},
              ${passage.messageId}, ${passage.projectId}, ${hash}, ${passage.offset},
              ${vector}, ${MODEL_ID}, ${updatedAt}
            )
            ON CONFLICT (domain, suite_id, item_id, passage_key) DO UPDATE SET
              message_id = excluded.message_id,
              project_id = excluded.project_id,
              source_hash = excluded.source_hash,
              body_offset = excluded.body_offset,
              vector = excluded.vector,
              model_id = excluded.model_id,
              updated_at = excluded.updated_at
          `;
        }
        return true;
      }),
    );
  });
  let index = 0;
  for (const passage of passages) {
    state.seen.add(passage.key);
    if (index > 0 && index % 8 === 0) yield* Effect.yieldNow;
    index += 1;
    const hash = hashOf(passage.text);
    const current = state.existingByKey.get(passage.key);
    if (
      current !== undefined &&
      current.hash === hash &&
      current.modelId === MODEL_ID &&
      current.offset === passage.offset &&
      current.messageId === passage.messageId &&
      current.projectId === passage.projectId &&
      current.usable === 1
    ) {
      continue;
    }
    const outcome = embedPassage(state.encoder, passage.text);
    if (outcome.kind === "ok") {
      writes.push({ passage, hash, vector: outcome.bytes });
    } else if (outcome.kind === "empty") {
      emptyKeys.push(passage.key);
    } else {
      state.hadError = true;
    }
    if (writes.length + emptyKeys.length >= WRITE_BATCH) {
      if (!(yield* flush())) return false;
      yield* Effect.yieldNow;
    }
  }
  return yield* flush();
});

/**
 * Deletes passages the canonical snapshot no longer has and clears the pending row, only
 * when the pending version is still the one this pass started from.
 */
const finalizeItem = Effect.fn("SemanticIndex.finalizeItem")(function* (state: ProcessState) {
  const { pending } = state;
  const applied = yield* state.sql.withTransaction(
    Effect.gen(function* () {
      const sql = state.sql;
      const current = yield* sql<{ readonly version: number }>`
        SELECT version FROM semantic_pending
        WHERE domain = ${pending.domain} AND suite_id = ${pending.suiteId} AND item_id = ${pending.itemId}
      `;
      if (current[0]?.version !== pending.version) return false;
      for (const key of state.existingByKey.keys()) {
        if (state.seen.has(key)) continue;
        yield* sql`
          DELETE FROM semantic_passages
          WHERE domain = ${pending.domain} AND suite_id = ${pending.suiteId}
            AND item_id = ${pending.itemId} AND passage_key = ${key}
        `;
      }
      if (!state.hadError) {
        yield* sql`
          DELETE FROM semantic_pending
          WHERE domain = ${pending.domain} AND suite_id = ${pending.suiteId}
            AND item_id = ${pending.itemId} AND version = ${pending.version}
        `;
      }
      return true;
    }),
  );
  return applied && !state.hadError;
});

/**
 * Embeds one pending item. Threads stream in bounded message pages; other domains load one
 * snapshot. Returns false when the item failed or its version moved mid-pass.
 */
export const processPendingItem = Effect.fn("SemanticIndex.processItem")(function* (
  sql: SqlClient.SqlClient,
  encoder: Encoder,
  pending: PendingRow,
) {
  const existing = yield* fetchExistingPassages(sql, pending);
  const state: ProcessState = {
    sql,
    encoder,
    pending,
    existingByKey: new Map(existing.map((row) => [row.key, row] as const)),
    seen: new Set<string>(),
    hadError: false,
  };
  if (pending.domain === "thread") {
    const head = yield* loadThreadHead(sql, pending.itemId);
    if (head === null) return yield* finalizeItem(state);
    const headPassages: DesiredPassage[] =
      head.title !== null && head.title.trim().length > 0
        ? [
            {
              key: "title",
              text: head.title,
              offset: 0,
              messageId: null,
              projectId: head.projectId,
            },
          ]
        : [];
    if (!(yield* applyPassages(state, headPassages))) return false;
    let afterCreatedAt = "";
    let afterMessageId = "";
    while (true) {
      const rows = yield* threadMessagePage(
        sql,
        pending.itemId,
        afterCreatedAt,
        afterMessageId,
        MESSAGE_PAGE,
      );
      if (rows.length === 0) break;
      const passages = rows.flatMap((row) =>
        row.text === null
          ? []
          : passagesOf(
              `message:${row.messageId}`,
              readableSearchText(row.text) ?? row.text,
              row.messageId,
              head.projectId,
            ),
      );
      if (!(yield* applyPassages(state, passages))) return false;
      const last = rows.at(-1);
      if (last === undefined || rows.length < MESSAGE_PAGE) break;
      afterCreatedAt = last.createdAt;
      afterMessageId = last.messageId;
      yield* Effect.yieldNow;
    }
    return yield* finalizeItem(state);
  }
  const snapshot = yield* loadSnapshot(sql, pending.domain, pending.suiteId, pending.itemId);
  if (!(yield* applyPassages(state, snapshot ?? []))) return false;
  return yield* finalizeItem(state);
});

/** A model change invalidates every stored vector: matching is by model_id, so reset the backfill. */
export const ensureModelCurrent = Effect.fn("SemanticIndex.ensureModelCurrent")(function* (
  sql: SqlClient.SqlClient,
) {
  const rows = yield* sql<{ readonly value: string }>`
    SELECT value FROM semantic_meta WHERE key = 'model_id'
  `;
  const stored = rows[0]?.value ?? "";
  if (stored === MODEL_ID) return;
  let stale = stored !== "";
  if (!stale) {
    const staleRows = yield* sql<{ readonly present: number }>`
      SELECT 1 AS present FROM semantic_passages WHERE model_id <> ${MODEL_ID} LIMIT 1
    `;
    stale = staleRows.length > 0;
  }
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (stale) {
        yield* sql`
          UPDATE semantic_cursors SET cursor_suite_id = '', cursor_item_id = '', complete = 0
        `;
      }
      yield* sql`
        INSERT INTO semantic_meta (key, value) VALUES ('model_id', ${MODEL_ID})
        ON CONFLICT (key) DO UPDATE SET value = excluded.value
      `;
    }),
  );
});
