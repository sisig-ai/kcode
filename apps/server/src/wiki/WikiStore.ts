/** SQL reads and writes for the Suite wiki: pages, revisions, claims, source watermarks, runs. */
import { type SuiteId, WikiRunState } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export interface WikiSuiteRow {
  readonly coordinatorThreadId: string;
  readonly archivedAt: string | null;
  readonly wikiEnabled: number;
}

export interface WikiMemoryRow {
  readonly key: string;
  readonly text: string;
  readonly origin: string;
  readonly updatedAt: string;
}

export interface WikiArtifactRow {
  readonly name: string;
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly updatedByThreadId: string | null;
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

export interface WikiSourceStateRow {
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly version: string;
  readonly unitsJson: string | null;
}

export interface WikiPageRow {
  readonly pageId: string;
  readonly suiteId: string;
  readonly slug: string;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly body: string;
  readonly revision: number;
  readonly state: string;
  readonly compiledThrough: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly createdAt: string;
}

export interface WikiPageRevisionRow {
  readonly pageId: string;
  readonly revision: number;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly body: string;
  readonly author: string;
  readonly createdAt: string;
}

export interface WikiClaimRow {
  readonly claimId: string;
  readonly suiteId: string;
  readonly runId: string;
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly sourceVersion: string;
  readonly sourceOrigin: string;
  readonly sourceAt: string;
  readonly unit: string | null;
  readonly unitHash: string;
  readonly quote: string;
  readonly text: string;
  readonly targetSlug: string;
  readonly targetTitle: string | null;
  readonly targetCategory: string | null;
  readonly state: string;
  readonly pageId: string | null;
  readonly marker: string | null;
  readonly dropReason: string | null;
  readonly quoteState: string;
  readonly createdAt: string;
}

export interface WikiRunRow {
  readonly runId: string;
  readonly suiteId: string;
  readonly kind: string;
  readonly trigger: string;
  readonly localDate: string;
  readonly state: string;
  readonly epoch: number;
  readonly claimedAt: string;
  readonly modelJson: string | null;
  readonly calls: number;
  readonly planJson: string | null;
  readonly resultJson: string | null;
  readonly summary: string | null;
  readonly undoesRunId: string | null;
  readonly createdAt: string;
  readonly appliedAt: string | null;
}

export interface NewClaim {
  readonly claimId: string;
  readonly suiteId: string;
  readonly runId: string;
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly sourceVersion: string;
  readonly sourceOrigin: string;
  readonly sourceAt: string;
  readonly unit: string | null;
  readonly unitHash: string;
  readonly quote: string;
  readonly text: string;
  readonly targetSlug: string;
  readonly targetTitle: string | null;
  readonly targetCategory: string | null;
  readonly createdAt: string;
}

export interface ClaimUpdate {
  readonly claimId: string;
  readonly state: string;
  readonly pageId: string | null;
  readonly marker: string | null;
  readonly dropReason: string | null;
}

const PAGE_COLUMNS = `
  page_id AS "pageId", suite_id AS "suiteId", slug, title, category, summary, body, revision,
  state, compiled_through AS "compiledThrough", updated_at AS "updatedAt",
  updated_by AS "updatedBy", created_at AS "createdAt"
`;

const CLAIM_COLUMNS = `
  claim_id AS "claimId", suite_id AS "suiteId", run_id AS "runId", source_kind AS "sourceKind",
  source_ref AS "sourceRef", source_version AS "sourceVersion", source_origin AS "sourceOrigin",
  source_at AS "sourceAt", unit, unit_hash AS "unitHash", quote, text,
  target_slug AS "targetSlug", target_title AS "targetTitle",
  target_category AS "targetCategory", state, page_id AS "pageId", marker,
  drop_reason AS "dropReason", quote_state AS "quoteState", created_at AS "createdAt"
`;

const RUN_COLUMNS = `
  run_id AS "runId", suite_id AS "suiteId", kind, trigger, local_date AS "localDate", state,
  epoch, claimed_at AS "claimedAt", model_json AS "modelJson", calls,
  plan_json AS "planJson", result_json AS "resultJson", summary,
  undoes_run_id AS "undoesRunId", created_at AS "createdAt", applied_at AS "appliedAt"
`;

const isWikiRunState = Schema.is(WikiRunState);

export const readWikiSummary = Effect.fn("WikiStore.readWikiSummary")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly enabled: number | null;
    readonly pageCount: number;
    readonly lastRunAt: string | null;
    readonly lastRunState: string | null;
    readonly pageUpdatedAt: string | null;
    readonly pendingClaims: number;
  }>`
      SELECT
        (SELECT wiki_enabled FROM suites WHERE suite_id = ${suiteId}) AS "enabled",
        (SELECT COUNT(*) FROM wiki_pages WHERE suite_id = ${suiteId} AND state = 'active')
          AS "pageCount",
        (SELECT created_at FROM wiki_runs WHERE suite_id = ${suiteId}
          ORDER BY created_at DESC, rowid DESC LIMIT 1) AS "lastRunAt",
        (SELECT state FROM wiki_runs WHERE suite_id = ${suiteId}
          ORDER BY created_at DESC, rowid DESC LIMIT 1) AS "lastRunState",
        (SELECT MAX(updated_at) FROM wiki_pages WHERE suite_id = ${suiteId})
          AS "pageUpdatedAt",
        (SELECT COUNT(*) FROM wiki_claims WHERE suite_id = ${suiteId} AND state = 'pending')
          AS "pendingClaims"
    `;
  const row = rows[0];
  const enabled = row?.enabled === 1;
  const pageCount = row?.pageCount ?? 0;
  const lastRunAt = row?.lastRunAt ?? null;
  const lastRunState =
    row?.lastRunState != null && isWikiRunState(row.lastRunState) ? row.lastRunState : null;
  const pageUpdatedAt = row?.pageUpdatedAt ?? null;
  return {
    enabled,
    pageCount,
    lastRunAt,
    lastRunState,
    stamp: [
      enabled ? "1" : "0",
      pageCount,
      lastRunAt ?? "",
      lastRunState ?? "",
      pageUpdatedAt ?? "",
      row?.pendingClaims ?? 0,
    ].join(":"),
  };
});

export const readSuiteRow = Effect.fn("WikiStore.readSuiteRow")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiSuiteRow>`
      SELECT coordinator_thread_id AS "coordinatorThreadId", archived_at AS "archivedAt",
             wiki_enabled AS "wikiEnabled"
      FROM suites
      WHERE suite_id = ${suiteId}
    `;
  return rows[0] ?? null;
});

export const listMemoryRows = Effect.fn("WikiStore.listMemoryRows")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiMemoryRow>`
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
  return yield* sql<WikiArtifactRow>`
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

export const listSourceStates = Effect.fn("WikiStore.listSourceStates")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiSourceStateRow>`
      SELECT source_kind AS "sourceKind", source_ref AS "sourceRef", version,
             units_json AS "unitsJson"
      FROM wiki_source_state
      WHERE suite_id = ${suiteId}
    `;
});

export const listActivePages = Effect.fn("WikiStore.listActivePages")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiPageRow>`
      SELECT ${sql.literal(PAGE_COLUMNS)}
      FROM wiki_pages
      WHERE suite_id = ${suiteId} AND state = 'active'
      ORDER BY slug
    `;
});

export const readPageBySlug = Effect.fn("WikiStore.readPageBySlug")(function* (
  suiteId: SuiteId,
  slug: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiPageRow>`
      SELECT ${sql.literal(PAGE_COLUMNS)}
      FROM wiki_pages
      WHERE suite_id = ${suiteId} AND slug = ${slug}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const readPageById = Effect.fn("WikiStore.readPageById")(function* (pageId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiPageRow>`
      SELECT ${sql.literal(PAGE_COLUMNS)}
      FROM wiki_pages
      WHERE page_id = ${pageId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listPendingClaims = Effect.fn("WikiStore.listPendingClaims")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(CLAIM_COLUMNS)}
      FROM wiki_claims
      WHERE suite_id = ${suiteId} AND state = 'pending'
      ORDER BY target_slug, created_at, claim_id
    `;
});

export const countPendingClaims = Effect.fn("WikiStore.countPendingClaims")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM wiki_claims
      WHERE suite_id = ${suiteId} AND state = 'pending'
    `;
  return rows[0]?.count ?? 0;
});

export const readClaim = Effect.fn("WikiStore.readClaim")(function* (claimId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(CLAIM_COLUMNS)}
      FROM wiki_claims
      WHERE claim_id = ${claimId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listClaimsByIds = Effect.fn("WikiStore.listClaimsByIds")(function* (
  claimIds: ReadonlyArray<string>,
) {
  if (claimIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(CLAIM_COLUMNS)}
      FROM wiki_claims
      WHERE ${sql.in("claim_id", claimIds)}
    `;
});

export const listAppliedClaims = Effect.fn("WikiStore.listAppliedClaims")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(CLAIM_COLUMNS)}
      FROM wiki_claims
      WHERE suite_id = ${suiteId} AND state = 'applied'
      ORDER BY page_id, marker, claim_id
    `;
});

export const listAppliedClaimsForPage = Effect.fn("WikiStore.listAppliedClaimsForPage")(function* (
  pageId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(CLAIM_COLUMNS)}
      FROM wiki_claims
      WHERE page_id = ${pageId} AND state = 'applied'
      ORDER BY marker, claim_id
    `;
});

export const countAppliedSources = Effect.fn("WikiStore.countAppliedSources")(function* (
  suiteId: SuiteId,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly pageId: string; readonly count: number }>`
      SELECT page_id AS "pageId", COUNT(DISTINCT source_kind || ':' || source_ref) AS "count"
      FROM wiki_claims
      WHERE suite_id = ${suiteId} AND state = 'applied' AND page_id IS NOT NULL
      GROUP BY page_id
    `;
  return new Map(rows.map((row) => [row.pageId, row.count]));
});

export const readRun = Effect.fn("WikiStore.readRun")(function* (suiteId: SuiteId, runId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiRunRow>`
      SELECT ${sql.literal(RUN_COLUMNS)}
      FROM wiki_runs
      WHERE suite_id = ${suiteId} AND run_id = ${runId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listRuns = Effect.fn("WikiStore.listRuns")(function* (
  suiteId: SuiteId,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiRunRow>`
      SELECT ${sql.literal(RUN_COLUMNS)}
      FROM wiki_runs
      WHERE suite_id = ${suiteId}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${limit}
    `;
});

export const listAllRuns = Effect.fn("WikiStore.listAllRuns")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiRunRow>`
      SELECT ${sql.literal(RUN_COLUMNS)}
      FROM wiki_runs
      WHERE suite_id = ${suiteId}
      ORDER BY created_at, rowid
    `;
});

export const claimedRun = Effect.fn("WikiStore.claimedRun")(function* (suiteId: SuiteId) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiRunRow>`
      SELECT ${sql.literal(RUN_COLUMNS)}
      FROM wiki_runs
      WHERE suite_id = ${suiteId} AND state = 'claimed'
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const callsOnDate = Effect.fn("WikiStore.callsOnDate")(function* (
  suiteId: SuiteId,
  localDate: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly calls: number }>`
      SELECT COALESCE(SUM(calls), 0) AS "calls"
      FROM wiki_runs
      WHERE suite_id = ${suiteId} AND local_date = ${localDate}
    `;
  return rows[0]?.calls ?? 0;
});

export const failStaleClaims = Effect.fn("WikiStore.failStaleClaims")(function* (input: {
  readonly suiteId: SuiteId;
  readonly before: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs
      SET state = 'failed', summary = 'Interrupted.'
      WHERE suite_id = ${input.suiteId} AND state = 'claimed' AND claimed_at < ${input.before}
    `;
});

export const failAllClaimed = Effect.fn("WikiStore.failAllClaimed")(function* (summary: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs
      SET state = 'failed', summary = ${summary}
      WHERE state = 'claimed'
    `;
});

export const claimRun = Effect.fn("WikiStore.claimRun")(function* (input: {
  readonly runId: string;
  readonly suiteId: SuiteId;
  readonly trigger: string;
  readonly localDate: string;
  readonly epoch: number;
  readonly modelJson: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO wiki_runs (
        run_id, suite_id, kind, trigger, local_date, state, epoch, claimed_at, model_json,
        calls, created_at
      ) VALUES (
        ${input.runId}, ${input.suiteId}, 'ingest', ${input.trigger}, ${input.localDate},
        'claimed', ${input.epoch}, ${input.now}, ${input.modelJson}, 0, ${input.now}
      )
    `;
});

export const reserveCall = Effect.fn("WikiStore.reserveCall")(function* (input: {
  readonly runId: string;
  readonly suiteId: SuiteId;
  readonly localDate: string;
  readonly cap: number;
  readonly scope: "run" | "day";
}) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows =
        input.scope === "run"
          ? yield* sql<{ readonly calls: number }>`
              SELECT calls FROM wiki_runs WHERE run_id = ${input.runId}
            `
          : yield* sql<{ readonly calls: number }>`
              SELECT COALESCE(SUM(calls), 0) AS "calls"
              FROM wiki_runs
              WHERE suite_id = ${input.suiteId} AND local_date = ${input.localDate}
            `;
      if ((rows[0]?.calls ?? 0) >= input.cap) return false;
      yield* sql`
          UPDATE wiki_runs SET calls = calls + 1 WHERE run_id = ${input.runId}
        `;
      return true;
    }),
  );
});

export const addRunInputChars = Effect.fn("WikiStore.addRunInputChars")(function* (input: {
  readonly runId: string;
  readonly chars: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs SET input_chars = input_chars + ${input.chars}
      WHERE run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const insertClaim = Effect.fn("WikiStore.insertClaim")(function* (claim: NewClaim) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO wiki_claims (
        claim_id, suite_id, run_id, source_kind, source_ref, source_version, source_origin,
        source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category,
        state, quote_state, created_at
      ) VALUES (
        ${claim.claimId}, ${claim.suiteId}, ${claim.runId}, ${claim.sourceKind},
        ${claim.sourceRef}, ${claim.sourceVersion}, ${claim.sourceOrigin}, ${claim.sourceAt},
        ${claim.unit}, ${claim.unitHash}, ${claim.quote}, ${claim.text}, ${claim.targetSlug},
        ${claim.targetTitle}, ${claim.targetCategory}, 'pending', 'valid', ${claim.createdAt}
      )
    `;
});

export const upsertSourceState = Effect.fn("WikiStore.upsertSourceState")(function* (input: {
  readonly suiteId: SuiteId;
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly version: string;
  readonly unitsJson: string | null;
  readonly runId: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO wiki_source_state (
        suite_id, source_kind, source_ref, version, units_json, extracted_run_id, extracted_at
      ) VALUES (
        ${input.suiteId}, ${input.sourceKind}, ${input.sourceRef}, ${input.version},
        ${input.unitsJson}, ${input.runId}, ${input.now}
      )
      ON CONFLICT (suite_id, source_kind, source_ref) DO UPDATE SET
        version = excluded.version,
        units_json = excluded.units_json,
        extracted_run_id = excluded.extracted_run_id,
        extracted_at = excluded.extracted_at
    `;
});

export const updateRunPlan = Effect.fn("WikiStore.updateRunPlan")(function* (input: {
  readonly runId: string;
  readonly planJson: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs
      SET plan_json = ${input.planJson}
      WHERE run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const finishRun = Effect.fn("WikiStore.finishRun")(function* (input: {
  readonly runId: string;
  readonly state: string;
  readonly resultJson: string;
  readonly summary: string;
  readonly appliedAt: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs
      SET state = ${input.state},
          result_json = ${input.resultJson},
          summary = ${input.summary},
          applied_at = ${input.appliedAt}
      WHERE run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const failRun = Effect.fn("WikiStore.failRun")(function* (input: {
  readonly runId: string;
  readonly summary: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs
      SET state = 'failed', summary = ${input.summary}
      WHERE run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const setRunState = Effect.fn("WikiStore.setRunState")(function* (input: {
  readonly runId: string;
  readonly state: string;
  readonly planJson?: string | null;
  readonly summary?: string | null;
  readonly appliedAt?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs
      SET state = ${input.state},
          plan_json = COALESCE(${input.planJson ?? null}, plan_json),
          summary = COALESCE(${input.summary ?? null}, summary),
          applied_at = COALESCE(${input.appliedAt ?? null}, applied_at)
      WHERE run_id = ${input.runId}
    `;
});

export const setRunPlanJson = Effect.fn("WikiStore.setRunPlanJson")(function* (input: {
  readonly runId: string;
  readonly planJson: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs SET plan_json = ${input.planJson} WHERE run_id = ${input.runId}
    `;
});

export const insertRunRow = Effect.fn("WikiStore.insertRunRow")(function* (input: {
  readonly runId: string;
  readonly suiteId: SuiteId;
  readonly kind: string;
  readonly trigger: string;
  readonly localDate: string;
  readonly state: string;
  readonly epoch: number;
  readonly resultJson: string | null;
  readonly summary: string;
  readonly undoesRunId: string | null;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO wiki_runs (
        run_id, suite_id, kind, trigger, local_date, state, epoch, claimed_at, calls,
        result_json, summary, undoes_run_id, created_at, applied_at
      ) VALUES (
        ${input.runId}, ${input.suiteId}, ${input.kind}, ${input.trigger}, ${input.localDate},
        ${input.state}, ${input.epoch}, ${input.now}, 0, ${input.resultJson}, ${input.summary},
        ${input.undoesRunId}, ${input.now}, ${input.now}
      )
    `;
});

export const readPageRevision = Effect.fn("WikiStore.readPageRevision")(function* (
  pageId: string,
  revision: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiPageRevisionRow>`
      SELECT page_id AS "pageId", revision, title, category, summary, body, author,
             created_at AS "createdAt"
      FROM wiki_page_revisions
      WHERE page_id = ${pageId} AND revision = ${revision}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const insertPageRevision = Effect.fn("WikiStore.insertPageRevision")(function* (input: {
  readonly pageId: string;
  readonly revision: number;
  readonly suiteId: SuiteId;
  readonly runId: string | null;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly body: string;
  readonly author: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT OR REPLACE INTO wiki_page_revisions (
        page_id, revision, suite_id, run_id, title, category, summary, body, author, created_at
      ) VALUES (
        ${input.pageId}, ${input.revision}, ${input.suiteId}, ${input.runId}, ${input.title},
        ${input.category}, ${input.summary}, ${input.body}, ${input.author}, ${input.now}
      )
    `;
});

export const trimPageRevisions = Effect.fn("WikiStore.trimPageRevisions")(function* (input: {
  readonly pageId: string;
  readonly keep: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      DELETE FROM wiki_page_revisions
      WHERE page_id = ${input.pageId}
        AND revision NOT IN (
          SELECT revision FROM wiki_page_revisions
          WHERE page_id = ${input.pageId}
          ORDER BY revision DESC
          LIMIT ${input.keep}
        )
    `;
});

export const deletePage = Effect.fn("WikiStore.deletePage")(function* (pageId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DELETE FROM wiki_pages WHERE page_id = ${pageId}`;
  yield* sql`DELETE FROM wiki_page_revisions WHERE page_id = ${pageId}`;
});

export const insertPage = Effect.fn("WikiStore.insertPage")(function* (input: {
  readonly pageId: string;
  readonly suiteId: SuiteId;
  readonly slug: string;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly body: string;
  readonly compiledThrough: string;
  readonly updatedBy: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO wiki_pages (
        page_id, suite_id, slug, title, category, summary, body, revision, state,
        compiled_through, updated_at, updated_by, created_at
      ) VALUES (
        ${input.pageId}, ${input.suiteId}, ${input.slug}, ${input.title}, ${input.category},
        ${input.summary}, ${input.body}, 1, 'active', ${input.compiledThrough}, ${input.now},
        ${input.updatedBy}, ${input.now}
      )
    `;
});

export const updatePage = Effect.fn("WikiStore.updatePage")(function* (input: {
  readonly pageId: string;
  readonly title: string;
  readonly category: string;
  readonly summary: string;
  readonly body: string;
  readonly compiledThrough: string;
  readonly updatedBy: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_pages
      SET title = ${input.title},
          category = ${input.category},
          summary = ${input.summary},
          body = ${input.body},
          revision = revision + 1,
          compiled_through = ${input.compiledThrough},
          updated_at = ${input.now},
          updated_by = ${input.updatedBy}
      WHERE page_id = ${input.pageId}
    `;
});

export const updateClaims = Effect.fn("WikiStore.updateClaims")(function* (
  updates: ReadonlyArray<ClaimUpdate>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (const update of updates) {
    yield* sql`
        UPDATE wiki_claims
        SET state = ${update.state},
            page_id = ${update.pageId},
            marker = ${update.marker},
            drop_reason = ${update.dropReason}
        WHERE claim_id = ${update.claimId}
      `;
  }
});

export const updateQuoteStates = Effect.fn("WikiStore.updateQuoteStates")(function* (
  states: ReadonlyArray<{ readonly claimId: string; readonly state: string }>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (const state of states) {
    yield* sql`
        UPDATE wiki_claims SET quote_state = ${state.state} WHERE claim_id = ${state.claimId}
      `;
  }
});

export const setRunUndone = Effect.fn("WikiStore.setRunUndone")(function* (input: {
  readonly runId: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE wiki_runs SET state = 'undone', applied_at = ${input.now}
      WHERE run_id = ${input.runId} AND state = 'applied'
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

export const searchPages = Effect.fn("WikiStore.searchPages")(function* (input: {
  readonly suiteId: SuiteId;
  readonly pattern: string;
  readonly limit: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    readonly slug: string;
    readonly title: string;
    readonly summary: string;
    readonly body: string;
  }>`
      SELECT slug, title, summary, body
      FROM wiki_pages
      WHERE suite_id = ${input.suiteId}
        AND state = 'active'
        AND (
          title LIKE ${input.pattern} ESCAPE '\\'
          OR summary LIKE ${input.pattern} ESCAPE '\\'
          OR body LIKE ${input.pattern} ESCAPE '\\'
        )
      ORDER BY updated_at DESC, slug
      LIMIT ${input.limit}
    `;
});
