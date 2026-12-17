/**
 * Project knowledge search over canonical project tables merged with the local semantic index.
 * Missing or corrupt semantic data yields lexical results without an error; store failures
 * surface as OrchestratorMcpFailure.
 */
import {
  ThreadId,
  type SuiteMemoryEntry,
  type WikiCitation,
  type WikiPage,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";
import { searchArtifacts, type ArtifactSearchHit } from "../suite/artifactSearch.ts";
import { rankMemoryEntries } from "../suite/memorySearch.ts";
import {
  recall,
  type RecallArtifact,
  type RecallMemory,
  type RecallWiki,
} from "../suite/recall.ts";
import { toMemoryKind, toMemoryOrigin } from "../suite/SuiteService.ts";
import type { AgentSearchHit } from "../wiki/agentView.ts";
import * as WikiStore from "../wiki/WikiStore.ts";
import { selectArtifactCandidateNames } from "./suiteArtifactSearch.ts";
import {
  clampSearchLimit,
  fuseHits,
  homeSemanticHits,
  storeFailure,
  windowAround,
} from "./suiteSearchShared.ts";
import { mergedWikiHits } from "./suiteWikiSearch.ts";

const DEFAULT_MEMORY_LIMIT = 20;
const DEFAULT_ARTIFACT_LIMIT = 10;
const DEFAULT_WIKI_LIMIT = 20;
const ARTIFACT_READ_CAP = 100;
const ARTIFACT_EXCERPT_BUDGET = 6_000;
const HEADING = /^\s*(?:#{1,6})\s+(.*?)\s*$/;

interface ProjectMemoryRow {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin: string;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
}

const listProjectMemories = Effect.fn("ProjectSearch.memories")(function* (projectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ProjectMemoryRow>`
    SELECT m.key, m.text, m.kind, m.origin, m.updated_at AS "updatedAt",
           m.updated_by_thread_id AS "updatedByThreadId"
    FROM project_memories AS m
    INNER JOIN projection_projects AS p ON p.project_id = m.project_id
    WHERE m.project_id = ${projectId} AND p.deleted_at IS NULL
    ORDER BY m.updated_at DESC, m.rowid DESC
  `.pipe(Effect.mapError(() => storeFailure("search memory", "project")));
  return rows.map((row): SuiteMemoryEntry => ({
    key: row.key,
    text: row.text,
    kind: toMemoryKind(row.kind),
    origin: toMemoryOrigin(row.origin),
    updatedAt: row.updatedAt,
    updatedByThreadId: row.updatedByThreadId === null ? null : ThreadId.make(row.updatedByThreadId),
  }));
});

export const searchProjectMemory = Effect.fn("ProjectSearch.searchMemory")(function* (input: {
  readonly projectId: string;
  readonly query: string;
  readonly limit?: number | undefined;
}) {
  const limit = clampSearchLimit(input.limit ?? DEFAULT_MEMORY_LIMIT);
  const entries = yield* listProjectMemories(input.projectId);
  const ranked = rankMemoryEntries(entries, input.query);
  const semantic = yield* homeSemanticHits({
    query: input.query,
    domain: "project_memory",
    suiteId: input.projectId,
    limit,
  });
  const fused = fuseHits(
    ranked.entries.map((entry) => entry.key),
    semantic,
    ranked.entries.length + semantic.length,
  );
  const byKey = new Map(entries.map((entry) => [entry.key, entry]));
  const ordered = fused.flatMap((hit) => {
    const entry = byKey.get(hit.id);
    return entry === undefined ? [] : [entry];
  });
  const shown = [
    ...ordered.filter((entry) => isOwnerEntry(entry)),
    ...ordered.filter((entry) => !isOwnerEntry(entry)),
  ].slice(0, limit);
  const omitted = Math.max(0, fused.length - shown.length) + ranked.omitted;
  const note =
    omitted === 0
      ? undefined
      : `${omitted} more ${omitted === 1 ? "match is" : "matches are"} left out; search with narrower words.`;
  return { entries: shown, ...(note === undefined ? {} : { note }) };
});

const headingAt = (content: string, offset: number): string | null => {
  let heading: string | null = null;
  for (const line of content.slice(0, Math.max(0, offset)).split("\n")) {
    const matched = HEADING.exec(line);
    if (matched !== null) {
      const text = matched[1]!.replace(/\s+#+\s*$/, "").trim();
      heading = text.length === 0 ? null : text;
    }
  }
  return heading;
};

const lineOf = (content: string, offset: number): number =>
  content.slice(0, Math.min(Math.max(0, offset), content.length)).split("\n").length;

const semanticHitOf = (
  artifact: {
    readonly name: string;
    readonly content: string;
    readonly revision: number;
    readonly updatedAt: string;
  },
  offset: number,
): ArtifactSearchHit => ({
  name: artifact.name,
  revision: artifact.revision,
  updatedAt: artifact.updatedAt,
  matches: [
    {
      line: lineOf(artifact.content, offset),
      heading: headingAt(artifact.content, offset),
      excerpt: windowAround(artifact.content, offset),
    },
  ],
});

export const searchProjectArtifacts = Effect.fn("ProjectSearch.searchArtifacts")(function* (input: {
  readonly projectId: string;
  readonly query: string;
  readonly limit?: number | undefined;
}) {
  const limit = clampSearchLimit(input.limit ?? DEFAULT_ARTIFACT_LIMIT);
  const sql = yield* SqlClient.SqlClient;
  const summaries = yield* sql<{ readonly name: string; readonly updatedAt: string }>`
    SELECT a.name, a.updated_at AS "updatedAt"
    FROM project_artifacts AS a
    INNER JOIN projection_projects AS p ON p.project_id = a.project_id
    WHERE a.project_id = ${input.projectId} AND p.deleted_at IS NULL
    ORDER BY a.name
  `.pipe(Effect.mapError(() => storeFailure("search artifacts", "project")));
  const semantic = yield* homeSemanticHits({
    query: input.query,
    domain: "project_artifact",
    suiteId: input.projectId,
    limit,
  });
  const selectedNames = selectArtifactCandidateNames({
    summaries,
    query: input.query,
    semantic,
    cap: ARTIFACT_READ_CAP,
    semanticReserve: limit,
  });
  const loaded: ReadonlyArray<WikiStore.WikiArtifactRow> =
    selectedNames.length === 0
      ? []
      : yield* sql<WikiStore.WikiArtifactRow>`
          SELECT a.name, a.content, a.revision, a.updated_at AS "updatedAt",
                 a.updated_by_thread_id AS "updatedByThreadId"
          FROM project_artifacts AS a
          INNER JOIN projection_projects AS p ON p.project_id = a.project_id
          WHERE a.project_id = ${input.projectId} AND p.deleted_at IS NULL
            AND ${sql.in("name", selectedNames)}
          LIMIT ${ARTIFACT_READ_CAP}
        `.pipe(Effect.mapError(() => storeFailure("search artifacts", "project")));
  const searched = searchArtifacts(loaded, input.query);
  const handled: Array<ArtifactSearchHit> = [];
  let note: string | undefined;
  if (semantic.length === 0) {
    handled.push(...searched.artifacts.slice(0, limit));
    note = searched.note;
  } else {
    const lexicalByName = new Map(searched.artifacts.map((hit) => [hit.name, hit]));
    const artifactByName = new Map(loaded.map((artifact) => [artifact.name, artifact]));
    const offsetByName = new Map(semantic.map((hit) => [hit.id, hit.offset]));
    const fused = fuseHits(
      searched.artifacts.map((hit) => hit.name),
      semantic,
      searched.artifacts.length + semantic.length,
    );
    const merged: Array<ArtifactSearchHit> = [];
    for (const hit of fused) {
      const lexicalHit = lexicalByName.get(hit.id);
      if (lexicalHit !== undefined) {
        merged.push(lexicalHit);
        continue;
      }
      const artifact = artifactByName.get(hit.id);
      if (artifact === undefined) continue;
      merged.push(semanticHitOf(artifact, offsetByName.get(hit.id) ?? 0));
    }
    let used = 0;
    let omittedArtifacts = 0;
    let droppedMatches = 0;
    for (const hit of merged) {
      if (handled.length >= limit) {
        omittedArtifacts += 1;
        continue;
      }
      const fits: Array<ArtifactSearchHit["matches"][number]> = [];
      for (const match of hit.matches) {
        if (used + match.excerpt.length <= ARTIFACT_EXCERPT_BUDGET) {
          fits.push(match);
          used += match.excerpt.length;
        } else {
          droppedMatches += 1;
        }
      }
      if (hit.matches.length > 0 && fits.length === 0) {
        omittedArtifacts += 1;
        continue;
      }
      handled.push({ ...hit, matches: fits });
    }
    const notes: Array<string> = [];
    if (omittedArtifacts > 0) {
      notes.push(
        `${omittedArtifacts} more ${omittedArtifacts === 1 ? "artifact is" : "artifacts are"} left out to stay within the search limits; search with narrower words.`,
      );
    }
    if (droppedMatches > 0) {
      notes.push(
        `${droppedMatches} more ${droppedMatches === 1 ? "match is" : "matches are"} left out to stay within about ${ARTIFACT_EXCERPT_BUDGET} characters of excerpts.`,
      );
    }
    note = notes.length === 0 ? undefined : notes.join(" ");
  }
  const omitted = Math.max(0, summaries.length - selectedNames.length);
  const notes = [
    omitted === 0
      ? undefined
      : `${omitted} artifacts were left out unread; one search reads at most ${ARTIFACT_READ_CAP}.`,
    note,
  ].filter((entry): entry is string => entry !== undefined);
  return {
    artifacts: handled,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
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

interface ProjectWikiRow {
  readonly pageId: string;
  readonly slug: string;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly body: string;
  readonly revision: number;
  readonly compiledThrough: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
}

const readProjectWiki = Effect.fn("ProjectSearch.wikiPages")(function* (projectId: string) {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* sql<{ readonly wikiEnabled: number }>`
    SELECT k.wiki_enabled AS "wikiEnabled"
    FROM project_knowledge AS k
    INNER JOIN projection_projects AS p ON p.project_id = k.project_id
    WHERE k.project_id = ${projectId} AND p.deleted_at IS NULL
    LIMIT 1
  `.pipe(Effect.mapError(() => storeFailure("search the wiki", "project")));
  if (settings[0]?.wikiEnabled !== 1)
    return { enabled: false as const, pages: [] as Array<WikiPage> };
  const rows = yield* sql<ProjectWikiRow>`
    SELECT COALESCE(page_id, '') AS "pageId", slug, title, category, summary, body, revision,
           compiled_through AS "compiledThrough", updated_at AS "updatedAt",
           updated_by AS "updatedBy"
    FROM project_wiki_pages
    WHERE project_id = ${projectId} AND state = 'active'
    ORDER BY slug
  `.pipe(Effect.mapError(() => storeFailure("search the wiki", "project")));
  const claims = yield* sql<WikiStore.WikiClaimRow>`
    SELECT claim_id AS "claimId", project_id AS "scopeId", run_id AS "runId",
           source_kind AS "sourceKind", source_ref AS "sourceRef",
           source_version AS "sourceVersion", source_origin AS "sourceOrigin",
           source_at AS "sourceAt", unit, unit_hash AS "unitHash", quote, text,
           target_slug AS "targetSlug", target_title AS "targetTitle",
           target_category AS "targetCategory", state, page_id AS "pageId", marker,
           drop_reason AS "dropReason", quote_state AS "quoteState", created_at AS "createdAt"
    FROM project_wiki_claims
    WHERE project_id = ${projectId} AND state = 'applied'
    ORDER BY page_id, marker, claim_id
  `.pipe(Effect.mapError(() => storeFailure("search the wiki", "project")));
  const claimsByPage = new Map<string, Array<WikiStore.WikiClaimRow>>();
  for (const claim of claims) {
    if (claim.pageId === null) continue;
    const group = claimsByPage.get(claim.pageId);
    if (group === undefined) claimsByPage.set(claim.pageId, [claim]);
    else group.push(claim);
  }
  const pages: Array<WikiPage> = rows.map((row) => {
    const pageClaims = claimsByPage.get(row.pageId) ?? [];
    return {
      pageId: row.pageId,
      slug: row.slug,
      title: row.title,
      category: row.category,
      summary: row.summary,
      revision: row.revision,
      updatedAt: row.updatedAt,
      sourceCount: new Set(pageClaims.map((claim) => claim.sourceRef)).size,
      generated: false,
      body: row.body,
      compiledThrough: row.compiledThrough,
      updatedBy: row.updatedBy,
      citations: pageClaims
        .filter((claim) => claim.marker !== null)
        .map((claim) => toWikiCitation(claim, claim.marker!)),
      linksTo: [],
      linkedFrom: [],
    } satisfies WikiPage;
  });
  return { enabled: true as const, pages };
});

export const searchProjectWikiScored = Effect.fn("ProjectSearch.searchWikiScored")(
  function* (input: {
    readonly projectId: string;
    readonly query: string;
    readonly limit?: number | undefined;
  }) {
    const limit = clampSearchLimit(input.limit ?? DEFAULT_WIKI_LIMIT);
    const wiki = yield* readProjectWiki(input.projectId);
    if (!wiki.enabled) {
      return {
        enabled: false as const,
        results: [] as Array<{ readonly hit: AgentSearchHit; readonly score: number }>,
        note: "The wiki is off for this project.",
      };
    }
    const semantic = yield* homeSemanticHits({
      query: input.query,
      domain: "project_wiki",
      suiteId: input.projectId,
      limit,
    });
    const results = mergedWikiHits(wiki.pages, input.query, semantic, limit);
    return {
      enabled: true as const,
      results:
        semantic.length === 0
          ? results.map((entry, rank) => ({ ...entry, score: 61 / (60 + rank + 1) }))
          : results,
    };
  },
);

export const searchProjectWiki = Effect.fn("ProjectSearch.searchWiki")(function* (input: {
  readonly projectId: string;
  readonly query: string;
  readonly limit?: number | undefined;
}) {
  const scored = yield* searchProjectWikiScored(input);
  return scored.enabled
    ? { enabled: true, results: scored.results.map((entry) => entry.hit) }
    : {
        enabled: false,
        results: [] as Array<AgentSearchHit>,
        note: scored.note,
      };
});

export const projectRecall = Effect.fn("ProjectSearch.recall")(function* (input: {
  readonly projectId: string;
  readonly query: string;
  readonly limit?: number | undefined;
}) {
  const sql = yield* SqlClient.SqlClient;
  const entries = yield* listProjectMemories(input.projectId);
  const memories: ReadonlyArray<RecallMemory> = entries;
  const artifacts = yield* sql<RecallArtifact>`
    SELECT a.name, a.content, a.updated_at AS "updatedAt"
    FROM project_artifacts AS a
    INNER JOIN projection_projects AS p ON p.project_id = a.project_id
    WHERE a.project_id = ${input.projectId} AND p.deleted_at IS NULL
    ORDER BY a.name
    LIMIT ${ARTIFACT_READ_CAP}
  `.pipe(Effect.mapError(() => storeFailure("search artifacts", "project")));
  const wiki = yield* searchProjectWiki({ projectId: input.projectId, query: input.query });
  const wikiHits: ReadonlyArray<RecallWiki> = wiki.enabled
    ? wiki.results.map((hit) => ({
        slug: hit.slug,
        title: hit.title,
        excerpt: hit.excerpt,
        updatedAt: hit.updatedAt,
        generated: hit.generated,
      }))
    : [];
  const recalled = recall({
    query: input.query,
    memories,
    commitments: [],
    artifacts,
    wiki: wikiHits,
    archived: [],
    checkpoints: [],
  });
  const limit = input.limit === undefined ? undefined : clampSearchLimit(input.limit);
  const results = limit === undefined ? [...recalled.results] : recalled.results.slice(0, limit);
  const omitted = recalled.results.length - results.length;
  const notes = [
    recalled.note?.replace(
      "this Suite's memory, wiki, commitments, artifacts or journal",
      "this project's memory, wiki or artifacts",
    ),
    omitted === 0
      ? undefined
      : `${omitted} more ${omitted === 1 ? "match is" : "matches are"} left out; pass a larger limit.`,
  ].filter((note): note is string => note !== undefined);
  return {
    results,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
});
