import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";

import { loadEncoder, type Encoder } from "./encoder.ts";
import {
  ensureModelCurrent,
  nowIso,
  processPendingItem,
  type PendingRow,
} from "./indexLoopItems.ts";
import type { Domain } from "./indexText.ts";

const PENDING_BATCH = 25;
const BACKFILL_BATCH = 50;
// Failures are retried after exponentially many slices (capped), counted in slices so the
// schedule stays deterministic under a test clock and bounds work between retries under load.
const FAILURE_BACKOFF_CAP_SLICES = 32;
const FAILURE_STATE_CAP = 1024;
const DOMAINS: ReadonlyArray<Domain> = [
  "memory",
  "artifact",
  "wiki",
  "kanban",
  "thread",
  "project_memory",
  "project_artifact",
  "project_wiki",
];

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

/**
 * One drainer per SQL client. The background loop and a manual drain must never interleave:
 * a second drainer can re-enqueue backfill rows the first already finished, and the pending
 * anti-join then hides valid passages until a later pass runs.
 */
const drainLocks = new WeakMap<object, Semaphore.Semaphore>();
const drainLockFor = (sql: SqlClient.SqlClient): Semaphore.Semaphore => {
  const existing = drainLocks.get(sql);
  if (existing !== undefined) return existing;
  const created = Semaphore.makeUnsafe(1);
  drainLocks.set(sql, created);
  return created;
};

interface FailureState {
  readonly attempts: number;
  readonly retrySlice: number;
}

/** Scheduling state for one drain: failed-item exclusions plus backfill domain rotation. */
export interface DrainState {
  slice: number;
  backfillDomainIndex: number;
  readonly failures: Map<string, FailureState>;
}

export const newDrainState = (): DrainState => ({
  slice: 0,
  backfillDomainIndex: 0,
  failures: new Map<string, FailureState>(),
});

const pendingKey = (row: PendingRow): string =>
  `${row.domain}\u001f${row.suiteId}\u001f${row.itemId}\u001f${row.version}`;

const registerFailure = (state: DrainState, row: PendingRow): void => {
  const key = pendingKey(row);
  const attempts = (state.failures.get(key)?.attempts ?? 0) + 1;
  const delay = Math.min(2 ** attempts, FAILURE_BACKOFF_CAP_SLICES);
  state.failures.set(key, { attempts, retrySlice: state.slice + delay });
  // Version-bumped items leave their old key behind; oldest first, failures are expendable.
  while (state.failures.size > FAILURE_STATE_CAP) {
    const oldest = state.failures.keys().next().value;
    if (oldest === undefined) break;
    state.failures.delete(oldest);
  }
};

const excludedFailureKeys = (state: DrainState): string[] => {
  const excluded: string[] = [];
  for (const [key, failure] of state.failures) {
    if (failure.retrySlice > state.slice) excluded.push(key);
  }
  return excluded;
};

interface CursorRow {
  readonly cursorSuiteId: string;
  readonly cursorItemId: string;
  readonly complete: number;
}
interface BackfillRow {
  readonly suiteId: string;
  readonly itemId: string;
}

const BACKFILL_SOURCES: Record<
  Domain,
  { readonly table: string; readonly suite: string; readonly item: string }
> = {
  memory: { table: "suite_memories", suite: "suite_id", item: "key" },
  artifact: { table: "suite_artifacts", suite: "suite_id", item: "name" },
  wiki: { table: "wiki_pages", suite: "suite_id", item: "slug" },
  kanban: { table: "suite_kanban_cards", suite: "suite_id", item: "id" },
  thread: { table: "orchestration_v2_projection_threads", suite: "''", item: "thread_id" },
  project_memory: { table: "project_memories", suite: "project_id", item: "key" },
  project_artifact: { table: "project_artifacts", suite: "project_id", item: "name" },
  project_wiki: { table: "project_wiki_pages", suite: "project_id", item: "slug" },
};

const backfillBatch = Effect.fn("SemanticIndex.backfillBatch")(function* (
  sql: SqlClient.SqlClient,
  domain: Domain,
) {
  const cursors = yield* sql<CursorRow>`
    SELECT cursor_suite_id AS "cursorSuiteId", cursor_item_id AS "cursorItemId", complete
    FROM semantic_cursors WHERE domain = ${domain}
  `;
  const cursor = cursors[0];
  if (cursor === undefined || cursor.complete !== 0) return false;
  const source = BACKFILL_SOURCES[domain];
  const rows = yield* sql<BackfillRow>`
    SELECT ${sql.literal(source.suite)} AS "suiteId", ${sql.literal(source.item)} AS "itemId"
    FROM ${sql.literal(source.table)}
    WHERE ${sql.literal(source.suite)} > ${cursor.cursorSuiteId}
      OR (${sql.literal(source.suite)} = ${cursor.cursorSuiteId}
        AND ${sql.literal(source.item)} > ${cursor.cursorItemId})
    ORDER BY ${sql.literal(source.suite)} ASC, ${sql.literal(source.item)} ASC
    LIMIT ${BACKFILL_BATCH}
  `;
  const last = rows.at(-1);
  const at = yield* nowIso;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      for (const row of rows) {
        yield* sql`
          INSERT OR IGNORE INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
          VALUES (${domain}, ${row.suiteId}, ${row.itemId}, 0, ${at})
        `;
      }
      yield* sql`
        UPDATE semantic_cursors
        SET cursor_suite_id = ${last?.suiteId ?? cursor.cursorSuiteId},
            cursor_item_id = ${last?.itemId ?? cursor.cursorItemId},
            complete = ${rows.length < BACKFILL_BATCH ? 1 : 0}
        WHERE domain = ${domain}
      `;
    }),
  );
  return true;
});

interface BatchOutcome {
  readonly processed: number;
  readonly progressed: boolean;
}

/**
 * One bounded slice: a pending batch, then exactly one backfill batch in domain rotation.
 * Reserving the backfill batch in every slice keeps cursor progress moving when writes
 * never stop succeeding. Failed items stay excluded until their retry slice; callers keep
 * one state across slices (the background loop) or across one drain (manual drains).
 */
export const drainBatchOnce = Effect.fn("SemanticIndex.drainBatchOnce")(function* (
  sql: SqlClient.SqlClient,
  encoder: Encoder,
  state: DrainState,
) {
  state.slice += 1;
  const excludedJson = encodeIds(excludedFailureKeys(state));
  const pendingRows = yield* sql<PendingRow>`
    SELECT domain, suite_id AS "suiteId", item_id AS "itemId", version
    FROM semantic_pending
    WHERE domain || char(31) || suite_id || char(31) || item_id || char(31) || version
      NOT IN (SELECT value FROM json_each(${excludedJson}))
    ORDER BY enqueued_at ASC, domain ASC, suite_id ASC, item_id ASC
    LIMIT ${PENDING_BATCH}
  `;
  let processed = 0;
  for (const row of pendingRows) {
    const done = yield* processPendingItem(sql, encoder, row).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("semantic index item failed", {
              domain: row.domain,
              suiteId: row.suiteId,
              itemId: row.itemId,
              cause,
            }).pipe(Effect.as(false)),
      ),
    );
    if (done) {
      processed += 1;
      state.failures.delete(pendingKey(row));
    } else {
      registerFailure(state, row);
    }
    yield* Effect.yieldNow;
  }
  let backfillProgressed = false;
  for (let attempt = 0; attempt < DOMAINS.length; attempt++) {
    const domainIndex = (state.backfillDomainIndex + attempt) % DOMAINS.length;
    const domain = DOMAINS[domainIndex]!;
    if (yield* backfillBatch(sql, domain)) {
      state.backfillDomainIndex = (domainIndex + 1) % DOMAINS.length;
      backfillProgressed = true;
      break;
    }
  }
  return { processed, progressed: processed > 0 || backfillProgressed } satisfies BatchOutcome;
});

const loadEncoderOrNull = (): Effect.Effect<Encoder | null> =>
  Effect.promise(() => loadEncoder().catch(() => null));

const ensureModelCurrentLogged = (sql: SqlClient.SqlClient) =>
  ensureModelCurrent(sql).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("semantic index model check failed", { cause }).pipe(
            Effect.as(undefined),
          ),
    ),
  );

/**
 * Drains every pending item and the remaining backfill, in bounded batches, and returns how
 * many items were indexed. The optional encoder is the test seam; production loads the model.
 * A missing or corrupt model processes nothing and returns 0. The drain holds the per-client
 * drain lock, so the background loop cannot interleave a second drain underneath it.
 */
export const drainIndex = Effect.fn("SemanticIndex.drainIndex")(function* (
  encoderOverride?: Encoder | null,
) {
  const sql = yield* SqlClient.SqlClient;
  const encoder = encoderOverride === undefined ? yield* loadEncoderOrNull() : encoderOverride;
  if (encoder === null) return 0;
  let processed = 0;
  const body = Effect.gen(function* () {
    yield* ensureModelCurrentLogged(sql);
    const state = newDrainState();
    for (let round = 0; round < 100_000; round++) {
      const outcome: BatchOutcome = yield* drainBatchOnce(sql, encoder, state);
      processed += outcome.processed;
      if (!outcome.progressed) break;
      yield* Effect.yieldNow;
    }
    return processed;
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logWarning("semantic index drain failed", { cause }).pipe(Effect.as(processed)),
    ),
  );
  return yield* drainLockFor(sql).withPermit(body);
});

const indexLoopBody = Effect.fn("SemanticIndex.indexLoopBody")(function* (
  sql: SqlClient.SqlClient,
  encoder: Encoder,
) {
  const state = newDrainState();
  let ensured = false;
  while (true) {
    const outcome: BatchOutcome = yield* drainLockFor(sql)
      .withPermit(
        Effect.gen(function* () {
          if (!ensured) {
            yield* ensureModelCurrentLogged(sql);
            ensured = true;
          }
          return yield* drainBatchOnce(sql, encoder, state);
        }),
      )
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("semantic index batch failed", { cause }).pipe(
                Effect.as({ processed: 0, progressed: false }),
              ),
        ),
      );
    yield* Effect.sleep(outcome.progressed ? "10 millis" : "1 second");
  }
});

/**
 * Runs the background indexing loop with the given encoder in the caller's scope. Slices
 * hold the per-client drain lock and share one drain state, so failures back off across
 * slices instead of refilling every batch.
 */
export const startIndexLoop = Effect.fn("SemanticIndex.startIndexLoop")(function* (
  encoder: Encoder,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* Effect.forkScoped(indexLoopBody(sql, encoder));
});

/**
 * Starts the background indexing loop in the caller's scope and returns at once. The loop
 * drains coalesced pending items, trickles the resumable backfill, then sleeps; it stops
 * with the scope. A missing model ends it quietly so lexical search carries the queries.
 */
export const startIndex: Effect.Effect<void, never, SqlClient.SqlClient | Scope.Scope> = Effect.gen(
  function* () {
    const loop = Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const encoder = yield* loadEncoderOrNull();
      if (encoder === null) return;
      return yield* indexLoopBody(sql, encoder);
    });
    yield* Effect.forkScoped(loop);
  },
);
