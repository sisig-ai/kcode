/**
 * Kanban card search over canonical rows: one SQL-backed lexical retrieval shared by the
 * dedicated Suite tool and Maestro's combined search, merged with local semantic hits.
 * Candidates are qualified and ranked in SQL before any bound is applied, so a match past
 * the first cards or comments still surfaces. Archived cards never surface.
 */
import { type SuiteId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { SuiteKanbanSearchHit } from "../mcp/toolkits/suiteKanban/tools.ts";
import { wordsOf } from "../suite/recall.ts";
import {
  boundSnippet,
  EXCERPT_CHARS,
  fuseHits,
  homeSemanticHits,
  storeFailure,
  windowAround,
  type SemanticHit,
  type SuiteSearchHit,
} from "./suiteSearchShared.ts";

/** Bounded number of ranked lexical candidates materialized after SQL matching. */
export const KANBAN_SEARCH_READ_CAP = 200;
/** Page size for comments in the authorized-mirror fallback scan. */
export const KANBAN_SEARCH_COMMENT_CAP = 200;

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

export interface KanbanSearchDoc {
  readonly id: string;
  readonly cardKey: string | null;
  readonly title: string;
  readonly status: string;
  readonly description: string;
  readonly updatedAt: string;
  readonly comments: ReadonlyArray<{ readonly id?: string; readonly body: string }>;
}

const kanbanDocText = (doc: KanbanSearchDoc): string =>
  [doc.cardKey ?? "", doc.title, doc.description, ...doc.comments.map((comment) => comment.body)]
    .filter((part) => part !== "")
    .join("\n");

const kanbanWordScore = (doc: KanbanSearchDoc, words: ReadonlyArray<string>): number => {
  const key = (doc.cardKey ?? "").toLowerCase();
  const title = doc.title.toLowerCase();
  const description = doc.description.toLowerCase();
  const comments = doc.comments.map((comment) => comment.body.toLowerCase());
  let score = 0;
  for (const word of words) {
    if (key.includes(word)) score += 10;
    if (title.includes(word)) score += 5;
    if (description.includes(word)) score += 2;
    if (comments.some((body) => body.includes(word))) score += 3;
  }
  return score;
};

/** Lexical ranking for Kanban cards: key and title words weigh most, then comments, then the description. */
export const rankKanbanCards = (
  docs: ReadonlyArray<KanbanSearchDoc>,
  query: string,
): Array<{ readonly doc: KanbanSearchDoc; readonly score: number }> => {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  return docs
    .map((doc) => ({ doc, score: kanbanWordScore(doc, words) }))
    .filter((entry) => entry.score > 0)
    .sort(
      (left, right) =>
        right.score - left.score ||
        right.doc.updatedAt.localeCompare(left.doc.updatedAt) ||
        (left.doc.cardKey ?? left.doc.id).localeCompare(right.doc.cardKey ?? right.doc.id),
    );
};

/** The text shown for a card hit: around the semantic offset when given, else the first query word. */
const kanbanSnippet = (doc: KanbanSearchDoc, query: string, offset?: number): string => {
  const text = kanbanDocText(doc);
  if (offset !== undefined && offset > 0 && offset < text.length) return windowAround(text, offset);
  const lower = text.toLowerCase();
  let at = -1;
  for (const word of wordsOf(query)) {
    const found = lower.indexOf(word);
    if (found >= 0 && (at < 0 || found < at)) at = found;
  }
  if (at >= 0) return windowAround(text, at);
  return boundSnippet(doc.description !== "" ? doc.description : doc.title, EXCERPT_CHARS);
};

/** Title and description as indexed: description chunk offsets count the title plus its newline. */
const headTextOf = (doc: KanbanSearchDoc): string =>
  doc.title === "" ? doc.description : `${doc.title}\n${doc.description}`;

const isHeadOrChunkPassageKey = (passageKey: string | undefined): boolean =>
  passageKey === "head" ||
  (passageKey?.startsWith("head:") ?? false) ||
  (passageKey?.startsWith("chunk:") ?? false);

const commentIdOfPassageKey = (passageKey: string | undefined): string | null => {
  if (passageKey === undefined) return null;
  const match = /^comment:([^:]+)(?::\d+)?$/.exec(passageKey);
  return match?.[1] ?? null;
};

export interface KanbanSearchRow {
  readonly hit: SuiteKanbanSearchHit;
  readonly updatedAt: string;
}

const searchHitOf = (
  doc: KanbanSearchDoc,
  score: number,
  snippet: string,
  pending?: boolean,
): SuiteKanbanSearchHit => ({
  id: doc.id,
  cardKey: doc.cardKey,
  title: doc.title,
  status: doc.status as SuiteKanbanSearchHit["status"],
  snippet,
  score,
  ...(pending === true ? { pending: true } : {}),
});

export const rowsOf = (
  docs: ReadonlyArray<KanbanSearchDoc>,
  fused: ReadonlyArray<{ readonly id: string; readonly score: number }>,
  query: string,
  semantic: ReadonlyArray<{
    readonly id: string;
    readonly offset: number;
    readonly passageKey?: string;
  }>,
  pendingById?: ReadonlyMap<string, boolean>,
): Array<KanbanSearchRow> => {
  const docById = new Map(docs.map((doc) => [doc.id, doc]));
  const semanticById = new Map<string, { readonly offset: number; readonly passageKey?: string }>();
  for (const hit of semantic) semanticById.set(hit.id, hit);
  const words = wordsOf(query);
  const snippetOf = (
    doc: KanbanSearchDoc,
    hit: { readonly offset: number; readonly passageKey?: string } | undefined,
  ): string => {
    const commentId = commentIdOfPassageKey(hit?.passageKey);
    if (commentId !== null && hit !== undefined) {
      const comment = doc.comments.find((entry) => entry.id === commentId);
      if (comment !== undefined) return boundSnippet(windowAround(comment.body, hit.offset));
    }
    if (isHeadOrChunkPassageKey(hit?.passageKey) && hit !== undefined) {
      if (kanbanWordScore(doc, words) > 0) return boundSnippet(kanbanSnippet(doc, query));
      return boundSnippet(windowAround(headTextOf(doc), hit.offset));
    }
    if (hit?.passageKey === undefined) return boundSnippet(kanbanSnippet(doc, query, hit?.offset));
    if (kanbanWordScore(doc, words) > 0) return boundSnippet(kanbanSnippet(doc, query));
    return boundSnippet(doc.description !== "" ? doc.description : doc.title, EXCERPT_CHARS);
  };
  const rows: Array<KanbanSearchRow> = [];
  for (const hit of fused) {
    const doc = docById.get(hit.id);
    if (doc === undefined) continue;
    rows.push({
      hit: searchHitOf(
        doc,
        hit.score,
        snippetOf(doc, semanticById.get(hit.id)),
        pendingById?.get(doc.id),
      ),
      updatedAt: doc.updatedAt,
    });
  }
  return rows;
};

type KanbanSemanticHit = SemanticHit;

interface CandidateRow {
  readonly id: string;
  readonly cardKey: string | null;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly updatedAt: string;
  readonly matchedCommentId: string | null;
  readonly matchedCommentBody: string | null;
}

interface CanonicalDoc extends KanbanSearchDoc {
  readonly matchedCommentId: string | null;
}

const docOfRow = (row: CandidateRow): CanonicalDoc => ({
  id: row.id,
  cardKey: row.cardKey,
  title: row.title,
  status: row.status,
  description: row.description,
  updatedAt: row.updatedAt,
  comments: row.matchedCommentBody === null ? [] : [{ body: row.matchedCommentBody }],
  matchedCommentId: row.matchedCommentId,
});

/**
 * Semantic candidates for one Suite via the shared home search, whose hits carry an
 * optional `passageKey` (`head`/`chunk:<n>` on title+description, `comment:<id>:<n>` on
 * a comment-chunk win).
 */
const kanbanSemanticHits = (input: {
  readonly query: string;
  readonly suiteId: string;
  readonly limit: number;
}): Effect.Effect<ReadonlyArray<KanbanSemanticHit>, never, SqlClient.SqlClient> =>
  homeSemanticHits({
    query: input.query,
    domain: "kanban",
    suiteId: input.suiteId,
    limit: input.limit,
  });

/**
 * The one canonical Kanban retrieval, shared by both home paths. SQL qualifies, matches
 * and ranks before the bounded materialization, so late cards and comments still match.
 * Authorization stays with the caller, before this runs.
 */
const canonicalKanbanSearch = Effect.fn("SuiteSearch.kanbanCanonical")(function* (input: {
  readonly suiteId: string;
  readonly query: string;
  readonly limit: number;
}) {
  const limit = Number.isFinite(input.limit) ? Math.max(0, Math.floor(input.limit)) : 0;
  const words = wordsOf(input.query);
  const semantic = yield* kanbanSemanticHits({
    query: input.query,
    suiteId: input.suiteId,
    limit,
  });
  const sql = yield* SqlClient.SqlClient;

  let scoreExpr = sql`0`;
  let matchExpr = sql`0`;
  let commentMatchExpr = sql`0`;
  for (const word of words) {
    scoreExpr = sql`${scoreExpr}
      + (CASE WHEN instr(lower(c.card_key), ${word}) > 0 THEN 10 ELSE 0 END)
      + (CASE WHEN instr(lower(c.title), ${word}) > 0 THEN 5 ELSE 0 END)
      + (CASE WHEN instr(lower(c.description), ${word}) > 0 THEN 2 ELSE 0 END)
      + (CASE WHEN EXISTS (
          SELECT 1 FROM suite_kanban_comments AS cm
          WHERE cm.suite_id = c.suite_id AND cm.card_id = c.id
            AND instr(lower(cm.body), ${word}) > 0
        ) THEN 3 ELSE 0 END)`;
    matchExpr = sql`${matchExpr}
      OR instr(lower(c.card_key), ${word}) > 0
      OR instr(lower(c.title), ${word}) > 0
      OR instr(lower(c.description), ${word}) > 0
      OR EXISTS (
        SELECT 1 FROM suite_kanban_comments AS cm
        WHERE cm.suite_id = c.suite_id AND cm.card_id = c.id
          AND instr(lower(cm.body), ${word}) > 0
      )`;
    commentMatchExpr = sql`${commentMatchExpr} OR instr(lower(cm.body), ${word}) > 0`;
  }

  const cardColumns = sql`
    c.id, c.card_key AS "cardKey", c.title, c.description, c.status,
    c.updated_at AS "updatedAt"`;
  const matchedCommentId = sql`
    (SELECT cm.id FROM suite_kanban_comments AS cm
     WHERE cm.suite_id = c.suite_id AND cm.card_id = c.id AND (${commentMatchExpr})
     ORDER BY cm.created_at ASC, cm.id ASC LIMIT 1) AS "matchedCommentId"`;
  const matchedCommentBody = sql`
    (SELECT cm.body FROM suite_kanban_comments AS cm
     WHERE cm.suite_id = c.suite_id AND cm.card_id = c.id AND (${commentMatchExpr})
     ORDER BY cm.created_at ASC, cm.id ASC LIMIT 1) AS "matchedCommentBody"`;
  const qualified = sql`
    FROM suite_kanban_cards AS c
    INNER JOIN suites AS s ON s.suite_id = c.suite_id
    WHERE c.suite_id = ${input.suiteId} AND c.archived_at IS NULL AND s.archived_at IS NULL`;

  const docsById = new Map<string, CanonicalDoc>();
  const lexicalIds: Array<string> = [];
  if (words.length > 0) {
    const rows = yield* sql<CandidateRow>`
      SELECT ${cardColumns}, ${matchedCommentId}, ${matchedCommentBody}
      ${qualified} AND (${matchExpr})
      ORDER BY ${scoreExpr} DESC, c.updated_at DESC, c.card_key ASC, c.id ASC
      LIMIT ${KANBAN_SEARCH_READ_CAP}
    `.pipe(Effect.mapError(() => storeFailure("search Kanban cards")));
    for (const row of rows) {
      lexicalIds.push(row.id);
      docsById.set(row.id, docOfRow(row));
    }
  }

  const semanticOnlyIds = [
    ...new Set(semantic.map((hit) => hit.id).filter((id) => !docsById.has(id))),
  ];
  if (semanticOnlyIds.length > 0) {
    const idList = encodeIds(semanticOnlyIds);
    const rows = yield* sql<CandidateRow>`
      SELECT ${cardColumns},
        ${words.length > 0 ? matchedCommentId : sql`NULL AS "matchedCommentId"`},
        ${words.length > 0 ? matchedCommentBody : sql`NULL AS "matchedCommentBody"`}
      ${qualified} AND c.id IN (SELECT value FROM json_each(${idList}))
    `.pipe(Effect.mapError(() => storeFailure("search Kanban cards")));
    for (const row of rows) {
      if (!docsById.has(row.id)) docsById.set(row.id, docOfRow(row));
    }
  }

  const fused = fuseHits(lexicalIds, semantic, lexicalIds.length + semantic.length).slice(0, limit);
  const lexicalIdSet = new Set(lexicalIds);
  const semanticById = new Map<string, KanbanSemanticHit>();
  for (const hit of semantic) {
    if (!semanticById.has(hit.id)) semanticById.set(hit.id, hit);
  }

  // A semantic comment passage names its comment; fetch exactly those comments, in one
  // query, so a snippet never carries another comment's text.
  const specificByCommentId = new Map<string, { readonly cardId: string; readonly body: string }>();
  const wantedCommentIds = [
    ...new Set(
      fused.flatMap((hit) => {
        const commentId = commentIdOfPassageKey(semanticById.get(hit.id)?.passageKey);
        const doc = docsById.get(hit.id);
        return commentId !== null && doc?.matchedCommentId !== commentId ? [commentId] : [];
      }),
    ),
  ];
  if (wantedCommentIds.length > 0) {
    const idList = encodeIds(wantedCommentIds);
    const rows = yield* sql<{
      readonly id: string;
      readonly cardId: string;
      readonly body: string;
    }>`
      SELECT id, card_id AS "cardId", body FROM suite_kanban_comments
      WHERE suite_id = ${input.suiteId}
        AND id IN (SELECT value FROM json_each(${idList}))
    `.pipe(Effect.mapError(() => storeFailure("search Kanban cards")));
    for (const row of rows) {
      specificByCommentId.set(row.id, { cardId: row.cardId, body: row.body });
    }
  }

  const snippetOf = (doc: CanonicalDoc, semanticHit: KanbanSemanticHit | undefined): string => {
    const commentId = commentIdOfPassageKey(semanticHit?.passageKey);
    if (commentId !== null && semanticHit !== undefined) {
      const specific =
        doc.matchedCommentId === commentId && doc.comments[0] !== undefined
          ? doc.comments[0].body
          : specificByCommentId.get(commentId)?.cardId === doc.id
            ? specificByCommentId.get(commentId)?.body
            : undefined;
      if (specific !== undefined) return boundSnippet(windowAround(specific, semanticHit.offset));
    }
    if (lexicalIdSet.has(doc.id)) return boundSnippet(kanbanSnippet(doc, input.query));
    if (semanticHit !== undefined && isHeadOrChunkPassageKey(semanticHit.passageKey)) {
      return boundSnippet(windowAround(headTextOf(doc), semanticHit.offset));
    }
    return boundSnippet(doc.description !== "" ? doc.description : doc.title, EXCERPT_CHARS);
  };

  const rows: Array<KanbanSearchRow> = [];
  for (const hit of fused) {
    const doc = docsById.get(hit.id);
    if (doc === undefined) continue;
    rows.push({
      hit: searchHitOf(doc, hit.score, snippetOf(doc, semanticById.get(hit.id))),
      updatedAt: doc.updatedAt,
    });
  }
  return rows;
});

/** Maestro's combined-search Kanban domain: the canonical retrieval, in the shared hit shape. */
export const searchKanbanSuite = Effect.fn("SuiteSearch.kanban")(function* (input: {
  readonly suiteId: string;
  readonly query: string;
  readonly limit: number;
}) {
  const rows = yield* canonicalKanbanSearch(input);
  const hits: Array<SuiteSearchHit> = rows.map((row) => ({
    id: row.hit.id,
    ref: row.hit.cardKey ?? row.hit.id,
    snippet: row.hit.snippet,
    score: row.hit.score,
  }));
  return hits;
});

/** Home Kanban search for one Suite: the canonical retrieval, in the dedicated tool's row shape. */
export const homeKanbanSearch = Effect.fn("suiteKanban.homeSearch")(function* (input: {
  readonly suiteId: SuiteId;
  readonly query: string;
  readonly limit: number;
}) {
  return yield* canonicalKanbanSearch({
    suiteId: input.suiteId,
    query: input.query,
    limit: input.limit,
  });
});
