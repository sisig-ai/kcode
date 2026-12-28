/**
 * The Suite wiki service: the scope-generic engine wired to one Suite's tables, sources and lease.
 */
import {
  type ModelSelection,
  SuiteId,
  ThreadId,
  type WikiFinding,
  type WikiIndex,
  type WikiPage,
  type WikiRunDetail,
  type WikiRunSummary,
  type WikiSchedule,
  type WikiSearchHit,
  suiteScopeId,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import { newestRunOf } from "../rollover/DailyRollover.ts";
import { MODEL_UNSUITABLE_DRIVERS } from "../rollover/modelSelection.ts";
import type { AgentWikiSnapshot } from "./agentView.ts";
import { renderKanbanCardSource } from "./kanbanSource.ts";
import * as SuiteWikiSources from "./SuiteWikiSources.ts";
import { parseStoredSettings } from "./schedule.ts";
import { isFinishedReport, reportBody } from "./units.ts";
import type { SourceOrigin } from "./types.ts";
import * as WikiStore from "./WikiStore.ts";
import { SUITE_WIKI_TABLES, suiteWikiScope } from "./WikiTables.ts";
import {
  makeWikiEngine,
  SuiteWikiError,
  type WikiExtraSource,
  type WikiScopeAdapter,
  type WikiScopeInfo,
  type WikiSynthesizeOptions,
  type WikiSynthesizeResult,
} from "./WikiEngine.ts";

export { runLimits, SuiteWikiError } from "./WikiEngine.ts";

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
    readonly setSchedule: (
      suiteId: SuiteId,
      schedule?: WikiSchedule,
      autoApply?: boolean,
    ) => Effect.Effect<
      { readonly schedule: WikiSchedule; readonly autoApply: boolean },
      SuiteWikiError
    >;
    /** Applies or skips pending plans on planned runs when auto-apply is on. Idempotent. */
    readonly reconcile: (suiteId: SuiteId) => Effect.Effect<void, SuiteWikiError>;
    /** Claims a run synchronously and returns its id once the extract and weave work is forked. */
    readonly synthesize: {
      (suiteId: SuiteId): Effect.Effect<string, SuiteWikiError>;
      (
        suiteId: SuiteId,
        options: { readonly trigger: "daily" },
      ): Effect.Effect<WikiSynthesizeResult, SuiteWikiError>;
    };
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
  const suites = yield* SuiteService.SuiteService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const controlPlane = yield* ControlPlane.ControlPlane;

  const withSql = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, SqlClient.SqlClient, sql);

  const fence = <A, E, R>(scopeId: string, epoch: number, effect: Effect.Effect<A, E, R>) => {
    const controlScopeId = suiteScopeId(scopeId);
    return withSql(
      controlPlane.withGate(
        controlScopeId,
        "shared",
      )(
        sql.withTransaction(
          Effect.gen(function* () {
            const writable = yield* controlPlane
              .assertWritable(controlScopeId)
              .pipe(
                Effect.as(true),
                Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
              );
            if (!writable) return { owned: false as const };
            const lease = yield* controlPlane.get(controlScopeId);
            const unchanged = Option.match(lease, {
              onNone: () => epoch === 0,
              onSome: (value) => value.epoch === epoch && value.state === "active",
            });
            if (!unchanged) return { owned: false as const };
            return { owned: true as const, value: yield* effect };
          }),
        ),
      ),
    );
  };

  const fenceWritable = <A, E, R>(scopeId: string, effect: Effect.Effect<A, E, R>) => {
    const controlScopeId = suiteScopeId(scopeId);
    return withSql(
      controlPlane.withGate(
        controlScopeId,
        "shared",
      )(
        sql.withTransaction(
          Effect.gen(function* () {
            const writable = yield* controlPlane
              .assertWritable(controlScopeId)
              .pipe(
                Effect.as(true),
                Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }),
              );
            if (!writable) return { owned: false as const };
            return { owned: true as const, value: yield* effect };
          }),
        ),
      ),
    );
  };

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const refresh = suites.refresh.pipe(
    Effect.catchCause((cause) => Effect.logWarning("SuiteWiki.refresh-failed", { cause })),
  );

  const startEpoch = Effect.fnUntraced(function* (scopeId: string) {
    const controlScopeId = suiteScopeId(scopeId);
    const writable = yield* controlPlane
      .assertWritable(controlScopeId)
      .pipe(Effect.as(true), Effect.catchTags({ ControlPlaneError: () => Effect.succeed(false) }));
    if (!writable) {
      return yield* new SuiteWikiError({ reason: "This Suite is read-only on this machine." });
    }
    const lease = yield* controlPlane.get(controlScopeId);
    if (Option.isSome(lease)) {
      if (lease.value.state !== "active") {
        return yield* new SuiteWikiError({ reason: "This Suite is moving to another machine." });
      }
      return lease.value.epoch;
    }
    return 0;
  });

  const markMovedAway = Effect.fnUntraced(function* (scopeId: string, runId: string) {
    const written = yield* fenceWritable(
      scopeId,
      WikiStore.setRunState({
        scope: suiteWikiScope(scopeId),
        runId,
        state: "failed",
        summary: "This Suite moved to another machine.",
      }),
    ).pipe(Effect.catchCause(() => Effect.succeed({ owned: false as const })));
    if (!written.owned) {
      yield* Effect.logWarning("SuiteWiki.write-refused", { suiteId: scopeId, runId });
    } else {
      yield* refresh;
    }
  });

  const adapter: WikiScopeAdapter = {
    tables: SUITE_WIKI_TABLES,
    noun: "Suite",
    name: "SuiteWiki",
    movedAwayReason: "This Suite moved to another machine.",
    readScope: (scopeId) =>
      withSql(SuiteWikiSources.readSuiteRow(SuiteId.make(scopeId))).pipe(
        Effect.map((row) => {
          if (row === null) return null;
          const { schedule, autoApply } = parseStoredSettings(row.schedule, row.autoApply);
          return {
            archived: row.archivedAt !== null,
            wikiEnabled: row.wikiEnabled === 1,
            schedule,
            autoApply,
            anchorThreadId: row.coordinatorThreadId,
          };
        }),
      ),
    setEnabledRow: (scopeId, enabled) =>
      withSql(SuiteWikiSources.setWikiEnabled({ suiteId: SuiteId.make(scopeId), enabled })),
    setScheduleRow: Effect.fnUntraced(function* (
      scopeId: string,
      schedule: WikiSchedule,
      autoApply: boolean,
    ) {
      const updatedAt = yield* nowIso;
      yield* withSql(
        SuiteWikiSources.setWikiSchedule({
          suiteId: SuiteId.make(scopeId),
          schedule,
          autoApply,
          updatedAt,
        }),
      );
    }),
    startEpoch,
    markMovedAway,
    fence,
    fenceWritable,
    refresh: (_scopeId: string) => refresh,
    defaultModelSelection: Effect.fnUntraced(function* (_scopeId: string, info: WikiScopeInfo) {
      const threadId = info.anchorThreadId;
      if (threadId === null) {
        return yield* new SuiteWikiError({
          reason: "The Suite's chat has no model yet, so the wiki cannot run.",
        });
      }
      const records = yield* projections
        .getThreadProjection(ThreadId.make(threadId))
        .pipe(Effect.orElseSucceed(() => null));
      const latest = records === null ? null : newestRunOf(records.runs);
      const modelSelection: ModelSelection | undefined = latest?.modelSelection;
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
    }),
    resolveCwd: Effect.fnUntraced(function* (_scopeId: string, info: WikiScopeInfo) {
      const threadId = info.anchorThreadId;
      if (threadId === null) return NodeOS.homedir();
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
    }),
    listMemories: (scopeId) => withSql(SuiteWikiSources.listMemoryRows(SuiteId.make(scopeId))),
    listArtifacts: (scopeId) => withSql(SuiteWikiSources.listArtifactRows(SuiteId.make(scopeId))),
    artifactOrigin: (artifact, info) =>
      (artifact.updatedByThreadId === info.anchorThreadId
        ? "coordinator"
        : "member") as SourceOrigin,
    listExtraSources: Effect.fnUntraced(function* (scopeId: string, info: WikiScopeInfo) {
      const suiteId = SuiteId.make(scopeId);
      const cards = yield* withSql(SuiteWikiSources.listDoneKanbanCards(suiteId)).pipe(
        Effect.mapError(
          () => new SuiteWikiError({ reason: "Could not read the Suite's Kanban cards." }),
        ),
      );
      const reportRows =
        info.anchorThreadId === null
          ? []
          : (yield* withSql(SuiteWikiSources.listReportRows(info.anchorThreadId)).pipe(
              Effect.mapError(
                () => new SuiteWikiError({ reason: "Could not read the Suite's reports." }),
              ),
            )).filter(
              (report): report is SuiteWikiSources.WikiReportRow & { readonly text: string } =>
                report.text !== null && isFinishedReport(report.text),
            );
      return [
        ...cards.map((card): WikiExtraSource => ({
          sourceKind: "kanban",
          sourceRef: card.cardKey,
          sourceVersion: card.updatedAt,
          sourceOrigin: (card.createdByThreadId === info.anchorThreadId
            ? "coordinator"
            : "member") as SourceOrigin,
          sourceAt: card.updatedAt,
          text: renderKanbanCardSource(card, card.artifactNames, card.comments),
        })),
        ...reportRows.map((report): WikiExtraSource => ({
          sourceKind: "report",
          sourceRef: report.messageId,
          sourceVersion: report.messageId,
          sourceOrigin: "member",
          sourceAt: report.createdAt,
          text: reportBody(report.text),
        })),
      ];
    }),
    readSourceText: Effect.fnUntraced(function* (
      scopeId: string,
      sourceKind: string,
      sourceRef: string,
    ) {
      const suiteId = SuiteId.make(scopeId);
      if (sourceKind === "memory") {
        const row = yield* withSql(SuiteWikiSources.readMemoryText(suiteId, sourceRef));
        return row === null ? null : `${sourceRef}: ${row.text}`;
      }
      if (sourceKind === "artifact") {
        const row = yield* withSql(SuiteWikiSources.readArtifactContent(suiteId, sourceRef));
        return row === null ? null : row.content;
      }
      if (sourceKind === "report") {
        const row = yield* withSql(SuiteWikiSources.readReportText(sourceRef));
        return row === null || row.text === null ? null : reportBody(row.text);
      }
      if (sourceKind === "kanban") {
        const row = yield* withSql(SuiteWikiSources.readDoneKanbanCard(suiteId, sourceRef));
        return row === null ? null : renderKanbanCardSource(row, row.artifactNames, row.comments);
      }
      return null;
    }),
  };

  const engine = yield* makeWikiEngine(adapter);

  function synthesizeFor(suiteId: SuiteId): Effect.Effect<string, SuiteWikiError>;
  function synthesizeFor(
    suiteId: SuiteId,
    options: { readonly trigger: "daily" },
  ): Effect.Effect<WikiSynthesizeResult, SuiteWikiError>;
  function synthesizeFor(
    suiteId: SuiteId,
    options?: WikiSynthesizeOptions,
  ): Effect.Effect<string | WikiSynthesizeResult, SuiteWikiError> {
    return engine.synthesize(suiteId, options).pipe(
      Effect.flatMap((result): Effect.Effect<string | WikiSynthesizeResult, SuiteWikiError> => {
        if (options?.trigger === "daily") return Effect.succeed(result);
        if (result.runId === null) {
          return Effect.fail(new SuiteWikiError({ reason: "Could not start the wiki run." }));
        }
        return Effect.succeed(result.runId);
      }),
    );
  }

  return SuiteWiki.of({
    index: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* engine.index(suiteId);
    }),
    readPage: Effect.fnUntraced(function* (suiteId: SuiteId, slug: string) {
      return yield* engine.readPage(suiteId, slug);
    }),
    search: Effect.fnUntraced(function* (suiteId: SuiteId, query: string) {
      return yield* engine.search(suiteId, query);
    }),
    agentSnapshot: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* engine.agentSnapshot(suiteId);
    }),
    listRuns: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* engine.listRuns(suiteId);
    }),
    readRun: Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
      return yield* engine.readRun(suiteId, runId);
    }),
    setEnabled: Effect.fnUntraced(function* (suiteId: SuiteId, enabled: boolean) {
      return yield* engine.setEnabled(suiteId, enabled);
    }),
    setSchedule: Effect.fnUntraced(function* (
      suiteId: SuiteId,
      schedule?: WikiSchedule,
      autoApply?: boolean,
    ) {
      return yield* engine.setSchedule(suiteId, schedule, autoApply);
    }),
    reconcile: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* engine.reconcile(suiteId);
    }),
    synthesize: synthesizeFor as SuiteWiki["Service"]["synthesize"],
    lint: Effect.fnUntraced(function* (suiteId: SuiteId) {
      return yield* engine.lint(suiteId);
    }),
    applyRun: Effect.fnUntraced(function* (
      suiteId: SuiteId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      return yield* engine.applyRun(suiteId, runId, slugs);
    }),
    rejectRun: Effect.fnUntraced(function* (
      suiteId: SuiteId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      return yield* engine.rejectRun(suiteId, runId, slugs);
    }),
    undoRun: Effect.fnUntraced(function* (suiteId: SuiteId, runId: string) {
      return yield* engine.undoRun(suiteId, runId);
    }),
  });
});

export const layer = Layer.effect(SuiteWiki, make);
