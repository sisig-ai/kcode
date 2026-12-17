import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { loadEncoder, type Encoder } from "./encoder.ts";
import { rankPassages } from "./indexQuery.ts";
import type { Domain } from "./indexText.ts";

export { drainIndex, startIndex } from "./indexLoop.ts";
export type { Encoder } from "./encoder.ts";
export type { Domain };

/**
 * Derived semantic index over canonical text; migration 153 triggers coalesce changes into
 * `semantic_pending`. Hits re-check canonical eligibility in SQL, so deleted, archived or
 * rolled-back content never surfaces. A missing model or malformed vector reads as no hits.
 */
export interface SemanticHit {
  readonly id: string;
  readonly score: number;
  /** Zero-based JS char offset of the best passage inside its source body; 0 when unavailable. */
  readonly offset: number;
  /** Set for thread hits whose best passage is one message. */
  readonly messageId?: string;
  /** Set for Kanban hits whose best passage is a comment chunk; snippet selection keys off it. */
  readonly passageKey?: string;
}

export interface SemanticHitsInput {
  readonly query: string;
  readonly domain: Domain;
  /**
   * Required for every domain except thread. For thread it restricts to Suite member threads.
   * For `project_memory`, `project_artifact` and `project_wiki`, this field carries the project id.
   */
  readonly suiteId?: string;
  readonly projectId?: string;
  readonly limit: number;
  /** Thread allow-list applied before ranking; an empty list matches nothing. */
  readonly allowedThreadIds?: readonly string[];
}

const loadEncoderOrNull = (): Effect.Effect<Encoder | null> =>
  Effect.promise(() => loadEncoder().catch(() => null));

/**
 * Ranks stored passages for one query in one domain. The caller owns authorization: for
 * threads, `allowedThreadIds` constrains candidates before the limit. Callers combine these
 * hits with lexical results; this never fails, it omits what semantic data cannot answer.
 */
export const semanticHits = Effect.fn("SemanticIndex.semanticHits")(function* (
  input: SemanticHitsInput,
  encoderOverride?: Encoder | null,
) {
  return yield* Effect.gen(function* () {
    const limit = Math.min(100, Math.max(0, Math.floor(input.limit)));
    if (limit === 0 || input.query.trim().length === 0) return [];
    if (input.domain !== "thread" && (input.suiteId === undefined || input.suiteId === "")) {
      return [];
    }
    if (input.allowedThreadIds !== undefined && input.allowedThreadIds.length === 0) return [];
    const sql = yield* SqlClient.SqlClient;
    const encoder = encoderOverride === undefined ? yield* loadEncoderOrNull() : encoderOverride;
    if (encoder === null) return [];
    const queryVector = yield* Effect.sync(() => {
      try {
        return encoder.embed(input.query);
      } catch {
        return null;
      }
    });
    if (queryVector === null) return [];
    return yield* rankPassages(sql, input, queryVector, limit);
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.logDebug("semantic hits unavailable", { cause }).pipe(
            Effect.as<ReadonlyArray<SemanticHit>>([]),
          ),
    ),
  );
});
