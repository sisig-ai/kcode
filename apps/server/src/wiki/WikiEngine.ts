/**
 * The scope-generic wiki compiler: extracts claims from a scope's memory, artifacts, extra sources and
 * reports, weaves them into reviewable page plans, and keeps every write behind the scope's lease.
 */
import {
  type ModelSelection,
  type WikiCitation,
  type WikiFinding,
  type WikiPage,
  type WikiPagePlanView,
  type WikiPageSummary,
  type WikiRunCounts,
  type WikiRunDetail,
  type WikiRunKind,
  type WikiRunState,
  type WikiRunSummary,
  type WikiRunTrigger,
  type WikiSchedule,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { randomUuidV4 } from "@kcode/provider-core/server/randomUuid";
import { MODEL_UNSUITABLE_DRIVERS } from "../rollover/modelSelection.ts";
import { localDateOf } from "../rollover/rolloverDay.ts";
import { categoryCounts, type AgentWikiSnapshot } from "./agentView.ts";
import { lintWiki, type CurrentSource, type LintAppliedClaim } from "./lint.ts";
import { wikilinksIn } from "./markdown.ts";
import { parseExtractReply, truncateUtf8, utf8ByteLength } from "./prompts.ts";
import { verifyQuote } from "./quotes.ts";
import { renderIndex, renderLog, renderStandingOrders } from "./render.ts";
import {
  MAX_PROMPT_BYTES,
  MAX_REPLY_BYTES,
  extractBatches,
  type PagePlanRecord,
  type PromptContext,
  weavePage,
} from "./synthesis.ts";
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
  isSkippedArtifact,
  hashText,
  memoryUnit,
  reportUnit,
  splitArtifactUnits,
  splitLargeUnit,
} from "./units.ts";
import * as WikiStore from "./WikiStore.ts";
import type { WikiScope, WikiTables } from "./WikiTables.ts";

const STALE_CLAIM_MS = 30 * 60_000;
const MAX_MODEL_CONCURRENCY = 4;
const MODEL_CALL_SEMAPHORE = Semaphore.makeUnsafe(MAX_MODEL_CONCURRENCY);
const RETRY_BACKOFF_MS = 50;
const PROGRESS_INTERVAL_MS = 1_000;
const REPAIR_SUFFIX_BYTES = 512;
const REPAIR_PREFIX = "\n\nYour previous reply was rejected: ";
const REPAIR_GUIDANCE =
  " Reply again with the JSON payload only: one JSON object and no prose. When an outer response schema requires an advice string, put the JSON payload inside the advice string.";

const repairSuffix = (problem: string): string => {
  const problemBudget = Math.max(
    0,
    REPAIR_SUFFIX_BYTES - utf8ByteLength(REPAIR_PREFIX) - utf8ByteLength(REPAIR_GUIDANCE),
  );
  return `${REPAIR_PREFIX}${truncateUtf8(problem, problemBudget)}${REPAIR_GUIDANCE}`;
};

interface WikiRunAbort {
  readonly wikiRunAbort: "moved" | "stopped";
}

const abortRun = (reason: WikiRunAbort["wikiRunAbort"]): WikiRunAbort => ({
  wikiRunAbort: reason,
});

const isWikiRunAbort = (value: unknown): value is WikiRunAbort =>
  typeof value === "object" && value !== null && "wikiRunAbort" in value;

interface StoredUnitHash {
  readonly path: string | null;
  readonly hash: string;
  readonly chars: number;
  readonly complete?: boolean;
  readonly origin?: string;
  readonly fingerprint?: string;
}

interface ParsedSourceState {
  readonly state: WikiStore.WikiSourceStateRow;
  readonly entries: ReadonlyArray<StoredUnitHash>;
  readonly hashes: ReadonlySet<string>;
  readonly origin: string | undefined;
  readonly fingerprint: string | undefined;
}

interface CurrentSourceInfo {
  readonly sourceKind: string;
  readonly sourceRef: string;
  readonly version: string;
  readonly origin: string;
  readonly text: string;
  readonly hashes: ReadonlySet<string>;
  readonly legacyHash: string | null;
}

interface LoadedSourceUnits {
  readonly allUnitEntries: ReadonlyArray<{ readonly unit: Unit; readonly changed: boolean }>;
  readonly ownerEntries: ReadonlyArray<{
    readonly key: string;
    readonly text: string;
    readonly updatedAt: string;
  }>;
  readonly sourcesRead: number;
  readonly currentSources: ReadonlyMap<string, CurrentSourceInfo>;
  readonly expectedHashes: ReadonlyMap<string, ReadonlySet<string>>;
  readonly fingerprints: ReadonlyMap<string, string>;
  readonly completionMarks: ReadonlyArray<{
    readonly sourceKind: string;
    readonly sourceRef: string;
    readonly version: string;
  }>;
}

const isStoredUnitHash = (value: unknown): value is StoredUnitHash =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { readonly hash?: unknown }).hash === "string";

const parseStoredUnits = (json: string | null): StoredUnitHash[] => {
  if (json === null) return [];
  try {
    const value: unknown = JSON.parse(json);
    if (!Array.isArray(value)) return [];
    return value.filter(isStoredUnitHash).map((entry) => ({
      path: typeof entry.path === "string" ? entry.path : null,
      hash: entry.hash,
      chars: typeof entry.chars === "number" ? entry.chars : 0,
      ...(entry.complete === true ? { complete: true as const } : {}),
      ...(typeof entry.origin === "string" ? { origin: entry.origin } : {}),
      ...(typeof entry.fingerprint === "string" ? { fingerprint: entry.fingerprint } : {}),
    }));
  } catch {
    return [];
  }
};

const parseSourceState = (state: WikiStore.WikiSourceStateRow): ParsedSourceState => {
  const entries = parseStoredUnits(state.unitsJson);
  const firstOrigin = entries[0]?.origin;
  const uniformOrigin =
    entries.length > 0 && entries.every((entry) => entry.origin === firstOrigin)
      ? firstOrigin
      : undefined;
  const fingerprint = entries.find((entry) => entry.fingerprint !== undefined)?.fingerprint;
  return {
    state,
    entries,
    hashes: new Set(entries.map((entry) => entry.hash)),
    origin: uniformOrigin,
    fingerprint,
  };
};

const stateIsComplete = (entries: ReadonlyArray<StoredUnitHash>): boolean =>
  entries.length > 0 && entries.every((entry) => entry.complete === true);

const sameOriginAuthority = (left: string, right: string): boolean =>
  left === right || (left !== "owner" && right !== "owner");

const entryMatchesOrigin = (entry: StoredUnitHash, origin: string): boolean =>
  entry.origin === undefined || sameOriginAuthority(entry.origin, origin);

const entriesMatchOrigin = (entries: ReadonlyArray<StoredUnitHash>, origin: string): boolean =>
  entries.every((entry) => entryMatchesOrigin(entry, origin));

const unitIsChanged = (unit: Unit, state: ParsedSourceState | undefined): boolean => {
  if (state === undefined) return true;
  if (state.state.unitsJson === null) return state.state.version !== unit.sourceVersion;
  return !state.entries.some(
    (entry) => entry.hash === unit.hash && entryMatchesOrigin(entry, unit.sourceOrigin),
  );
};

const isCurrentClaim = (
  claim: WikiStore.WikiClaimRow,
  currentSources: ReadonlyMap<string, CurrentSourceInfo>,
): boolean => {
  const source = currentSources.get(`${claim.sourceKind}:${claim.sourceRef}`);
  if (source === undefined) return false;
  if (!sameOriginAuthority(source.origin, claim.sourceOrigin)) return false;
  return (
    source.hashes.has(claim.unitHash) ||
    (source.legacyHash !== null && source.legacyHash === claim.unitHash)
  );
};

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
const TERMINAL_SKIP_PROBLEMS: ReadonlySet<string> = new Set([
  "edit_failed",
  "stale_replace",
  "duplicate_headings",
  "too_many_dropped",
]);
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

export interface WikiScopeInfo {
  readonly archived: boolean;
  readonly wikiEnabled: boolean;
  readonly schedule: WikiSchedule;
  readonly autoApply: boolean;
  readonly anchorThreadId: string | null;
}

export type WikiSynthesizeTrigger = "user" | "daily";

export interface WikiSynthesizeOptions {
  readonly trigger?: WikiSynthesizeTrigger;
}

export interface WikiSynthesizeResult {
  readonly runId: string | null;
  readonly started: boolean;
}

export interface WikiExtraSource {
  readonly sourceKind: "kanban" | "report";
  readonly sourceRef: string;
  readonly sourceVersion: string;
  readonly sourceOrigin: SourceOrigin;
  readonly sourceAt: string;
  readonly text: string;
}

export interface WikiScopeAdapter {
  readonly tables: WikiTables;
  readonly noun: string;
  readonly name: string;
  readonly movedAwayReason: string;
  readonly readScope: (scopeId: string) => Effect.Effect<WikiScopeInfo | null, SqlError.SqlError>;
  readonly setEnabledRow: (
    scopeId: string,
    enabled: boolean,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly setScheduleRow: (
    scopeId: string,
    schedule: WikiSchedule,
    autoApply: boolean,
  ) => Effect.Effect<void, SqlError.SqlError>;
  readonly startEpoch: (scopeId: string) => Effect.Effect<number, SuiteWikiError>;
  readonly markMovedAway: (scopeId: string, runId: string) => Effect.Effect<void>;
  readonly fence: <A, E, R>(
    scopeId: string,
    epoch: number,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<
    { readonly owned: false } | { readonly owned: true; readonly value: A },
    E | SqlError.SqlError,
    R
  >;
  readonly fenceWritable: <A, E, R>(
    scopeId: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<
    { readonly owned: false } | { readonly owned: true; readonly value: A },
    E | SqlError.SqlError,
    R
  >;
  readonly refresh: (scopeId: string) => Effect.Effect<void>;
  readonly defaultModelSelection: (
    scopeId: string,
    info: WikiScopeInfo,
  ) => Effect.Effect<ModelSelection, SuiteWikiError>;
  readonly resolveCwd: (scopeId: string, info: WikiScopeInfo) => Effect.Effect<string>;
  readonly listMemories: (
    scopeId: string,
  ) => Effect.Effect<ReadonlyArray<WikiStore.WikiMemoryRow>, SqlError.SqlError>;
  readonly listArtifacts: (
    scopeId: string,
  ) => Effect.Effect<ReadonlyArray<WikiStore.WikiArtifactRow>, SqlError.SqlError>;
  readonly artifactOrigin: (
    artifact: WikiStore.WikiArtifactRow,
    info: WikiScopeInfo,
  ) => SourceOrigin;
  readonly listExtraSources: (
    scopeId: string,
    info: WikiScopeInfo,
  ) => Effect.Effect<ReadonlyArray<WikiExtraSource>, SuiteWikiError>;
  readonly readSourceText: (
    scopeId: string,
    sourceKind: string,
    sourceRef: string,
  ) => Effect.Effect<string | null, SqlError.SqlError>;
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

// Claims a person already undid or rejected stay out of autonomous apply and fresh synthesis until a
// new claim row (new evidence) replaces them. Pending plans still cover their claims until reconciled.
const reviewOwnedClaims = (
  runs: ReadonlyArray<WikiStore.WikiRunRow>,
  exceptRunId: string | null,
): {
  readonly excluded: ReadonlyMap<string, "undone" | "rejected">;
  readonly reviewable: ReadonlySet<string>;
} => {
  const excluded = new Map<string, "undone" | "rejected">();
  const reviewable = new Set<string>();
  for (const run of runs) {
    if (run.kind !== "ingest" || run.runId === exceptRunId) continue;
    for (const plan of parsePlans(run.planJson)) {
      const claimIds = [
        ...plan.used.map((used) => used.claimId),
        ...plan.unused.map((unused) => unused.claimId),
      ];
      if (plan.outcome === "undone") {
        for (const claimId of claimIds) excluded.set(claimId, "undone");
      } else if (plan.outcome === "rejected") {
        for (const claimId of claimIds) {
          if (!excluded.has(claimId)) excluded.set(claimId, "rejected");
        }
      } else if (plan.outcome === "pending") {
        for (const claimId of claimIds) reviewable.add(claimId);
      }
    }
  }
  return { excluded, reviewable };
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
    pagesSkipped: plans.filter((plan) => plan.outcome === "skipped").length,
    claimsWaiting: pending.reduce(
      (waiting, plan) => waiting + plan.used.length + plan.unused.length,
      0,
    ),
    pagesHeld: pending.filter((plan) => plan.heldReason !== undefined).length,
  };
};

const toRunSummary = (row: WikiStore.WikiRunRow): WikiRunSummary => {
  const autoApplied = parsePlans(row.planJson).some((plan) => plan.autoApplied === true);
  return {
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
    ...(autoApplied ? { autoApplied: true } : {}),
    counts: countsOfRun(row),
  };
};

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
  ...(plan.outcome === "pending" && plan.heldReason !== undefined
    ? { heldReason: plan.heldReason }
    : {}),
});

interface PageCounts {
  readonly pages: ReadonlyArray<WikiStore.WikiPageRow>;
  readonly summaries: ReadonlyArray<WikiPageSummary>;
  readonly counts: ReadonlyMap<string, number>;
  readonly pendingClaims: number;
  readonly compiledThrough: string | null;
  readonly openConflicts: number;
}

export const makeWikiEngine = Effect.fn("WikiEngine.make")(function* (adapter: WikiScopeAdapter) {
  const sql = yield* SqlClient.SqlClient;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const scope = yield* Effect.scope;
  const liveRunIds = new Set<string>();

  const scopeOf = (scopeId: string): WikiScope => ({ tables: adapter.tables, id: scopeId });

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // A claimed row from a previous process has no fiber behind it, so no run can resume it.
  yield* WikiStore.failAllClaimed(adapter.tables, "Interrupted by a server restart.").pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning(`${adapter.name}.startup-sweep-failed`, { cause }),
    ),
  );

  const readSettings = settingsService.getSettings.pipe(
    Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the server settings." })),
  );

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

  const listPagesOrFail = Effect.fnUntraced(function* (scopeId: string) {
    return yield* WikiStore.listActivePages(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki pages." })),
    );
  });

  const countPages = Effect.fnUntraced(function* (
    scopeId: string,
    pages: ReadonlyArray<WikiStore.WikiPageRow>,
  ) {
    const result = yield* Effect.gen(function* () {
      const counts = yield* WikiStore.countAppliedSources(scopeOf(scopeId));
      const pendingClaims = yield* WikiStore.countPendingClaims(scopeOf(scopeId));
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

  const readPageCounts = Effect.fnUntraced(function* (scopeId: string) {
    const pages = yield* listPagesOrFail(scopeId);
    return yield* countPages(scopeId, pages);
  });

  const ownerEntries = Effect.fnUntraced(function* (scopeId: string) {
    const memories = yield* adapter
      .listMemories(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `Could not read the ${adapter.noun}'s memories.` }),
        ),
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

  const pendingWorkBySlug = (input: {
    readonly loaded: LoadedSourceUnits;
    readonly pendingClaims: ReadonlyArray<WikiStore.WikiClaimRow>;
    readonly plannedRuns: ReadonlyArray<WikiStore.WikiRunRow>;
    readonly pages: ReadonlyArray<WikiStore.WikiPageRow>;
    readonly epoch: number;
    readonly coverPendingPlans: boolean;
    readonly excludedClaims?: ReadonlyMap<string, string>;
  }) => {
    const pageBySlug = new Map(input.pages.map((page) => [page.slug, page]));
    const pendingById = new Map(input.pendingClaims.map((claim) => [claim.claimId, claim]));
    const covered = new Set<string>();
    if (input.coverPendingPlans) {
      for (const run of input.plannedRuns) {
        if (run.epoch !== input.epoch) continue;
        for (const plan of parsePlans(run.planJson)) {
          if (plan.outcome !== "pending") continue;
          const existing = pageBySlug.get(plan.slug) ?? null;
          const sameBase = plan.isNew
            ? existing === null && plan.baseRevision === 0
            : existing !== null &&
              existing.state === "active" &&
              existing.pageId === plan.pageId &&
              existing.revision === plan.baseRevision;
          if (!sameBase) continue;
          const allUsedCurrent = plan.used.every((used) => {
            const claim = pendingById.get(used.claimId);
            return claim !== undefined && isCurrentClaim(claim, input.loaded.currentSources);
          });
          if (!allUsedCurrent) continue;
          for (const used of plan.used) covered.add(used.claimId);
          for (const unused of plan.unused) covered.add(unused.claimId);
        }
      }
    }
    const bySlug = new Map<string, WikiStore.WikiClaimRow[]>();
    for (const claim of input.pendingClaims) {
      if (claim.targetSlug === STANDING_ORDERS_SLUG) continue;
      if (covered.has(claim.claimId)) continue;
      if (input.excludedClaims?.has(claim.claimId) === true) continue;
      if (!isCurrentClaim(claim, input.loaded.currentSources)) continue;
      const group = bySlug.get(claim.targetSlug);
      if (group === undefined) bySlug.set(claim.targetSlug, [claim]);
      else group.push(claim);
    }
    return { bySlug, pageBySlug };
  };

  const skippedRecord = (input: {
    readonly slug: string;
    readonly claims: ReadonlyArray<WikiStore.WikiClaimRow>;
    readonly existing: WikiStore.WikiPageRow | null;
    readonly problem: string;
  }): PagePlanRecord => {
    const first = input.claims[0];
    const title = input.existing?.title ?? first?.targetTitle ?? titleFromSlug(input.slug);
    const category =
      input.existing?.category ??
      (first !== undefined && isCategory(first.targetCategory) ? first.targetCategory : "open");
    const beforeBody = input.existing?.body ?? "";
    return {
      slug: input.slug,
      title,
      category,
      pageId: input.existing?.pageId ?? null,
      isNew: input.existing === null,
      baseRevision: input.existing?.revision ?? 0,
      beforeBody,
      afterBody: beforeBody,
      summary: input.existing?.summary ?? "",
      used: [],
      superseded: [],
      earlier: [],
      unused: [],
      findings: [],
      droppedParagraphs: 0,
      outcome: "skipped",
      problems: [input.problem],
      revisionAfter: null,
    };
  };

  const loadSourceUnits = Effect.fnUntraced(function* (
    scopeId: string,
    info: WikiScopeInfo,
  ): Effect.fn.Return<LoadedSourceUnits, SuiteWikiError, SqlClient.SqlClient> {
    const memories = yield* adapter
      .listMemories(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `Could not read the ${adapter.noun}'s memories.` }),
        ),
      );
    const artifacts = (yield* adapter
      .listArtifacts(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `Could not read the ${adapter.noun}'s artifacts.` }),
        ),
      )).filter((artifact) => !isSkippedArtifact(artifact.name, []));
    const extraSources = yield* adapter.listExtraSources(scopeId, info);
    const states = yield* WikiStore.listSourceStates(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki state." })),
    );
    const parsedStates = new Map<string, ParsedSourceState>();
    for (const state of states) {
      parsedStates.set(`${state.sourceKind}:${state.sourceRef}`, parseSourceState(state));
    }

    const currentSources = new Map<string, CurrentSourceInfo>();
    const expectedHashes = new Map<string, Set<string>>();
    const fingerprints = new Map<string, string>();
    const completionMarks: Array<{
      readonly sourceKind: string;
      readonly sourceRef: string;
      readonly version: string;
    }> = [];
    const allUnitEntries: Array<{ unit: Unit; changed: boolean }> = [];
    const ownerEntries = memories
      .filter((memory) => memory.origin === "owner")
      .map((memory) => ({ key: memory.key, text: memory.text, updatedAt: memory.updatedAt }));

    for (const memory of memories) {
      const meta = {
        sourceKind: "memory" as const,
        sourceRef: memory.key,
        sourceVersion: memory.updatedAt,
        sourceOrigin: memoryOrigin(memory.origin),
        sourceAt: memory.updatedAt,
      };
      const baseUnit = memoryUnit(meta, memory.key, memory.text);
      const units = splitLargeUnit(baseUnit);
      const key = `memory:${memory.key}`;
      const parsed = parsedStates.get(key);
      const hashes = new Set(units.map((unit) => unit.hash));
      currentSources.set(key, {
        sourceKind: "memory",
        sourceRef: memory.key,
        version: meta.sourceVersion,
        origin: meta.sourceOrigin,
        text: baseUnit.text,
        hashes,
        legacyHash: baseUnit.hash,
      });
      expectedHashes.set(key, hashes);
      for (const unit of units) {
        allUnitEntries.push({ unit, changed: unitIsChanged(unit, parsed) });
      }
    }

    for (const artifact of artifacts) {
      const meta = {
        sourceKind: "artifact" as const,
        sourceRef: artifact.name,
        sourceVersion: String(artifact.revision),
        sourceOrigin: adapter.artifactOrigin(artifact, info),
        sourceAt: artifact.updatedAt,
      };
      const key = `artifact:${artifact.name}`;
      const parsed = parsedStates.get(key);
      const fingerprint = hashText(artifact.content);
      fingerprints.set(key, fingerprint);
      if (
        parsed !== undefined &&
        parsed.state.version === meta.sourceVersion &&
        parsed.fingerprint === fingerprint &&
        parsed.origin === meta.sourceOrigin &&
        stateIsComplete(parsed.entries)
      ) {
        currentSources.set(key, {
          sourceKind: "artifact",
          sourceRef: artifact.name,
          version: meta.sourceVersion,
          origin: meta.sourceOrigin,
          text: artifact.content,
          hashes: parsed.hashes,
          legacyHash: null,
        });
        continue;
      }
      const units = splitArtifactUnits(meta, artifact.content);
      const hashes = new Set(units.map((unit) => unit.hash));
      currentSources.set(key, {
        sourceKind: "artifact",
        sourceRef: artifact.name,
        version: meta.sourceVersion,
        origin: meta.sourceOrigin,
        text: artifact.content,
        hashes,
        legacyHash: null,
      });
      expectedHashes.set(key, hashes);
      if (
        parsed !== undefined &&
        parsed.state.unitsJson !== null &&
        entriesMatchOrigin(parsed.entries, meta.sourceOrigin) &&
        (parsed.state.version !== meta.sourceVersion ||
          parsed.fingerprint !== fingerprint ||
          parsed.origin !== meta.sourceOrigin ||
          !stateIsComplete(parsed.entries)) &&
        units.every((unit) => parsed.hashes.has(unit.hash))
      ) {
        completionMarks.push({
          sourceKind: "artifact",
          sourceRef: artifact.name,
          version: meta.sourceVersion,
        });
      }
      for (const unit of units) {
        allUnitEntries.push({ unit, changed: unitIsChanged(unit, parsed) });
      }
    }

    let kanbanCount = 0;
    let reportCount = 0;
    for (const source of extraSources) {
      const meta = {
        sourceKind: source.sourceKind,
        sourceRef: source.sourceRef,
        sourceVersion: source.sourceVersion,
        sourceOrigin: source.sourceOrigin,
        sourceAt: source.sourceAt,
      };
      const key = `${source.sourceKind}:${source.sourceRef}`;
      const parsed = parsedStates.get(key);
      if (source.sourceKind === "kanban") {
        kanbanCount += 1;
        const fingerprint = hashText(source.text);
        fingerprints.set(key, fingerprint);
        if (
          parsed !== undefined &&
          parsed.state.version === meta.sourceVersion &&
          parsed.fingerprint === fingerprint &&
          parsed.origin === meta.sourceOrigin &&
          stateIsComplete(parsed.entries)
        ) {
          currentSources.set(key, {
            sourceKind: "kanban",
            sourceRef: source.sourceRef,
            version: meta.sourceVersion,
            origin: meta.sourceOrigin,
            text: source.text,
            hashes: parsed.hashes,
            legacyHash: null,
          });
          continue;
        }
        const units = splitArtifactUnits(meta, source.text);
        const hashes = new Set(units.map((unit) => unit.hash));
        currentSources.set(key, {
          sourceKind: "kanban",
          sourceRef: source.sourceRef,
          version: meta.sourceVersion,
          origin: meta.sourceOrigin,
          text: source.text,
          hashes,
          legacyHash: null,
        });
        expectedHashes.set(key, hashes);
        if (
          parsed !== undefined &&
          parsed.state.unitsJson !== null &&
          entriesMatchOrigin(parsed.entries, meta.sourceOrigin) &&
          (parsed.state.version !== meta.sourceVersion ||
            parsed.fingerprint !== fingerprint ||
            parsed.origin !== meta.sourceOrigin ||
            !stateIsComplete(parsed.entries)) &&
          units.every((unit) => parsed.hashes.has(unit.hash))
        ) {
          completionMarks.push({
            sourceKind: "kanban",
            sourceRef: source.sourceRef,
            version: meta.sourceVersion,
          });
        }
        for (const unit of units) {
          allUnitEntries.push({ unit, changed: unitIsChanged(unit, parsed) });
        }
      } else {
        reportCount += 1;
        const baseUnit = reportUnit(meta, source.text);
        const units = splitLargeUnit(baseUnit);
        const hashes = new Set(units.map((unit) => unit.hash));
        currentSources.set(key, {
          sourceKind: "report",
          sourceRef: source.sourceRef,
          version: meta.sourceVersion,
          origin: meta.sourceOrigin,
          text: baseUnit.text,
          hashes,
          legacyHash: baseUnit.hash,
        });
        expectedHashes.set(key, hashes);
        for (const unit of units) {
          allUnitEntries.push({ unit, changed: unitIsChanged(unit, parsed) });
        }
      }
    }

    return {
      allUnitEntries,
      ownerEntries,
      sourcesRead: memories.length + artifacts.length + kanbanCount + reportCount,
      currentSources,
      expectedHashes,
      fingerprints,
      completionMarks,
    };
  });

  const index = Effect.fn(`${adapter.name}.index`)(function* (scopeId: string) {
    const info = yield* adapter
      .readScope(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` }),
        ),
      );
    if (info === null) {
      return yield* new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` });
    }
    const counts = yield* readPageCounts(scopeId);
    const entries = yield* ownerEntries(scopeId);
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const settings = yield* readSettings;
    const localDate = localDateOf(
      nowMs,
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    const callsToday = yield* WikiStore.callsOnDate(scopeOf(scopeId), localDate).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const active = yield* WikiStore.claimedRun(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const runs = yield* WikiStore.listAllRuns(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    return {
      enabled: info.wikiEnabled,
      schedule: info.schedule,
      autoApply: info.autoApply,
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

  const readPage = Effect.fn(`${adapter.name}.readPage`)(function* (scopeId: string, slug: string) {
    const counts = yield* readPageCounts(scopeId);
    const entries = yield* ownerEntries(scopeId);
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
    const page = yield* WikiStore.readPageBySlug(scopeOf(scopeId), slug).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki page." })),
    );
    if (page === null || page.state !== "active") {
      return yield* new SuiteWikiError({ reason: "No wiki page with that name." });
    }
    const applied = yield* WikiStore.listAppliedClaimsForPage(scopeOf(scopeId), page.pageId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki page." })),
    );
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

  const search = Effect.fn(`${adapter.name}.search`)(function* (scopeId: string, query: string) {
    const needle = query.trim();
    if (needle === "") return [];
    const escaped = needle.replace(/[\\%_]/g, (character) => `\\${character}`);
    const rows = yield* WikiStore.searchPages({
      scope: scopeOf(scopeId),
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

  const agentSnapshot = Effect.fn(`${adapter.name}.agentSnapshot`)(function* (scopeId: string) {
    const info = yield* adapter
      .readScope(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` }),
        ),
      );
    if (info === null) {
      return yield* new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` });
    }
    const counts = yield* readPageCounts(scopeId);
    const entries = yield* ownerEntries(scopeId);
    const applied = yield* WikiStore.listAppliedClaims(scopeOf(scopeId)).pipe(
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
      enabled: info.wikiEnabled,
      compiledThrough: counts.compiledThrough,
      pendingClaims: counts.pendingClaims,
      openConflicts: counts.openConflicts,
      categories: categoryCounts(allPages),
      pages: allPages,
    } satisfies AgentWikiSnapshot;
  });

  const listRuns = Effect.fn(`${adapter.name}.listRuns`)(function* (scopeId: string) {
    const rows = yield* WikiStore.listRuns(scopeOf(scopeId), MAX_RUNS).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    return rows.map(toRunSummary);
  });

  const readRun = Effect.fn(`${adapter.name}.readRun`)(function* (scopeId: string, runId: string) {
    const detail = yield* readRunDetail(scopeId, runId);
    return detail;
  });

  const readRunDetail = Effect.fnUntraced(function* (scopeId: string, runId: string) {
    const run = yield* WikiStore.readRun(scopeOf(scopeId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    const plans = parsePlans(run.planJson);
    const result = parseResult(run.resultJson);
    const claimIds = plans.flatMap((plan) => plan.used.map((used) => used.claimId));
    const claims = yield* WikiStore.listClaimsByIds(scopeOf(scopeId), claimIds).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    const claimById = new Map(claims.map((claim) => [claim.claimId, claim]));
    const pendingClaims = yield* WikiStore.countPendingClaims(scopeOf(scopeId)).pipe(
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

  const forkReconcile = (scopeId: string) =>
    reconcile(scopeId).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning(`${adapter.name}.reconcile-failed`, { scopeId, cause }),
      ),
      Effect.forkIn(scope),
    );

  const setEnabled = Effect.fn(`${adapter.name}.setEnabled`)(function* (
    scopeId: string,
    enabled: boolean,
  ) {
    const info = yield* adapter
      .readScope(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` }),
        ),
      );
    if (info === null) {
      return yield* new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` });
    }
    const epoch = yield* adapter.startEpoch(scopeId);
    const written = yield* adapter
      .fence(scopeId, epoch, adapter.setEnabledRow(scopeId, enabled))
      .pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not change the wiki." })));
    if (!written.owned) {
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    yield* adapter.refresh(scopeId);
    if (enabled && info.autoApply) yield* forkReconcile(scopeId);
    return enabled;
  });

  const setSchedule = Effect.fn(`${adapter.name}.setSchedule`)(function* (
    scopeId: string,
    schedule?: WikiSchedule,
    autoApply?: boolean,
  ) {
    const info = yield* adapter
      .readScope(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` }),
        ),
      );
    if (info === null) {
      return yield* new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` });
    }
    if (info.archived) {
      return yield* new SuiteWikiError({ reason: `This ${adapter.noun} is archived.` });
    }
    const nextSchedule = schedule ?? info.schedule;
    // Older clients send autoApply: false alongside a Compile daily change; keep the saved setting across schedule changes.
    const scheduleChanged = schedule !== undefined && schedule !== info.schedule;
    const nextAutoApply =
      autoApply === undefined || (autoApply === false && scheduleChanged)
        ? info.autoApply
        : autoApply;
    const epoch = yield* adapter.startEpoch(scopeId);
    const written = yield* adapter
      .fence(scopeId, epoch, adapter.setScheduleRow(scopeId, nextSchedule, nextAutoApply))
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not change the wiki schedule." }),
        ),
      );
    if (!written.owned) {
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    yield* adapter.refresh(scopeId);
    if (nextAutoApply && info.wikiEnabled) yield* forkReconcile(scopeId);
    return { schedule: nextSchedule, autoApply: nextAutoApply };
  });

  const synthesize = Effect.fn(`${adapter.name}.synthesize`)(function* (
    scopeId: string,
    options?: WikiSynthesizeOptions,
  ): Effect.fn.Return<WikiSynthesizeResult, SuiteWikiError, SqlClient.SqlClient> {
    const trigger: WikiSynthesizeTrigger = options?.trigger ?? "user";
    const info = yield* adapter
      .readScope(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` }),
        ),
      );
    if (info === null) {
      return yield* new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` });
    }
    if (info.archived) {
      return yield* new SuiteWikiError({ reason: `This ${adapter.noun} is archived.` });
    }
    if (!info.wikiEnabled) {
      return yield* new SuiteWikiError({ reason: `The wiki is off for this ${adapter.noun}.` });
    }
    const settings = yield* readSettings;
    const now = yield* nowIso;
    const localDate = localDateOf(
      Date.parse(now),
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    if (info.autoApply) {
      yield* reconcile(scopeId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`${adapter.name}.reconcile-failed`, { scopeId, cause }),
        ),
      );
    }
    let preflightEpoch: number | null = null;
    if (trigger === "daily") {
      const existingDaily = yield* WikiStore.readDailyRun(scopeOf(scopeId), localDate).pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
      );
      if (existingDaily !== null) return { runId: existingDaily.runId, started: false };
      const loaded = yield* loadSourceUnits(scopeId, info);
      const hasChangedSource = loaded.allUnitEntries.some((entry) => entry.changed);
      if (!hasChangedSource) {
        const pendingClaims = yield* WikiStore.listPendingClaims(scopeOf(scopeId)).pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
        );
        if (pendingClaims.length === 0) return { runId: null, started: false };
        const hasCurrentClaim = pendingClaims.some(
          (claim) =>
            claim.targetSlug !== STANDING_ORDERS_SLUG &&
            isCurrentClaim(claim, loaded.currentSources),
        );
        if (!hasCurrentClaim) return { runId: null, started: false };
        const pages = yield* WikiStore.listActivePages(scopeOf(scopeId)).pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
        );
        const epochForCheck = yield* adapter.startEpoch(scopeId);
        preflightEpoch = epochForCheck;
        const plannedRuns = yield* WikiStore.listPlannedRuns(scopeOf(scopeId)).pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
        );
        const reviewOwned = info.autoApply
          ? reviewOwnedClaims(
              yield* WikiStore.listAllRuns(scopeOf(scopeId)).pipe(
                Effect.mapError(
                  () => new SuiteWikiError({ reason: "Could not start the wiki run." }),
                ),
              ),
              null,
            )
          : null;
        const pendingWork = pendingWorkBySlug({
          loaded,
          pendingClaims,
          plannedRuns,
          pages,
          epoch: epochForCheck,
          coverPendingPlans: !info.autoApply,
          ...(reviewOwned === null ? {} : { excludedClaims: reviewOwned.excluded }),
        });
        if (pendingWork.bySlug.size === 0) return { runId: null, started: false };
        const latestIngest = yield* WikiStore.readLatestIngestRun(scopeOf(scopeId)).pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
        );
        // With auto-apply on, a verification failure is terminal until a source changes, so it
        // must not restart a daily run every day; a transient failure stays retryable.
        const attemptedSlugs =
          latestIngest === null
            ? new Set<string>()
            : latestIngest.state === "planned"
              ? new Set(parsePlans(latestIngest.planJson).map((plan) => plan.slug))
              : info.autoApply
                ? new Set(
                    parsePlans(latestIngest.planJson)
                      .filter(
                        (plan) =>
                          plan.outcome === "skipped" &&
                          plan.problems.some((problem) => TERMINAL_SKIP_PROBLEMS.has(problem)),
                      )
                      .map((plan) => plan.slug),
                  )
                : new Set<string>();
        const waitingWork = [...pendingWork.bySlug.values()]
          .flat()
          .filter(
            (claim) =>
              !attemptedSlugs.has(claim.targetSlug) &&
              (reviewOwned === null ||
                (!reviewOwned.excluded.has(claim.claimId) &&
                  !reviewOwned.reviewable.has(claim.claimId))),
          );
        if (waitingWork.length === 0) return { runId: null, started: false };
      }
    }
    const epoch = preflightEpoch ?? (yield* adapter.startEpoch(scopeId));
    const modelSelection =
      settings.wiki.synthesisModel.mode === "custom"
        ? yield* customModelSelection(settings.wiki.synthesisModel.modelSelection)
        : yield* adapter.defaultModelSelection(scopeId, info);
    const liveClaimed = yield* WikiStore.claimedRun(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
    );
    if (liveClaimed !== null && liveRunIds.has(liveClaimed.runId)) {
      return { runId: liveClaimed.runId, started: false };
    }
    const staleBefore = DateTime.formatIso(DateTime.makeUnsafe(Date.parse(now) - STALE_CLAIM_MS));
    const runId = yield* randomUuidV4;
    const claimOutcome = yield* adapter
      .fence(
        scopeId,
        epoch,
        Effect.gen(function* () {
          yield* WikiStore.failStaleClaims({
            scope: scopeOf(scopeId),
            before: staleBefore,
            now,
          });
          return yield* WikiStore.claimRun({
            scope: scopeOf(scopeId),
            runId,
            trigger,
            localDate,
            epoch,
            modelJson: encodeJson(modelSelection),
            now,
          }).pipe(Effect.as(true), Effect.catchTags({ SqlError: () => Effect.succeed(false) }));
        }),
      )
      .pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })));
    if (!claimOutcome.owned) {
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    const claimed = claimOutcome.value;
    if (!claimed) {
      const existing = yield* WikiStore.claimedRun(scopeOf(scopeId)).pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
      );
      if (existing !== null) return { runId: existing.runId, started: false };
      if (trigger === "daily") {
        const existingDaily = yield* WikiStore.readDailyRun(scopeOf(scopeId), localDate).pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not start the wiki run." })),
        );
        if (existingDaily !== null) return { runId: existingDaily.runId, started: false };
      }
      return yield* new SuiteWikiError({ reason: "Could not start the wiki run." });
    }
    liveRunIds.add(runId);
    yield* processRun({
      runId,
      scopeId,
      epoch,
      modelSelection,
      info,
    }).pipe(
      Effect.catchIf(
        (error): error is WikiRunAbort => isWikiRunAbort(error),
        (error) =>
          error.wikiRunAbort === "moved" ? adapter.markMovedAway(scopeId, runId) : Effect.void,
      ),
      Effect.catchCause((cause) => failRunFromCause({ scopeId, runId, epoch, cause })),
      Effect.ensuring(
        Effect.sync(() => {
          liveRunIds.delete(runId);
        }),
      ),
      Effect.forkIn(scope),
    );
    return { runId, started: true };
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
    readonly scopeId: string;
    readonly runId: string;
    readonly epoch: number;
    readonly cause: Cause.Cause<unknown>;
  }) {
    const summary = Option.match(Cause.findErrorOption(input.cause), {
      onNone: () => "The wiki run failed.",
      onSome: (error) => (isSuiteWikiError(error) ? error.reason : "The wiki run failed."),
    });
    yield* Effect.logWarning(`${adapter.name}.run-failed`, {
      scopeId: input.scopeId,
      runId: input.runId,
      cause: input.cause,
    });
    const written = yield* adapter
      .fence(
        input.scopeId,
        input.epoch,
        WikiStore.failRun({ scope: scopeOf(input.scopeId), runId: input.runId, summary }),
      )
      .pipe(Effect.catchCause(() => Effect.succeed({ owned: false as const })));
    if (!written.owned) {
      yield* Effect.logWarning(`${adapter.name}.write-refused`, {
        scopeId: input.scopeId,
        runId: input.runId,
      });
    }
  });

  const callModelOnce = Effect.fn(`${adapter.name}.callModel`)(function* (input: {
    readonly cwd: string;
    readonly prompt: string;
    readonly modelSelection: ModelSelection;
    readonly callTimeoutSeconds: number;
  }) {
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
          TextGenerationError: (error) => {
            const timedOut = /timed out/i.test(error.detail);
            const permanent =
              !timedOut &&
              /(auth|unauthor|forbidden|not supported|unsupported|not available|no provider|login|credential|\b401\b|\b403\b)/i.test(
                error.detail,
              );
            return Effect.succeed({
              ok: false as const,
              problem: timedOut ? "The model call timed out." : "The model call failed.",
              transient: timedOut || !permanent,
            });
          },
          TimeoutError: () =>
            Effect.succeed({
              ok: false as const,
              problem: "The model call timed out.",
              transient: true,
            }),
        }),
      );
  });

  const processRun = Effect.fn(`${adapter.name}.run`)(function* (input: {
    readonly runId: string;
    readonly scopeId: string;
    readonly epoch: number;
    readonly modelSelection: ModelSelection;
    readonly info: WikiScopeInfo;
  }) {
    const scopeId = input.scopeId;
    const run = yield* WikiStore.readRun(scopeOf(scopeId), input.runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null || run.state !== "claimed") return;
    const localDate = run.localDate;
    const settings = yield* readSettings;
    const wiki = settings.wiki;
    const scopeInfo =
      (yield* adapter.readScope(scopeId).pipe(Effect.orElseSucceed(() => input.info))) ??
      input.info;
    const autonomous = scopeInfo.autoApply && scopeInfo.wikiEnabled && !scopeInfo.archived;
    const cwd = yield* adapter.resolveCwd(scopeId, scopeInfo);
    const nowAtStart = yield* nowIso;
    const loaded = yield* loadSourceUnits(scopeId, input.info);
    const promptOwnerEntries = loaded.ownerEntries.map((entry) => ({
      key: entry.key,
      text: entry.text,
    }));
    let pagesCache: ReadonlyArray<WikiStore.WikiPageRow> | null = null;
    const loadPages = Effect.fnUntraced(function* () {
      if (pagesCache === null) pagesCache = yield* listPagesOrFail(scopeId);
      return pagesCache;
    });

    const progressLock = yield* Semaphore.make(1);
    let progressStage = "";
    let progressCompleted = 0;
    let progressTotal = 0;
    let progressLastSummary = "";
    let progressLastWriteAt = Number.NEGATIVE_INFINITY;
    const reportProgress = (stage: string, completed: number, total: number) =>
      progressLock.withPermits(1)(
        Effect.gen(function* () {
          const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
          const stageChanged = progressStage !== stage;
          if (stageChanged) {
            progressStage = stage;
            progressCompleted = completed;
            progressTotal = total;
            progressLastSummary = "";
            progressLastWriteAt = Number.NEGATIVE_INFINITY;
          } else {
            progressCompleted = Math.max(progressCompleted, completed);
            progressTotal = total;
          }
          const text = `${stage} ${progressCompleted}/${progressTotal}`;
          const shouldWrite =
            stageChanged ||
            (text !== progressLastSummary &&
              (progressCompleted <= 1 || nowMs - progressLastWriteAt >= PROGRESS_INTERVAL_MS));
          if (!shouldWrite) return;
          progressLastSummary = text;
          progressLastWriteAt = nowMs;
          const written = yield* adapter
            .fence(
              scopeId,
              input.epoch,
              WikiStore.updateRunSummary({
                scope: scopeOf(scopeId),
                runId: input.runId,
                summary: text,
              }),
            )
            .pipe(
              Effect.mapError(
                () => new SuiteWikiError({ reason: "Could not record the wiki run." }),
              ),
            );
          if (!written.owned) return yield* Effect.fail(abortRun("moved"));
          yield* adapter.refresh(scopeId);
        }),
      );

    if (loaded.completionMarks.length > 0) {
      const marked = yield* adapter
        .fence(
          scopeId,
          input.epoch,
          Effect.gen(function* () {
            if (!(yield* WikiStore.isRunClaimed(scopeOf(scopeId), input.runId))) return false;
            const now = yield* nowIso;
            for (const mark of loaded.completionMarks) {
              const row = yield* WikiStore.readSourceState(
                scopeOf(scopeId),
                mark.sourceKind,
                mark.sourceRef,
              );
              if (row === null || row.unitsJson === null) continue;
              const sourceKey = `${mark.sourceKind}:${mark.sourceRef}`;
              const expected = loaded.expectedHashes.get(sourceKey);
              const current = loaded.currentSources.get(sourceKey);
              const fingerprint = loaded.fingerprints.get(sourceKey);
              const scoped = parseStoredUnits(row.unitsJson).filter(
                (entry) =>
                  (expected === undefined || expected.has(entry.hash)) &&
                  (current === undefined || entryMatchesOrigin(entry, current.origin)),
              );
              if (
                expected === undefined ||
                ![...expected].every((hash) => scoped.some((entry) => entry.hash === hash))
              ) {
                continue;
              }
              yield* WikiStore.upsertSourceState({
                scope: scopeOf(scopeId),
                sourceKind: mark.sourceKind,
                sourceRef: mark.sourceRef,
                version: mark.version,
                unitsJson: encodeJson(
                  scoped.map((entry) => ({
                    ...entry,
                    complete: true,
                    ...(current === undefined ? {} : { origin: current.origin }),
                    ...(fingerprint === undefined ? {} : { fingerprint }),
                  })),
                ),
                runId: input.runId,
                now,
              });
            }
            return true;
          }),
        )
        .pipe(
          Effect.mapError(() => new SuiteWikiError({ reason: "Could not store the wiki state." })),
        );
      if (!marked.owned) return yield* Effect.fail(abortRun("moved"));
      if (!marked.value) return yield* Effect.fail(abortRun("stopped"));
    }

    const changedUnits = loaded.allUnitEntries
      .filter((entry) => entry.changed)
      .map((entry) => entry.unit);
    const callsBefore = yield* WikiStore.callsOnDate(scopeOf(scopeId), localDate).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const limits = runLimits(run.trigger, callsBefore, wiki);
    const extractBudget = limits.extractBudget(changedUnits.length > 0);
    const extractUsedRef = yield* Ref.make(0);
    let capped = false;
    let modelFailureProblem: string | null = null;

    const runModelCall = Effect.fn(`${adapter.name}.runModelCall`)(function* (call: {
      readonly stage: "extract" | "weave";
      readonly prompt: string;
      readonly repair?: string;
    }) {
      const prompt =
        call.repair === undefined ? call.prompt : `${call.prompt}${repairSuffix(call.repair)}`;
      if (utf8ByteLength(prompt) > MAX_PROMPT_BYTES) {
        return { kind: "failed" as const, problem: "The prompt is too large." };
      }
      if (capped) return { kind: "capped" as const };
      let priorFailure: string | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (attempt > 0) yield* Effect.sleep(Duration.millis(RETRY_BACKOFF_MS));
        if (capped) return { kind: "capped" as const };
        if (call.stage === "extract") {
          const allowed = yield* Ref.modify(extractUsedRef, (used) =>
            used < extractBudget ? ([true, used + 1] as const) : ([false, used] as const),
          );
          if (!allowed) {
            if (priorFailure !== null) {
              modelFailureProblem = priorFailure;
              return { kind: "failed" as const, problem: priorFailure };
            }
            return { kind: "budget" as const };
          }
        }
        const reservation = yield* MODEL_CALL_SEMAPHORE.withPermits(1)(
          Effect.gen(function* () {
            const fenced = yield* adapter
              .fence(
                scopeId,
                input.epoch,
                WikiStore.reserveAttempt(scopeOf(scopeId), {
                  runId: input.runId,
                  localDate,
                  cap: limits.callCap,
                  scope: limits.scope,
                  chars: prompt.length,
                }),
              )
              .pipe(
                Effect.mapError(
                  () => new SuiteWikiError({ reason: "Could not reserve a model call." }),
                ),
              );
            if (!fenced.owned) return { kind: "moved" as const };
            if (fenced.value === "not_claimed") return { kind: "stopped" as const };
            if (fenced.value === "capped") return { kind: "capped" as const };
            const reply = yield* callModelOnce({
              cwd,
              prompt,
              modelSelection: input.modelSelection,
              callTimeoutSeconds: wiki.callTimeoutSeconds,
            });
            return reply.ok
              ? { kind: "reply" as const, text: reply.text }
              : {
                  kind: "call_failed" as const,
                  problem: reply.problem,
                  transient: reply.transient,
                };
          }),
        );
        if (reservation.kind === "moved") return yield* Effect.fail(abortRun("moved"));
        if (reservation.kind === "stopped") return yield* Effect.fail(abortRun("stopped"));
        if (reservation.kind === "capped") {
          capped = true;
          return { kind: "capped" as const };
        }
        if (reservation.kind === "call_failed") {
          if (reservation.transient && attempt === 0 && !capped) {
            priorFailure = reservation.problem;
            continue;
          }
          modelFailureProblem = reservation.problem;
          return { kind: "failed" as const, problem: reservation.problem };
        }
        if (utf8ByteLength(reservation.text) > MAX_REPLY_BYTES) {
          return { kind: "ok" as const, text: "", rejected: "The reply was too large." };
        }
        return { kind: "ok" as const, text: reservation.text };
      }
      modelFailureProblem = "The model call failed.";
      return { kind: "failed" as const, problem: "The model call failed." };
    });

    const extractBatchesList =
      changedUnits.length === 0
        ? []
        : extractBatches(changedUnits, wiki.extractBatchMaxChars, {
            pages: yield* loadPages(),
            ownerEntries: promptOwnerEntries,
            customInstructions: wiki.customInstructions,
          });
    const extractTotal = extractBatchesList.length;
    if (extractTotal > 0) yield* reportProgress("Extracting", 0, extractTotal);
    const extractCompletedRef = yield* Ref.make(0);
    let failedExtractBatches = 0;
    let lastExtractParseProblem: string | null = null;
    const batchResults = yield* Effect.forEach(
      extractBatchesList,
      (batch) =>
        Effect.gen(function* () {
          const labelled = batch.units.map((unit, index) => ({ id: `u${index + 1}`, unit }));
          const ids = labelled.map((entry) => entry.id);
          const first = yield* runModelCall({ stage: "extract", prompt: batch.prompt });
          let parsed: ReturnType<typeof parseExtractReply> | null = null;
          if (first.kind === "ok") {
            parsed =
              first.rejected !== undefined
                ? { ok: false, problem: first.rejected }
                : parseExtractReply(first.text, ids);
            if (!parsed.ok) {
              const repair = yield* runModelCall({
                stage: "extract",
                prompt: batch.prompt,
                repair: parsed.problem,
              });
              if (repair.kind === "ok") {
                parsed =
                  repair.rejected !== undefined
                    ? { ok: false, problem: repair.rejected }
                    : parseExtractReply(repair.text, ids);
              } else {
                parsed = {
                  ok: false,
                  problem: repair.kind === "failed" ? repair.problem : parsed.problem,
                };
              }
            }
          } else if (first.kind === "failed") {
            parsed = { ok: false, problem: first.problem };
          }
          const done = yield* Ref.updateAndGet(extractCompletedRef, (count) => count + 1);
          yield* reportProgress("Extracting", done, extractTotal);
          if (parsed === null || !parsed.ok) {
            let diagnostic: string | null = null;
            if (parsed !== null) {
              failedExtractBatches += 1;
              diagnostic = parsed.problem;
              lastExtractParseProblem = diagnostic;
            }
            return {
              dropped:
                diagnostic === null
                  ? ([] as Array<{ quote: string | null; reason: string }>)
                  : [{ quote: null, reason: `extract_reply: ${diagnostic}` }],
              claimsExtracted: 0,
              uncommittedUnits: batch.units.length,
            };
          }
          const unitById = new Map(labelled.map(({ id, unit }) => [id, unit]));
          const claimsToInsert: WikiStore.NewClaim[] = [];
          const droppedLocal: Array<{ quote: string | null; reason: string }> = [];
          const createdAt = yield* nowIso;
          for (const [id, unitResult] of parsed.units) {
            const entry = unitById.get(id);
            if (entry === undefined) continue;
            if ("nothingDurable" in unitResult) continue;
            for (const claim of unitResult.claims) {
              const verdict = verifyQuote(claim.quote, entry.text);
              if (!verdict.ok) {
                droppedLocal.push({ quote: claim.quote, reason: verdict.reason });
                continue;
              }
              const text = claim.text.trim();
              if (text === "") {
                droppedLocal.push({ quote: claim.quote, reason: "empty_text" });
                continue;
              }
              const slug = claim.newPage?.slug ?? claim.target;
              if (slug === undefined || !SLUG_PATTERN.test(slug) || slug.length > SLUG_MAX_CHARS) {
                droppedLocal.push({ quote: claim.quote, reason: "invalid_target" });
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
              units: StoredUnitHash[];
            }
          >();
          for (const unit of batch.units) {
            const key = `${unit.sourceKind}:${unit.sourceRef}`;
            const current = batchStates.get(key);
            const fingerprint = loaded.fingerprints.get(key);
            const entry: StoredUnitHash = {
              path: unit.path,
              hash: unit.hash,
              chars: unit.text.length,
              origin: unit.sourceOrigin,
              ...(fingerprint === undefined ? {} : { fingerprint }),
            };
            if (current === undefined) {
              batchStates.set(key, {
                sourceKind: unit.sourceKind,
                sourceRef: unit.sourceRef,
                version: unit.sourceVersion,
                units: [entry],
              });
            } else {
              current.units.push(entry);
              current.version = unit.sourceVersion;
            }
          }
          const committed = yield* adapter
            .fence(
              scopeId,
              input.epoch,
              Effect.gen(function* () {
                if (!(yield* WikiStore.isRunClaimed(scopeOf(scopeId), input.runId))) return false;
                for (const claim of claimsToInsert) {
                  yield* WikiStore.insertClaim(scopeOf(scopeId), claim);
                }
                for (const state of batchStates.values()) {
                  const row = yield* WikiStore.readSourceState(
                    scopeOf(scopeId),
                    state.sourceKind,
                    state.sourceRef,
                  );
                  const sourceKey = `${state.sourceKind}:${state.sourceRef}`;
                  const expected = loaded.expectedHashes.get(sourceKey);
                  const current = loaded.currentSources.get(sourceKey);
                  const fingerprint = loaded.fingerprints.get(sourceKey);
                  const existing = parseStoredUnits(row?.unitsJson ?? null)
                    .filter((entry) => expected === undefined || expected.has(entry.hash))
                    .filter(
                      (entry) => current === undefined || entryMatchesOrigin(entry, current.origin),
                    )
                    .map((entry) => ({
                      ...entry,
                      ...(current === undefined ? {} : { origin: current.origin }),
                      ...(fingerprint === undefined ? {} : { fingerprint }),
                    }));
                  const byHash = new Map(existing.map((entry) => [entry.hash, entry]));
                  for (const entry of state.units) {
                    if (expected !== undefined && !expected.has(entry.hash)) continue;
                    const previous = byHash.get(entry.hash);
                    if (previous === undefined) byHash.set(entry.hash, entry);
                    else if (previous.path === null && entry.path !== null) {
                      byHash.set(entry.hash, { ...previous, path: entry.path });
                    }
                  }
                  const merged = [...byHash.values()];
                  const complete =
                    expected !== undefined &&
                    expected.size > 0 &&
                    [...expected].every((hash) => byHash.has(hash));
                  yield* WikiStore.upsertSourceState({
                    scope: scopeOf(scopeId),
                    sourceKind: state.sourceKind,
                    sourceRef: state.sourceRef,
                    version: state.version,
                    unitsJson: encodeJson(
                      complete ? merged.map((entry) => ({ ...entry, complete: true })) : merged,
                    ),
                    runId: input.runId,
                    now: createdAt,
                  });
                }
                return true;
              }),
            )
            .pipe(
              Effect.mapError(
                () => new SuiteWikiError({ reason: "Could not store the extracted claims." }),
              ),
            );
          if (!committed.owned) return yield* Effect.fail(abortRun("moved"));
          if (!committed.value) return yield* Effect.fail(abortRun("stopped"));
          const committedUnits = batch.units.filter((unit) => {
            const expected = loaded.expectedHashes.get(`${unit.sourceKind}:${unit.sourceRef}`);
            return expected === undefined || expected.has(unit.hash);
          }).length;
          return {
            dropped: droppedLocal,
            claimsExtracted: claimsToInsert.length,
            uncommittedUnits: batch.units.length - committedUnits,
          };
        }),
      { concurrency: MAX_MODEL_CONCURRENCY },
    );
    const dropped: Array<{ quote: string | null; reason: string }> = [];
    let claimsExtracted = 0;
    let pendingUnits = 0;
    for (const result of batchResults) {
      dropped.push(...result.dropped);
      claimsExtracted += result.claimsExtracted;
      pendingUnits += result.uncommittedUnits;
    }

    const pendingClaims = yield* WikiStore.listPendingClaims(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki claims." })),
    );
    const plannedRuns =
      pendingClaims.length === 0
        ? []
        : yield* WikiStore.listPlannedRuns(scopeOf(scopeId)).pipe(
            Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
          );
    const currentPages = pendingClaims.length === 0 ? [] : yield* loadPages();
    const reviewOwned = autonomous
      ? reviewOwnedClaims(
          yield* WikiStore.listAllRuns(scopeOf(scopeId)).pipe(
            Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
          ),
          input.runId,
        )
      : null;
    const work =
      pendingClaims.length === 0
        ? {
            bySlug: new Map<string, WikiStore.WikiClaimRow[]>(),
            pageBySlug: new Map<string, WikiStore.WikiPageRow>(),
          }
        : pendingWorkBySlug({
            loaded,
            pendingClaims,
            plannedRuns,
            pages: currentPages,
            epoch: input.epoch,
            coverPendingPlans: !autonomous,
            ...(reviewOwned === null ? {} : { excludedClaims: reviewOwned.excluded }),
          });
    const ranked = [...work.bySlug.entries()].sort(
      ([leftSlug, leftClaims], [rightSlug, rightClaims]) => {
        if (rightClaims.length !== leftClaims.length) return rightClaims.length - leftClaims.length;
        return leftSlug < rightSlug ? -1 : leftSlug > rightSlug ? 1 : 0;
      },
    );
    const candidates: Array<{
      readonly slug: string;
      readonly claims: WikiStore.WikiClaimRow[];
      readonly existing: WikiStore.WikiPageRow | null;
    }> = [];
    let revisedPages = 0;
    let createdPages = 0;
    for (const [slug, slugClaims] of ranked) {
      const existing = work.pageBySlug.get(slug) ?? null;
      if (existing !== null) {
        if (revisedPages >= limits.maxRevisedPages) continue;
        revisedPages += 1;
      } else {
        if (createdPages >= limits.maxCreatedPages) continue;
        createdPages += 1;
      }
      candidates.push({ slug, claims: slugClaims, existing });
    }
    const weaveContext: PromptContext = {
      pages: currentPages,
      ownerEntries: promptOwnerEntries,
      customInstructions: wiki.customInstructions,
    };
    const weaveTotal = candidates.length;
    if (weaveTotal > 0) yield* reportProgress("Weaving", 0, weaveTotal);
    const weaveCompletedRef = yield* Ref.make(0);
    const weaveFailureProblemRef = yield* Ref.make<string | null>(null);
    const pageResults = yield* Effect.forEach(
      candidates,
      (candidate) =>
        Effect.gen(function* () {
          const applied =
            candidate.existing === null
              ? []
              : yield* WikiStore.listAppliedClaimsForPage(
                  scopeOf(scopeId),
                  candidate.existing.pageId,
                ).pipe(
                  Effect.mapError(
                    () => new SuiteWikiError({ reason: "Could not read the wiki claims." }),
                  ),
                );
          const pageAsk: { capped: boolean; failureProblem: string | null } = {
            capped: false,
            failureProblem: null,
          };
          const ask = Effect.fn(`${adapter.name}.askPage`)(function* (
            prompt: string,
            repair?: string,
          ) {
            const result = yield* runModelCall({
              stage: "weave",
              prompt,
              ...(repair === undefined ? {} : { repair }),
            });
            if (result.kind === "ok") {
              return result.rejected !== undefined ? { rejected: result.rejected } : result.text;
            }
            if (result.kind === "capped" || result.kind === "budget") {
              pageAsk.capped = true;
              return null;
            }
            pageAsk.failureProblem = result.problem;
            return null;
          });
          const record = yield* weavePage({
            slug: candidate.slug,
            claims: candidate.claims,
            existing: candidate.existing,
            applied,
            context: weaveContext,
            ask,
            ...(autonomous ? { tolerateDropped: true } : {}),
          });
          const done = yield* Ref.updateAndGet(weaveCompletedRef, (count) => count + 1);
          yield* reportProgress("Weaving", done, weaveTotal);
          const failureProblem = pageAsk.failureProblem ?? record.replyFailure ?? null;
          if (failureProblem !== null) {
            yield* Ref.update(weaveFailureProblemRef, (problem) => problem ?? failureProblem);
            if (record.outcome === "pending") {
              if (!record.problems.includes(failureProblem)) {
                record.problems = [...record.problems, failureProblem];
              }
              delete record.replyFailure;
              return record;
            }
            return skippedRecord({
              slug: candidate.slug,
              claims: candidate.claims,
              existing: candidate.existing,
              problem: failureProblem,
            });
          }
          if (record.outcome === "skipped" && record.problems.length === 0 && pageAsk.capped) {
            return null;
          }
          return record;
        }),
      { concurrency: MAX_MODEL_CONCURRENCY },
    );
    const plans = pageResults.filter((plan): plan is PagePlanRecord => plan !== null);
    const findings: Finding[] = plans.flatMap((plan) => plan.findings);
    const weaveFailureProblem = yield* Ref.get(weaveFailureProblemRef);
    const pendingAfter = yield* WikiStore.countPendingClaims(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki claims." })),
    );
    const pendingPlans = plans.filter((plan) => plan.outcome === "pending");
    const failedSummary =
      pendingPlans.length > 0
        ? null
        : (modelFailureProblem ??
          (failedExtractBatches > 0 ? lastExtractParseProblem : null) ??
          weaveFailureProblem);
    const state: WikiRunState =
      failedSummary !== null ? "failed" : pendingPlans.length > 0 ? "planned" : "noop";
    const summary =
      failedSummary !== null
        ? failedSummary
        : `${counted(loaded.sourcesRead, "source", "sources")}, ${counted(pendingPlans.length, "page planned", "pages planned")}, ${counted(pendingAfter, "claim waiting", "claims waiting")}${capped ? "; daily cap reached" : ""}`;
    const finalResult: RunResult = {
      dropped,
      findings,
      pendingUnits,
      sourcesRead: loaded.sourcesRead,
      claimsExtracted,
      capped,
      pagesRestored: 0,
    };
    const planJson = encodeJson(plans);
    const committed = yield* adapter
      .fence(
        scopeId,
        input.epoch,
        Effect.gen(function* () {
          if (!(yield* WikiStore.isRunClaimed(scopeOf(scopeId), input.runId))) return false;
          yield* WikiStore.updateRunPlan({
            scope: scopeOf(scopeId),
            runId: input.runId,
            planJson,
          });
          yield* WikiStore.finishRun({
            scope: scopeOf(scopeId),
            runId: input.runId,
            state,
            resultJson: encodeJson(finalResult),
            summary,
            appliedAt: null,
          });
          return true;
        }),
      )
      .pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not store the wiki run." })));
    if (!committed.owned) return yield* Effect.fail(abortRun("moved"));
    if (!committed.value) return yield* Effect.fail(abortRun("stopped"));
    yield* adapter.refresh(scopeId);
    yield* Effect.logInfo(`${adapter.name} run finished`, {
      scopeId,
      runId: input.runId,
      state,
      pendingUnits,
      startedAt: nowAtStart,
    });
    if (state === "planned") {
      const info = yield* adapter.readScope(scopeId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning(`${adapter.name}.auto-apply-scope-read-failed`, {
            scopeId,
            runId: input.runId,
            cause,
          }).pipe(Effect.as(null)),
        ),
      );
      if (info !== null && info.autoApply && info.wikiEnabled && !info.archived) {
        yield* applyRunWith(scopeId, input.runId, { auto: true }).pipe(
          Effect.asVoid,
          Effect.catchCause((cause) =>
            Effect.logWarning(`${adapter.name}.auto-apply-failed`, {
              scopeId,
              runId: input.runId,
              cause,
            }),
          ),
        );
      }
    }
  });

  const applyRunWith = Effect.fnUntraced(function* (
    scopeId: string,
    runId: string,
    options: { readonly slugs?: ReadonlyArray<string>; readonly auto: boolean },
  ) {
    const run = yield* WikiStore.readRun(scopeOf(scopeId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    if (run.state !== "planned") {
      return yield* new SuiteWikiError({ reason: "This run is not ready to apply." });
    }
    const plans = parsePlans(run.planJson);
    const result = parseResult(run.resultJson);
    const selected = (plan: PagePlanRecord) =>
      plan.outcome === "pending" &&
      (options.slugs === undefined || options.slugs.includes(plan.slug));
    const reviewOwned = options.auto
      ? reviewOwnedClaims(
          yield* WikiStore.listAllRuns(scopeOf(scopeId)).pipe(
            Effect.mapError(() => new SuiteWikiError({ reason: "Could not apply the wiki run." })),
          ),
          runId,
        )
      : { excluded: new Map<string, "undone" | "rejected">(), reviewable: new Set<string>() };
    const committed = yield* adapter
      .fence(
        scopeId,
        run.epoch,
        Effect.gen(function* () {
          const now = yield* nowIso;
          const info = yield* adapter.readScope(scopeId);
          if (info === null) {
            return yield* new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` });
          }
          // A person may turn auto-apply off while a run or reconciliation is in flight.
          if (options.auto && (!info.autoApply || !info.wikiEnabled || info.archived)) {
            return "auto_disabled" as const;
          }
          const loaded = yield* loadSourceUnits(scopeId, info);
          if (options.auto) {
            // Undone or rejected claims are not re-applied or re-queued; new claim rows stay eligible.
            const pendingAll = yield* WikiStore.listPendingClaims(scopeOf(scopeId));
            const drops: WikiStore.ClaimUpdate[] = [];
            for (const claim of pendingAll) {
              const reason = reviewOwned.excluded.get(claim.claimId);
              if (reason === undefined) continue;
              drops.push({
                claimId: claim.claimId,
                state: "dropped",
                pageId: null,
                marker: null,
                dropReason: reason,
              });
            }
            if (drops.length > 0) yield* WikiStore.updateClaims(scopeOf(scopeId), drops);
          }
          for (const plan of plans) {
            if (!selected(plan)) continue;
            if (options.auto) {
              const claimIds = [
                ...plan.used.map((used) => used.claimId),
                ...plan.unused.map((unused) => unused.claimId),
              ];
              if (claimIds.some((claimId) => reviewOwned.excluded.has(claimId))) {
                plan.outcome = "skipped";
                plan.problems = ["This change would bring back material you undid or rejected."];
                delete plan.heldReason;
                continue;
              }
            }
            const usedRows: WikiStore.WikiClaimRow[] = [];
            let problem: string | null = null;
            if (plan.isNew) {
              const existing = yield* WikiStore.readPageBySlug(scopeOf(scopeId), plan.slug);
              if (existing !== null) problem = "The page changed after this plan was made.";
            } else {
              const page =
                plan.pageId === null
                  ? null
                  : yield* WikiStore.readPageById(scopeOf(scopeId), plan.pageId);
              if (page === null || page.revision !== plan.baseRevision || page.state !== "active") {
                problem = "The page changed after this plan was made.";
              }
            }
            if (problem === null) {
              for (const used of plan.used) {
                const claim = yield* WikiStore.readClaim(scopeOf(scopeId), used.claimId);
                if (claim === null || claim.state !== "pending") {
                  problem = "A cited claim is no longer waiting.";
                  break;
                }
                const current = loaded.currentSources.get(`${claim.sourceKind}:${claim.sourceRef}`);
                if (
                  current === undefined ||
                  !isCurrentClaim(claim, loaded.currentSources) ||
                  !verifyQuote(claim.quote, current.text).ok
                ) {
                  problem = "A cited source changed after this plan was made.";
                  break;
                }
                usedRows.push(claim);
              }
            }
            if (problem !== null) {
              plan.outcome = "skipped";
              plan.problems = [problem];
              delete plan.heldReason;
              continue;
            }
            if (options.auto) {
              if (plan.afterBody.trim() === "") {
                plan.outcome = "skipped";
                plan.problems = ["The verified edit was empty, so it was not applied."];
                delete plan.heldReason;
                continue;
              }
              if (plan.afterBody === plan.beforeBody) {
                plan.outcome = "skipped";
                plan.problems = ["The edit made no change, so it was not applied."];
                delete plan.heldReason;
                continue;
              }
            }
            const currentPage =
              plan.pageId === null
                ? null
                : yield* WikiStore.readPageById(scopeOf(scopeId), plan.pageId);
            const currentApplied =
              plan.pageId === null
                ? []
                : yield* WikiStore.listAppliedClaimsForPage(scopeOf(scopeId), plan.pageId);
            const maxSourceAt = maxIso([
              ...usedRows.map((claim) => claim.sourceAt),
              ...currentApplied.map((claim) => claim.sourceAt),
            ]);
            const compiledThrough = maxSourceAt ?? now;
            const updates: Array<WikiStore.ClaimUpdate> = [];
            if (currentPage !== null) {
              yield* WikiStore.insertPageRevision({
                scope: scopeOf(scopeId),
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
                scope: scopeOf(scopeId),
                pageId: currentPage.pageId,
                keep: KEPT_REVISIONS,
              });
              yield* WikiStore.updatePage({
                scope: scopeOf(scopeId),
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
                scope: scopeOf(scopeId),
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
            yield* WikiStore.updateClaims(scopeOf(scopeId), updates);
            plan.outcome = "applied";
            delete plan.heldReason;
            if (options.auto) plan.autoApplied = true;
          }
          const pending = plans.some((plan) => plan.outcome === "pending");
          if (options.auto) {
            const pendingClaimsAfter = yield* WikiStore.countPendingClaims(scopeOf(scopeId));
            const appliedCount = plans.filter((plan) => plan.outcome === "applied").length;
            const skippedCount = plans.filter((plan) => plan.outcome === "skipped").length;
            const summary = `${counted(result.sourcesRead, "source", "sources")}, ${counted(appliedCount, "page auto-applied", "pages auto-applied")}, ${counted(skippedCount, "page skipped", "pages skipped")}, ${counted(pendingClaimsAfter, "claim waiting", "claims waiting")}${result.capped ? "; daily cap reached" : ""}`;
            if (!pending) {
              const applied = plans.some((plan) => plan.outcome === "applied");
              yield* WikiStore.setRunState({
                scope: scopeOf(scopeId),
                runId,
                state: applied ? "applied" : "noop",
                planJson: encodeJson(plans),
                summary,
                appliedAt: applied ? now : null,
              });
            } else {
              yield* WikiStore.setRunState({
                scope: scopeOf(scopeId),
                runId,
                state: "planned",
                planJson: encodeJson(plans),
                summary,
              });
            }
          } else if (!pending) {
            const applied = plans.some((plan) => plan.outcome === "applied");
            yield* WikiStore.setRunState({
              scope: scopeOf(scopeId),
              runId,
              state: applied ? "applied" : "rejected",
              planJson: encodeJson(plans),
              appliedAt: applied ? now : null,
            });
          } else {
            yield* WikiStore.setRunPlanJson({
              scope: scopeOf(scopeId),
              runId,
              planJson: encodeJson(plans),
            });
          }
          return "committed" as const;
        }),
      )
      .pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not apply the wiki run." })));
    if (!committed.owned) {
      yield* adapter.markMovedAway(scopeId, runId);
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    if (committed.value !== "auto_disabled") yield* adapter.refresh(scopeId);
    return yield* readRunDetail(scopeId, runId);
  });

  const applyRun = Effect.fn(`${adapter.name}.applyRun`)(function* (
    scopeId: string,
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) {
    return yield* applyRunWith(scopeId, runId, {
      ...(slugs === undefined ? {} : { slugs }),
      auto: false,
    });
  });

  const rejectRun = Effect.fn(`${adapter.name}.rejectRun`)(function* (
    scopeId: string,
    runId: string,
    slugs?: ReadonlyArray<string>,
  ) {
    const run = yield* WikiStore.readRun(scopeOf(scopeId), runId).pipe(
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
    const committed = yield* adapter
      .fence(
        scopeId,
        run.epoch,
        Effect.gen(function* () {
          const now = yield* nowIso;
          const info = yield* adapter.readScope(scopeId);
          const autonomous = info !== null && info.autoApply && info.wikiEnabled && !info.archived;
          const drops: WikiStore.ClaimUpdate[] = [];
          for (const plan of plans) {
            if (!selected(plan)) continue;
            plan.outcome = "rejected";
            plan.problems = [];
            delete plan.heldReason;
            if (!autonomous) continue;
            for (const claimId of [
              ...plan.used.map((used) => used.claimId),
              ...plan.unused.map((unused) => unused.claimId),
            ]) {
              const claim = yield* WikiStore.readClaim(scopeOf(scopeId), claimId);
              if (claim === null || claim.state !== "pending") continue;
              drops.push({
                claimId,
                state: "dropped",
                pageId: null,
                marker: null,
                dropReason: "rejected",
              });
            }
          }
          if (drops.length > 0) yield* WikiStore.updateClaims(scopeOf(scopeId), drops);
          const pending = plans.some((plan) => plan.outcome === "pending");
          if (!pending) {
            const applied = plans.some((plan) => plan.outcome === "applied");
            yield* WikiStore.setRunState({
              scope: scopeOf(scopeId),
              runId,
              state: applied ? "applied" : "rejected",
              planJson: encodeJson(plans),
              appliedAt: applied ? now : null,
            });
          } else {
            yield* WikiStore.setRunPlanJson({
              scope: scopeOf(scopeId),
              runId,
              planJson: encodeJson(plans),
            });
          }
        }),
      )
      .pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not reject the wiki run." })),
      );
    if (!committed.owned) {
      yield* adapter.markMovedAway(scopeId, runId);
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    yield* adapter.refresh(scopeId);
    return yield* readRunDetail(scopeId, runId);
  });

  const undoRun = Effect.fn(`${adapter.name}.undoRun`)(function* (scopeId: string, runId: string) {
    const run = yield* WikiStore.readRun(scopeOf(scopeId), runId).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki run." })),
    );
    if (run === null) {
      return yield* new SuiteWikiError({ reason: "No wiki run with that id." });
    }
    const allPlans = parsePlans(run.planJson);
    const plans = allPlans.filter((plan) => plan.outcome === "applied");
    if (
      run.kind !== "ingest" ||
      (run.state !== "applied" && !(run.state === "planned" && plans.length > 0))
    ) {
      return yield* new SuiteWikiError({ reason: "Only an applied run can be undone." });
    }
    if (plans.length === 0) {
      return yield* new SuiteWikiError({ reason: "This run applied no pages." });
    }
    const moved: string[] = [];
    const missingRevisions: string[] = [];
    for (const plan of plans) {
      const page =
        plan.pageId === null
          ? null
          : yield* WikiStore.readPageById(scopeOf(scopeId), plan.pageId).pipe(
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
          scopeOf(scopeId),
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
    const committed = yield* adapter
      .fence(
        scopeId,
        run.epoch,
        Effect.gen(function* () {
          const info = yield* adapter.readScope(scopeId);
          const autonomous = info !== null && info.autoApply && info.wikiEnabled && !info.archived;
          for (const plan of plans) {
            if (plan.pageId === null) continue;
            const usedClaims = yield* WikiStore.listClaimsByIds(
              scopeOf(scopeId),
              plan.used.map((used) => used.claimId),
            );
            if (plan.isNew) {
              yield* WikiStore.deletePage(scopeOf(scopeId), plan.pageId);
            } else {
              const page = yield* WikiStore.readPageById(scopeOf(scopeId), plan.pageId);
              const previous = yield* WikiStore.readPageRevision(
                scopeOf(scopeId),
                plan.pageId,
                (plan.revisionAfter ?? 1) - 1,
              );
              if (page !== null && previous !== null) {
                yield* WikiStore.insertPageRevision({
                  scope: scopeOf(scopeId),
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
                  scope: scopeOf(scopeId),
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
                  scope: scopeOf(scopeId),
                  pageId: page.pageId,
                  keep: KEPT_REVISIONS,
                });
              }
            }
            const updates: Array<WikiStore.ClaimUpdate> = [];
            for (const claim of usedClaims) {
              updates.push({
                claimId: claim.claimId,
                state: autonomous ? "dropped" : "pending",
                pageId: null,
                marker: null,
                dropReason: autonomous ? "undone" : null,
              });
            }
            for (const claimId of plan.superseded) {
              const claim = yield* WikiStore.readClaim(scopeOf(scopeId), claimId);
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
                state: autonomous ? "dropped" : "pending",
                pageId: null,
                marker: null,
                dropReason: autonomous ? "undone" : null,
              });
            }
            yield* WikiStore.updateClaims(scopeOf(scopeId), updates);
            plan.outcome = "undone";
          }
          yield* WikiStore.setRunPlanJson({
            scope: scopeOf(scopeId),
            runId,
            planJson: encodeJson(allPlans),
          });
          if (!allPlans.some((plan) => plan.outcome === "pending")) {
            yield* WikiStore.setRunUndone({ scope: scopeOf(scopeId), runId, now });
          }
          yield* WikiStore.insertRunRow({
            scope: scopeOf(scopeId),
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
      )
      .pipe(Effect.mapError(() => new SuiteWikiError({ reason: "Could not undo the wiki run." })));
    if (!committed.owned) {
      yield* adapter.markMovedAway(scopeId, runId);
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    yield* adapter.refresh(scopeId);
    return undoRunId;
  });

  // Applies or skips every pending plan on planned runs, oldest first, so an enabled auto-apply
  // scope carries its backlog without a review queue. Idempotent: a second pass finds nothing.
  const reconcile = Effect.fn(`${adapter.name}.reconcile`)(function* (scopeId: string) {
    const info = yield* adapter
      .readScope(scopeId)
      .pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: `That ${adapter.noun} no longer exists.` }),
        ),
      );
    if (info === null || info.archived || !info.wikiEnabled || !info.autoApply) return;
    const allRuns = yield* WikiStore.listAllRuns(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    const reviewOwned = reviewOwnedClaims(allRuns, null);
    if (reviewOwned.excluded.size > 0) {
      const pendingClaims = yield* WikiStore.listPendingClaims(scopeOf(scopeId)).pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki claims." })),
      );
      const drops: WikiStore.ClaimUpdate[] = [];
      for (const claim of pendingClaims) {
        const reason = reviewOwned.excluded.get(claim.claimId);
        if (reason === undefined) continue;
        drops.push({
          claimId: claim.claimId,
          state: "dropped",
          pageId: null,
          marker: null,
          dropReason: reason,
        });
      }
      if (drops.length > 0) {
        yield* WikiStore.updateClaims(scopeOf(scopeId), drops).pipe(
          Effect.mapError(
            () => new SuiteWikiError({ reason: "Could not drop the undone wiki claims." }),
          ),
        );
      }
    }
    const plannedRuns = yield* WikiStore.listPlannedRuns(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki runs." })),
    );
    for (const run of plannedRuns) {
      yield* applyRunWith(scopeId, run.runId, { auto: true }).pipe(
        Effect.asVoid,
        Effect.catchCause((cause) =>
          Effect.logWarning(`${adapter.name}.reconcile-run-failed`, {
            scopeId,
            runId: run.runId,
            cause,
          }),
        ),
      );
    }
  });

  const lint = Effect.fn(`${adapter.name}.lint`)(function* (scopeId: string) {
    const epoch = yield* adapter.startEpoch(scopeId);
    const settings = yield* readSettings;
    const now = yield* nowIso;
    const localDate = localDateOf(
      Date.parse(now),
      settings.dailyRollover.time,
      settings.dailyRollover.timeZone,
    );
    const pages = yield* WikiStore.listActivePages(scopeOf(scopeId)).pipe(
      Effect.mapError(() => new SuiteWikiError({ reason: "Could not read the wiki pages." })),
    );
    const claims = yield* WikiStore.listAppliedClaims(scopeOf(scopeId)).pipe(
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
      (yield* adapter
        .listMemories(scopeId)
        .pipe(
          Effect.mapError(
            () => new SuiteWikiError({ reason: `Could not read the ${adapter.noun}'s memories.` }),
          ),
        )).map((row) => [row.key, row]),
    );
    const artifactTexts = new Map(
      (yield* adapter
        .listArtifacts(scopeId)
        .pipe(
          Effect.mapError(
            () => new SuiteWikiError({ reason: `Could not read the ${adapter.noun}'s artifacts.` }),
          ),
        )).map((row) => [row.name, row]),
    );
    const info = yield* adapter.readScope(scopeId).pipe(Effect.orElseSucceed(() => null));
    const extraSources = yield* adapter.listExtraSources(
      scopeId,
      info ?? {
        archived: false,
        wikiEnabled: false,
        schedule: "off",
        autoApply: false,
        anchorThreadId: null,
      },
    );
    const kanbanTexts = new Map(
      extraSources
        .filter((source) => source.sourceKind === "kanban")
        .map((source) => [
          source.sourceRef,
          { exists: true, version: source.sourceVersion, text: source.text },
        ]),
    );
    const reportRefs = [
      ...new Set(
        applied.filter((claim) => claim.sourceKind === "report").map((claim) => claim.sourceRef),
      ),
    ];
    const reportTexts = new Map<string, CurrentSource>();
    for (const ref of reportRefs) {
      const text = yield* adapter
        .readSourceText(scopeId, "report", ref)
        .pipe(
          Effect.mapError(
            () => new SuiteWikiError({ reason: `Could not read the ${adapter.noun}'s reports.` }),
          ),
        );
      reportTexts.set(
        ref,
        text === null
          ? { exists: false, version: "", text: "" }
          : { exists: true, version: ref, text },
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
    const committed = yield* adapter
      .fence(
        scopeId,
        epoch,
        Effect.gen(function* () {
          yield* WikiStore.updateQuoteStates(scopeOf(scopeId), lintResult.quoteStates);
          yield* WikiStore.insertRunRow({
            scope: scopeOf(scopeId),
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
      )
      .pipe(
        Effect.mapError(() => new SuiteWikiError({ reason: "Could not store the wiki lint." })),
      );
    if (!committed.owned) {
      return yield* new SuiteWikiError({ reason: adapter.movedAwayReason });
    }
    yield* adapter.refresh(scopeId);
    return { runId, findings: lintResult.findings.map(toFinding) };
  });

  const withSql = <A, E>(effect: Effect.Effect<A, E, SqlClient.SqlClient>) =>
    Effect.provideService(effect, SqlClient.SqlClient, sql);

  return {
    index: Effect.fnUntraced(function* (scopeId: string) {
      return yield* withSql(index(scopeId));
    }),
    readPage: Effect.fnUntraced(function* (scopeId: string, slug: string) {
      return yield* withSql(readPage(scopeId, slug));
    }),
    search: Effect.fnUntraced(function* (scopeId: string, query: string) {
      return yield* withSql(search(scopeId, query));
    }),
    agentSnapshot: Effect.fnUntraced(function* (scopeId: string) {
      return yield* withSql(agentSnapshot(scopeId));
    }),
    listRuns: Effect.fnUntraced(function* (scopeId: string) {
      return yield* withSql(listRuns(scopeId));
    }),
    readRun: Effect.fnUntraced(function* (scopeId: string, runId: string) {
      return yield* withSql(readRun(scopeId, runId));
    }),
    setEnabled: Effect.fnUntraced(function* (scopeId: string, enabled: boolean) {
      return yield* withSql(setEnabled(scopeId, enabled));
    }),
    setSchedule: Effect.fnUntraced(function* (
      scopeId: string,
      schedule?: WikiSchedule,
      autoApply?: boolean,
    ) {
      return yield* withSql(setSchedule(scopeId, schedule, autoApply));
    }),
    reconcile: Effect.fnUntraced(function* (scopeId: string) {
      return yield* withSql(reconcile(scopeId));
    }),
    synthesize: (
      scopeId: string,
      options?: WikiSynthesizeOptions,
    ): Effect.Effect<WikiSynthesizeResult, SuiteWikiError> => withSql(synthesize(scopeId, options)),
    lint: Effect.fnUntraced(function* (scopeId: string) {
      return yield* withSql(lint(scopeId));
    }),
    applyRun: Effect.fnUntraced(function* (
      scopeId: string,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      return yield* withSql(applyRun(scopeId, runId, slugs));
    }),
    rejectRun: Effect.fnUntraced(function* (
      scopeId: string,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      return yield* withSql(rejectRun(scopeId, runId, slugs));
    }),
    undoRun: Effect.fnUntraced(function* (scopeId: string, runId: string) {
      return yield* withSql(undoRun(scopeId, runId));
    }),
  };
});
