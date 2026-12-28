/** SQL reads and writes for a Suite's non-wiki sources and Suite-only wiki fields. */
import { type SuiteId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import * as WikiStore from "./WikiStore.ts";
import { parseStoredSettings, toStoredSchedule } from "./schedule.ts";
import { suiteWikiScope } from "./WikiTables.ts";

export interface WikiSuiteRow {
  readonly coordinatorThreadId: string;
  readonly archivedAt: string | null;
  readonly wikiEnabled: number;
  readonly schedule: string;
  readonly autoApply: number | null;
}

export interface WikiReportRow {
  readonly messageId: string;
  readonly text: string;
  readonly createdAt: string;
}

export interface WikiKanbanComment {
  readonly body: string;
  readonly authorRole: string;
  readonly createdAt: string;
}

export interface WikiKanbanCard {
  readonly id: string;
  readonly cardKey: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly createdByThreadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly artifactNames: ReadonlyArray<string>;
  readonly comments: ReadonlyArray<WikiKanbanComment>;
}

interface WikiKanbanCardRow {
  readonly id: string;
  readonly cardKey: string;
  readonly seq: number;
  readonly title: string;
  readonly description: string;
  readonly status: string;
  readonly createdByThreadId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const readWikiSummary = Effect.fnUntraced(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly enabled: number | null;
    readonly schedule: string | null;
    readonly autoApply: number | null;
  }>`
      SELECT s.wiki_enabled AS "enabled", COALESCE(w.schedule, 'off') AS "schedule",
             w.auto_apply AS "autoApply"
      FROM suites s
      LEFT JOIN suite_wiki_schedules w ON w.suite_id = s.suite_id
      WHERE s.suite_id = ${suiteId}
    `;
  const enabled = rows[0]?.enabled === 1;
  const { schedule, autoApply } = parseStoredSettings(rows[0]?.schedule, rows[0]?.autoApply);
  return yield* WikiStore.readWikiSummary(suiteWikiScope(suiteId), enabled, schedule, autoApply);
});

export const readSuiteRow = Effect.fn("WikiStore.readSuiteRow")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiSuiteRow>`
      SELECT s.coordinator_thread_id AS "coordinatorThreadId", s.archived_at AS "archivedAt",
             s.wiki_enabled AS "wikiEnabled", COALESCE(w.schedule, 'off') AS "schedule",
             w.auto_apply AS "autoApply"
      FROM suites s
      LEFT JOIN suite_wiki_schedules w ON w.suite_id = s.suite_id
      WHERE s.suite_id = ${suiteId}
    `;
  return rows[0] ?? null;
});

export const listMemoryRows = Effect.fn("WikiStore.listMemoryRows")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiStore.WikiMemoryRow>`
      SELECT key, text, origin, updated_at AS "updatedAt"
      FROM suite_memories
      WHERE suite_id = ${suiteId}
      ORDER BY key
    `;
});

export const listArtifactRows = Effect.fn("WikiStore.listArtifactRows")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiStore.WikiArtifactRow>`
      SELECT name, content, revision, updated_at AS "updatedAt",
             updated_by_thread_id AS "updatedByThreadId"
      FROM suite_artifacts
      WHERE suite_id = ${suiteId}
      ORDER BY name
    `;
});

export const listDoneKanbanCards = Effect.fn("WikiStore.listDoneKanbanCards")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const cards = yield* sql<WikiKanbanCardRow>`
      SELECT id, card_key AS "cardKey", seq, title, description, status,
             created_by_thread_id AS "createdByThreadId", created_at AS "createdAt",
             updated_at AS "updatedAt"
      FROM suite_kanban_cards
      WHERE suite_id = ${suiteId} AND status = 'done' AND archived_at IS NULL
      ORDER BY seq
    `;
  const artifactRows = yield* sql<{ readonly cardId: string; readonly artifactName: string }>`
      SELECT card_id AS "cardId", artifact_name AS "artifactName"
      FROM suite_kanban_card_artifacts
      WHERE suite_id = ${suiteId} AND card_id IN (
        SELECT id FROM suite_kanban_cards WHERE suite_id = ${suiteId} AND status = 'done'
          AND archived_at IS NULL
      )
      ORDER BY card_id, artifact_name
    `;
  const commentRows = yield* sql<{
    readonly cardId: string;
    readonly body: string;
    readonly authorRole: string;
    readonly createdAt: string;
  }>`
      SELECT card_id AS "cardId", body, author_role AS "authorRole", created_at AS "createdAt"
      FROM suite_kanban_comments
      WHERE suite_id = ${suiteId} AND card_id IN (
        SELECT id FROM suite_kanban_cards WHERE suite_id = ${suiteId} AND status = 'done'
          AND archived_at IS NULL
      )
      ORDER BY card_id, created_at, rowid
    `;
  const artifactsByCard = new Map<string, string[]>();
  for (const row of artifactRows) {
    const list = artifactsByCard.get(row.cardId);
    if (list === undefined) artifactsByCard.set(row.cardId, [row.artifactName]);
    else list.push(row.artifactName);
  }
  const commentsByCard = new Map<string, WikiKanbanComment[]>();
  for (const row of commentRows) {
    const comment = { body: row.body, authorRole: row.authorRole, createdAt: row.createdAt };
    const list = commentsByCard.get(row.cardId);
    if (list === undefined) commentsByCard.set(row.cardId, [comment]);
    else list.push(comment);
  }
  return cards.map((card) => ({
    ...card,
    artifactNames: [...(artifactsByCard.get(card.id) ?? [])].sort(),
    comments: commentsByCard.get(card.id) ?? [],
  }));
});

export const readDoneKanbanCard = Effect.fn("WikiStore.readDoneKanbanCard")(function* (
  suiteId: SuiteId,
  cardKey: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const cards = yield* sql<WikiKanbanCardRow>`
      SELECT id, card_key AS "cardKey", seq, title, description, status,
             created_by_thread_id AS "createdByThreadId", created_at AS "createdAt",
             updated_at AS "updatedAt"
      FROM suite_kanban_cards
      WHERE suite_id = ${suiteId} AND card_key = ${cardKey} AND status = 'done'
        AND archived_at IS NULL
      LIMIT 1
    `;
  const card = cards[0];
  if (card === undefined) return null;
  const artifactRows = yield* sql<{ readonly artifactName: string }>`
      SELECT artifact_name AS "artifactName"
      FROM suite_kanban_card_artifacts
      WHERE suite_id = ${suiteId} AND card_id = ${card.id}
      ORDER BY artifact_name
    `;
  const commentRows = yield* sql<WikiKanbanComment>`
      SELECT body, author_role AS "authorRole", created_at AS "createdAt"
      FROM suite_kanban_comments
      WHERE suite_id = ${suiteId} AND card_id = ${card.id}
      ORDER BY created_at, rowid
    `;
  return {
    ...card,
    artifactNames: artifactRows.map((row) => row.artifactName),
    comments: commentRows.map((row) => ({
      body: row.body,
      authorRole: row.authorRole,
      createdAt: row.createdAt,
    })),
  };
});

export const listReportRows = Effect.fn("WikiStore.listReportRows")(function* (
  coordinatorThreadId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiReportRow>`
      SELECT message_id AS "messageId",
             json_extract(payload_json, '$.text') AS "text",
             created_at AS "createdAt"
      FROM orchestration_v2_projection_messages
      WHERE thread_id = ${coordinatorThreadId}
        AND message_id LIKE 'message:suite-report:%'
      ORDER BY created_at, message_id
    `;
});

export const setWikiEnabled = Effect.fn("WikiStore.setWikiEnabled")(function* (input: {
  readonly suiteId: SuiteId;
  readonly enabled: boolean;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE suites SET wiki_enabled = ${input.enabled ? 1 : 0} WHERE suite_id = ${input.suiteId}
    `;
});

export const setWikiSchedule = Effect.fn("WikiStore.setWikiSchedule")(function* (input: {
  readonly suiteId: SuiteId;
  readonly schedule: "off" | "daily";
  readonly autoApply: boolean;
  readonly updatedAt: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const stored = toStoredSchedule(input.schedule);
  yield* sql`
      INSERT INTO suite_wiki_schedules (suite_id, schedule, auto_apply, updated_at)
      VALUES (${input.suiteId}, ${stored}, ${input.autoApply ? 1 : 0}, ${input.updatedAt})
      ON CONFLICT (suite_id) DO UPDATE SET
        schedule = excluded.schedule,
        auto_apply = excluded.auto_apply,
        updated_at = excluded.updated_at
    `;
});

export const readMemoryText = Effect.fn("WikiStore.readMemoryText")(function* (
  suiteId: SuiteId,
  key: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly text: string }>`
      SELECT text FROM suite_memories WHERE suite_id = ${suiteId} AND key = ${key} LIMIT 1
    `;
  return rows[0] ?? null;
});

export const readArtifactContent = Effect.fn("WikiStore.readArtifactContent")(function* (
  suiteId: SuiteId,
  name: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly content: string }>`
      SELECT content FROM suite_artifacts WHERE suite_id = ${suiteId} AND name = ${name} LIMIT 1
    `;
  return rows[0] ?? null;
});

export const readReportText = Effect.fn("WikiStore.readReportText")(function* (messageId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly text: string | null }>`
      SELECT json_extract(payload_json, '$.text') AS "text"
      FROM orchestration_v2_projection_messages
      WHERE message_id = ${messageId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});
