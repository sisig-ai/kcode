/** SQL reads and writes for a wiki scope: pages, revisions, claims, source watermarks, runs. */
import { WikiRunState, type WikiSchedule } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { WikiScope, WikiTables } from "./WikiTables.ts";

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

export interface WikiSourceStateRow {
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly version: string;
  readonly unitsJson: string | null;
}

export interface WikiPageRow {
  readonly pageId: string;
  readonly scopeId: string;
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
  readonly scopeId: string;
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
  readonly scopeId: string;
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

const pageColumnsOf = (scope: WikiScope): string => `
  page_id AS "pageId", ${scope.tables.scopeColumn} AS "scopeId", slug, title, category, summary, body, revision,
  state, compiled_through AS "compiledThrough", updated_at AS "updatedAt",
  updated_by AS "updatedBy", created_at AS "createdAt"
`;

const claimColumnsOf = (scope: WikiScope): string => `
  claim_id AS "claimId", ${scope.tables.scopeColumn} AS "scopeId", run_id AS "runId", source_kind AS "sourceKind",
  source_ref AS "sourceRef", source_version AS "sourceVersion", source_origin AS "sourceOrigin",
  source_at AS "sourceAt", unit, unit_hash AS "unitHash", quote, text,
  target_slug AS "targetSlug", target_title AS "targetTitle",
  target_category AS "targetCategory", state, page_id AS "pageId", marker,
  drop_reason AS "dropReason", quote_state AS "quoteState", created_at AS "createdAt"
`;

const runColumnsOf = (scope: WikiScope): string => `
  run_id AS "runId", ${scope.tables.scopeColumn} AS "scopeId", kind, trigger, local_date AS "localDate", state,
  epoch, claimed_at AS "claimedAt", model_json AS "modelJson", calls,
  plan_json AS "planJson", result_json AS "resultJson", summary,
  undoes_run_id AS "undoesRunId", created_at AS "createdAt", applied_at AS "appliedAt"
`;

const isWikiRunState = Schema.is(WikiRunState);

export const readWikiSummary = Effect.fn("WikiStore.readWikiSummary")(function* (
  scope: WikiScope,
  enabled: boolean,
  schedule: WikiSchedule,
  autoApply: boolean,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    readonly pageCount: number;
    readonly lastRunAt: string | null;
    readonly lastRunState: string | null;
    readonly lastRunSummary: string | null;
    readonly pageUpdatedAt: string | null;
    readonly pendingClaims: number;
  }>`
      SELECT
        (SELECT COUNT(*) FROM ${sql.literal(scope.tables.pages)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'active')
          AS "pageCount",
        (SELECT created_at FROM ${sql.literal(scope.tables.runs)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
          ORDER BY created_at DESC, rowid DESC LIMIT 1) AS "lastRunAt",
        (SELECT state FROM ${sql.literal(scope.tables.runs)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
          ORDER BY created_at DESC, rowid DESC LIMIT 1) AS "lastRunState",
        (SELECT summary FROM ${sql.literal(scope.tables.runs)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
          ORDER BY created_at DESC, rowid DESC LIMIT 1) AS "lastRunSummary",
        (SELECT MAX(updated_at) FROM ${sql.literal(scope.tables.pages)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id})
          AS "pageUpdatedAt",
        (SELECT COUNT(*) FROM ${sql.literal(scope.tables.claims)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'pending')
          AS "pendingClaims"
    `;
  const row = rows[0];
  const pageCount = row?.pageCount ?? 0;
  const lastRunAt = row?.lastRunAt ?? null;
  const lastRunState =
    row?.lastRunState != null && isWikiRunState(row.lastRunState) ? row.lastRunState : null;
  const pageUpdatedAt = row?.pageUpdatedAt ?? null;
  const stampParts = [
    enabled ? "1" : "0",
    schedule,
    autoApply ? "1" : "0",
    pageCount,
    lastRunAt ?? "",
    lastRunState ?? "",
    pageUpdatedAt ?? "",
    row?.pendingClaims ?? 0,
  ];
  if (lastRunState === "claimed") stampParts.push(row?.lastRunSummary ?? "");
  return {
    enabled,
    schedule,
    autoApply,
    pageCount,
    lastRunAt,
    lastRunState,
    stamp: stampParts.join(":"),
  };
});

export const listSourceStates = Effect.fn("WikiStore.listSourceStates")(function* (
  scope: WikiScope,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiSourceStateRow>`
      SELECT source_kind AS "sourceKind", source_ref AS "sourceRef", version,
             units_json AS "unitsJson"
      FROM ${sql.literal(scope.tables.sourceState)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
    `;
});

export const readSourceState = Effect.fn("WikiStore.readSourceState")(function* (
  scope: WikiScope,
  sourceKind: string,
  sourceRef: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiSourceStateRow>`
      SELECT source_kind AS "sourceKind", source_ref AS "sourceRef", version,
             units_json AS "unitsJson"
      FROM ${sql.literal(scope.tables.sourceState)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
        AND source_kind = ${sourceKind} AND source_ref = ${sourceRef}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listActivePages = Effect.fn("WikiStore.listActivePages")(function* (scope: WikiScope) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiPageRow>`
      SELECT ${sql.literal(pageColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.pages)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'active'
      ORDER BY slug
    `;
});

export const readPageBySlug = Effect.fn("WikiStore.readPageBySlug")(function* (
  scope: WikiScope,
  slug: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiPageRow>`
      SELECT ${sql.literal(pageColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.pages)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND slug = ${slug}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const readPageById = Effect.fn("WikiStore.readPageById")(function* (
  scope: WikiScope,
  pageId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiPageRow>`
      SELECT ${sql.literal(pageColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.pages)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND page_id = ${pageId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listPendingClaims = Effect.fn("WikiStore.listPendingClaims")(function* (
  scope: WikiScope,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(claimColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'pending'
      ORDER BY target_slug, created_at, claim_id
    `;
});

export const countPendingClaims = Effect.fn("WikiStore.countPendingClaims")(function* (
  scope: WikiScope,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'pending'
    `;
  return rows[0]?.count ?? 0;
});

export const readClaim = Effect.fn("WikiStore.readClaim")(function* (
  scope: WikiScope,
  claimId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(claimColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND claim_id = ${claimId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listClaimsByIds = Effect.fn("WikiStore.listClaimsByIds")(function* (
  scope: WikiScope,
  claimIds: ReadonlyArray<string>,
) {
  if (claimIds.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(claimColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
        AND ${sql.in("claim_id", claimIds)}
    `;
});

export const listAppliedClaims = Effect.fn("WikiStore.listAppliedClaims")(function* (
  scope: WikiScope,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(claimColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'applied'
      ORDER BY page_id, marker, claim_id
    `;
});

export const listAppliedClaimsForPage = Effect.fn("WikiStore.listAppliedClaimsForPage")(function* (
  scope: WikiScope,
  pageId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiClaimRow>`
      SELECT ${sql.literal(claimColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND page_id = ${pageId}
        AND state = 'applied'
      ORDER BY marker, claim_id
    `;
});

export const countAppliedSources = Effect.fn("WikiStore.countAppliedSources")(function* (
  scope: WikiScope,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly pageId: string; readonly count: number }>`
      SELECT page_id AS "pageId", COUNT(DISTINCT source_kind || ':' || source_ref) AS "count"
      FROM ${sql.literal(scope.tables.claims)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'applied'
        AND page_id IS NOT NULL
      GROUP BY page_id
    `;
  return new Map(rows.map((row) => [row.pageId, row.count]));
});

export const readRun = Effect.fn("WikiStore.readRun")(function* (scope: WikiScope, runId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND run_id = ${runId}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listRuns = Effect.fn("WikiStore.listRuns")(function* (
  scope: WikiScope,
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
      ORDER BY created_at DESC, rowid DESC
      LIMIT ${limit}
    `;
});

export const listAllRuns = Effect.fn("WikiStore.listAllRuns")(function* (scope: WikiScope) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
      ORDER BY created_at, rowid
    `;
});

export const claimedRun = Effect.fn("WikiStore.claimedRun")(function* (scope: WikiScope) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'claimed'
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const readLatestIngestRun = Effect.fn("WikiStore.readLatestIngestRun")(function* (
  scope: WikiScope,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND kind = 'ingest'
      ORDER BY created_at DESC, rowid DESC
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const listPlannedRuns = Effect.fn("WikiStore.listPlannedRuns")(function* (scope: WikiScope) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND state = 'planned'
      ORDER BY created_at, rowid
    `;
});

export const reserveAttempt = Effect.fn("WikiStore.reserveAttempt")(function* (
  scope: WikiScope,
  input: {
    readonly runId: string;
    readonly localDate: string;
    readonly cap: number;
    readonly scope: "run" | "day";
    readonly chars: number;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const runRows = yield* sql<{ readonly state: string; readonly calls: number }>`
          SELECT state, calls FROM ${sql.literal(scope.tables.runs)}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
            AND run_id = ${input.runId}
          LIMIT 1
        `;
      const run = runRows[0];
      if (run === undefined || run.state !== "claimed") return "not_claimed" as const;
      const calls =
        input.scope === "run"
          ? run.calls
          : ((yield* sql<{ readonly calls: number }>`
              SELECT COALESCE(SUM(calls), 0) AS "calls"
              FROM ${sql.literal(scope.tables.runs)}
              WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
                AND local_date = ${input.localDate}
            `)[0]?.calls ?? 0);
      if (calls >= input.cap) return "capped" as const;
      yield* sql`
          UPDATE ${sql.literal(scope.tables.runs)}
          SET calls = calls + 1, input_chars = input_chars + ${input.chars}
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
            AND run_id = ${input.runId} AND state = 'claimed'
        `;
      return "reserved" as const;
    }),
  );
});

export const updateRunSummary = Effect.fn("WikiStore.updateRunSummary")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly summary: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)} SET summary = ${input.summary}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const readDailyRun = Effect.fn("WikiStore.readDailyRun")(function* (
  scope: WikiScope,
  localDate: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiRunRow>`
      SELECT ${sql.literal(runColumnsOf(scope))}
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
        AND kind = 'ingest' AND trigger = 'daily' AND local_date = ${localDate}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const callsOnDate = Effect.fn("WikiStore.callsOnDate")(function* (
  scope: WikiScope,
  localDate: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly calls: number }>`
      SELECT COALESCE(SUM(calls), 0) AS "calls"
      FROM ${sql.literal(scope.tables.runs)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND local_date = ${localDate}
    `;
  return rows[0]?.calls ?? 0;
});

export const failStaleClaims = Effect.fn("WikiStore.failStaleClaims")(function* (input: {
  readonly scope: WikiScope;
  readonly before: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)}
      SET state = 'failed', summary = 'Interrupted.'
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND state = 'claimed' AND claimed_at < ${input.before}
    `;
});

export const failAllClaimed = Effect.fn("WikiStore.failAllClaimed")(function* (
  tables: WikiTables,
  summary: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(tables.runs)}
      SET state = 'failed', summary = ${summary}
      WHERE state = 'claimed'
    `;
});

export const claimRun = Effect.fn("WikiStore.claimRun")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly trigger: string;
  readonly localDate: string;
  readonly epoch: number;
  readonly modelJson: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO ${sql.literal(input.scope.tables.runs)} (
        run_id, ${sql.literal(input.scope.tables.scopeColumn)}, kind, trigger, local_date, state,
        epoch, claimed_at, model_json, calls, created_at
      ) VALUES (
        ${input.runId}, ${input.scope.id}, 'ingest', ${input.trigger}, ${input.localDate},
        'claimed', ${input.epoch}, ${input.now}, ${input.modelJson}, 0, ${input.now}
      )
    `;
});

export const reserveCall = Effect.fn("WikiStore.reserveCall")(function* (
  scope: WikiScope,
  input: {
    readonly runId: string;
    readonly localDate: string;
    readonly cap: number;
    readonly scope: "run" | "day";
  },
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows =
        input.scope === "run"
          ? yield* sql<{ readonly calls: number }>`
              SELECT calls FROM ${sql.literal(scope.tables.runs)}
              WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
                AND run_id = ${input.runId}
            `
          : yield* sql<{ readonly calls: number }>`
              SELECT COALESCE(SUM(calls), 0) AS "calls"
              FROM ${sql.literal(scope.tables.runs)}
              WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
                AND local_date = ${input.localDate}
            `;
      if ((rows[0]?.calls ?? 0) >= input.cap) return false;
      yield* sql`
          UPDATE ${sql.literal(scope.tables.runs)} SET calls = calls + 1
          WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
            AND run_id = ${input.runId}
        `;
      return true;
    }),
  );
});

export const addRunInputChars = Effect.fn("WikiStore.addRunInputChars")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly chars: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)} SET input_chars = input_chars + ${input.chars}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const insertClaim = Effect.fn("WikiStore.insertClaim")(function* (
  scope: WikiScope,
  claim: NewClaim,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO ${sql.literal(scope.tables.claims)} (
        claim_id, ${sql.literal(scope.tables.scopeColumn)}, run_id, source_kind, source_ref,
        source_version, source_origin, source_at, unit, unit_hash, quote, text, target_slug,
        target_title, target_category, state, quote_state, created_at
      ) VALUES (
        ${claim.claimId}, ${scope.id}, ${claim.runId}, ${claim.sourceKind},
        ${claim.sourceRef}, ${claim.sourceVersion}, ${claim.sourceOrigin}, ${claim.sourceAt},
        ${claim.unit}, ${claim.unitHash}, ${claim.quote}, ${claim.text}, ${claim.targetSlug},
        ${claim.targetTitle}, ${claim.targetCategory}, 'pending', 'valid', ${claim.createdAt}
      )
    `;
});

export const upsertSourceState = Effect.fn("WikiStore.upsertSourceState")(function* (input: {
  readonly scope: WikiScope;
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly version: string;
  readonly unitsJson: string | null;
  readonly runId: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      INSERT INTO ${sql.literal(input.scope.tables.sourceState)} (
        ${sql.literal(input.scope.tables.scopeColumn)}, source_kind, source_ref, version,
        units_json, extracted_run_id, extracted_at
      ) VALUES (
        ${input.scope.id}, ${input.sourceKind}, ${input.sourceRef}, ${input.version},
        ${input.unitsJson}, ${input.runId}, ${input.now}
      )
      ON CONFLICT (${sql.literal(input.scope.tables.scopeColumn)}, source_kind, source_ref) DO UPDATE SET
        version = excluded.version,
        units_json = excluded.units_json,
        extracted_run_id = excluded.extracted_run_id,
        extracted_at = excluded.extracted_at
    `;
});

export const updateRunPlan = Effect.fn("WikiStore.updateRunPlan")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly planJson: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)}
      SET plan_json = ${input.planJson}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const finishRun = Effect.fn("WikiStore.finishRun")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly state: string;
  readonly resultJson: string;
  readonly summary: string;
  readonly appliedAt: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)}
      SET state = ${input.state},
          result_json = ${input.resultJson},
          summary = ${input.summary},
          applied_at = ${input.appliedAt}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const failRun = Effect.fn("WikiStore.failRun")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly summary: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)}
      SET state = 'failed', summary = ${input.summary}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId} AND state = 'claimed'
    `;
});

export const setRunState = Effect.fn("WikiStore.setRunState")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly state: string;
  readonly planJson?: string | null;
  readonly summary?: string | null;
  readonly appliedAt?: string | null;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)}
      SET state = ${input.state},
          plan_json = COALESCE(${input.planJson ?? null}, plan_json),
          summary = COALESCE(${input.summary ?? null}, summary),
          applied_at = COALESCE(${input.appliedAt ?? null}, applied_at)
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId}
    `;
});

export const setRunPlanJson = Effect.fn("WikiStore.setRunPlanJson")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly planJson: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)} SET plan_json = ${input.planJson}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId}
    `;
});

export const insertRunRow = Effect.fn("WikiStore.insertRunRow")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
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
      INSERT INTO ${sql.literal(input.scope.tables.runs)} (
        run_id, ${sql.literal(input.scope.tables.scopeColumn)}, kind, trigger, local_date, state,
        epoch, claimed_at, calls, result_json, summary, undoes_run_id, created_at, applied_at
      ) VALUES (
        ${input.runId}, ${input.scope.id}, ${input.kind}, ${input.trigger}, ${input.localDate},
        ${input.state}, ${input.epoch}, ${input.now}, 0, ${input.resultJson}, ${input.summary},
        ${input.undoesRunId}, ${input.now}, ${input.now}
      )
    `;
});

export const readPageRevision = Effect.fn("WikiStore.readPageRevision")(function* (
  scope: WikiScope,
  pageId: string,
  revision: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<WikiPageRevisionRow>`
      SELECT page_id AS "pageId", revision, title, category, summary, body, author,
             created_at AS "createdAt"
      FROM ${sql.literal(scope.tables.revisions)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
        AND page_id = ${pageId} AND revision = ${revision}
      LIMIT 1
    `;
  return rows[0] ?? null;
});

export const insertPageRevision = Effect.fn("WikiStore.insertPageRevision")(function* (input: {
  readonly scope: WikiScope;
  readonly pageId: string;
  readonly revision: number;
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
      INSERT OR REPLACE INTO ${sql.literal(input.scope.tables.revisions)} (
        page_id, revision, ${sql.literal(input.scope.tables.scopeColumn)}, run_id, title, category,
        summary, body, author, created_at
      ) VALUES (
        ${input.pageId}, ${input.revision}, ${input.scope.id}, ${input.runId}, ${input.title},
        ${input.category}, ${input.summary}, ${input.body}, ${input.author}, ${input.now}
      )
    `;
});

export const trimPageRevisions = Effect.fn("WikiStore.trimPageRevisions")(function* (input: {
  readonly scope: WikiScope;
  readonly pageId: string;
  readonly keep: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      DELETE FROM ${sql.literal(input.scope.tables.revisions)}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND page_id = ${input.pageId}
        AND revision NOT IN (
          SELECT revision FROM ${sql.literal(input.scope.tables.revisions)}
          WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
            AND page_id = ${input.pageId}
          ORDER BY revision DESC
          LIMIT ${input.keep}
        )
    `;
});

export const deletePage = Effect.fn("WikiStore.deletePage")(function* (
  scope: WikiScope,
  pageId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      DELETE FROM ${sql.literal(scope.tables.pages)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND page_id = ${pageId}
    `;
  yield* sql`
      DELETE FROM ${sql.literal(scope.tables.revisions)}
      WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id} AND page_id = ${pageId}
    `;
});

export const insertPage = Effect.fn("WikiStore.insertPage")(function* (input: {
  readonly scope: WikiScope;
  readonly pageId: string;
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
      INSERT INTO ${sql.literal(input.scope.tables.pages)} (
        page_id, ${sql.literal(input.scope.tables.scopeColumn)}, slug, title, category, summary,
        body, revision, state, compiled_through, updated_at, updated_by, created_at
      ) VALUES (
        ${input.pageId}, ${input.scope.id}, ${input.slug}, ${input.title}, ${input.category},
        ${input.summary}, ${input.body}, 1, 'active', ${input.compiledThrough}, ${input.now},
        ${input.updatedBy}, ${input.now}
      )
    `;
});

export const updatePage = Effect.fn("WikiStore.updatePage")(function* (input: {
  readonly scope: WikiScope;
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
      UPDATE ${sql.literal(input.scope.tables.pages)}
      SET title = ${input.title},
          category = ${input.category},
          summary = ${input.summary},
          body = ${input.body},
          revision = revision + 1,
          compiled_through = ${input.compiledThrough},
          updated_at = ${input.now},
          updated_by = ${input.updatedBy}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND page_id = ${input.pageId}
    `;
});

export const updateClaims = Effect.fn("WikiStore.updateClaims")(function* (
  scope: WikiScope,
  updates: ReadonlyArray<ClaimUpdate>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (const update of updates) {
    yield* sql`
        UPDATE ${sql.literal(scope.tables.claims)}
        SET state = ${update.state},
            page_id = ${update.pageId},
            marker = ${update.marker},
            drop_reason = ${update.dropReason}
        WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
          AND claim_id = ${update.claimId}
      `;
  }
});

export const updateQuoteStates = Effect.fn("WikiStore.updateQuoteStates")(function* (
  scope: WikiScope,
  states: ReadonlyArray<{ readonly claimId: string; readonly state: string }>,
) {
  const sql = yield* SqlClient.SqlClient;
  for (const state of states) {
    yield* sql`
        UPDATE ${sql.literal(scope.tables.claims)} SET quote_state = ${state.state}
        WHERE ${sql.literal(scope.tables.scopeColumn)} = ${scope.id}
          AND claim_id = ${state.claimId}
      `;
  }
});

export const setRunUndone = Effect.fn("WikiStore.setRunUndone")(function* (input: {
  readonly scope: WikiScope;
  readonly runId: string;
  readonly now: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
      UPDATE ${sql.literal(input.scope.tables.runs)} SET state = 'undone', applied_at = ${input.now}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
        AND run_id = ${input.runId} AND state = 'applied'
    `;
});

export const searchPages = Effect.fn("WikiStore.searchPages")(function* (input: {
  readonly scope: WikiScope;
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
      FROM ${sql.literal(input.scope.tables.pages)}
      WHERE ${sql.literal(input.scope.tables.scopeColumn)} = ${input.scope.id}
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
