import { MAESTRO_PROJECT_ID, SUITES_PROJECT_ID } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import {
  indexedMessageCondition,
  plainSearchText,
  searchableThreadCondition,
} from "../orchestration-v2/messageSearchIndex.ts";
import { passagesOf, type DesiredPassage, type Domain } from "./indexText.ts";

export type { Domain } from "./indexText.ts";

const COMMENT_PAGE = 100;

/** Coordinator conversations are never indexed or returned, exactly as in lexical thread search. */
export const notCoordinatorProject = (sql: SqlClient.SqlClient, alias = "threads") =>
  sql`${sql.literal(alias)}.project_id <> ${MAESTRO_PROJECT_ID} AND ${sql.literal(alias)}.project_id <> ${SUITES_PROJECT_ID}`;

/** Messages of rolled-back runs, and of cancelled runs no shown item carries, stay hidden. */
export const shownMessageCondition = (sql: SqlClient.SqlClient, alias: string) =>
  sql.literal(`
    NOT EXISTS (
      SELECT 1 FROM orchestration_v2_projection_runs AS runs
      WHERE runs.run_id = ${alias}.run_id
        AND (
          runs.status = 'rolled_back'
          OR (
            runs.status = 'cancelled'
            AND NOT EXISTS (
              SELECT 1 FROM orchestration_v2_projection_turn_items AS items
              WHERE items.thread_id = ${alias}.thread_id
                AND items.type IN ('user_message', 'assistant_message')
                AND json_valid(items.payload_json)
                AND json_extract(items.payload_json, '$.messageId') = +${alias}.message_id
                AND items.run_id = runs.run_id
                AND (
                  json_extract(items.payload_json, '$.inputIntent') IS NOT 'queued_turn'
                  OR json_extract(runs.payload_json, '$.startedAt') IS NOT NULL
                )
            )
          )
        )
    )
  `);

interface TextRow {
  readonly text: string | null;
}
interface WikiHeadRow extends TextRow {
  readonly title: string;
  readonly summary: string;
}
interface CardRow extends TextRow {
  readonly title: string;
}
interface CommentRow {
  readonly id: string;
  readonly body: string;
  readonly createdAt: string;
}
interface ThreadTitleRow {
  readonly title: string | null;
  readonly projectId: string;
}

const wikiPassagesOf = (row: WikiHeadRow): DesiredPassage[] => {
  const passages: DesiredPassage[] = [];
  const head = `${row.title}\n${row.summary}`.trim();
  if (head.length > 0)
    passages.push({ key: "head", text: head, offset: 0, messageId: null, projectId: null });
  passages.push(...passagesOf("chunk", row.text ?? "", null, null));
  return passages;
};
export interface ThreadMessageRow {
  readonly messageId: string;
  readonly createdAt: string;
  readonly text: string | null;
}

/** Canonical snapshot for one non-thread item, or null when missing or ineligible. Threads stream. */
export const loadSnapshot = Effect.fn("SemanticIndex.loadSnapshot")(function* (
  sql: SqlClient.SqlClient,
  domain: Domain,
  suiteId: string,
  itemId: string,
) {
  if (domain === "memory") {
    const rows = yield* sql<TextRow>`
      SELECT m.text AS text FROM suite_memories AS m
      INNER JOIN suites AS s ON s.suite_id = m.suite_id
      WHERE m.suite_id = ${suiteId} AND m.key = ${itemId} AND s.archived_at IS NULL
    `;
    const row = rows[0];
    return row === undefined ? null : passagesOf("chunk", row.text ?? "", null, null);
  }
  if (domain === "artifact") {
    const rows = yield* sql<TextRow>`
      SELECT a.content AS text FROM suite_artifacts AS a
      INNER JOIN suites AS s ON s.suite_id = a.suite_id
      WHERE a.suite_id = ${suiteId} AND a.name = ${itemId} AND s.archived_at IS NULL
    `;
    const row = rows[0];
    return row === undefined ? null : passagesOf("chunk", row.text ?? "", null, null);
  }
  if (domain === "wiki") {
    const rows = yield* sql<WikiHeadRow>`
      SELECT w.title AS title, w.summary AS summary, w.body AS text
      FROM wiki_pages AS w
      INNER JOIN suites AS s ON s.suite_id = w.suite_id
      WHERE w.suite_id = ${suiteId} AND w.slug = ${itemId} AND w.state = 'active'
        AND s.wiki_enabled = 1 AND s.archived_at IS NULL
    `;
    const row = rows[0];
    return row === undefined ? null : wikiPassagesOf(row);
  }
  if (domain === "project_memory") {
    const rows = yield* sql<TextRow>`
      SELECT m.text AS text FROM project_memories AS m
      INNER JOIN projection_projects AS p ON p.project_id = m.project_id
      WHERE m.project_id = ${suiteId} AND m.key = ${itemId} AND p.deleted_at IS NULL
    `;
    const row = rows[0];
    return row === undefined ? null : passagesOf("chunk", row.text ?? "", null, null);
  }
  if (domain === "project_artifact") {
    const rows = yield* sql<TextRow>`
      SELECT a.content AS text FROM project_artifacts AS a
      INNER JOIN projection_projects AS p ON p.project_id = a.project_id
      WHERE a.project_id = ${suiteId} AND a.name = ${itemId} AND p.deleted_at IS NULL
    `;
    const row = rows[0];
    return row === undefined ? null : passagesOf("chunk", row.text ?? "", null, null);
  }
  if (domain === "project_wiki") {
    const rows = yield* sql<WikiHeadRow>`
      SELECT w.title AS title, w.summary AS summary, w.body AS text
      FROM project_wiki_pages AS w
      INNER JOIN projection_projects AS p ON p.project_id = w.project_id
      INNER JOIN project_knowledge AS k ON k.project_id = w.project_id
      WHERE w.project_id = ${suiteId} AND w.slug = ${itemId} AND w.state = 'active'
        AND k.wiki_enabled = 1 AND p.deleted_at IS NULL
    `;
    const row = rows[0];
    return row === undefined ? null : wikiPassagesOf(row);
  }
  if (domain === "kanban") {
    const rows = yield* sql<CardRow>`
      SELECT c.title AS title, c.description AS text FROM suite_kanban_cards AS c
      INNER JOIN suites AS s ON s.suite_id = c.suite_id
      WHERE c.suite_id = ${suiteId} AND c.id = ${itemId}
        AND c.archived_at IS NULL AND s.archived_at IS NULL
    `;
    const row = rows[0];
    if (row === undefined) return null;
    const passages: DesiredPassage[] = [];
    const titlePassages = passagesOf("head", row.title, null, null);
    passages.push(
      ...titlePassages.map((passage) =>
        titlePassages.length === 1 ? { ...passage, key: "head" } : passage,
      ),
    );
    const description = row.text ?? "";
    if (description.length > 0) {
      // Chunk the description like any body; offsets stay in the combined title+description text.
      const prefix = row.title.length > 0 ? row.title.length + 1 : 0;
      passages.push(
        ...passagesOf("chunk", description, null, null).map((passage) => ({
          ...passage,
          offset: passage.offset + prefix,
        })),
      );
    }
    let afterCreatedAt = "";
    let afterId = "";
    while (true) {
      const comments = yield* sql<CommentRow>`
        SELECT id, body, created_at AS "createdAt" FROM suite_kanban_comments
        WHERE suite_id = ${suiteId} AND card_id = ${itemId}
          AND (created_at > ${afterCreatedAt}
            OR (created_at = ${afterCreatedAt} AND id > ${afterId}))
        ORDER BY created_at ASC, id ASC LIMIT ${COMMENT_PAGE}
      `;
      if (comments.length === 0) break;
      for (const comment of comments) {
        passages.push(...passagesOf(`comment:${comment.id}`, comment.body, null, null));
      }
      const last = comments.at(-1);
      if (last === undefined || comments.length < COMMENT_PAGE) break;
      afterCreatedAt = last.createdAt;
      afterId = last.id;
      yield* Effect.yieldNow;
    }
    return passages;
  }
  return null;
});

/** Eligible thread head, or null when the thread is missing or currently ineligible. */
export const loadThreadHead = Effect.fn("SemanticIndex.loadThreadHead")(function* (
  sql: SqlClient.SqlClient,
  itemId: string,
) {
  const rows = yield* sql<ThreadTitleRow>`
    SELECT
      COALESCE(
        CASE WHEN json_valid(threads.payload_json)
          THEN json_extract(threads.payload_json, '$.title') END,
        threads.title
      ) AS title,
      threads.project_id AS "projectId"
    FROM orchestration_v2_projection_threads AS threads
    INNER JOIN projection_projects AS projects ON projects.project_id = threads.project_id
    WHERE threads.thread_id = ${itemId}
      AND ${searchableThreadCondition(sql, "threads")}
      AND ${notCoordinatorProject(sql)}
      AND projects.deleted_at IS NULL
  `;
  return rows[0] ?? null;
});

/** One keyset page of eligible thread messages, oldest first; pass "" cursors for the first page. */
export const threadMessagePage = Effect.fn("SemanticIndex.threadMessagePage")(function* (
  sql: SqlClient.SqlClient,
  itemId: string,
  afterCreatedAt: string,
  afterMessageId: string,
  limit: number,
) {
  const rows = yield* sql<ThreadMessageRow>`
    SELECT messages.message_id AS "messageId", messages.created_at AS "createdAt",
      json_extract(messages.payload_json, '$.text') AS text
    FROM orchestration_v2_projection_messages AS messages
    INNER JOIN orchestration_v2_projection_threads AS threads
      ON threads.thread_id = messages.thread_id
    INNER JOIN projection_projects AS projects ON projects.project_id = threads.project_id
    WHERE messages.thread_id = ${itemId}
      AND ${searchableThreadCondition(sql, "threads")}
      AND ${notCoordinatorProject(sql)}
      AND projects.deleted_at IS NULL
      AND ${indexedMessageCondition(sql, "messages")}
      AND messages.message_id NOT LIKE 'async-answer:%'
      AND ${shownMessageCondition(sql, "messages")}
      AND (messages.created_at > ${afterCreatedAt}
        OR (messages.created_at = ${afterCreatedAt} AND messages.message_id > ${afterMessageId}))
    ORDER BY messages.created_at ASC, messages.message_id ASC
    LIMIT ${limit}
  `;
  return rows.map((row) => ({
    ...row,
    text: row.text === null ? null : plainSearchText(row.text),
  }));
});
