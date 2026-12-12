import {
  OrchestratorMcpFailure,
  type ProjectId,
  type Suite,
  type SuiteId,
  type ThreadId,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";

/** Every source `maestro_search` can cover, in the order hits are interleaved by default. */
const MAESTRO_SEARCH_DOMAINS = ["memory", "artifact", "wiki", "kanban", "thread"] as const;
export type MaestroSearchDomain = (typeof MAESTRO_SEARCH_DOMAINS)[number];
export type MaestroSuiteDomain = Exclude<MaestroSearchDomain, "thread">;

export interface MaestroSearchHit {
  readonly id: string;
  readonly sourceType: MaestroSearchDomain;
  readonly suite?: { readonly id: SuiteId; readonly slug: string; readonly title: string };
  readonly ref: string;
  readonly link?: string;
  readonly snippet: string;
  readonly score: number;
}

/** One hit from the shared per-Suite search (`searchSuite` in `suiteSearch.ts`). */
export interface SuiteSearchHit {
  readonly id: string;
  readonly ref: string;
  readonly snippet: string;
  readonly score: number;
}

/** One hit from the caller-scoped thread search (`searchThreadsForCaller` in `threadSearch.ts`). */
export interface MaestroThreadHit {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly source: "title" | "user" | "assistant";
  readonly snippet?: string | undefined;
  readonly score: number;
  readonly suiteId?: string | undefined;
}

type SuiteLike = Pick<Suite, "id" | "slug" | "title" | "archivedAt">;

/**
 * What the Maestro search needs from its peers, injected so the merge rules are testable
 * without the Suite stores. The MCP handler wires the real `searchSuite`,
 * `searchThreadsForCaller`, and `SuiteService.list`/`resolveSuite`.
 */
export interface MaestroSearchDeps<R> {
  readonly listSuites: () => Effect.Effect<ReadonlyArray<SuiteLike>, OrchestratorMcpFailure, R>;
  readonly resolveSuite: (ref: string) => Effect.Effect<SuiteLike, OrchestratorMcpFailure, R>;
  readonly searchSuite: (input: {
    readonly suiteId: string;
    readonly domain: MaestroSuiteDomain;
    readonly query: string;
    readonly limit: number;
  }) => Effect.Effect<ReadonlyArray<SuiteSearchHit>, OrchestratorMcpFailure, R>;
  readonly searchThreads: (input: {
    readonly query: string;
    readonly limit: number;
    readonly scope: { readonly kind: "maestro"; readonly suiteId?: string };
  }) => Effect.Effect<ReadonlyArray<MaestroThreadHit>, OrchestratorMcpFailure, R>;
  readonly threadLink?: (hit: MaestroThreadHit) => string | undefined;
}

export interface MaestroSearchInput {
  readonly query: string;
  readonly limit?: number;
  readonly domains?: readonly MaestroSearchDomain[];
  readonly suite?: string;
}

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_SNIPPET_LENGTH = 300;

export const clampMaestroSearchLimit = (limit: number | undefined): number => {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, Math.floor(limit)));
};

const boundSnippet = (snippet: string): string =>
  snippet.length <= MAX_SNIPPET_LENGTH ? snippet : `${snippet.slice(0, MAX_SNIPPET_LENGTH - 1)}…`;

const suiteTag = (suite: SuiteLike): NonNullable<MaestroSearchHit["suite"]> => ({
  id: suite.id,
  slug: suite.slug,
  title: suite.title,
});

const deduped = (domains: readonly MaestroSearchDomain[]): ReadonlyArray<MaestroSearchDomain> => {
  const seen = new Set<MaestroSearchDomain>();
  const out: Array<MaestroSearchDomain> = [];
  for (const domain of domains) {
    if (seen.has(domain)) continue;
    seen.add(domain);
    out.push(domain);
  }
  return out;
};

const suiteTieOrder = (left: MaestroSearchHit, right: MaestroSearchHit): number =>
  (left.suite?.slug ?? "").localeCompare(right.suite?.slug ?? "") ||
  String(left.suite?.id ?? "").localeCompare(String(right.suite?.id ?? "")) ||
  left.id.localeCompare(right.id);

/** Drops repeat ids inside one source, keeping the first (highest-priority) copy. */
const dedupHits = (hits: ReadonlyArray<MaestroSearchHit>): ReadonlyArray<MaestroSearchHit> => {
  const seen = new Set<string>();
  const out: Array<MaestroSearchHit> = [];
  for (const hit of hits) {
    const key = `${hit.sourceType}\0${hit.suite === undefined ? "" : String(hit.suite.id)}\0${hit.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(hit);
  }
  return out;
};

/**
 * Merges one domain across Suites by queue head score. Each Suite queue keeps the order its own
 * search returned (owner memory first), so a later hit never passes an earlier hit from its Suite.
 */
const mergeSuiteQueues = (
  hits: ReadonlyArray<MaestroSearchHit>,
  limit: number,
): ReadonlyArray<MaestroSearchHit> => {
  const bySuite = new Map<string, Array<MaestroSearchHit>>();
  for (const hit of hits) {
    const key = String(hit.suite?.id ?? "");
    const queue = bySuite.get(key);
    if (queue === undefined) bySuite.set(key, [hit]);
    else queue.push(hit);
  }
  const queues = [...bySuite.values()]
    .map((queue) => [...dedupHits(queue)])
    .filter((queue) => queue.length > 0);
  const positions = queues.map(() => 0);
  const merged: Array<MaestroSearchHit> = [];
  // At most `limit` hits per domain can surface, so stop selecting there instead of
  // merging (and discarding) every excess hit.
  while (merged.length < limit) {
    let bestIndex = -1;
    for (let index = 0; index < queues.length; index += 1) {
      const head = queues[index]![positions[index]!];
      if (head === undefined) continue;
      if (bestIndex === -1) {
        bestIndex = index;
        continue;
      }
      const best = queues[bestIndex]![positions[bestIndex]!]!;
      if (head.score > best.score || (head.score === best.score && suiteTieOrder(head, best) < 0)) {
        bestIndex = index;
      }
    }
    if (bestIndex === -1) break;
    merged.push(queues[bestIndex]![positions[bestIndex]!]!);
    positions[bestIndex] = positions[bestIndex]! + 1;
  }
  return merged;
};

/**
 * One Maestro search across active home Suites plus eligible threads. Each Suite keeps its own
 * hit order; domain representatives interleave in domain order, by relevance when the page is
 * too small for every representative. Peer failures surface unchanged.
 */
export const searchMaestro = Effect.fn("search.searchMaestro")(function* <R>(
  input: MaestroSearchInput,
  deps: MaestroSearchDeps<R>,
): Effect.fn.Return<ReadonlyArray<MaestroSearchHit>, OrchestratorMcpFailure, R> {
  const limit = clampMaestroSearchLimit(input.limit);
  const domains = deduped(input.domains ?? MAESTRO_SEARCH_DOMAINS);
  if (domains.length === 0) return [];

  let suites: ReadonlyArray<SuiteLike>;
  let filterSuite: SuiteLike | undefined;
  if (input.suite !== undefined) {
    const suite = yield* deps.resolveSuite(input.suite);
    if (suite.archivedAt !== null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `No Suite matches "${input.suite}".`,
      });
    }
    filterSuite = suite;
    suites = [suite];
  } else {
    suites = (yield* deps.listSuites()).filter((suite) => suite.archivedAt === null);
  }
  const suiteById = new Map(suites.map((suite) => [String(suite.id), suite]));

  const collected = new Map<MaestroSearchDomain, Array<MaestroSearchHit>>();
  for (const domain of domains) collected.set(domain, []);

  const suiteDomains = domains.filter(
    (domain): domain is MaestroSuiteDomain => domain !== "thread",
  );
  if (suiteDomains.length > 0 && suites.length > 0) {
    const tasks = suites.flatMap((suite) => suiteDomains.map((domain) => ({ suite, domain })));
    const results = yield* Effect.forEach(
      tasks,
      ({ suite, domain }) =>
        deps
          .searchSuite({
            suiteId: String(suite.id),
            domain,
            query: input.query,
            limit,
          })
          .pipe(
            Effect.map((hits) =>
              hits.flatMap((hit): Array<MaestroSearchHit> => {
                if (!Number.isFinite(hit.score) || hit.id === "") return [];
                return [
                  {
                    id: hit.id,
                    sourceType: domain,
                    suite: suiteTag(suite),
                    // A peer hit without a ref still has to encode: its id is the ref.
                    ref: typeof hit.ref === "string" && hit.ref !== "" ? hit.ref : hit.id,
                    snippet: boundSnippet(typeof hit.snippet === "string" ? hit.snippet : ""),
                    score: hit.score,
                  },
                ];
              }),
            ),
          ),
      { concurrency: 4 },
    );
    for (const [index, task] of tasks.entries()) {
      collected.get(task.domain)?.push(...(results[index] ?? []));
    }
  }

  if (domains.includes("thread")) {
    const filterId = filterSuite === undefined ? undefined : String(filterSuite.id);
    const scope =
      filterId === undefined
        ? ({ kind: "maestro" } as const)
        : ({ kind: "maestro", suiteId: filterId } as const);
    const hits = yield* deps.searchThreads({ query: input.query, limit, scope });
    for (const hit of hits) {
      if (!Number.isFinite(hit.score)) continue;
      const hitSuiteId = hit.suiteId === undefined ? undefined : String(hit.suiteId);
      // Under a Suite filter only hits proven to belong to it are kept.
      if (filterSuite !== undefined && hitSuiteId !== String(filterSuite.id)) continue;
      const suite = hitSuiteId === undefined ? undefined : suiteById.get(hitSuiteId);
      const link = deps.threadLink?.(hit);
      collected.get("thread")?.push({
        id: String(hit.threadId),
        sourceType: "thread",
        ...(suite === undefined ? {} : { suite: suiteTag(suite) }),
        ref: hit.title,
        ...(link === undefined ? {} : { link }),
        snippet: boundSnippet(hit.snippet ?? hit.title),
        score: hit.score,
      });
    }
  }

  const ranked = domains.map((domain) => {
    const hits = collected.get(domain) ?? [];
    return domain === "thread" ? dedupHits(hits) : mergeSuiteQueues(hits, limit);
  });
  const representatives = ranked.flatMap((list) => {
    const hit = list[0];
    return hit === undefined ? [] : [hit];
  });
  const out: Array<MaestroSearchHit> = [];
  if (representatives.length > limit) {
    // Stable sort: score ties keep domain order. Lexical exact reps score above cosine-only reps.
    const byRelevance = [...representatives].sort((left, right) => right.score - left.score);
    return byRelevance.slice(0, limit);
  }
  for (const hit of representatives) out.push(hit);
  for (let rank = 1; out.length < limit; rank += 1) {
    let any = false;
    for (const list of ranked) {
      const hit = list[rank];
      if (hit === undefined) continue;
      any = true;
      out.push(hit);
      if (out.length >= limit) break;
    }
    if (!any) break;
  }
  return out;
});
