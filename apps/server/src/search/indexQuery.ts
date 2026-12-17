import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  indexedMessageCondition,
  searchableThreadCondition,
} from "../orchestration-v2/messageSearchIndex.ts";
import { cosine, MODEL_ID } from "./encoder.ts";
import type { SemanticHit, SemanticHitsInput } from "./index.ts";
import { notCoordinatorProject, shownMessageCondition } from "./indexSources.ts";

const DIMS = 256;
const PAGE_SIZE = 256;
const ITEM_PASSAGE_KEEP = 8;

const encodeIds = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));

interface PassageRow {
  readonly suiteId: string;
  readonly id: string;
  readonly passageKey: string;
  readonly messageId: string | null;
  readonly offset: number;
  readonly vector: Uint8Array | ArrayBuffer | null;
}

interface Candidate {
  readonly id: string;
  readonly suiteId: string;
  readonly score: number;
  readonly offset: number;
  readonly passageKey: string;
  readonly messageId?: string;
}

/**
 * A ranked hit. `passageKey` is set for Kanban hits, so callers can tell a comment chunk
 * (`comment:<id>:<n>`) from the `head` title passage and description chunks (`chunk:<n>`).
 */
export type RankedPassageHit = SemanticHit & { readonly passageKey?: string };

const passageColumns = (sql: SqlClient.SqlClient) =>
  sql.literal(
    `p.suite_id AS "suiteId", p.item_id AS "id", p.passage_key AS "passageKey",
     p.message_id AS "messageId", p.body_offset AS "offset", p.vector AS "vector"`,
  );

// Pending items are dirty: their stored passages may be stale, so ranking skips them outright.
const notPending = (sql: SqlClient.SqlClient) =>
  sql.literal(
    `NOT EXISTS (SELECT 1 FROM semantic_pending AS pend
     WHERE pend.domain = p.domain AND pend.suite_id = p.suite_id AND pend.item_id = p.item_id)`,
  );

// A row-value comparison seeks the passages primary key directly; an OR ladder rescans prior pages.
const afterCursor = (sql: SqlClient.SqlClient, cursor: PassageRow) => sql`
  (p.suite_id, p.item_id, p.passage_key) > (${cursor.suiteId}, ${cursor.id}, ${cursor.passageKey})
`;

const pageOrder = (sql: SqlClient.SqlClient) =>
  sql.literal(`ORDER BY p.suite_id ASC, p.item_id ASC, p.passage_key ASC LIMIT ${PAGE_SIZE}`);

const fetchPassagePage = Effect.fn("SemanticIndex.fetchPassagePage")(function* (
  sql: SqlClient.SqlClient,
  input: SemanticHitsInput,
  cursor: PassageRow,
) {
  const suiteId = input.suiteId ?? "";
  if (input.domain === "memory") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN suite_memories AS m ON m.suite_id = p.suite_id AND m.key = p.item_id
      INNER JOIN suites AS s ON s.suite_id = p.suite_id
      WHERE p.domain = 'memory' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND s.archived_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  if (input.domain === "artifact") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN suite_artifacts AS a ON a.suite_id = p.suite_id AND a.name = p.item_id
      INNER JOIN suites AS s ON s.suite_id = p.suite_id
      WHERE p.domain = 'artifact' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND s.archived_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  if (input.domain === "wiki") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN wiki_pages AS w ON w.suite_id = p.suite_id AND w.slug = p.item_id
      INNER JOIN suites AS s ON s.suite_id = p.suite_id
      WHERE p.domain = 'wiki' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND w.state = 'active' AND s.wiki_enabled = 1 AND s.archived_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  if (input.domain === "kanban") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN suite_kanban_cards AS c ON c.suite_id = p.suite_id AND c.id = p.item_id
      INNER JOIN suites AS s ON s.suite_id = p.suite_id
      WHERE p.domain = 'kanban' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND c.archived_at IS NULL AND s.archived_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  if (input.domain === "project_memory") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN project_memories AS m ON m.project_id = p.suite_id AND m.key = p.item_id
      INNER JOIN projection_projects AS projects ON projects.project_id = p.suite_id
      WHERE p.domain = 'project_memory' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND projects.deleted_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  if (input.domain === "project_artifact") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN project_artifacts AS a ON a.project_id = p.suite_id AND a.name = p.item_id
      INNER JOIN projection_projects AS projects ON projects.project_id = p.suite_id
      WHERE p.domain = 'project_artifact' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND projects.deleted_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  if (input.domain === "project_wiki") {
    return yield* sql<PassageRow>`
      SELECT ${passageColumns(sql)}
      FROM semantic_passages AS p
      INNER JOIN project_wiki_pages AS w ON w.project_id = p.suite_id AND w.slug = p.item_id
      INNER JOIN projection_projects AS projects ON projects.project_id = p.suite_id
      INNER JOIN project_knowledge AS k ON k.project_id = p.suite_id
      WHERE p.domain = 'project_wiki' AND p.suite_id = ${suiteId}
        AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
        AND w.state = 'active' AND k.wiki_enabled = 1 AND projects.deleted_at IS NULL
        AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
      ${pageOrder(sql)}
    `;
  }
  const projectId = input.projectId ?? null;
  const allowedJson =
    input.allowedThreadIds === undefined ? null : encodeIds([...input.allowedThreadIds]);
  const threadSuiteId = input.suiteId ?? null;
  // Cheap column filters only here; the JSON-carrying thread and message checks run on
  // winning candidates in threadPassageValid, not on every passage of every query.
  return yield* sql<PassageRow>`
    SELECT ${passageColumns(sql)}
    FROM semantic_passages AS p
    INNER JOIN orchestration_v2_projection_threads AS threads ON threads.thread_id = p.item_id
    INNER JOIN projection_projects AS projects ON projects.project_id = threads.project_id
    LEFT JOIN orchestration_v2_projection_messages AS messages
      ON messages.message_id = p.message_id AND messages.thread_id = p.item_id
    WHERE p.domain = 'thread' AND p.suite_id = ''
      AND p.model_id = ${MODEL_ID} AND p.vector IS NOT NULL AND length(p.vector) = ${DIMS}
      AND projects.deleted_at IS NULL
      AND (${projectId} IS NULL OR p.project_id = ${projectId})
      AND (${allowedJson} IS NULL OR p.item_id IN (SELECT value FROM json_each(${allowedJson})))
      AND (${threadSuiteId} IS NULL OR EXISTS (
        SELECT 1 FROM suite_threads AS st WHERE st.thread_id = p.item_id AND st.suite_id = ${threadSuiteId}
      ) OR EXISTS (
        SELECT 1 FROM suite_mirror_threads AS mt
        WHERE mt.thread_id = p.item_id AND mt.suite_id = ${threadSuiteId}
      ))
      AND (p.message_id IS NULL OR (
        messages.message_id IS NOT NULL
        AND p.message_id NOT LIKE 'async-answer:%'
      ))
      AND ${notPending(sql)} AND ${afterCursor(sql, cursor)}
    ${pageOrder(sql)}
  `;
});

const threadPassageValid = Effect.fn("SemanticIndex.threadPassageValid")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  messageId: string | null,
) {
  const rows = yield* sql<{ readonly present: number }>`
    SELECT 1 AS present
    FROM orchestration_v2_projection_threads AS threads
    INNER JOIN projection_projects AS projects ON projects.project_id = threads.project_id
    LEFT JOIN orchestration_v2_projection_messages AS messages
      ON messages.message_id = ${messageId} AND messages.thread_id = threads.thread_id
    WHERE threads.thread_id = ${threadId}
      AND ${searchableThreadCondition(sql, "threads")}
      AND ${notCoordinatorProject(sql)}
      AND projects.deleted_at IS NULL
      AND (${messageId} IS NULL OR (
        messages.message_id IS NOT NULL
        AND ${indexedMessageCondition(sql, "messages")}
        AND messages.message_id NOT LIKE 'async-answer:%'
        AND ${shownMessageCondition(sql, "messages")}
      ))
    LIMIT 1
  `;
  return rows.length > 0;
});

const betterThan = (candidate: Candidate, other: Candidate): boolean =>
  candidate.score > other.score || (candidate.score === other.score && candidate.id < other.id);

const considerItem = Effect.fn("SemanticIndex.considerItem")(function* (
  sql: SqlClient.SqlClient,
  input: SemanticHitsInput,
  limit: number,
  top: Candidate[],
  passages: ReadonlyArray<Candidate>,
) {
  for (const passage of passages) {
    const worst = top.at(-1);
    if (worst !== undefined && top.length >= limit && !betterThan(passage, worst)) break;
    if (input.domain === "thread") {
      const valid = yield* threadPassageValid(sql, passage.id, passage.messageId ?? null);
      if (!valid) continue;
    }
    top.push(passage);
    top.sort((left, right) => right.score - left.score || left.id.localeCompare(right.id));
    if (top.length > limit) top.pop();
    break;
  }
});

const asBytes = (vector: unknown): Uint8Array | null => {
  if (vector instanceof Uint8Array) return vector;
  if (vector instanceof ArrayBuffer) return new Uint8Array(vector);
  if (ArrayBuffer.isView(vector)) {
    return new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength);
  }
  return null;
};

/**
 * Streams every in-scope passage in keyset pages over the passages primary key, keeps only
 * the top `limit` items after per-item best passages, and yields between pages. Thread
 * eligibility is checked only for passages that would enter that top set.
 */
export const rankPassages = Effect.fn("SemanticIndex.rankPassages")(function* (
  sql: SqlClient.SqlClient,
  input: SemanticHitsInput,
  queryVector: Float32Array,
  limit: number,
) {
  const top: Candidate[] = [];
  let cursor: PassageRow = {
    suiteId: "",
    id: "",
    passageKey: "",
    messageId: null,
    offset: 0,
    vector: null,
  };
  let itemPassages: Candidate[] = [];
  let itemSuiteId = "";
  let itemId: string | null = null;
  while (true) {
    const rows = yield* fetchPassagePage(sql, input, cursor);
    if (rows.length === 0) break;
    for (const row of rows) {
      if (itemId !== null && (row.suiteId !== itemSuiteId || row.id !== itemId)) {
        yield* considerItem(sql, input, limit, top, itemPassages);
        itemPassages = [];
      }
      itemSuiteId = row.suiteId;
      itemId = row.id;
      const bytes = asBytes(row.vector);
      if (bytes === null || bytes.byteLength !== DIMS) continue;
      const score = cosine(queryVector, bytes);
      if (!Number.isFinite(score) || score <= 0) continue;
      itemPassages.push({
        id: row.id,
        suiteId: row.suiteId,
        score,
        offset: row.offset,
        passageKey: row.passageKey,
        ...(row.messageId === null ? {} : { messageId: row.messageId }),
      });
      itemPassages.sort((left, right) => right.score - left.score || left.offset - right.offset);
      if (itemPassages.length > ITEM_PASSAGE_KEEP) itemPassages.pop();
    }
    const last = rows.at(-1);
    if (last === undefined) break;
    cursor = last;
    if (rows.length < PAGE_SIZE) break;
    yield* Effect.yieldNow;
  }
  if (itemId !== null) {
    yield* considerItem(sql, input, limit, top, itemPassages);
  }
  const hits: RankedPassageHit[] = [];
  for (const candidate of top) {
    const pending = yield* sql`
      SELECT 1 AS present FROM semantic_pending
      WHERE domain = ${input.domain} AND suite_id = ${candidate.suiteId} AND item_id = ${candidate.id}
      LIMIT 1
    `;
    if (pending.length > 0) continue;
    hits.push({
      id: candidate.id,
      score: candidate.score,
      offset: candidate.offset,
      ...(candidate.messageId === undefined ? {} : { messageId: candidate.messageId }),
      ...(candidate.passageKey.startsWith("comment:") || input.domain === "kanban"
        ? { passageKey: candidate.passageKey }
        : {}),
    });
  }
  return hits;
});
