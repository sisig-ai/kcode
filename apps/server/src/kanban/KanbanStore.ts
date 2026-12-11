/** SQL reads and writes for a Suite's kanban cards, comments, and artifact links. */
import { type SuiteId, type SuiteKanbanSummary } from "@kcode/contracts";
import { deriveKanbanPrefix, uniqueKanbanPrefix } from "@kcode/shared/suiteKanban";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export interface KanbanCardRow {
  readonly id: string;
  readonly suiteId: string;
  readonly cardKey: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly position: number;
  readonly archivedAt: string | null;
  readonly createdByThreadId: string | null;
  readonly updatedByThreadId: string | null;
  readonly commentCount: number;
  readonly artifactCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface KanbanCommentRow {
  readonly id: string;
  readonly suiteId: string;
  readonly cardId: string;
  readonly body: string;
  readonly authorRole: string;
  readonly authorThreadId: string | null;
  readonly createdAt: string;
}

export interface NewKanbanCard {
  readonly id: string;
  readonly suiteId: SuiteId;
  readonly cardKey: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly position: number;
  readonly createdByThreadId: string | null;
  readonly now: string;
}

const CARD_COLUMNS = `
  id, suite_id AS "suiteId", card_key AS "cardKey", seq, title, description, status, position,
  archived_at AS "archivedAt", created_by_thread_id AS "createdByThreadId",
  updated_by_thread_id AS "updatedByThreadId", created_at AS "createdAt",
  updated_at AS "updatedAt",
  (SELECT COUNT(*) FROM suite_kanban_comments AS c
    WHERE c.suite_id = suite_kanban_cards.suite_id AND c.card_id = suite_kanban_cards.id)
    AS "commentCount",
  (SELECT COUNT(*) FROM suite_kanban_card_artifacts AS a
    WHERE a.suite_id = suite_kanban_cards.suite_id AND a.card_id = suite_kanban_cards.id)
    AS "artifactCount"
`;

const COMMENT_COLUMNS = `
  id, suite_id AS "suiteId", card_id AS "cardId", body, author_role AS "authorRole",
  author_thread_id AS "authorThreadId", created_at AS "createdAt"
`;

export const readKanbanSummary = Effect.fn("KanbanStore.readKanbanSummary")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly prefix: string | null;
    readonly revision: number | null;
    readonly todo: number;
    readonly inProgress: number;
    readonly blocked: number;
    readonly done: number;
  }>`
      SELECT
        (SELECT kanban_prefix FROM suites WHERE suite_id = ${suiteId}) AS "prefix",
        (SELECT kanban_revision FROM suites WHERE suite_id = ${suiteId}) AS "revision",
        COALESCE(SUM(CASE WHEN archived_at IS NULL AND status = 'todo' THEN 1 ELSE 0 END), 0)
          AS "todo",
        COALESCE(SUM(CASE WHEN archived_at IS NULL AND status = 'in_progress' THEN 1 ELSE 0 END), 0)
          AS "inProgress",
        COALESCE(SUM(CASE WHEN archived_at IS NULL AND status = 'blocked' THEN 1 ELSE 0 END), 0)
          AS "blocked",
        COALESCE(SUM(CASE WHEN archived_at IS NULL AND status = 'done' THEN 1 ELSE 0 END), 0)
          AS "done"
      FROM suite_kanban_cards
      WHERE suite_id = ${suiteId}
    `;
  const row = rows[0];
  const prefix = row?.prefix ?? "";
  return {
    prefix,
    stamp: [prefix, row?.revision ?? 0].join(":"),
    counts: {
      todo: row?.todo ?? 0,
      in_progress: row?.inProgress ?? 0,
      blocked: row?.blocked ?? 0,
      done: row?.done ?? 0,
    },
  } satisfies SuiteKanbanSummary;
});

export const bumpKanbanRevision = Effect.fn("KanbanStore.bumpKanbanRevision")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE suites SET kanban_revision = kanban_revision + 1 WHERE suite_id = ${suiteId}
    `;
});

export const ensureKanbanPrefix = Effect.fn("KanbanStore.ensureKanbanPrefix")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly title: string; readonly prefix: string }>`
      SELECT title, kanban_prefix AS "prefix" FROM suites WHERE suite_id = ${suiteId}
    `;
  const row = rows[0];
  if (row === undefined) return null;
  if (row.prefix !== "") return row.prefix;
  const others = yield* sql<{ readonly prefix: string }>`
      SELECT kanban_prefix AS "prefix" FROM suites WHERE suite_id != ${suiteId}
    `;
  const taken = new Set(others.map((entry) => entry.prefix));
  const prefix = uniqueKanbanPrefix(deriveKanbanPrefix(row.title), (candidate) =>
    taken.has(candidate),
  );
  yield* sql`
      UPDATE suites SET kanban_prefix = ${prefix} WHERE suite_id = ${suiteId}
    `;
  return prefix;
});

export const allocateCardSeq = Effect.fn("KanbanStore.allocateCardSeq")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly seq: number; readonly prefix: string }>`
      UPDATE suites
      SET kanban_next_seq = kanban_next_seq + 1
      WHERE suite_id = ${suiteId}
      RETURNING kanban_next_seq - 1 AS "seq", kanban_prefix AS "prefix"
    `;
  return rows[0] ?? null;
});

export const findCardByRef = Effect.fn("KanbanStore.findCardByRef")(function* (
  suiteId: SuiteId,
  ref: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<KanbanCardRow>`
      SELECT ${sql.literal(CARD_COLUMNS)}
      FROM suite_kanban_cards
      WHERE suite_id = ${suiteId} AND (id = ${ref} OR card_key = ${ref.toUpperCase()})
      ORDER BY (card_key = ${ref.toUpperCase()}) DESC
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const findCardById = Effect.fn("KanbanStore.findCardById")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<KanbanCardRow>`
      SELECT ${sql.literal(CARD_COLUMNS)}
      FROM suite_kanban_cards
      WHERE id = ${id}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const insertCard = Effect.fn("KanbanStore.insertCard")(function* (card: NewKanbanCard) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO suite_kanban_cards (
        id, suite_id, card_key, seq, title, description, status, position, archived_at,
        created_by_thread_id, updated_by_thread_id, created_at, updated_at
      ) VALUES (
        ${card.id}, ${card.suiteId}, ${card.cardKey}, ${card.seq}, ${card.title},
        ${card.description}, ${card.status}, ${card.position}, NULL, ${card.createdByThreadId},
        ${card.createdByThreadId}, ${card.now}, ${card.now}
      )
    `;
});

export interface KanbanListFilter {
  readonly suiteId: SuiteId;
  readonly status?: string | undefined;
  readonly queryPattern?: string | undefined;
  readonly artifact?: string | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly limit: number;
  readonly offset: number;
}

export const listCards = Effect.fn("KanbanStore.listCards")(function* (filter: KanbanListFilter) {
  const sql = yield* SqlClient.SqlClient;
  const where = sql`
      WHERE suite_id = ${filter.suiteId}
      ${filter.includeArchived === true ? sql`` : sql`AND archived_at IS NULL`}
      ${filter.status === undefined ? sql`` : sql`AND status = ${filter.status}`}
      ${
        filter.queryPattern === undefined
          ? sql``
          : sql`AND (title LIKE ${filter.queryPattern} ESCAPE '\\'
                OR description LIKE ${filter.queryPattern} ESCAPE '\\'
                OR card_key LIKE ${filter.queryPattern} ESCAPE '\\')`
      }
      ${
        filter.artifact === undefined
          ? sql``
          : sql`AND EXISTS (
                SELECT 1 FROM suite_kanban_card_artifacts AS a
                WHERE a.suite_id = suite_kanban_cards.suite_id
                  AND a.card_id = suite_kanban_cards.id AND a.artifact_name = ${filter.artifact})`
      }
    `;
  const rows = yield* sql<KanbanCardRow>`
      SELECT ${sql.literal(CARD_COLUMNS)}
      FROM suite_kanban_cards
      ${where}
      ORDER BY CASE status
        WHEN 'todo' THEN 0
        WHEN 'in_progress' THEN 1
        WHEN 'blocked' THEN 2
        WHEN 'done' THEN 3
        ELSE 4
      END, position, seq
      LIMIT ${filter.limit} OFFSET ${filter.offset}
    `;
  const totals = yield* sql<{ readonly total: number }>`
      SELECT COUNT(*) AS "total" FROM suite_kanban_cards
      ${where}
    `;
  return { rows, total: totals[0]?.total ?? 0 };
});

export const updateCard = Effect.fn("KanbanStore.updateCard")(function* (input: {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly archivedAt: string | null;
  readonly now: string;
  readonly updatedByThreadId: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE suite_kanban_cards
      SET title = ${input.title}, description = ${input.description}, status = ${input.status},
          archived_at = ${input.archivedAt}, updated_at = ${input.now},
          updated_by_thread_id = ${input.updatedByThreadId}
      WHERE id = ${input.id}
    `;
});

export const setCardPosition = Effect.fn("KanbanStore.setCardPosition")(function* (input: {
  readonly id: string;
  readonly position: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE suite_kanban_cards SET position = ${input.position} WHERE id = ${input.id}
    `;
});

export const touchCard = Effect.fn("KanbanStore.touchCard")(function* (input: {
  readonly id: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE suite_kanban_cards SET updated_at = ${input.now} WHERE id = ${input.id}
    `;
});

export const listLaneCardIds = Effect.fn("KanbanStore.listLaneCardIds")(function* (
  suiteId: SuiteId,
  status: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly id: string }>`
      SELECT id FROM suite_kanban_cards
      WHERE suite_id = ${suiteId} AND status = ${status} AND archived_at IS NULL
      ORDER BY position, seq
    `;
  return rows.map((row) => row.id);
});

export const readMaxLanePosition = Effect.fn("KanbanStore.readMaxLanePosition")(function* (
  suiteId: SuiteId,
  status: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly maxPosition: number | null }>`
      SELECT MAX(position) AS "maxPosition" FROM suite_kanban_cards
      WHERE suite_id = ${suiteId} AND status = ${status} AND archived_at IS NULL
    `;
  return rows[0]?.maxPosition ?? null;
});

export const findCommentById = Effect.fn("KanbanStore.findCommentById")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<KanbanCommentRow>`
      SELECT ${sql.literal(COMMENT_COLUMNS)}
      FROM suite_kanban_comments
      WHERE id = ${id}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const insertComment = Effect.fn("KanbanStore.insertComment")(function* (input: {
  readonly id: string;
  readonly suiteId: SuiteId;
  readonly cardId: string;
  readonly body: string;
  readonly authorRole: string;
  readonly authorThreadId: string | null;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO suite_kanban_comments (
        id, suite_id, card_id, body, author_role, author_thread_id, created_at
      ) VALUES (
        ${input.id}, ${input.suiteId}, ${input.cardId}, ${input.body}, ${input.authorRole},
        ${input.authorThreadId}, ${input.now}
      )
    `;
});

export const listComments = Effect.fn("KanbanStore.listComments")(function* (input: {
  readonly suiteId: SuiteId;
  readonly cardId: string;
  readonly limit: number;
  readonly offset: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<KanbanCommentRow>`
      SELECT ${sql.literal(COMMENT_COLUMNS)}
      FROM suite_kanban_comments
      WHERE suite_id = ${input.suiteId} AND card_id = ${input.cardId}
      ORDER BY created_at, rowid
      LIMIT ${input.limit} OFFSET ${input.offset}
    `;
});

export const artifactExists = Effect.fn("KanbanStore.artifactExists")(function* (
  suiteId: SuiteId,
  name: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly present: number }>`
      SELECT 1 AS "present" FROM suite_artifacts
      WHERE suite_id = ${suiteId} AND name = ${name}
      LIMIT 1
    `;
  return rows.length > 0;
});

export const insertArtifactLink = Effect.fn("KanbanStore.insertArtifactLink")(function* (input: {
  readonly suiteId: SuiteId;
  readonly cardId: string;
  readonly artifactName: string;
  readonly now: string;
  readonly createdByThreadId: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly cardId: string }>`
      INSERT OR IGNORE INTO suite_kanban_card_artifacts (
        suite_id, card_id, artifact_name, created_at, created_by_thread_id
      ) VALUES (
        ${input.suiteId}, ${input.cardId}, ${input.artifactName}, ${input.now},
        ${input.createdByThreadId}
      )
      RETURNING card_id AS "cardId"
    `;
  return rows.length > 0;
});

export const deleteArtifactLink = Effect.fn("KanbanStore.deleteArtifactLink")(function* (input: {
  readonly suiteId: SuiteId;
  readonly cardId: string;
  readonly artifactName: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly cardId: string }>`
      DELETE FROM suite_kanban_card_artifacts
      WHERE suite_id = ${input.suiteId} AND card_id = ${input.cardId}
        AND artifact_name = ${input.artifactName}
      RETURNING card_id AS "cardId"
    `;
  return rows.length > 0;
});

export const listArtifactNames = Effect.fn("KanbanStore.listArtifactNames")(function* (
  suiteId: SuiteId,
  cardId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly name: string }>`
      SELECT artifact_name AS "name" FROM suite_kanban_card_artifacts
      WHERE suite_id = ${suiteId} AND card_id = ${cardId}
      ORDER BY artifact_name
    `;
  return rows.map((row) => row.name);
});

export const deleteArtifactLinks = Effect.fn("KanbanStore.deleteArtifactLinks")(function* (
  suiteId: SuiteId,
  artifactName: string,
  now: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE suite_kanban_cards
      SET updated_at = ${now}
      WHERE suite_id = ${suiteId}
        AND id IN (
          SELECT card_id FROM suite_kanban_card_artifacts
          WHERE suite_id = ${suiteId} AND artifact_name = ${artifactName}
        )
    `;
  const removed = yield* sql<{ readonly cardId: string }>`
      DELETE FROM suite_kanban_card_artifacts
      WHERE suite_id = ${suiteId} AND artifact_name = ${artifactName}
      RETURNING card_id AS "cardId"
    `;
  if (removed.length > 0) {
    yield* bumpKanbanRevision(suiteId);
  }
});
