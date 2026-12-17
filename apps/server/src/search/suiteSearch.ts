/**
 * Canonical lexical Suite search merged with the local semantic index. Missing or corrupt
 * semantic data yields lexical results without an error; authorization and canonical-store
 * failures are never swallowed here.
 */
import {
  OrchestratorMcpFailure,
  type SuiteId,
  type WikiCitation,
  type WikiPage,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";
import { searchArtifacts } from "../suite/artifactSearch.ts";
import { rankMemoryEntries } from "../suite/memorySearch.ts";
import { toMemoryKind, toMemoryOrigin } from "../suite/SuiteService.ts";
import { searchWikiPagesWithScores } from "../wiki/agentView.ts";
import { renderStandingOrders } from "../wiki/render.ts";
import { STANDING_ORDERS_SLUG } from "../wiki/types.ts";
import * as SuiteWikiSources from "../wiki/SuiteWikiSources.ts";
import * as WikiStore from "../wiki/WikiStore.ts";
import { suiteWikiScope } from "../wiki/WikiTables.ts";
import { selectArtifactCandidateNames } from "./suiteArtifactSearch.ts";
import { searchKanbanSuite } from "./suiteKanbanSearch.ts";
import {
  boundSnippet,
  clampSearchLimit,
  EXCERPT_CHARS,
  fuseHits,
  homeSemanticHits,
  SEARCH_LIMIT_MAX,
  storeFailure,
  windowAround,
  type SuiteSearchDomain,
  type SuiteSearchHit,
} from "./suiteSearchShared.ts";

export {
  fuseHits,
  homeSemanticHits,
  mirrorSemanticHits,
  windowAround,
  type SemanticHit,
  type SuiteSearchDomain,
  type SuiteSearchHit,
} from "./suiteSearchShared.ts";
export { rankKanbanCards, type KanbanSearchDoc } from "./suiteKanbanSearch.ts";

const ARTIFACT_READ_CAP = 100;

interface MemoryRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin: string;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
}

const searchMemoryDomain = Effect.fn("SuiteSearch.memory")(function* (input: {
  readonly suiteId: string;
  readonly query: string;
  readonly limit: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<MemoryRow>`
      SELECT key, text, kind, origin, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId"
      FROM suite_memories
      WHERE suite_id = ${input.suiteId}
      ORDER BY updated_at DESC, rowid DESC
    `.pipe(Effect.mapError(() => storeFailure("search memory")));
  const entries = rows.map((row) => ({
    key: row.key,
    text: row.text,
    kind: toMemoryKind(row.kind),
    origin: toMemoryOrigin(row.origin),
    updatedAt: row.updatedAt,
  }));
  const lexical = rankMemoryEntries(entries, input.query).entries;
  const semantic = yield* homeSemanticHits({
    query: input.query,
    domain: "memory",
    suiteId: input.suiteId,
    limit: input.limit,
  });
  const fused = fuseHits(
    lexical.map((entry) => entry.key),
    semantic,
    input.limit,
  );
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const ordered = fused
    .flatMap((hit) => {
      const entry = byKey.get(hit.id);
      return entry === undefined ? [] : [{ entry, score: hit.score }];
    })
    .sort(
      (left, right) => Number(isOwnerEntry(right.entry)) - Number(isOwnerEntry(left.entry)) || 0,
    );
  // The sort above is stable, so fusion order survives inside each owner group.
  return ordered.map(({ entry, score }) => ({
    id: entry.key,
    ref: entry.key,
    snippet: boundSnippet(entry.text),
    score,
  }));
});

interface ArtifactSummaryRow {
  readonly name: string;
  readonly updatedAt: string;
}

const searchArtifactDomain = Effect.fn("SuiteSearch.artifact")(function* (input: {
  readonly suiteId: string;
  readonly query: string;
  readonly limit: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  // Names only first: candidate selection ranks exact name matches and reserves slots for
  // above-floor semantic hits, so bodies load for at most ARTIFACT_READ_CAP artifacts total,
  // in one bounded query, instead of every body in the Suite.
  const summaries = yield* sql<ArtifactSummaryRow>`
      SELECT name, updated_at AS "updatedAt"
      FROM suite_artifacts
      WHERE suite_id = ${input.suiteId}
      ORDER BY name
    `.pipe(Effect.mapError(() => storeFailure("search artifacts")));
  const semantic = yield* homeSemanticHits({
    query: input.query,
    domain: "artifact",
    suiteId: input.suiteId,
    limit: input.limit,
  });
  const selectedNames = selectArtifactCandidateNames({
    summaries,
    query: input.query,
    semantic,
    cap: ARTIFACT_READ_CAP,
    semanticReserve: input.limit,
  });
  const loaded: ReadonlyArray<WikiStore.WikiArtifactRow> =
    selectedNames.length === 0
      ? []
      : yield* sql<WikiStore.WikiArtifactRow>`
          SELECT name, content, revision, updated_at AS "updatedAt",
                 updated_by_thread_id AS "updatedByThreadId"
          FROM suite_artifacts
          WHERE suite_id = ${input.suiteId}
            AND ${sql.in("name", selectedNames)}
          LIMIT ${ARTIFACT_READ_CAP}
        `.pipe(Effect.mapError(() => storeFailure("search artifacts")));
  const lexical = searchArtifacts(loaded, input.query);
  const lexicalByName = new Map(lexical.artifacts.map((hit) => [hit.name, hit]));
  const loadedByName = new Map(loaded.map((artifact) => [artifact.name, artifact]));
  const fused = fuseHits(
    lexical.artifacts.map((hit) => hit.name),
    semantic,
    input.limit,
  );
  const offsetByName = new Map(semantic.map((hit) => [hit.id, hit.offset]));
  const hits: Array<SuiteSearchHit> = [];
  for (const hit of fused) {
    const lexicalHit = lexicalByName.get(hit.id);
    if (lexicalHit !== undefined) {
      hits.push({
        id: hit.id,
        ref: lexicalHit.name,
        snippet: boundSnippet(
          lexicalHit.matches[0]?.excerpt ?? loadedByName.get(hit.id)?.content ?? "",
        ),
        score: hit.score,
      });
      continue;
    }
    const artifact = loadedByName.get(hit.id);
    if (artifact === undefined) continue;
    const offset = offsetByName.get(hit.id) ?? 0;
    hits.push({
      id: hit.id,
      ref: artifact.name,
      snippet: boundSnippet(
        offset > 0
          ? windowAround(artifact.content, offset)
          : artifact.content.slice(0, EXCERPT_CHARS),
      ),
      score: hit.score,
    });
  }
  return hits;
});

const toWikiCitation = (row: WikiStore.WikiClaimRow, marker: string): WikiCitation => ({
  marker,
  claimId: row.claimId,
  sourceKind: row.sourceKind as WikiCitation["sourceKind"],
  sourceRef: row.sourceRef,
  sourceVersion: row.sourceVersion,
  sourceOrigin: row.sourceOrigin as WikiCitation["sourceOrigin"],
  sourceAt: row.sourceAt,
  unit: row.unit,
  quote: row.quote,
  text: row.text,
  quoteState: row.quoteState as WikiCitation["quoteState"],
});

/** The wiki pages a home Suite search ranks: active compiled pages plus the generated standing page. */
const wikiPagesOfSuite = Effect.fn("SuiteSearch.wikiPages")(function* (suiteId: SuiteId) {
  const rows = yield* WikiStore.listActivePages(suiteWikiScope(suiteId));
  const applied = yield* WikiStore.listAppliedClaims(suiteWikiScope(suiteId));
  const claimsByPage = new Map<string, Array<WikiStore.WikiClaimRow>>();
  for (const claim of applied) {
    if (claim.pageId === null) continue;
    const group = claimsByPage.get(claim.pageId);
    if (group === undefined) claimsByPage.set(claim.pageId, [claim]);
    else group.push(claim);
  }
  const pages: Array<WikiPage> = rows.map((row) => {
    const claims = claimsByPage.get(row.pageId) ?? [];
    return {
      pageId: row.pageId,
      slug: row.slug,
      title: row.title,
      category: row.category,
      summary: row.summary,
      revision: row.revision,
      updatedAt: row.updatedAt,
      sourceCount: new Set(claims.map((claim) => claim.sourceRef)).size,
      generated: false,
      body: row.body,
      compiledThrough: row.compiledThrough,
      updatedBy: row.updatedBy,
      citations: claims
        .filter((claim) => claim.marker !== null)
        .map((claim) => toWikiCitation(claim, claim.marker!)),
      linksTo: [],
      linkedFrom: [],
    } satisfies WikiPage;
  });
  const memories = yield* SuiteWikiSources.listMemoryRows(suiteId);
  const ownerEntries = memories
    .filter((memory) => memory.origin === "owner")
    .map((memory) => ({ key: memory.key, text: memory.text, updatedAt: memory.updatedAt }));
  pages.push({
    pageId: STANDING_ORDERS_SLUG,
    slug: STANDING_ORDERS_SLUG,
    title: "Standing orders",
    category: "overview",
    summary: "Every owner decision, verbatim.",
    revision: 0,
    updatedAt: ownerEntries.reduce(
      (max, entry) => (entry.updatedAt > max ? entry.updatedAt : max),
      "",
    ),
    sourceCount: ownerEntries.length,
    generated: true,
    body: renderStandingOrders(ownerEntries),
    compiledThrough: "",
    updatedBy: "server",
    citations: [],
    linksTo: [],
    linkedFrom: [],
  } satisfies WikiPage);
  return pages;
});

const searchWikiDomain = Effect.fn("SuiteSearch.wiki")(function* (input: {
  readonly suiteId: string;
  readonly query: string;
  readonly limit: number;
}) {
  const suiteId = input.suiteId as SuiteId;
  const suite = yield* SuiteWikiSources.readSuiteRow(suiteId).pipe(
    Effect.mapError(() => storeFailure("search the wiki")),
  );
  if (suite === null) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "That Suite no longer exists.",
    });
  }
  if (suite.wikiEnabled !== 1) return [];
  const pages = yield* wikiPagesOfSuite(suiteId).pipe(
    Effect.mapError(() => storeFailure("search the wiki")),
  );
  const lexical = searchWikiPagesWithScores(pages, input.query, SEARCH_LIMIT_MAX);
  const lexicalBySlug = new Map(lexical.map((entry) => [entry.hit.slug, entry.hit]));
  const pageBySlug = new Map(pages.map((page) => [page.slug, page]));
  const semantic = yield* homeSemanticHits({
    query: input.query,
    domain: "wiki",
    suiteId: input.suiteId,
    limit: input.limit,
  });
  const fused = fuseHits(
    lexical.map((entry) => entry.hit.slug),
    semantic,
    input.limit,
  );
  const offsetBySlug = new Map(semantic.map((hit) => [hit.id, hit.offset]));
  const hits: Array<SuiteSearchHit> = [];
  for (const hit of fused) {
    const lexicalHit = lexicalBySlug.get(hit.id);
    if (lexicalHit !== undefined) {
      hits.push({
        id: hit.id,
        ref: lexicalHit.slug,
        snippet: boundSnippet(lexicalHit.excerpt),
        score: hit.score,
      });
      continue;
    }
    const page = pageBySlug.get(hit.id);
    if (page === undefined) continue;
    const offset = offsetBySlug.get(hit.id) ?? 0;
    hits.push({
      id: hit.id,
      ref: page.slug,
      snippet: boundSnippet(offset > 0 ? windowAround(page.body, offset) : page.summary),
      score: hit.score,
    });
  }
  return hits;
});

/**
 * Canonical lexical search of one home Suite domain, merged with semantic hits from the local
 * index. `suiteId` is the Suite's id. Lexical ranking always runs on the canonical rows, so an
 * unavailable semantic index changes nothing but the extra paraphrase hits.
 */
export const searchSuite = (input: {
  readonly suiteId: string;
  readonly domain: SuiteSearchDomain;
  readonly query: string;
  readonly limit: number;
}): Effect.Effect<ReadonlyArray<SuiteSearchHit>, OrchestratorMcpFailure, SqlClient.SqlClient> => {
  const limit = clampSearchLimit(input.limit);
  const bounded = { suiteId: input.suiteId, query: input.query, limit };
  switch (input.domain) {
    case "memory":
      return searchMemoryDomain(bounded);
    case "artifact":
      return searchArtifactDomain(bounded);
    case "wiki":
      return searchWikiDomain(bounded);
    case "kanban":
      return searchKanbanSuite(bounded);
  }
};
