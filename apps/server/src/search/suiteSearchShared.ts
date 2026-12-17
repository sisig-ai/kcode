/**
 * Shared helpers for the dedicated Suite searches: snippet windows, fusion, home semantic hits
 * with lexical fallback, and bounded in-process embedding over authorized mirror copies.
 */
import { OrchestratorMcpFailure } from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { cosine, loadEncoder, quantize } from "./encoder.ts";
import { fuse } from "./fusion.ts";
import { semanticHits, type Domain } from "./index.ts";

export type ProjectSearchDomain = "project_memory" | "project_artifact" | "project_wiki";
export type SuiteSearchDomain = Exclude<Domain, "thread" | ProjectSearchDomain>;
export type HomeSearchDomain = SuiteSearchDomain | ProjectSearchDomain;

export interface SuiteSearchHit {
  readonly id: string;
  readonly ref: string;
  readonly snippet: string;
  readonly score: number;
}

export interface SemanticHit {
  readonly id: string;
  readonly score: number;
  readonly offset: number;
  /** Best-passage key when the index or a mirror caller supplies one, e.g. `comment:<id>:<n>`. */
  readonly passageKey?: string;
}

export const SEARCH_LIMIT_MAX = 50;
const SEMANTIC_CANDIDATE_MIN = 20;
const MIRROR_WINDOW_CHARS = 4_000;
const MIRROR_BATCH = 16;
const SNIPPET_MAX = 300;
export const EXCERPT_CHARS = 200;
const EXCERPT_BEFORE = 80;

export const clampSearchLimit = (limit: number): number => {
  if (!Number.isFinite(limit)) return 1;
  return Math.min(SEARCH_LIMIT_MAX, Math.max(1, Math.floor(limit)));
};

const semanticCandidateLimit = (limit: number): number =>
  Math.min(SEARCH_LIMIT_MAX, Math.max(limit, SEMANTIC_CANDIDATE_MIN));

export const boundSnippet = (snippet: string, max: number = SNIPPET_MAX): string =>
  snippet.length <= max ? snippet : `${snippet.slice(0, Math.max(0, max - 1))}…`;

/** A window of `text` around a character offset, with ellipses where the window cuts. */
export const windowAround = (text: string, anchor: number): string => {
  if (text.length === 0) return "";
  const at = Math.min(Math.max(0, Math.floor(anchor)), text.length);
  let start = Math.max(0, at - EXCERPT_BEFORE);
  const end = Math.min(text.length, start + EXCERPT_CHARS);
  if (end - start < EXCERPT_CHARS) start = Math.max(0, end - EXCERPT_CHARS);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
};

/**
 * Home semantic hits for one Suite domain. Any failure of the semantic layer alone (missing or
 * corrupt index data, a failed encoder) reads as no hits, so callers keep their canonical lexical
 * results; interruption still propagates.
 */
export const homeSemanticHits = (input: {
  readonly query: string;
  readonly domain: HomeSearchDomain;
  readonly suiteId: string;
  readonly limit: number;
}): Effect.Effect<ReadonlyArray<SemanticHit>, never, SqlClient.SqlClient> =>
  semanticHits({
    query: input.query,
    domain: input.domain,
    suiteId: input.suiteId,
    limit: semanticCandidateLimit(input.limit),
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed<ReadonlyArray<SemanticHit>>([]),
    ),
    Effect.map((hits) =>
      hits.map((hit) => ({
        id: hit.id,
        score: hit.score,
        offset: hit.offset,
        ...("passageKey" in hit && typeof hit.passageKey === "string" && hit.passageKey !== ""
          ? { passageKey: hit.passageKey }
          : {}),
      })),
    ),
  );

/**
 * Semantic hits computed in process over already-authorized mirror copies. Every passage is
 * considered: long texts are embedded in `MIRROR_WINDOW_CHARS` windows (never truncated to the
 * first window), only the best window per item survives, and the fiber yields between batches so
 * a large snapshot cannot block the event loop. A missing encoder yields no hits. No remote calls.
 */
const mirrorSemanticHitsInner = Effect.fn("SuiteSearch.mirrorSemanticHits")(function* (input: {
  readonly query: string;
  readonly passages: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly offset?: number;
    readonly passageKey?: string;
  }>;
  readonly limit: number;
}) {
  if (input.query.trim() === "" || input.passages.length === 0) return [];
  const limit = clampSearchLimit(input.limit);
  const encoder = yield* Effect.promise(() => loadEncoder().catch(() => null));
  if (encoder === null) return [];
  const queryVector = encoder.embed(input.query);
  const bestById = new Map<string, SemanticHit>();
  let embedded = 0;
  for (const passage of input.passages) {
    const baseOffset = passage.offset ?? 0;
    for (let start = 0; start < passage.text.length; start += MIRROR_WINDOW_CHARS) {
      const text = passage.text.slice(start, start + MIRROR_WINDOW_CHARS);
      if (text.trim() === "") continue;
      const score = cosine(queryVector, quantize(encoder.embed(text)));
      embedded += 1;
      if (embedded % MIRROR_BATCH === 0) yield* Effect.yieldNow;
      if (!Number.isFinite(score) || score <= 0) continue;
      const current = bestById.get(passage.id);
      if (current === undefined || score > current.score) {
        bestById.set(passage.id, {
          id: passage.id,
          score,
          offset: baseOffset + start,
          ...(passage.passageKey === undefined || passage.passageKey === ""
            ? {}
            : { passageKey: passage.passageKey }),
        });
      }
    }
  }
  const scored = [...bestById.values()];
  scored.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
  return scored.slice(0, limit);
});

export const mirrorSemanticHits = (input: {
  readonly query: string;
  readonly passages: ReadonlyArray<{
    readonly id: string;
    readonly text: string;
    readonly offset?: number;
    readonly passageKey?: string;
  }>;
  readonly limit: number;
}): Effect.Effect<ReadonlyArray<SemanticHit>, never> =>
  mirrorSemanticHitsInner(input).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterruptsOnly(cause)
        ? Effect.interrupt
        : Effect.succeed<ReadonlyArray<SemanticHit>>([]),
    ),
  );

/** Fuses lexical ids with semantic hits; a fusion failure keeps the lexical order unchanged. */
export const fuseHits = (
  lexical: readonly string[],
  semantic: ReadonlyArray<{ readonly id: string; readonly score: number }>,
  limit: number,
): Array<{ id: string; score: number }> => {
  try {
    return fuse(lexical, semantic, limit);
  } catch {
    return lexical.slice(0, clampSearchLimit(limit)).map((id, rank) => ({
      id,
      score: 61 / (60 + rank + 1),
    }));
  }
};

export const storeFailure = (
  operation: string,
  owner: "Suite" | "project" = "Suite",
): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `The ${owner} store failed to ${operation}.`,
  });
