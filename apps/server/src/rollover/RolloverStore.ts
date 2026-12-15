// oxlint-disable effecttsgo/global-date -- row timestamps are caller-supplied ISO strings; this store only does arithmetic on them.
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { LedgerItemKind, type ContinuityCheckpoint } from "./checkpoint.ts";

/** A generating row older than this, or claimed at another epoch, is abandoned and reclaimable. */
const ABANDONED_AFTER_MS = 15 * 60_000;
const FIRST_RETRY_MS = 30 * 60_000;
const SECOND_RETRY_MS = 2 * 60 * 60_000;
export const MAX_ROLLOVER_ATTEMPTS = 3;

const RolloverState = Schema.Literals([
  "generating",
  "ready",
  "applied",
  "stale",
  "skipped",
  "failed",
]);
export type RolloverState = typeof RolloverState.Type;

export interface RolloverRow {
  readonly threadId: string;
  readonly localDate: string;
  readonly scopeId: string;
  readonly state: RolloverState;
  readonly reason: string | null;
  readonly epoch: number;
  readonly claimedAt: string;
  readonly coveredFromOrdinal: number | null;
  readonly coveredToOrdinal: number | null;
  readonly checkpointJson: string | null;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly modelJson: string | null;
  readonly inputChars: number | null;
  readonly consumedByRunId: string | null;
  readonly readyAt: string | null;
}

export interface ReadyRollover {
  readonly localDate: string;
  readonly checkpoint: ContinuityCheckpoint;
  readonly modelJson: string | null;
  readonly coveredFromOrdinal: number | null;
  readonly coveredToOrdinal: number | null;
  readonly readyAt: string | null;
}

const CheckpointLedgerItem = Schema.Struct({
  id: Schema.String,
  kind: LedgerItemKind,
  quote: Schema.String,
  gloss: Schema.String,
  source: Schema.Struct({
    messageId: Schema.String,
    role: Schema.Literals(["user", "assistant", "member"]),
    at: Schema.String,
  }),
  firstSeen: Schema.String,
  status: Schema.Literals(["open", "resolved", "dropped"]),
  resolution: Schema.optional(
    Schema.Struct({
      text: Schema.String,
      messageId: Schema.String,
    }),
  ),
});

const CheckpointJson = Schema.Struct({
  version: Schema.Literal(1),
  localDate: Schema.String,
  previousLocalDate: Schema.NullOr(Schema.String),
  coveredRuns: Schema.Struct({
    from: Schema.NullOr(Schema.Number),
    to: Schema.NullOr(Schema.Number),
  }),
  direction: Schema.String,
  momentum: Schema.String,
  dayOutcomes: Schema.Array(
    Schema.Struct({ text: Schema.String, messageIds: Schema.Array(Schema.String) }),
  ),
  nextActions: Schema.Array(
    Schema.Struct({ text: Schema.String, ref: Schema.optional(Schema.String) }),
  ),
  ledger: Schema.Array(CheckpointLedgerItem),
  userMessages: Schema.Array(
    Schema.Struct({ messageId: Schema.String, at: Schema.String, text: Schema.String }),
  ),
  dropped: Schema.Struct({
    source: Schema.Number,
    quote: Schema.Number,
    health: Schema.Number,
  }),
});
const decodeCheckpoint = Schema.decodeUnknownOption(CheckpointJson);

const ROW_COLUMNS = `
  thread_id AS "threadId", local_date AS "localDate", scope_id AS "scopeId", state, reason,
  epoch, claimed_at AS "claimedAt", covered_from_ordinal AS "coveredFromOrdinal",
  covered_to_ordinal AS "coveredToOrdinal", checkpoint_json AS "checkpointJson", attempts,
  next_attempt_at AS "nextAttemptAt", model_json AS "modelJson", input_chars AS "inputChars",
  consumed_by_run_id AS "consumedByRunId", ready_at AS "readyAt"
`;

const isoAfter = (now: string, delayMs: number): string =>
  new Date(Date.parse(now) + delayMs).toISOString();

const decodeRowCheckpoint = (
  threadId: string,
  json: string | null,
): Effect.Effect<ContinuityCheckpoint | null> => {
  if (json === null) return Effect.succeed(null);
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return Effect.logWarning("RolloverStore.checkpoint-json-invalid", { threadId }).pipe(
      Effect.as(null),
    );
  }
  const decoded = decodeCheckpoint(parsed);
  if (Option.isNone(decoded)) {
    return Effect.logWarning("RolloverStore.checkpoint-shape-invalid", { threadId }).pipe(
      Effect.as(null),
    );
  }
  return Effect.succeed(decoded.value as ContinuityCheckpoint);
};

export class RolloverStore extends Context.Service<
  RolloverStore,
  {
    /**
     * Takes the (thread, day) row for this pass. False means another pass owns it: a finished row,
     * or a generating row another claim holds. An abandoned generating row, or a failed row whose
     * backoff elapsed, is reclaimed with its attempt count kept.
     */
    readonly claim: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly scopeId: string;
      readonly epoch: number;
      readonly coveredFromOrdinal: number | null;
      readonly coveredToOrdinal: number;
      readonly now: string;
    }) => Effect.Effect<boolean, SqlError.SqlError>;
    /** The newest row in a finished state. */
    readonly latestFinished: (
      threadId: string,
    ) => Effect.Effect<RolloverRow | null, SqlError.SqlError>;
    readonly latestReadyAt: (threadId: string) => Effect.Effect<string | null, SqlError.SqlError>;
    /** The newest ready or applied checkpoint, the baseline the next digest carries forward. */
    readonly latestCheckpoint: (
      threadId: string,
    ) => Effect.Effect<ContinuityCheckpoint | null, SqlError.SqlError>;
    readonly markSkipped: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly scopeId: string;
      readonly epoch: number;
      readonly reason: string;
      readonly now: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
    readonly recordAttemptFailure: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly now: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
    readonly markReady: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly checkpointJson: string;
      readonly modelJson: string;
      readonly inputChars: number;
      readonly now: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
    /**
     * A run started while this pass generated, so the checkpoint no longer covers the chat. The row
     * goes back to a retryable state for a later pass.
     */
    readonly discardForNewRun: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly now: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
    readonly readyFor: (threadId: string) => Effect.Effect<ReadyRollover | null, SqlError.SqlError>;
    readonly markApplied: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly runId: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
    readonly markStale: (input: {
      readonly threadId: string;
      readonly localDate: string;
      readonly reason: string;
    }) => Effect.Effect<void, SqlError.SqlError>;
  }
>()("kcode/rollover/RolloverStore") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const latestFinished: RolloverStore["Service"]["latestFinished"] = Effect.fn(
    "RolloverStore.latestFinished",
  )(function* (threadId) {
    const rows = yield* sql<RolloverRow>`
      SELECT ${sql.literal(ROW_COLUMNS)}
      FROM coordinator_rollovers
      WHERE thread_id = ${threadId}
        AND state IN ('ready', 'applied', 'stale', 'skipped', 'failed')
      ORDER BY local_date DESC
      LIMIT 1
    `;
    return rows[0] ?? null;
  });

  const latestReadyAt: RolloverStore["Service"]["latestReadyAt"] = Effect.fn(
    "RolloverStore.latestReadyAt",
  )(function* (threadId) {
    const rows = yield* sql<{ readonly readyAt: string | null }>`
      SELECT MAX(ready_at) AS "readyAt"
      FROM coordinator_rollovers
      WHERE thread_id = ${threadId}
        AND state IN ('ready', 'applied', 'stale')
    `;
    return rows[0]?.readyAt ?? null;
  });

  const latestCheckpoint: RolloverStore["Service"]["latestCheckpoint"] = Effect.fn(
    "RolloverStore.latestCheckpoint",
  )(function* (threadId) {
    const rows = yield* sql<{ readonly checkpointJson: string | null }>`
      SELECT checkpoint_json AS "checkpointJson"
      FROM coordinator_rollovers
      WHERE thread_id = ${threadId}
        AND state IN ('ready', 'applied')
        AND checkpoint_json IS NOT NULL
      ORDER BY local_date DESC
      LIMIT 1
    `;
    return yield* decodeRowCheckpoint(threadId, rows[0]?.checkpointJson ?? null);
  });

  const claim: RolloverStore["Service"]["claim"] = Effect.fn("RolloverStore.claim")(
    function* (input) {
      const abandonedBefore = isoAfter(input.now, -ABANDONED_AFTER_MS);
      const inserted = yield* sql<{ readonly threadId: string }>`
        INSERT OR IGNORE INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, epoch, claimed_at, covered_from_ordinal,
          covered_to_ordinal, attempts
        ) VALUES (
          ${input.threadId}, ${input.localDate}, ${input.scopeId}, 'generating', ${input.epoch},
          ${input.now}, ${input.coveredFromOrdinal}, ${input.coveredToOrdinal}, 0
        )
        RETURNING thread_id AS "threadId"
      `;
      if (inserted.length > 0) return true;
      const reclaimed = yield* sql<{ readonly threadId: string }>`
        UPDATE coordinator_rollovers
        SET state = 'generating',
            epoch = ${input.epoch},
            claimed_at = ${input.now},
            covered_from_ordinal = ${input.coveredFromOrdinal},
            covered_to_ordinal = ${input.coveredToOrdinal},
            checkpoint_json = NULL,
            model_json = NULL,
            input_chars = NULL,
            reason = NULL,
            next_attempt_at = NULL
        WHERE thread_id = ${input.threadId}
          AND local_date = ${input.localDate}
          AND (
            (state = 'generating' AND (claimed_at < ${abandonedBefore} OR epoch <> ${input.epoch}))
            OR (
              state = 'failed'
              AND attempts < ${MAX_ROLLOVER_ATTEMPTS}
              AND (next_attempt_at IS NULL OR next_attempt_at <= ${input.now})
            )
          )
        RETURNING thread_id AS "threadId"
      `;
      return reclaimed.length > 0;
    },
  );

  const markSkipped: RolloverStore["Service"]["markSkipped"] = Effect.fn(
    "RolloverStore.markSkipped",
  )(function* (input) {
    yield* sql`
      INSERT INTO coordinator_rollovers (
        thread_id, local_date, scope_id, state, reason, epoch, claimed_at, attempts
      ) VALUES (
        ${input.threadId}, ${input.localDate}, ${input.scopeId}, 'skipped', ${input.reason},
        ${input.epoch}, ${input.now}, 0
      )
      ON CONFLICT (thread_id, local_date) DO UPDATE SET
        state = 'skipped',
        reason = excluded.reason,
        claimed_at = excluded.claimed_at,
        next_attempt_at = NULL
    `;
  });

  const recordAttemptFailure: RolloverStore["Service"]["recordAttemptFailure"] = Effect.fn(
    "RolloverStore.recordAttemptFailure",
  )(function* (input) {
    const nextAttemptAt = (attempts: number): string | null =>
      attempts >= MAX_ROLLOVER_ATTEMPTS
        ? null
        : isoAfter(input.now, attempts === 1 ? FIRST_RETRY_MS : SECOND_RETRY_MS);
    yield* sql`
      UPDATE coordinator_rollovers
      SET attempts = attempts + 1,
          state = 'failed',
          next_attempt_at = CASE
            WHEN attempts + 1 >= ${MAX_ROLLOVER_ATTEMPTS} THEN NULL
            WHEN attempts = 0 THEN ${nextAttemptAt(1)}
            ELSE ${nextAttemptAt(2)}
          END
      WHERE thread_id = ${input.threadId}
        AND local_date = ${input.localDate}
        AND state = 'generating'
    `;
  });

  const markReady: RolloverStore["Service"]["markReady"] = Effect.fn("RolloverStore.markReady")(
    function* (input) {
      yield* sql`
        UPDATE coordinator_rollovers
        SET state = 'ready',
            checkpoint_json = ${input.checkpointJson},
            model_json = ${input.modelJson},
            input_chars = ${input.inputChars},
            ready_at = ${input.now},
            next_attempt_at = NULL,
            reason = NULL
        WHERE thread_id = ${input.threadId}
          AND local_date = ${input.localDate}
          AND state = 'generating'
      `;
    },
  );

  const discardForNewRun: RolloverStore["Service"]["discardForNewRun"] = Effect.fn(
    "RolloverStore.discardForNewRun",
  )(function* (input) {
    yield* sql`
      UPDATE coordinator_rollovers
      SET attempts = attempts + 1,
          state = 'failed',
          reason = 'new_run',
          checkpoint_json = NULL,
          model_json = NULL,
          input_chars = NULL,
          claimed_at = ${input.now},
          next_attempt_at = CASE
            WHEN attempts + 1 >= ${MAX_ROLLOVER_ATTEMPTS} THEN NULL
            WHEN attempts = 0 THEN ${isoAfter(input.now, FIRST_RETRY_MS)}
            ELSE ${isoAfter(input.now, SECOND_RETRY_MS)}
          END
      WHERE thread_id = ${input.threadId}
        AND local_date = ${input.localDate}
        AND state = 'generating'
    `;
  });

  const readyFor: RolloverStore["Service"]["readyFor"] = Effect.fn("RolloverStore.readyFor")(
    function* (threadId) {
      const rows = yield* sql<RolloverRow>`
        SELECT ${sql.literal(ROW_COLUMNS)}
        FROM coordinator_rollovers
        WHERE thread_id = ${threadId} AND state = 'ready'
        ORDER BY local_date DESC
        LIMIT 1
      `;
      const row = rows[0];
      if (row === undefined) return null;
      const checkpoint = yield* decodeRowCheckpoint(threadId, row.checkpointJson);
      if (checkpoint === null) return null;
      return {
        localDate: row.localDate,
        checkpoint,
        modelJson: row.modelJson,
        coveredFromOrdinal: row.coveredFromOrdinal,
        coveredToOrdinal: row.coveredToOrdinal,
        readyAt: row.readyAt,
      };
    },
  );

  const markApplied: RolloverStore["Service"]["markApplied"] = Effect.fn(
    "RolloverStore.markApplied",
  )(function* (input) {
    yield* sql`
      UPDATE coordinator_rollovers
      SET state = 'applied', consumed_by_run_id = ${input.runId}
      WHERE thread_id = ${input.threadId}
        AND local_date = ${input.localDate}
        AND state = 'ready'
    `;
  });

  const markStale: RolloverStore["Service"]["markStale"] = Effect.fn("RolloverStore.markStale")(
    function* (input) {
      yield* sql`
        UPDATE coordinator_rollovers
        SET state = 'stale', reason = ${input.reason}
        WHERE thread_id = ${input.threadId}
          AND local_date = ${input.localDate}
          AND state = 'ready'
      `;
    },
  );

  return RolloverStore.of({
    claim,
    latestFinished,
    latestReadyAt,
    latestCheckpoint,
    markSkipped,
    recordAttemptFailure,
    markReady,
    discardForNewRun,
    readyFor,
    markApplied,
    markStale,
  });
});

export const layer = Layer.effect(RolloverStore, make);
