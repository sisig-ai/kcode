/**
 * The Suite wiki: extracts claims from a Suite's memory, artifacts, done Kanban cards and finished reports, weaves
 * them into reviewable page plans, and keeps every write behind the Suite's lease.
 */
import {
  type ModelSelection,
  type SuiteId,
  ThreadId,
  type WikiCitation,
  type WikiFinding,
  type WikiIndex,
  type WikiPage,
  type WikiPagePlanOutcome,
  type WikiPagePlanView,
  type WikiPageSummary,
  type WikiRunCounts,
  type WikiRunDetail,
  type WikiRunKind,
  type WikiRunState,
  type WikiRunSummary,
  type WikiRunTrigger,
  type WikiSearchHit,
  suiteScopeId,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import { newestRunOf } from "../rollover/DailyRollover.ts";
import { MODEL_UNSUITABLE_DRIVERS } from "../rollover/modelSelection.ts";
import { localDateOf } from "../rollover/rolloverDay.ts";
import { categoryCounts, type AgentWikiSnapshot } from "./agentView.ts";
import { renderKanbanCardSource } from "./kanbanSource.ts";
import { lintWiki, type CurrentSource, type LintAppliedClaim } from "./lint.ts";
import { markersIn, wikilinksIn } from "./markdown.ts";
import { parsePagePlan, verifyPagePlan, type AppliedClaim, type PendingClaim } from "./plan.ts";
import {
  DEFAULT_WIKI_RULES,
  extractPrompt,
  parseExtractReply,
  weavePrompt,
  type ExtractPromptUnit,
} from "./prompts.ts";
import { verifyQuote } from "./quotes.ts";
import { renderIndex, renderLog, renderStandingOrders } from "./render.ts";
import {
  CLAIM_TEXT_MAX_CHARS,
  PAGE_TITLE_MAX_CHARS,
  SLUG_MAX_CHARS,
  SLUG_PATTERN,
  STANDING_ORDERS_SLUG,
  WIKI_CATEGORIES,
  type Finding,
  type SourceOrigin,
  type Unit,
  type WikiCategory,
} from "./types.ts";
import {
  batchUnits,
  isFinishedReport,
  isSkippedArtifact,
  memoryUnit,
  reportBody,
  reportUnit,
  splitArtifactUnits,
} from "./units.ts";
import * as SuiteWikiSources from "./SuiteWikiSources.ts";
import * as WikiStore from "./WikiStore.ts";
import { SUITE_WIKI_TABLES, suiteWikiScope } from "./WikiTables.ts";

const STALE_CLAIM_MS = 30 * 60_000;

export const runLimits = (
  trigger: string,
  callsBefore: number,
  wiki: Readonly<{
    unattendedDailyCallCap: number;
    unattendedMaxRevisedPages: number;
    unattendedMaxCreatedPages: number;
  }>,
) => {
  if (trigger === "user") {
    return {
      callCap: Number.POSITIVE_INFINITY,
      scope: "run" as const,
      extractBudget: (hasChanged: boolean) => (hasChanged ? Number.POSITIVE_INFINITY : 0),
      maxRevisedPages: Number.POSITIVE_INFINITY,
      maxCreatedPages: Number.POSITIVE_INFINITY,
    };
  }
  const remaining = Math.max(0, wiki.unattendedDailyCallCap - callsBefore);
  return {
    callCap: wiki.unattendedDailyCallCap,
    scope: "day" as const,
    extractBudget: (hasChanged: boolean) => (hasChanged ? Math.floor(remaining / 2) : 0),
    maxRevisedPages: wiki.unattendedMaxRevisedPages,
    maxCreatedPages: wiki.unattendedMaxCreatedPages,
  };
};
const MAX_RUNS = 100;
const MAX_SEARCH_HITS = 20;
const KEPT_REVISIONS = 5;

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

export class SuiteWikiError extends Schema.TaggedError<SuiteWikiError>()("SuiteWikiError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

const isSuiteWikiError = Schema.is(SuiteWikiError);

interface PagePlanRecord {
  slug: string;
  title: string;
  category: string;
  pageId: string | null;
  isNew: boolean;
  baseRevision: number;
  beforeBody: string;
  afterBody: string;
  summary: string;
  used: Array<{ claimId: string; marker: string }>;
  superseded: string[];
  earlier: string[];
  unused: Array<{ claimId: string; reason: string }>;
  findings: Finding[];
  droppedParagraphs: number;
  outcome: WikiPagePlanOutcome;
  problems: string[];
  revisionAfter: number | null;
}

interface RunResult {
  dropped: Array<{ quote: string | null; reason: string }>;
  findings: Finding[];
  pendingUnits: number;
  sourcesRead: number;
  claimsExtracted: number;
  capped: boolean;
  pagesRestored: number;
}

const emptyResult = (): RunResult => ({
  dropped: [],
  findings: [],
  pendingUnits: 0,
  sourcesRead: 0,
  claimsExtracted: 0,
  capped: false,
  pagesRestored: 0,
});

const parsePlans = (json: string | null): PagePlanRecord[] => {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) ? (value as PagePlanRecord[]) : [];
  } catch {
    return [];
  }
};

const parseResult = (json: string | null): RunResult => {
  if (json === null) return emptyResult();
  try {
    const value: unknown = JSON.parse(json);
    if (typeof value !== "object" || value === null) return emptyResult();
    return { ...emptyResult(), ...(value as Partial<RunResult>) };
  } catch {
    return emptyResult();
  }
};

const memoryOrigin = (value: string): SourceOrigin =>
  value === "owner" || value === "coordinator" || value === "member" ? value : "member";

const isCategory = (value: string | null): value is WikiCategory =>
  value !== null && (WIKI_CATEGORIES as ReadonlyArray<string>).includes(value);

const titleFromSlug = (slug: string): string => {
  const words = slug.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const maxIso = (values: ReadonlyArray<string | null>): string | null => {
  let max: string | null = null;
  for (const value of values) {
    if (value === null || value === "") continue;
    if (max === null || value > max) max = value;
  }
  return max;
};

const toFinding = (finding: Finding): WikiFinding => finding;

const toCitation = (row: WikiStore.WikiClaimRow, marker: string): WikiCitation => ({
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

const counted = (count: number, one: string, other: string): string =>
  `${count} ${count === 1 ? one : other}`;

const countsOfRun = (row: WikiStore.WikiRunRow): WikiRunCounts => {
  const plans = parsePlans(row.planJson);
  const result = parseResult(row.resultJson);
  const pending = plans.filter((plan) => plan.outcome === "pending");
  return {
    sources: result.sourcesRead,
    pagesPlanned: pending.length,
    pagesApplied: plans.filter((plan) => plan.outcome === "applied").length,
    pagesRejected: plans.filter((plan) => plan.outcome === "rejected").length,
    pagesRestored: plans.filter((plan) => plan.outcome === "undone").length + result.pagesRestored,
    claimsWaiting: pending.reduce(
      (waiting, plan) => waiting + plan.used.length + plan.unused.length,
      0,
    ),
  };
};

const toRunSummary = (row: WikiStore.WikiRunRow): WikiRunSummary => ({
  runId: row.runId,
  kind: row.kind as WikiRunKind,
  trigger: row.trigger as WikiRunTrigger,
  state: row.state as WikiRunState,
  localDate: row.localDate,
  calls: row.calls,
  createdAt: row.createdAt,
  appliedAt: row.appliedAt,
  summary: row.summary,
  undoesRunId: row.undoesRunId,
  counts: countsOfRun(row),
});

const toPagePlanView = (
  plan: PagePlanRecord,
  claims: ReadonlyMap<string, WikiStore.WikiClaimRow>,
): WikiPagePlanView => ({
  slug: plan.slug,
  title: plan.title,
  category: plan.category,
  pageId: plan.pageId,
  isNew: plan.isNew,
  baseRevision: plan.baseRevision,
  beforeBody: plan.beforeBody,
  afterBody: plan.afterBody,
  summary: plan.summary,
  citations: plan.used.flatMap((used) => {
    const claim = claims.get(used.claimId);
    return claim === undefined ? [] : [toCitation(claim, used.marker)];
  }),
  outcome: plan.outcome,
  problems: plan.problems,
});

interface PageCounts {
  readonly pages: ReadonlyArray<WikiStore.WikiPageRow>;
  readonly summaries: ReadonlyArray<WikiPageSummary>;
  readonly counts: ReadonlyMap<string, number>;
  readonly pendingClaims: number;
  readonly compiledThrough: string | null;
  readonly openConflicts: number;
}

export class SuiteWiki extends Context.Service<
  SuiteWiki,
  {
    readonly index: (suiteId: SuiteId) => Effect.Effect<WikiIndex, SuiteWikiError>;
    readonly readPage: (suiteId: SuiteId, slug: string) => Effect.Effect<WikiPage, SuiteWikiError>;
    readonly search: (
      suiteId: SuiteId,
      query: string,
    ) => Effect.Effect<ReadonlyArray<WikiSearchHit>, SuiteWikiError>;
    readonly agentSnapshot: (suiteId: SuiteId) => Effect.Effect<AgentWikiSnapshot, SuiteWikiError>;
    readonly listRuns: (
      suiteId: SuiteId,
    ) => Effect.Effect<ReadonlyArray<WikiRunSummary>, SuiteWikiError>;
    readonly readRun: (
      suiteId: SuiteId,
      runId: string,
    ) => Effect.Effect<WikiRunDetail, SuiteWikiError>;
    readonly setEnabled: (
      suiteId: SuiteId,
      enabled: boolean,
    ) => Effect.Effect<boolean, SuiteWikiError>;
    /** Claims a run synchronously and returns its id once the extract and weave work is forked. */
    readonly synthesize: (suiteId: SuiteId) => Effect.Effect<string, SuiteWikiError>;
    readonly lint: (
      suiteId: SuiteId,
    ) => Effect.Effect<
      { readonly runId: string; readonly findings: ReadonlyArray<WikiFinding> },
      SuiteWikiError
    >;
    readonly applyRun: (
      suiteId: SuiteId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) => Effect.Effect<WikiRunDetail, SuiteWikiError>;
    readonly rejectRun: (
      suiteId: SuiteId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) => Effect.Effect<WikiRunDetail, SuiteWikiError>;
    readonly undoRun: (suiteId: SuiteId, runId: string) => Effect.Effect<string, SuiteWikiError>;
  }
>()("kcode/wiki/SuiteWiki") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const suites = yield* SuiteService.SuiteService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const scope = yield* Effect.scope;
  const liveRunIds = new Set<string>();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // A claimed row from a previous process has no fiber behind it, so no run can resume it.
  yield* WikiStore.failAllClaimed(SUITE_WIKI_TABLES, "Interrupted by a server restart.").pipe(
    Effect.catchCause((cause) => Effect.logWarning("SuiteWiki.startup-sweep-failed", { cause })),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the server settings." })),
  );

  const fence = <A, E, R>(suiteId: SuiteId, epoch: number, effect: Effect.Effect<A, E, R>) => {
    const scopeId = suiteScopeId(suiteId);
    return controlPlane.withGate(
      scopeId,
      "shared",
    )(
      sql.withTransaction(
        Effect.gen(function* () {
          const writable = yield* controlPlane
            .assertWritable(scopeId)
            .pipe(
              Effect.as(true),
              Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
            );
          if (!writable) return { owned: false as const };
          const lease = yield* controlPlane.get(scopeId);
          const unchanged = Option.match(lease, {
            onNone: () => epoch === 0,
            onSome: (value) => value.epoch === epoch && value.state === "active",
          });
          if (!unchanged) return { owned: false as const };
          return { owned: true as const, value: yield* effect };
        }),
      ),
    );
  };

  const fenceWritable = <A, E, R>(suiteId: SuiteId, effect: Effect.Effect<A, E, R>) => {
    const scopeId = suiteScopeId(suiteId);
    return controlPlane.withGate(
      scopeId,
      "shared",
    )(
      sql.withTransaction(
        Effect.gen(function* () {
          const writable = yield* controlPlane
            .assertWritable(scopeId)
            .pipe(
              Effect.as(true),
              Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
            );
          if (!writable) return { owned: false as const };
          return { owned: true as const, value: yield* effect };
        }),
      ),
    );
  };

  const refresh = suites.refresh.pipe(
    Effect.catchCause((cause) => Effect.logWarning("SuiteWiki.refresh-failed", { cause })),
  );

  const startEpoch = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const scopeId = suiteScopeId(suiteId);
    const writable = yield* controlPlane
      .assertWritable(scopeId)
      .pipe(Effect.as(true), Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }));
    if (!writable) {
      return yield* new SuiteWikiError({ reason: "This Suite is read-only on this machine." });
    }
    const lease = yield* controlPlane.get(scopeId);
    if (Option.isSome(lease)) {
      if (lease.value.state !== "active") {
        return yield* new SuiteWikiError({ reason: "This Suite is moving to another machine." });
      }
      return lease.value.epoch;
    }
    return 0;
  });

  const markMovedAway = Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
    const written = yield* fenceWritable(
      suiteId,
      WikiStore.setRunState({
        scope: suiteWikiScope(suiteId),
        runId,
        state: "failed",
        summary: "This Suite moved to another machine.",
      }),
    ).pipe(Effect.catchCause(() => Effect.succeed({ owned: false as const })));
    if (!written.owned) {
      yield* Effect.logWarning("SuiteWiki.write-refused", { suiteId, runId });
    } else {
      yield* refresh;
    }
  });

  const toSummary = (page: WikiStore.WikiPageRow, sourceCount: number): WikiPageSummary => ({
    pageId: page.pageId,
    slug: page.slug,
    title: page.title,
    category: page.category,
    summary: page.summary,
    revision: page.revision,
    updatedAt: page.updatedAt,
    sourceCount,
    generated: false,
  });

  const listPagesOrFail = Effect.fnUntraced(function* (suiteId: SuiteId) {
    return yield* WikiStore.listActivePages(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki pages." })),
    );
  });

  const countPages = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    pages: ReadonlyArray<WikiStore.WikiPageRow>,
  ) {
    const result = yield* Effect.gen(function* () {
      const counts = yield* WikiStore.countAppliedSources(suiteWikiScope(suiteId));
      const pendingClaims = yield* WikiStore.countPendingClaims(suiteWikiScope(suiteId));
      const summaries = pages.map((page) => toSummary(page, counts.get(page.pageId) ?? 0));
      const openConflicts = pages.reduce(
        (total, page) =>
          total +
          page.body.split("\n").filter((line) => line.trimStart().startsWith("> [!conflict]"))
            .length,
        0,
      );
      return {
        pages,
        summaries,
        counts,
        pendingClaims,
        compiledThrough: maxIso(pages.map((page) => page.compiledThrough)),
        openConflicts,
      };
    }).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki pages." })),
    );
    return result;
  });

  const readPageCounts = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const pages = yield* listPagesOrFail(suiteId);
    return yield* countPages(suiteId, pages);
  });

  const ownerEntries = Effect.fnUntraced(function* (suiteId: SuiteId) {
    const memories = yield* SuiteWikiSources.listMemoryRows(suiteId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the Suite's memories." })),
    );
    return memories
      .filter((memory) => memory.origin === "owner")
      .map((memory) => ({ key: memory.key, text: memory.text, updatedAt: memory.updatedAt }));
  });

  const standingOrdersSummary = (
    entries: ReadonlyArray<{ readonly key: string; readonly updatedAt: string }>,
  ): WikiPageSummary => ({
    pageId: STANDING_ORDERS_SLUG,
    slug: STANDING_ORDERS_SLUG,
    title: "Standing orders",
    category: "overview",
    summary: "Every owner decision, verbatim.",
    revision: 0,
    updatedAt: maxIso(entries.map((entry) => entry.updatedAt)) ?? "",
    sourceCount: entries.length,
    generated: true,
  });

  const indexMarkdownOf = (counts: PageCounts, pendingClaims: number): string =>
    renderIndex({
      pages: counts.summaries,
      categories: [...WIKI_CATEGORIES],
      compiledThrough: counts.compiledThrough,
      pendingClaims,
      openConflicts: counts.openConflicts,
    });

  const index = Effect.fn("SuiteWiki.index")(function* (suiteId: SuiteId) {
    const suite = yield* SuiteWikiSources.readSuiteRow(suiteId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "That Suite no longer exists." })),
    );
    if (suite === null) {
      return yield* new SuiteWikiError({ reason: "That Suite no longer exists." });
    }
    const counts = yield* readPageCounts(suiteId);
    const entries = yield* ownerEntries(suiteId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* readSettings;
    const localDate = localDateOf(
      nowMs,
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    const callsToday = yield* WikiStore.callsOnDate(suiteWikiScope(suiteId), localDate).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const active = yield* WikiStore.claimedRun(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const runs = yield* WikiStore.listAllRuns(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    return {
      enabled: suite.wikiEnabled === 1,
      indexMarkdown: indexMarkdownOf(counts, counts.pendingClaims),
      logMarkdown: renderLog(
        runs.map((run) => ({
          kind: run.kind,
          state: run.state,
          createdAt: run.createdAt,
          summary: run.summary,
          localDate: run.localDate,
        })),
      ),
      pages: [standingOrdersSummary(entries), ...counts.summaries],
      categories: [...WIKI_CATEGORIES],
      pendingClaims: counts.pendingClaims,
      openConflicts: counts.openConflicts,
      compiledThrough: counts.compiledThrough,
      callsToday,
      callCap: settings.wiki.unattendedDailyCallCap,
      activeRunId: active?.runId ?? null,
    };
  });

  const readPage = Effect.fn("SuiteWiki.readPage")(function* (suiteId: SuiteId, slug: string) {
    const counts = yield* readPageCounts(suiteId);
    const entries = yield* ownerEntries(suiteId);
    if (slug === STANDING_ORDERS_SLUG) {
      const body = renderStandingOrders(entries);
      const summary = standingOrdersSummary(entries);
      return {
        ...summary,
        body,
        compiledThrough: "",
        updatedBy: "server",
        citations: [],
        linksTo: wikilinksIn(body),
        linkedFrom: linkedFrom(counts.pages, slug),
      } satisfies WikiPage;
    }
    const page = yield* WikiStore.readPageBySlug(suiteWikiScope(suiteId), slug).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki page." })),
    );
    if (page === null || page.state !== "active") {
      return yield* new SuiteWikiError({ reason: "No wiki page with that name." });
    }
    const applied = yield* WikiStore.listAppliedClaimsForPage(
      suiteWikiScope(suiteId),
      page.pageId,
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki page." })));
    return {
      ...toSummary(page, new Set(applied.map((claim) => claim.sourceRef)).size),
      body: page.body,
      compiledThrough: page.compiledThrough,
      updatedBy: page.updatedBy,
      citations: applied
        .filter((claim) => claim.marker !== null)
        .map((claim) => toCitation(claim, claim.marker!)),
      linksTo: wikilinksIn(page.body),
      linkedFrom: linkedFrom(counts.pages, slug),
    } satisfies WikiPage;
  });

  const linkedFrom = (pages: ReadonlyArray<WikiStore.WikiPageRow>, slug: string): string[] =>
    pages
      .filter((page) => page.slug !== slug && wikilinksIn(page.body).includes(slug))
      .map((page) => page.slug);

  const search = Effect.fn("SuiteWiki.search")(function* (suiteId: SuiteId, query: string) {
    const needle = query.trim();
    if (needle === "") return [];
    const escaped = needle.replace(/[\\%_]/g, (character) => `\\${character}`);
    const rows = yield* WikiStore.searchPages({
      scope: suiteWikiScope(suiteId),
      pattern: `%${escaped}%`,
      limit: MAX_SEARCH_HITS,
    }).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not search the wiki." })));
    const lower = needle.toLowerCase();
    return rows.map((row) => {
      const bodyIndex = row.body.toLowerCase().indexOf(lower);
      if (bodyIndex >= 0) {
        const start = Math.max(0, bodyIndex - 60);
        const end = Math.min(row.body.length, start + 160);
        return {
          slug: row.slug,
          title: row.title,
          snippet: `${start > 0 ? "…" : ""}${row.body.slice(start, end)}${end < row.body.length ? "…" : ""}`,
        };
      }
      const titleMatch = row.title.toLowerCase().indexOf(lower) >= 0;
      const fallback = titleMatch ? row.title : row.summary;
      return {
        slug: row.slug,
        title: row.title,
        snippet: `${fallback.slice(0, 160)}${fallback.length > 160 ? "…" : ""}`,
      };
    });
  });

  const agentSnapshot = Effect.fn("SuiteWiki.agentSnapshot")(function* (suiteId: SuiteId) {
    const suite = yield* SuiteWikiSources.readSuiteRow(suiteId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "That Suite no longer exists." })),
    );
    if (suite === null) {
      return yield* new SuiteWikiError({ reason: "That Suite no longer exists." });
    }
    const counts = yield* readPageCounts(suiteId);
    const entries = yield* ownerEntries(suiteId);
    const applied = yield* WikiStore.listAppliedClaims(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki pages." })),
    );
    const claimsByPage = new Map<string, WikiStore.WikiClaimRow[]>();
    for (const claim of applied) {
      if (claim.pageId === null) continue;
      const group = claimsByPage.get(claim.pageId);
      if (group === undefined) claimsByPage.set(claim.pageId, [claim]);
      else group.push(claim);
    }
    const linksToBySlug = new Map(counts.pages.map((page) => [page.slug, wikilinksIn(page.body)]));
    const linkedFromBySlug = new Map<string, Array<string>>();
    linkedFromBySlug.set(STANDING_ORDERS_SLUG, []);
    for (const page of counts.pages) linkedFromBySlug.set(page.slug, []);
    for (const page of counts.pages) {
      for (const target of linksToBySlug.get(page.slug) ?? []) {
        if (target === page.slug) continue;
        linkedFromBySlug.get(target)?.push(page.slug);
      }
    }
    const pages = counts.pages.map((row) => {
      const pageClaims = claimsByPage.get(row.pageId) ?? [];
      return {
        ...toSummary(row, new Set(pageClaims.map((claim) => claim.sourceRef)).size),
        body: row.body,
        compiledThrough: row.compiledThrough,
        updatedBy: row.updatedBy,
        citations: pageClaims
          .filter((claim) => claim.marker !== null)
          .map((claim) => toCitation(claim, claim.marker!)),
        linksTo: linksToBySlug.get(row.slug) ?? [],
        linkedFrom: linkedFromBySlug.get(row.slug) ?? [],
      } satisfies WikiPage;
    });
    const standingBody = renderStandingOrders(entries);
    const standing: WikiPage = {
      ...standingOrdersSummary(entries),
      body: standingBody,
      compiledThrough: "",
      updatedBy: "server",
      citations: [],
      linksTo: wikilinksIn(standingBody),
      linkedFrom: linkedFromBySlug.get(STANDING_ORDERS_SLUG) ?? [],
    };
    const allPages = [standing, ...pages];
    return {
      enabled: suite.wikiEnabled === 1,
      compiledThrough: counts.compiledThrough,
      pendingClaims: counts.pendingClaims,
      openConflicts: counts.openConflicts,
      categories: categoryCounts(allPages),
      pages: allPages,
    } satisfies AgentWikiSnapshot;
  });

  const listRuns = Effect.fn("SuiteWiki.listRuns")(function* (suiteId: SuiteId) {
    const rows = yield* WikiStore.listRuns(suiteWikiScope(suiteId), MAX_RUNS).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    return rows.map(toRunSummary);
  });

  const readRun = Effect.fn("SuiteWiki.readRun")(function* (suiteId: SuiteId, runId: string) {
    const detail = yield* readRunDetail(suiteId, runId);
    return detail;
  });

  const readRunDetail = Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
    const run = yield* WikiStore.readRun(suiteWikiScope(suiteId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    const plans = parsePlans(run.planJson);
    const result = parseResult(run.resultJson);
    const claimIds = plans.flatMap((plan) => plan.used.map((used) => used.claimId));
    const claims = yield* WikiStore.listClaimsByIds(suiteWikiScope(suiteId), claimIds).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    const claimById = new Map(claims.map((claim) => [claim.claimId, claim]));
    const pendingClaims = yield* WikiStore.countPendingClaims(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    return {
      run: toRunSummary(run),
      pages: plans.map((plan) => toPagePlanView(plan, claimById)),
      dropped: result.dropped,
      findings: result.findings,
      pendingClaims,
      pendingUnits: result.pendingUnits,
    } satisfies WikiRunDetail;
  });

  const setEnabled = Effect.fn("SuiteWiki.setEnabled")(function* (
    suiteId: SuiteId,
    enabled: boolean,
  ) {
    const epoch = yield* startEpoch(suiteId);
    const written = yield* fence(
      suiteId,
      epoch,
      SuiteWikiSources.setWikiEnabled({ suiteId, enabled }),
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not change the wiki." })));
    if (!written.owned) {
      return yield* new SuiteWikiError({ reason: "This Suite moved to another machine." });
    }
    yield* refresh;
    return enabled;
  });

  const synthesize = Effect.fn("SuiteWiki.synthesize")(function* (suiteId: SuiteId) {
    const suite = yield* SuiteWikiSources.readSuiteRow(suiteId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "That Suite no longer exists." })),
    );
    if (suite === null) {
      return yield* new SuiteWikiError({ reason: "That Suite no longer exists." });
    }
    if (suite.archivedAt !== null) {
      return yield* new SuiteWikiError({ reason: "This Suite is archived." });
    }
    if (suite.wikiEnabled !== 1) {
      return yield* new SuiteWikiError({ reason: "The wiki is off for this Suite." });
    }
    const epoch = yield* startEpoch(suiteId);
    const settings = yield* readSettings;
    const modelSelection =
      settings.wiki.synthesisModel.mode === "custom"
        ? yield* customModelSelection(settings.wiki.synthesisModel.modelSelection)
        : yield* coordinatorModelSelection(suite.coordinatorThreadId);
    const now = yield* nowIso;
    const localDate = localDateOf(
      Date.parse(now),
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    const liveClaimed = yield* WikiStore.claimedRun(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
    );
    if (liveClaimed !== null && liveRunIds.has(liveClaimed.runId)) return liveClaimed.runId;
    const staleBefore = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - STALE_CLAIM_MS));
    yield* WikiStore.failStaleClaims({
      scope: suiteWikiScope(suiteId),
      before: staleBefore,
      now,
    }).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })));
    const runId = yield* randomUuidV4;
    const claimed = yield* WikiStore.claimRun({
      scope: suiteWikiScope(suiteId),
      runId,
      trigger: "user",
      localDate,
      epoch,
      modelJson: encodeJson(modelSelection),
      now,
    }).pipe(Effect.as(true), Effect.catchTags({ SqlError: () => Effect.succeed(false) }));
    if (!claimed) {
      const existing = yield* WikiStore.claimedRun(suiteWikiScope(suiteId)).pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
      );
      if (existing !== null) return existing.runId;
      return yield* new SuiteWikiError({ reason: "Could not start the wiki run." });
    }
    liveRunIds.add(runId);
    yield* processRun({
      runId,
      suiteId,
      epoch,
      modelSelection,
      coordinatorThreadId: suite.coordinatorThreadId,
    }).pipe(
      Effect.catchCause((cause) => failRunFromCause({ suiteId, runId, cause })),
      Effect.ensuring(
        Effect.sync(() => {
          liveRunIds.delete(runId);
        }),
      ),
      Effect.forkIn(scope),
    );
    return runId;
  });

  const coordinatorModelSelection = Effect.fnUntraced(function* (threadId: string) {
    const records = yield* projections
      .getThreadProjection(ThreadId.make(threadId))
      .pipe(Effect.orElseSucceed(() => null));
    const latest = records === null ? null : newestRunOf(records.runs);
    const modelSelection = latest?.modelSelection;
    if (modelSelection === undefined) {
      return yield* new SuiteWikiError({
        reason: "The Suite's chat has no model yet, so the wiki cannot run.",
      });
    }
    const available = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
    const driver = available.find(
      (provider) => provider.instanceId === modelSelection.instanceId,
    )?.driver;
    if (driver !== undefined && MODEL_UNSUITABLE_DRIVERS.has(driver)) {
      return yield* new SuiteWikiError({
        reason: "The Suite's chat model cannot answer, so the wiki cannot run.",
      });
    }
    return modelSelection;
  });

  const customModelSelection = Effect.fnUntraced(function* (selection: ModelSelection) {
    const available = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
    const provider = available.find((candidate) => candidate.instanceId === selection.instanceId);
    if (provider === undefined || provider.enabled !== true) {
      return yield* new SuiteWikiError({
        reason: `The custom wiki model's provider (${selection.instanceId}) is off or missing. Pick another model in Settings → Wiki.`,
      });
    }
    if (MODEL_UNSUITABLE_DRIVERS.has(provider.driver)) {
      return yield* new SuiteWikiError({
        reason:
          "The custom wiki model's provider cannot answer text requests. Pick another model in Settings → Wiki.",
      });
    }
    const model = provider.models.find((candidate) => candidate.slug === selection.model);
    if (model?.supportsTextGeneration === false) {
      return yield* new SuiteWikiError({
        reason: `The custom wiki model (${selection.model}) cannot answer text requests. Pick another model in Settings → Wiki.`,
      });
    }
    return selection;
  });

  const failRunFromCause = Effect.fnUntraced(function* (input: {
    readonly suiteId: SuiteId;
    readonly runId: string;
    readonly cause: Cause.Cause<unknown>;
  }) {
    const summary = Option.match(Cause.findErrorOption(input.cause), {
      onNone: () => "The wiki run failed.",
      onSome: (error) => (isSuiteWikiError(error) ? error.reason : "The wiki run failed."),
    });
    yield* Effect.logWarning("SuiteWiki.run-failed", {
      suiteId: input.suiteId,
      runId: input.runId,
      cause: input.cause,
    });
    const written = yield* fenceWritable(
      input.suiteId,
      WikiStore.failRun({ scope: suiteWikiScope(input.suiteId), runId: input.runId, summary }),
    ).pipe(Effect.catchCause(() => Effect.succeed({ owned: false as const })));
    if (!written.owned) {
      yield* Effect.logWarning("SuiteWiki.write-refused", {
        suiteId: input.suiteId,
        runId: input.runId,
      });
    }
  });

  const askModel = Effect.fn("SuiteWiki.askModel")(function* (input: {
    readonly suiteId: SuiteId;
    readonly runId: string;
    readonly cwd: string;
    readonly prompt: string;
    readonly modelSelection: ModelSelection;
    readonly callTimeoutSeconds: number;
  }) {
    yield* WikiStore.addRunInputChars({
      scope: suiteWikiScope(input.suiteId),
      runId: input.runId,
      chars: input.prompt.length,
    }).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not record the wiki run." })),
    );
    return yield* textGeneration
      .generateAdvice({
        cwd: input.cwd,
        prompt: input.prompt,
        modelSelection: input.modelSelection,
        timeoutMs: input.callTimeoutSeconds * 1000,
      })
      .pipe(
        // Backstop sits above the adapter timeout so the adapter's own error wins.
        Effect.timeout(Duration.seconds(input.callTimeoutSeconds + 20)),
        Effect.map((result) => ({ ok: true as const, text: result.advice })),
        Effect.catchTags({
          TextGenerationError: (error) =>
            Effect.succeed({
              ok: false as const,
              problem: /timed out/i.test(error.detail)
                ? "The model call timed out."
                : "The model call failed.",
            }),
          TimeoutError: () =>
            Effect.succeed({ ok: false as const, problem: "The model call timed out." }),
        }),
      );
  });

  const resolveCwd = Effect.fnUntraced(function* (threadId: string) {
    const records = yield* projections
      .getThreadProjection(ThreadId.make(threadId))
      .pipe(Effect.orElseSucceed(() => null));
    if (records === null) return NodeOS.homedir();
    if (records.thread.worktreePath !== null) return records.thread.worktreePath;
    const project = yield* projects
      .get(records.thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.match(project, {
      onNone: () => NodeOS.homedir(),
      onSome: (value) => value.workspaceRoot,
    });
  });

  const rewrittenPrompt = (prompt: string, problem: string): string =>
    `${prompt}\n\nYour previous reply was rejected: ${problem} Reply again with exactly one JSON object and nothing else.`;

  const processRun = Effect.fn("SuiteWiki.run")(function* (input: {
    readonly runId: string;
    readonly suiteId: SuiteId;
    readonly epoch: number;
    readonly modelSelection: ModelSelection;
    readonly coordinatorThreadId: string;
  }) {
    const suiteId = input.suiteId;
    const run = yield* WikiStore.readRun(suiteWikiScope(suiteId), input.runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) return;
    const localDate = run.localDate;
    const settings = yield* readSettings;
    const wiki = settings.wiki;
    const cwd = yield* resolveCwd(input.coordinatorThreadId);
    const nowAtStart = yield* nowIso;

    const memories = yield* SuiteWikiSources.listMemoryRows(suiteId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the Suite's memories." })),
    );
    const artifacts = (yield* SuiteWikiSources.listArtifactRows(suiteId).pipe(
      Effect.mapError(
        () => new SuiteWikiError({ reason: "Could not read the Suite's artifacts." }),
      ),
    )).filter((artifact) => !isSkippedArtifact(artifact.name, []));
    const kanbanCards = yield* SuiteWikiSources.listDoneKanbanCards(suiteId).pipe(
      Effect.mapError(
        () => new SuiteWikiError({ reason: "Could not read the Suite's Kanban cards." }),
      ),
    );
    const reportRows = (yield* SuiteWikiSources.listReportRows(input.coordinatorThreadId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the Suite's reports." })),
    )).filter(
      (report): report is SuiteWikiSources.WikiReportRow & { readonly text: string } =>
        report.text !== null && isFinishedReport(report.text),
    );
    const states = yield* WikiStore.listSourceStates(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki state." })),
    );
    const stateByKey = new Map(
      states.map((state) => [`${state.sourceKind}:${state.sourceRef}`, state]),
    );

    const memoryUnits: Array<{ unit: Unit; changed: boolean }> = memories.map((memory) => {
      const meta = {
        sourceKind: "memory" as const,
        sourceRef: memory.key,
        sourceVersion: memory.updatedAt,
        sourceOrigin: memoryOrigin(memory.origin),
        sourceAt: memory.updatedAt,
      };
      const unit = memoryUnit(meta, memory.key, memory.text);
      const state = stateByKey.get(`memory:${memory.key}`);
      return { unit, changed: state === undefined || state.version !== meta.sourceVersion };
    });

    const artifactUnits: Array<{ unit: Unit; changed: boolean }> = [];
    for (const artifact of artifacts) {
      const meta = {
        sourceKind: "artifact" as const,
        sourceRef: artifact.name,
        sourceVersion: String(artifact.revision),
        sourceOrigin: (artifact.updatedByThreadId === input.coordinatorThreadId
          ? "coordinator"
          : "member") as SourceOrigin,
        sourceAt: artifact.updatedAt,
      };
      const state = stateByKey.get(`artifact:${artifact.name}`);
      const extracted = new Set(
        parseUnitsJson(state?.unitsJson ?? null).map((entry) => entry.hash),
      );
      for (const unit of splitArtifactUnits(meta, artifact.content)) {
        artifactUnits.push({ unit, changed: state === undefined || !extracted.has(unit.hash) });
      }
    }

    const kanbanUnits: Array<{ unit: Unit; changed: boolean }> = [];
    for (const card of kanbanCards) {
      const meta = {
        sourceKind: "kanban" as const,
        sourceRef: card.cardKey,
        sourceVersion: card.updatedAt,
        sourceOrigin: (card.createdByThreadId === input.coordinatorThreadId
          ? "coordinator"
          : "member") as SourceOrigin,
        sourceAt: card.updatedAt,
      };
      const state = stateByKey.get(`kanban:${card.cardKey}`);
      const extracted = new Set(
        parseUnitsJson(state?.unitsJson ?? null).map((entry) => entry.hash),
      );
      const rendered = renderKanbanCardSource(card, card.artifactNames, card.comments);
      for (const unit of splitArtifactUnits(meta, rendered)) {
        kanbanUnits.push({ unit, changed: state === undefined || !extracted.has(unit.hash) });
      }
    }

    const reportUnits: Array<{ unit: Unit; changed: boolean }> = reportRows.map((report) => {
      const meta = {
        sourceKind: "report" as const,
        sourceRef: report.messageId,
        sourceVersion: report.messageId,
        sourceOrigin: "member" as const,
        sourceAt: report.createdAt,
      };
      return {
        unit: reportUnit(meta, reportBody(report.text)),
        changed: stateByKey.get(`report:${report.messageId}`) === undefined,
      };
    });

    const allUnitEntries = [...memoryUnits, ...artifactUnits, ...kanbanUnits, ...reportUnits];
    const sourcesRead = memories.length + artifacts.length + kanbanCards.length + reportRows.length;
    let capped = false;
    const result = emptyResult();
    result.sourcesRead = sourcesRead;
    const dropped: Array<{ quote: string | null; reason: string }> = [];
    const findings: Finding[] = [];

    const counts = yield* countPages(suiteId, yield* listPagesOrFail(suiteId));
    const indexMarkdown = indexMarkdownOf(counts, counts.pendingClaims);
    const entries = yield* ownerEntries(suiteId);

    const changedUnits = allUnitEntries.filter((entry) => entry.changed).map((entry) => entry.unit);
    const callsBefore = yield* WikiStore.callsOnDate(suiteWikiScope(suiteId), localDate).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const limits = runLimits(run.trigger, callsBefore, wiki);
    const extractBudget = limits.extractBudget(changedUnits.length > 0);
    let extractUsed = 0;
    let claimsExtracted = 0;

    const reserve = () =>
      WikiStore.reserveCall(suiteWikiScope(suiteId), {
        runId: input.runId,
        localDate,
        cap: limits.callCap,
        scope: limits.scope,
      }).pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not reserve a model call." })),
      );

    const extractBatches = batchUnits(changedUnits, wiki.extractBatchMaxChars);
    for (const batch of extractBatches) {
      if (extractUsed >= extractBudget) break;
      if (!(yield* reserve())) {
        capped = true;
        break;
      }
      extractUsed += 1;
      const labelled = batch.map((unit, index) => ({ id: `u${index + 1}`, unit }));
      const promptUnits: ExtractPromptUnit[] = labelled.map(({ id, unit }) => ({
        id,
        kind: unit.sourceKind,
        ref: unit.sourceRef,
        path: unit.path,
        text: unit.text,
      }));
      const prompt = extractPrompt({
        units: promptUnits,
        indexMarkdown,
        rules: DEFAULT_WIKI_RULES,
        customInstructions: wiki.customInstructions,
      });
      const reply = yield* askModel({
        runId: input.runId,
        suiteId,
        cwd,
        prompt,
        modelSelection: input.modelSelection,
        callTimeoutSeconds: wiki.callTimeoutSeconds,
      });
      if (!reply.ok) {
        return yield* new SuiteWikiError({ reason: reply.problem });
      }
      const ids = labelled.map((entry) => entry.id);
      let parsed = parseExtractReply(reply.text, ids);
      if (!parsed.ok) {
        const retried = yield* reserve();
        if (!retried) {
          capped = true;
          break;
        }
        extractUsed += 1;
        const retryReply = yield* askModel({
          runId: input.runId,
          suiteId,
          cwd,
          prompt: rewrittenPrompt(prompt, parsed.problem),
          modelSelection: input.modelSelection,
          callTimeoutSeconds: wiki.callTimeoutSeconds,
        });
        if (!retryReply.ok) {
          return yield* new SuiteWikiError({ reason: retryReply.problem });
        }
        parsed = parseExtractReply(retryReply.text, ids);
        if (!parsed.ok) continue;
      }
      const unitById = new Map(labelled.map(({ id, unit }) => [id, unit]));
      const claimsToInsert: WikiStore.NewClaim[] = [];
      const createdAt = yield* nowIso;
      for (const [id, unitResult] of parsed.units) {
        const entry = unitById.get(id);
        if (entry === undefined) continue;
        if ("nothingDurable" in unitResult) continue;
        for (const claim of unitResult.claims) {
          const verdict = verifyQuote(claim.quote, entry.text);
          if (!verdict.ok) {
            dropped.push({ quote: claim.quote, reason: verdict.reason });
            continue;
          }
          const text = claim.text.trim();
          if (text === "") {
            dropped.push({ quote: claim.quote, reason: "empty_text" });
            continue;
          }
          const slug = claim.newPage?.slug ?? claim.target;
          if (slug === undefined || !SLUG_PATTERN.test(slug) || slug.length > SLUG_MAX_CHARS) {
            dropped.push({ quote: claim.quote, reason: "invalid_target" });
            continue;
          }
          const title = claim.newPage?.title ?? null;
          const category = claim.newPage?.category ?? null;
          claimsToInsert.push({
            claimId: yield* randomUuidV4,
            runId: input.runId,
            sourceKind: entry.sourceKind,
            sourceRef: entry.sourceRef,
            sourceVersion: entry.sourceVersion,
            sourceOrigin: entry.sourceOrigin,
            sourceAt: entry.sourceAt,
            unit: entry.path,
            unitHash: entry.hash,
            quote: claim.quote,
            text: text.slice(0, CLAIM_TEXT_MAX_CHARS),
            targetSlug: slug,
            targetTitle: title !== null && title.length <= PAGE_TITLE_MAX_CHARS ? title : null,
            targetCategory: isCategory(category) ? category : null,
            createdAt,
          });
        }
      }
      const batchStates = new Map<
        string,
        {
          sourceKind: string;
          sourceRef: string;
          version: string;
          units: Array<{ path: string | null; hash: string; chars: number }>;
        }
      >();
      for (const unit of batch) {
        const key = `${unit.sourceKind}:${unit.sourceRef}`;
        const current = batchStates.get(key);
        const hashes = [{ path: unit.path, hash: unit.hash, chars: unit.text.length }];
        if (current === undefined) {
          batchStates.set(key, {
            sourceKind: unit.sourceKind,
            sourceRef: unit.sourceRef,
            version: unit.sourceVersion,
            units: hashes,
          });
        } else {
          current.units.push(...hashes);
          current.version = unit.sourceVersion;
        }
      }
      const committed = yield* fence(
        suiteId,
        input.epoch,
        Effect.gen(function* () {
          for (const claim of claimsToInsert) {
            yield* WikiStore.insertClaim(suiteWikiScope(suiteId), claim);
          }
          for (const state of batchStates.values()) {
            if (state.sourceKind !== "artifact" && state.sourceKind !== "kanban") continue;
            const previous = stateByKey.get(`${state.sourceKind}:${state.sourceRef}`);
            const union = parseUnitsJson(previous?.unitsJson ?? null);
            const seen = new Set(union.map((entry) => entry.hash));
            for (const entry of state.units) {
              if (seen.has(entry.hash)) continue;
              union.push(entry);
              seen.add(entry.hash);
            }
            state.units = union;
          }
          for (const state of batchStates.values()) {
            yield* WikiStore.upsertSourceState({
              scope: suiteWikiScope(suiteId),
              sourceKind: state.sourceKind,
              sourceRef: state.sourceRef,
              version: state.version,
              unitsJson:
                state.sourceKind === "artifact" || state.sourceKind === "kanban"
                  ? encodeJson(state.units)
                  : null,
              runId: input.runId,
              now: createdAt,
            });
          }
        }),
      ).pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not store the extracted claims." }),
        ),
      );
      if (!committed.owned) {
        yield* markMovedAway(suiteId, input.runId);
        return;
      }
      for (const state of batchStates.values()) {
        stateByKey.set(`${state.sourceKind}:${state.sourceRef}`, {
          sourceKind: state.sourceKind,
          sourceRef: state.sourceRef,
          version: state.version,
          unitsJson:
            state.sourceKind === "artifact" || state.sourceKind === "kanban"
              ? encodeJson(state.units)
              : null,
        });
      }
      claimsExtracted += claimsToInsert.length;
      if (claimsToInsert.length > 0) yield* refresh;
    }

    const plans: PagePlanRecord[] = [];
    const pendingClaims = yield* WikiStore.listPendingClaims(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki claims." })),
    );
    const bySlug = new Map<string, WikiStore.WikiClaimRow[]>();
    for (const claim of pendingClaims) {
      if (claim.targetSlug === STANDING_ORDERS_SLUG) continue;
      const group = bySlug.get(claim.targetSlug);
      if (group === undefined) bySlug.set(claim.targetSlug, [claim]);
      else group.push(claim);
    }
    const pageBySlug = new Map(counts.pages.map((page) => [page.slug, page]));
    const ranked = [...bySlug.entries()].sort((left, right) => right[1].length - left[1].length);
    let revisedPages = 0;
    let createdPages = 0;

    for (const [slug, slugClaims] of ranked) {
      const existing = pageBySlug.get(slug) ?? null;
      if (existing !== null && revisedPages >= limits.maxRevisedPages) continue;
      if (existing === null && createdPages >= limits.maxCreatedPages) continue;
      if (!(yield* reserve())) {
        capped = true;
        break;
      }
      const first = slugClaims[0]!;
      const title = existing?.title ?? first.targetTitle ?? titleFromSlug(slug);
      const category =
        existing?.category ??
        (isCategory(first.targetCategory) ? first.targetCategory : ("open" as const));
      const beforeBody = existing?.body ?? "";
      const labelledNext: PendingClaim[] = slugClaims.map((claim, index) => ({
        label: `c${index + 1}`,
        claimId: claim.claimId,
        sourceKind: claim.sourceKind as PendingClaim["sourceKind"],
        sourceRef: claim.sourceRef,
        sourceVersion: claim.sourceVersion,
        sourceOrigin: claim.sourceOrigin as PendingClaim["sourceOrigin"],
        sourceAt: claim.sourceAt,
        quote: claim.quote,
        text: claim.text,
      }));
      const appliedRows =
        existing === null
          ? []
          : yield* WikiStore.listAppliedClaimsForPage(
              suiteWikiScope(suiteId),
              existing.pageId,
            ).pipe(
              Effect.mapError(
                () => new SuiteWikiError({ reason: "Could not read the wiki claims." }),
              ),
            );
      const appliedClaims: AppliedClaim[] = appliedRows
        .filter((claim) => claim.marker !== null)
        .map((claim) => ({
          claimId: claim.claimId,
          sourceKind: claim.sourceKind as AppliedClaim["sourceKind"],
          sourceRef: claim.sourceRef,
          sourceVersion: claim.sourceVersion,
          sourceOrigin: claim.sourceOrigin as AppliedClaim["sourceOrigin"],
          sourceAt: claim.sourceAt,
          marker: claim.marker!,
          quote: claim.quote,
          text: claim.text,
        }));
      const nextMarkerNumber =
        1 +
        markersIn(beforeBody).reduce((highest, marker) => {
          const match = /^s(\d+)$/.exec(marker);
          return match === null ? highest : Math.max(highest, Number(match[1]));
        }, 0);
      const prompt = weavePrompt({
        page:
          existing === null
            ? null
            : {
                slug: existing.slug,
                title: existing.title,
                category: existing.category,
                body: existing.body,
                revision: existing.revision,
              },
        ...(existing === null ? { newPage: { slug, title, category } } : {}),
        pending: labelledNext.map((claim) => ({
          label: claim.label,
          text: claim.text,
          quote: claim.quote,
          sourceKind: claim.sourceKind,
          sourceOrigin: claim.sourceOrigin,
          sourceAt: claim.sourceAt,
        })),
        ownerEntries: entries,
        indexMarkdown,
        rules: DEFAULT_WIKI_RULES,
        customInstructions: wiki.customInstructions,
      });
      const reply = yield* askModel({
        runId: input.runId,
        suiteId,
        cwd,
        prompt,
        modelSelection: input.modelSelection,
        callTimeoutSeconds: wiki.callTimeoutSeconds,
      });
      if (!reply.ok) {
        return yield* new SuiteWikiError({ reason: reply.problem });
      }
      let parsed = parsePagePlan(reply.text);
      if (!parsed.ok) {
        const retried = yield* reserve();
        if (!retried) {
          capped = true;
          break;
        }
        const retryReply = yield* askModel({
          runId: input.runId,
          suiteId,
          cwd,
          prompt: rewrittenPrompt(prompt, parsed.problem),
          modelSelection: input.modelSelection,
          callTimeoutSeconds: wiki.callTimeoutSeconds,
        });
        if (!retryReply.ok) {
          return yield* new SuiteWikiError({ reason: retryReply.problem });
        }
        parsed = parsePagePlan(retryReply.text);
      }
      if (existing !== null) revisedPages += 1;
      else createdPages += 1;
      const record: PagePlanRecord = {
        slug,
        title,
        category,
        pageId: existing?.pageId ?? null,
        isNew: existing === null,
        baseRevision: existing?.revision ?? 0,
        beforeBody,
        afterBody: beforeBody,
        summary: existing?.summary ?? "",
        used: [],
        superseded: [],
        earlier: [],
        unused: [],
        findings: [],
        droppedParagraphs: 0,
        outcome: "skipped",
        problems: [],
        revisionAfter: null,
      };
      if (!parsed.ok) {
        record.problems = [parsed.problem];
        plans.push(record);
        continue;
      }
      if (parsed.plan.newPage !== undefined && existing !== null) {
        record.problems = ["The page already exists."];
        plans.push(record);
        continue;
      }
      const verification = verifyPagePlan({
        body: beforeBody,
        plan: {
          pageId: record.pageId,
          ...(parsed.plan.newPage === undefined ? {} : { newPage: parsed.plan.newPage }),
          baseRevision: parsed.plan.baseRevision,
          ...(parsed.plan.summary === undefined ? {} : { summary: parsed.plan.summary }),
          edits: parsed.plan.edits,
          uses: parsed.plan.uses,
          unused: parsed.plan.unused,
        },
        pending: labelledNext,
        applied: appliedClaims,
        nextMarkerNumber,
      });
      record.findings = verification.findings;
      if (parsed.plan.summary !== undefined) record.summary = parsed.plan.summary;
      if (verification.ok) {
        record.afterBody = verification.body;
        record.used = verification.used;
        record.superseded = verification.superseded.map((claim) => claim.claimId);
        record.earlier = verification.earlier.map((claim) => claim.claimId);
        record.unused = verification.unused;
        record.droppedParagraphs = verification.droppedParagraphs.length;
        record.outcome = "pending";
      } else {
        record.problems = [verification.reason];
      }
      plans.push(record);
    }

    findings.push(...plans.flatMap((plan) => plan.findings));
    const pendingPlans = plans.filter((plan) => plan.outcome === "pending");
    const pendingUnits = countChangedUnits(
      memoryUnits,
      artifactUnits,
      kanbanUnits,
      reportUnits,
      stateByKey,
    );
    const pendingAfter = yield* WikiStore.countPendingClaims(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki claims." })),
    );
    const state: WikiRunState = pendingPlans.length > 0 ? "planned" : "noop";
    const summary = `${counted(sourcesRead, "source", "sources")}, ${counted(pendingPlans.length, "page planned", "pages planned")}, ${counted(pendingAfter, "claim waiting", "claims waiting")}${capped ? "; daily cap reached" : ""}`;
    const finalResult: RunResult = {
      dropped,
      findings,
      pendingUnits,
      sourcesRead,
      claimsExtracted,
      capped,
      pagesRestored: 0,
    };
    const planJson = encodeJson(plans);
    const committed = yield* fence(
      suiteId,
      input.epoch,
      Effect.gen(function* () {
        yield* WikiStore.updateRunPlan({
          scope: suiteWikiScope(suiteId),
          runId: input.runId,
          planJson,
        });
        yield* WikiStore.finishRun({
          scope: suiteWikiScope(suiteId),
          runId: input.runId,
          state,
          resultJson: encodeJson(finalResult),
          summary,
          appliedAt: null,
        });
      }),
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not store the wiki run." })));
    if (!committed.owned) {
      yield* markMovedAway(suiteId, input.runId);
      return;
    }
    yield* refresh;
    yield* Effect.logInfo("SuiteWiki run finished", {
      suiteId,
      runId: input.runId,
      state,
      pendingUnits,
      startedAt: nowAtStart,
    });
  });

  const applyRun = Effect.fn("SuiteWiki.applyRun")(function* (
    suiteId: SuiteId,
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) {
    const run = yield* WikiStore.readRun(suiteWikiScope(suiteId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    if (run.state !== "planned") {
      return yield* new SuiteWikiError({ reason: "This run is not ready to apply." });
    }
    const plans = parsePlans(run.planJson);
    const selected = (plan: PagePlanRecord) =>
      plan.outcome === "pending" && (slugs === undefined || slugs.includes(plan.slug));
    const committed = yield* fence(
      suiteId,
      run.epoch,
      Effect.gen(function* () {
        const now = yield* nowIso;
        for (const plan of plans) {
          if (!selected(plan)) continue;
          const usedRows: WikiStore.WikiClaimRow[] = [];
          let problem: string | null = null;
          if (plan.isNew) {
            const existing = yield* WikiStore.readPageBySlug(suiteWikiScope(suiteId), plan.slug);
            if (existing !== null) problem = "The page changed after this plan was made.";
          } else {
            const page =
              plan.pageId === null
                ? null
                : yield* WikiStore.readPageById(suiteWikiScope(suiteId), plan.pageId);
            if (page === null || page.revision !== plan.baseRevision || page.state !== "active") {
              problem = "The page changed after this plan was made.";
            }
          }
          if (problem === null) {
            for (const used of plan.used) {
              const claim = yield* WikiStore.readClaim(suiteWikiScope(suiteId), used.claimId);
              if (claim === null || claim.state !== "pending") {
                problem = "A cited claim is no longer waiting.";
                break;
              }
              const source = yield* currentSourceOf(suiteId, claim.sourceKind, claim.sourceRef);
              const verdict =
                source === null
                  ? { ok: false as const, reason: "not_found" as const }
                  : verifyQuote(claim.quote, source.text);
              if (!verdict.ok) {
                problem = "A cited source changed after this plan was made.";
                break;
              }
              usedRows.push(claim);
            }
          }
          if (problem !== null) {
            plan.outcome = "skipped";
            plan.problems = [problem];
            continue;
          }
          const currentPage =
            plan.pageId === null
              ? null
              : yield* WikiStore.readPageById(suiteWikiScope(suiteId), plan.pageId);
          const currentApplied =
            plan.pageId === null
              ? []
              : yield* WikiStore.listAppliedClaimsForPage(suiteWikiScope(suiteId), plan.pageId);
          const maxSourceAt = maxIso([
            ...usedRows.map((claim) => claim.sourceAt),
            ...currentApplied.map((claim) => claim.sourceAt),
          ]);
          const compiledThrough = maxSourceAt ?? now;
          const updates: Array<WikiStore.ClaimUpdate> = [];
          if (currentPage !== null) {
            yield* WikiStore.insertPageRevision({
              scope: suiteWikiScope(suiteId),
              pageId: currentPage.pageId,
              revision: currentPage.revision,
              runId,
              title: currentPage.title,
              category: currentPage.category,
              summary: currentPage.summary,
              body: currentPage.body,
              author: currentPage.updatedBy,
              now,
            });
            yield* WikiStore.trimPageRevisions({
              scope: suiteWikiScope(suiteId),
              pageId: currentPage.pageId,
              keep: KEPT_REVISIONS,
            });
            yield* WikiStore.updatePage({
              scope: suiteWikiScope(suiteId),
              pageId: currentPage.pageId,
              title: plan.title,
              category: plan.category,
              summary: plan.summary,
              body: plan.afterBody,
              compiledThrough,
              updatedBy: runId,
              now,
            });
            plan.revisionAfter = currentPage.revision + 1;
          } else {
            const pageId = yield* randomUuidV4;
            yield* WikiStore.insertPage({
              scope: suiteWikiScope(suiteId),
              pageId,
              slug: plan.slug,
              title: plan.title,
              category: plan.category,
              summary: plan.summary,
              body: plan.afterBody,
              compiledThrough,
              updatedBy: runId,
              now,
            });
            plan.pageId = pageId;
            plan.revisionAfter = 1;
          }
          const pageId = plan.pageId!;
          for (const used of plan.used) {
            updates.push({
              claimId: used.claimId,
              state: "applied",
              pageId,
              marker: used.marker,
              dropReason: null,
            });
          }
          for (const claimId of plan.superseded) {
            const claim = currentApplied.find((candidate) => candidate.claimId === claimId);
            updates.push({
              claimId,
              state: "superseded",
              pageId: claim?.pageId ?? pageId,
              marker: claim?.marker ?? null,
              dropReason: null,
            });
          }
          for (const unused of plan.unused) {
            updates.push({
              claimId: unused.claimId,
              state: "dropped",
              pageId: null,
              marker: null,
              dropReason: unused.reason,
            });
          }
          yield* WikiStore.updateClaims(suiteWikiScope(suiteId), updates);
          plan.outcome = "applied";
        }
        const pending = plans.some((plan) => plan.outcome === "pending");
        if (!pending) {
          const applied = plans.some((plan) => plan.outcome === "applied");
          yield* WikiStore.setRunState({
            scope: suiteWikiScope(suiteId),
            runId,
            state: applied ? "applied" : "rejected",
            planJson: encodeJson(plans),
            appliedAt: applied ? now : null,
          });
        } else {
          yield* WikiStore.setRunPlanJson({
            scope: suiteWikiScope(suiteId),
            runId,
            planJson: encodeJson(plans),
          });
        }
      }),
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not apply the wiki run." })));
    if (!committed.owned) {
      yield* markMovedAway(suiteId, runId);
      return yield* new SuiteWikiError({ reason: "This Suite moved to another machine." });
    }
    yield* refresh;
    return yield* readRunDetail(suiteId, runId);
  });

  const rejectRun = Effect.fn("SuiteWiki.rejectRun")(function* (
    suiteId: SuiteId,
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) {
    const run = yield* WikiStore.readRun(suiteWikiScope(suiteId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    if (run.state !== "planned") {
      return yield* new SuiteWikiError({ reason: "This run is not ready to reject." });
    }
    const plans = parsePlans(run.planJson);
    const selected = (plan: PagePlanRecord) =>
      plan.outcome === "pending" && (slugs === undefined || slugs.includes(plan.slug));
    const committed = yield* fence(
      suiteId,
      run.epoch,
      Effect.gen(function* () {
        const now = yield* nowIso;
        for (const plan of plans) {
          if (!selected(plan)) continue;
          plan.outcome = "rejected";
          plan.problems = [];
        }
        const pending = plans.some((plan) => plan.outcome === "pending");
        if (!pending) {
          const applied = plans.some((plan) => plan.outcome === "applied");
          yield* WikiStore.setRunState({
            scope: suiteWikiScope(suiteId),
            runId,
            state: applied ? "applied" : "rejected",
            planJson: encodeJson(plans),
            appliedAt: applied ? now : null,
          });
        } else {
          yield* WikiStore.setRunPlanJson({
            scope: suiteWikiScope(suiteId),
            runId,
            planJson: encodeJson(plans),
          });
        }
      }),
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not reject the wiki run." })));
    if (!committed.owned) {
      yield* markMovedAway(suiteId, runId);
      return yield* new SuiteWikiError({ reason: "This Suite moved to another machine." });
    }
    yield* refresh;
    return yield* readRunDetail(suiteId, runId);
  });

  const undoRun = Effect.fn("SuiteWiki.undoRun")(function* (suiteId: SuiteId, runId: string) {
    const run = yield* WikiStore.readRun(suiteWikiScope(suiteId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    if (run.state !== "applied" || run.kind !== "ingest") {
      return yield* new SuiteWikiError({ reason: "Only an applied run can be undone." });
    }
    const allPlans = parsePlans(run.planJson);
    const plans = allPlans.filter((plan) => plan.outcome === "applied");
    if (plans.length === 0) {
      return yield* new SuiteWikiError({ reason: "This run applied no pages." });
    }
    const moved: string[] = [];
    const missingRevisions: string[] = [];
    for (const plan of plans) {
      const page =
        plan.pageId === null
          ? null
          : yield* WikiStore.readPageById(suiteWikiScope(suiteId), plan.pageId).pipe(
              Effect.mapError(
                () => new SuiteWikiError({ reason: "Could not read the wiki page." }),
              ),
            );
      if (page === null || page.revision !== plan.revisionAfter) {
        moved.push(plan.slug);
        continue;
      }
      if (!plan.isNew) {
        const previous = yield* WikiStore.readPageRevision(
          suiteWikiScope(suiteId),
          page.pageId,
          page.revision - 1,
        ).pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki page." })),
        );
        if (previous === null) missingRevisions.push(plan.slug);
      }
    }
    if (moved.length > 0) {
      return yield* new SuiteWikiError({
        reason: `Cannot undo: ${moved.join(", ")} changed after this run.`,
      });
    }
    if (missingRevisions.length > 0) {
      return yield* new SuiteWikiError({
        reason: `Cannot undo: no earlier revision for ${missingRevisions.join(", ")}.`,
      });
    }
    const settings = yield* readSettings;
    const now = yield* nowIso;
    const localDate = localDateOf(
      Date.parse(now),
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    const undoRunId = yield* randomUuidV4;
    const committed = yield* fence(
      suiteId,
      run.epoch,
      Effect.gen(function* () {
        for (const plan of plans) {
          if (plan.pageId === null) continue;
          const usedClaims = yield* WikiStore.listClaimsByIds(
            suiteWikiScope(suiteId),
            plan.used.map((used) => used.claimId),
          );
          if (plan.isNew) {
            yield* WikiStore.deletePage(suiteWikiScope(suiteId), plan.pageId);
          } else {
            const page = yield* WikiStore.readPageById(suiteWikiScope(suiteId), plan.pageId);
            const previous = yield* WikiStore.readPageRevision(
              suiteWikiScope(suiteId),
              plan.pageId,
              (plan.revisionAfter ?? 1) - 1,
            );
            if (page !== null && previous !== null) {
              yield* WikiStore.insertPageRevision({
                scope: suiteWikiScope(suiteId),
                pageId: page.pageId,
                revision: page.revision,
                runId,
                title: page.title,
                category: page.category,
                summary: page.summary,
                body: page.body,
                author: page.updatedBy,
                now,
              });
              yield* WikiStore.updatePage({
                scope: suiteWikiScope(suiteId),
                pageId: page.pageId,
                title: previous.title,
                category: previous.category,
                summary: previous.summary,
                body: previous.body,
                compiledThrough: page.compiledThrough,
                updatedBy: `undo:${runId}`,
                now,
              });
              yield* WikiStore.trimPageRevisions({
                scope: suiteWikiScope(suiteId),
                pageId: page.pageId,
                keep: KEPT_REVISIONS,
              });
            }
          }
          const updates: Array<WikiStore.ClaimUpdate> = [];
          for (const claim of usedClaims) {
            updates.push({
              claimId: claim.claimId,
              state: "pending",
              pageId: null,
              marker: null,
              dropReason: null,
            });
          }
          for (const claimId of plan.superseded) {
            const claim = yield* WikiStore.readClaim(suiteWikiScope(suiteId), claimId);
            updates.push({
              claimId,
              state: "applied",
              pageId: claim?.pageId ?? plan.pageId,
              marker: claim?.marker ?? null,
              dropReason: null,
            });
          }
          for (const unused of plan.unused) {
            updates.push({
              claimId: unused.claimId,
              state: "pending",
              pageId: null,
              marker: null,
              dropReason: null,
            });
          }
          yield* WikiStore.updateClaims(suiteWikiScope(suiteId), updates);
          plan.outcome = "undone";
        }
        yield* WikiStore.setRunPlanJson({
          scope: suiteWikiScope(suiteId),
          runId,
          planJson: encodeJson(allPlans),
        });
        yield* WikiStore.setRunUndone({ scope: suiteWikiScope(suiteId), runId, now });
        yield* WikiStore.insertRunRow({
          scope: suiteWikiScope(suiteId),
          runId: undoRunId,
          kind: "undo",
          trigger: "user",
          localDate,
          state: "applied",
          epoch: run.epoch,
          resultJson: encodeJson({ pagesRestored: plans.length }),
          summary: `Undid ${runId.slice(0, 8)}: ${counted(plans.length, "page restored", "pages restored")}`,
          undoesRunId: runId,
          now,
        });
      }),
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not undo the wiki run." })));
    if (!committed.owned) {
      yield* markMovedAway(suiteId, runId);
      return yield* new SuiteWikiError({ reason: "This Suite moved to another machine." });
    }
    yield* refresh;
    return undoRunId;
  });

  const lint = Effect.fn("SuiteWiki.lint")(function* (suiteId: SuiteId) {
    const epoch = yield* startEpoch(suiteId);
    const settings = yield* readSettings;
    const now = yield* nowIso;
    const localDate = localDateOf(
      Date.parse(now),
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    const pages = yield* WikiStore.listActivePages(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki pages." })),
    );
    const claims = yield* WikiStore.listAppliedClaims(suiteWikiScope(suiteId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki claims." })),
    );
    const pageById = new Map(pages.map((page) => [page.pageId, page]));
    const applied: LintAppliedClaim[] = claims.flatMap((claim) => {
      const page = claim.pageId === null ? undefined : pageById.get(claim.pageId);
      if (page === undefined) return [];
      return [
        {
          claimId: claim.claimId,
          slug: page.slug,
          marker: claim.marker ?? "",
          quote: claim.quote,
          sourceKind: claim.sourceKind as LintAppliedClaim["sourceKind"],
          sourceRef: claim.sourceRef,
          sourceVersion: claim.sourceVersion,
        },
      ];
    });
    const memoryTexts = new Map(
      (yield* SuiteWikiSources.listMemoryRows(suiteId).pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not read the Suite's memories." }),
        ),
      )).map((row) => [row.key, row]),
    );
    const artifactTexts = new Map(
      (yield* SuiteWikiSources.listArtifactRows(suiteId).pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not read the Suite's artifacts." }),
        ),
      )).map((row) => [row.name, row]),
    );
    const kanbanTexts = new Map(
      (yield* SuiteWikiSources.listDoneKanbanCards(suiteId).pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not read the Suite's Kanban cards." }),
        ),
      )).map((row) => [
        row.cardKey,
        {
          exists: true,
          version: row.updatedAt,
          text: renderKanbanCardSource(row, row.artifactNames, row.comments),
        },
      ]),
    );
    const reportRefs = [
      ...new Set(
        applied.filter((claim) => claim.sourceKind === "report").map((claim) => claim.sourceRef),
      ),
    ];
    const reportTexts = new Map<string, CurrentSource>();
    for (const ref of reportRefs) {
      const row = yield* SuiteWikiSources.readReportText(ref).pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not read the Suite's reports." }),
        ),
      );
      reportTexts.set(
        ref,
        row === null || row.text === null
          ? { exists: false, version: "", text: "" }
          : { exists: true, version: ref, text: reportBody(row.text) },
      );
    }
    const currentSource = (kind: LintAppliedClaim["sourceKind"], ref: string): CurrentSource => {
      if (kind === "memory") {
        const row = memoryTexts.get(ref);
        return row === undefined
          ? { exists: false, version: "", text: "" }
          : {
              exists: true,
              version: row.updatedAt,
              text: `${row.key}: ${row.text}`,
            };
      }
      if (kind === "artifact") {
        const row = artifactTexts.get(ref);
        return row === undefined
          ? { exists: false, version: "", text: "" }
          : { exists: true, version: String(row.revision), text: row.content };
      }
      if (kind === "kanban") {
        return kanbanTexts.get(ref) ?? { exists: false, version: "", text: "" };
      }
      return reportTexts.get(ref) ?? { exists: false, version: "", text: "" };
    };
    const lintResult = lintWiki({
      pages: pages.map((page) => ({
        slug: page.slug,
        body: page.body,
        updatedAt: page.updatedAt,
      })),
      applied,
      currentSource,
      now: DateTime.toDateUtc(DateTime.makeUnsafe(now)),
    });
    const runId = yield* randomUuidV4;
    const committed = yield* fence(
      suiteId,
      epoch,
      Effect.gen(function* () {
        yield* WikiStore.updateQuoteStates(suiteWikiScope(suiteId), lintResult.quoteStates);
        yield* WikiStore.insertRunRow({
          scope: suiteWikiScope(suiteId),
          runId,
          kind: "lint",
          trigger: "user",
          localDate,
          state: "applied",
          epoch,
          resultJson: encodeJson({ findings: lintResult.findings }),
          summary: counted(lintResult.findings.length, "finding", "findings"),
          undoesRunId: null,
          now,
        });
      }),
    ).pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not store the wiki lint." })));
    if (!committed.owned) {
      return yield* new SuiteWikiError({ reason: "This Suite moved to another machine." });
    }
    yield* refresh;
    return { runId, findings: lintResult.findings.map(toFinding) };
  });

  const currentSourceOf = Effect.fnUntraced(function* (
    suiteId: SuiteId,
    kind: string,
    ref: string,
  ) {
    if (kind === "memory") {
      const row = yield* SuiteWikiSources.readMemoryText(suiteId, ref);
      return row === null ? null : { text: `${ref}: ${row.text}` };
    }
    if (kind === "artifact") {
      const row = yield* SuiteWikiSources.readArtifactContent(suiteId, ref);
      return row === null ? null : { text: row.content };
    }
    if (kind === "report") {
      const row = yield* SuiteWikiSources.readReportText(ref);
      return row === null || row.text === null ? null : { text: reportBody(row.text) };
    }
    if (kind === "kanban") {
      const row = yield* SuiteWikiSources.readDoneKanbanCard(suiteId, ref);
      return row === null
        ? null
        : { text: renderKanbanCardSource(row, row.artifactNames, row.comments) };
    }
    return null;
  });

  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.provideService(effect, SqlClient.SqlClient, sql);

  return SuiteWiki.of({
    index: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* withSql(index(suiteId));
    }),
    readPage: Effect.fnUntraced(function* (suiteId: SuiteId, slug: string) {
      return yield* withSql(readPage(suiteId, slug));
    }),
    search: Effect.fnUntraced(function* (suiteId: SuiteId, query: string) {
      return yield* withSql(search(suiteId, query));
    }),
    agentSnapshot: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* withSql(agentSnapshot(suiteId));
    }),
    listRuns: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* withSql(listRuns(suiteId));
    }),
    readRun: Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
      return yield* withSql(readRun(suiteId, runId));
    }),
    setEnabled: Effect.fnUntraced(function* (suiteId: SuiteId, enabled: boolean) {
      return yield* withSql(setEnabled(suiteId, enabled));
    }),
    synthesize: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* withSql(synthesize(suiteId));
    }),
    lint: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* withSql(lint(suiteId));
    }),
    applyRun: Effect.fnUntraced(function* (
      suiteId: SuiteId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      return yield* withSql(applyRun(suiteId, runId, slugs));
    }),
    rejectRun: Effect.fnUntraced(function* (
      suiteId: SuiteId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      return yield* withSql(rejectRun(suiteId, runId, slugs));
    }),
    undoRun: Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
      return yield* withSql(undoRun(suiteId, runId));
    }),
  });
});

interface ExtractedUnitHash {
  readonly path: string | null;
  readonly hash: string;
  readonly chars: number;
}

const parseUnitsJson = (json: string | null): ExtractedUnitHash[] => {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter(
      (entry): entry is ExtractedUnitHash =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { readonly hash?: unknown }).hash === "string",
    );
  } catch {
    return [];
  }
};

const countChangedUnits = (
  memories: ReadonlyArray<{ readonly unit: Unit; readonly changed: boolean }>,
  artifacts: ReadonlyArray<{ readonly unit: Unit; readonly changed: boolean }>,
  kanbanCards: ReadonlyArray<{ readonly unit: Unit; readonly changed: boolean }>,
  reports: ReadonlyArray<{ readonly unit: Unit; readonly changed: boolean }>,
  stateByKey: ReadonlyMap<
    string,
    {
      readonly sourceKind: string;
      readonly sourceRef: string;
      readonly version: string;
      readonly unitsJson: string | null;
    }
  >,
): number => {
  const isChanged = (unit: Unit): boolean => {
    const state = stateByKey.get(`${unit.sourceKind}:${unit.sourceRef}`);
    if (unit.sourceKind === "report") return state === undefined;
    if (unit.sourceKind === "memory")
      return state === undefined || state.version !== unit.sourceVersion;
    if (unit.sourceKind !== "artifact" && unit.sourceKind !== "kanban") return true;
    if (state === undefined || state.unitsJson === null) return true;
    try {
      const value: unknown = JSON.parse(state.unitsJson);
      if (!Array.isArray(value)) return true;
      return !value.some(
        (entry) =>
          typeof entry === "object" &&
          entry !== null &&
          (entry as { readonly hash?: unknown }).hash === unit.hash,
      );
    } catch {
      return true;
    }
  };
  return [...memories, ...artifacts, ...kanbanCards, ...reports].filter((entry) =>
    isChanged(entry.unit),
  ).length;
};

export const layer = Layer.effect(SuiteWiki, make);
