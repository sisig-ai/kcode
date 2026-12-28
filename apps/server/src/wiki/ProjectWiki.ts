/**
 * The project wiki service: the scope-generic engine wired to one project's tables, sources and settings.
 */
import {
  type ModelSelection,
  ProjectId,
  type WikiFinding,
  type WikiIndex,
  type WikiPage,
  type WikiRunDetail,
  type WikiRunSummary,
  type WikiSchedule,
  type WikiSearchHit,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as NodeOS from "node:os";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { projectKnowledgeEligible } from "../projectKnowledge/eligibility.ts";
import * as ProjectKnowledge from "../projectKnowledge/ProjectKnowledge.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { newestRunOf } from "../rollover/DailyRollover.ts";
import { MODEL_UNSUITABLE_DRIVERS } from "../rollover/modelSelection.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { AgentWikiSnapshot } from "./agentView.ts";
import * as ProjectWikiSources from "./ProjectWikiSources.ts";
import { parseStoredSettings } from "./schedule.ts";
import type { SourceOrigin } from "./types.ts";
import * as WikiStore from "./WikiStore.ts";
import { projectWikiScope, PROJECT_WIKI_TABLES } from "./WikiTables.ts";
import {
  makeWikiEngine,
  SuiteWikiError,
  type WikiExtraSource,
  type WikiScopeAdapter,
  type WikiSynthesizeOptions,
  type WikiSynthesizeResult,
} from "./WikiEngine.ts";

export class ProjectWiki extends Context.Service<
  ProjectWiki,
  {
    readonly index: (projectId: ProjectId) => Effect.Effect<WikiIndex, SuiteWikiError>;
    readonly readPage: (
      projectId: ProjectId,
      slug: string,
    ) => Effect.Effect<WikiPage, SuiteWikiError>;
    readonly search: (
      projectId: ProjectId,
      query: string,
    ) => Effect.Effect<ReadonlyArray<WikiSearchHit>, SuiteWikiError>;
    readonly agentSnapshot: (
      projectId: ProjectId,
    ) => Effect.Effect<AgentWikiSnapshot, SuiteWikiError>;
    readonly listRuns: (
      projectId: ProjectId,
    ) => Effect.Effect<ReadonlyArray<WikiRunSummary>, SuiteWikiError>;
    readonly readRun: (
      projectId: ProjectId,
      runId: string,
    ) => Effect.Effect<WikiRunDetail, SuiteWikiError>;
    readonly setEnabled: (
      projectId: ProjectId,
      enabled: boolean,
    ) => Effect.Effect<boolean, SuiteWikiError>;
    readonly setSchedule: (
      projectId: ProjectId,
      schedule?: WikiSchedule,
      autoApply?: boolean,
    ) => Effect.Effect<
      { readonly schedule: WikiSchedule; readonly autoApply: boolean },
      SuiteWikiError
    >;
    /** Applies or skips pending plans on planned runs when auto-apply is on. Idempotent. */
    readonly reconcile: (projectId: ProjectId) => Effect.Effect<void, SuiteWikiError>;
    readonly synthesize: {
      (projectId: ProjectId): Effect.Effect<string, SuiteWikiError>;
      (
        projectId: ProjectId,
        options: { readonly trigger: "daily" },
      ): Effect.Effect<WikiSynthesizeResult, SuiteWikiError>;
    };
    readonly lint: (
      projectId: ProjectId,
    ) => Effect.Effect<
      { readonly runId: string; readonly findings: ReadonlyArray<WikiFinding> },
      SuiteWikiError
    >;
    readonly applyRun: (
      projectId: ProjectId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) => Effect.Effect<WikiRunDetail, SuiteWikiError>;
    readonly rejectRun: (
      projectId: ProjectId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) => Effect.Effect<WikiRunDetail, SuiteWikiError>;
    readonly undoRun: (
      projectId: ProjectId,
      runId: string,
    ) => Effect.Effect<string, SuiteWikiError>;
  }
>()("kcode/wiki/ProjectWiki") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const projectKnowledge = yield* ProjectKnowledge.ProjectKnowledge;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const withSql = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.provideService(effect, SqlClient.SqlClient, sql);

  const eligible = (projectId: ProjectId) =>
    projectKnowledgeEligible(projectId).pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
      Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, managedFolders),
    );

  const ensureEligible = Effect.fnUntraced(function* (projectId: ProjectId) {
    if (!(yield* eligible(projectId))) {
      return yield* new SuiteWikiError({ reason: "Project knowledge is off for this project." });
    }
  });

  const fence = <A, E, R>(scopeId: string, _epoch: number, effect: Effect.Effect<A, E, R>) =>
    withSql(
      sql.withTransaction(
        Effect.gen(function* () {
          const active = yield* ProjectWikiSources.projectIsActive(ProjectId.make(scopeId));
          if (!active) return { owned: false as const };
          return { owned: true as const, value: yield* effect };
        }),
      ),
    );

  const fenceWritable = <A, E, R>(scopeId: string, effect: Effect.Effect<A, E, R>) =>
    withSql(
      sql.withTransaction(
        Effect.gen(function* () {
          const active = yield* ProjectWikiSources.projectIsActive(ProjectId.make(scopeId));
          if (!active) return { owned: false as const };
          return { owned: true as const, value: yield* effect };
        }),
      ),
    );

  const refresh = (scopeId: string) => projectKnowledge.notify(ProjectId.make(scopeId));

  const startEpoch = () => Effect.succeed(0);

  const markMovedAway = Effect.fnUntraced(function* (scopeId: string, runId: string) {
    const written = yield* withSql(
      WikiStore.setRunState({
        scope: projectWikiScope(scopeId),
        runId,
        state: "failed",
        summary: "This project was removed.",
      }),
    ).pipe(
      Effect.as(true),
      Effect.catchCause((cause) =>
        Effect.logWarning("ProjectWiki.write-refused", {
          projectId: scopeId,
          runId,
          cause,
        }).pipe(Effect.as(false)),
      ),
    );
    if (written) yield* refresh(scopeId);
  });

  const adapter: WikiScopeAdapter = {
    tables: PROJECT_WIKI_TABLES,
    noun: "project",
    name: "ProjectWiki",
    movedAwayReason: "This project was removed.",
    readScope: (scopeId) =>
      withSql(ProjectWikiSources.readProjectRow(ProjectId.make(scopeId))).pipe(
        Effect.map((row) => {
          if (row === null) return null;
          const { schedule, autoApply } = parseStoredSettings(row.schedule, row.autoApply);
          return {
            archived: row.deletedAt !== null,
            wikiEnabled: row.wikiEnabled === 1,
            schedule,
            autoApply,
            anchorThreadId: null,
          };
        }),
      ),
    setEnabledRow: Effect.fnUntraced(function* (scopeId: string, enabled: boolean) {
      const updatedAt = yield* nowIso;
      yield* withSql(
        ProjectWikiSources.setWikiEnabled({
          projectId: ProjectId.make(scopeId),
          enabled,
          updatedAt,
        }),
      );
    }),
    setScheduleRow: Effect.fnUntraced(function* (
      scopeId: string,
      schedule: WikiSchedule,
      autoApply: boolean,
    ) {
      const updatedAt = yield* nowIso;
      yield* withSql(
        ProjectWikiSources.setWikiSchedule({
          projectId: ProjectId.make(scopeId),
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
    refresh,
    defaultModelSelection: Effect.fnUntraced(function* (scopeId: string) {
      const projectId = ProjectId.make(scopeId);
      const threads = yield* projections
        .listActiveThreads(projectId)
        .pipe(Effect.orElseSucceed(() => []));
      let bestSelection: ModelSelection | null = null;
      let bestAt = Number.NEGATIVE_INFINITY;
      for (const thread of threads) {
        const records = yield* projections
          .getThreadRecords(thread.id, ["runs"])
          .pipe(Effect.orElseSucceed(() => null));
        if (records === null) continue;
        const latest = newestRunOf(records.runs);
        if (latest === null) continue;
        const at = DateTime.toEpochMillis(
          latest.completedAt ?? latest.startedAt ?? latest.requestedAt,
        );
        if (at > bestAt) {
          bestAt = at;
          bestSelection = latest.modelSelection;
        }
      }
      if (bestSelection === null) {
        return yield* new SuiteWikiError({
          reason:
            "This project has no thread with a model yet, so the wiki cannot run. Pick a wiki model in Settings → Wiki.",
        });
      }
      const available = yield* providers.getProviders.pipe(Effect.orElseSucceed(() => []));
      const driver = available.find(
        (provider) => provider.instanceId === bestSelection.instanceId,
      )?.driver;
      if (driver !== undefined && MODEL_UNSUITABLE_DRIVERS.has(driver)) {
        return yield* new SuiteWikiError({
          reason: "The project's chat model cannot answer, so the wiki cannot run.",
        });
      }
      return bestSelection;
    }),
    resolveCwd: Effect.fnUntraced(function* (scopeId: string) {
      const row = yield* withSql(ProjectWikiSources.readProjectRow(ProjectId.make(scopeId))).pipe(
        Effect.orElseSucceed(() => null),
      );
      return row?.workspaceRoot ?? NodeOS.homedir();
    }),
    listMemories: (scopeId) => withSql(ProjectWikiSources.listMemoryRows(ProjectId.make(scopeId))),
    listArtifacts: (scopeId) =>
      withSql(ProjectWikiSources.listArtifactRows(ProjectId.make(scopeId))),
    artifactOrigin: () => "member" as SourceOrigin,
    listExtraSources: () => Effect.succeed([] as ReadonlyArray<WikiExtraSource>),
    readSourceText: Effect.fnUntraced(function* (
      scopeId: string,
      sourceKind: string,
      sourceRef: string,
    ) {
      const projectId = ProjectId.make(scopeId);
      if (sourceKind === "memory") {
        const row = yield* withSql(ProjectWikiSources.readMemoryText(projectId, sourceRef));
        return row === null ? null : `${sourceRef}: ${row.text}`;
      }
      if (sourceKind === "artifact") {
        const row = yield* withSql(ProjectWikiSources.readArtifactContent(projectId, sourceRef));
        return row === null ? null : row.content;
      }
      return null;
    }),
  };

  const engine = yield* makeWikiEngine(adapter);

  function synthesizeFor(projectId: ProjectId): Effect.Effect<string, SuiteWikiError>;
  function synthesizeFor(
    projectId: ProjectId,
    options: { readonly trigger: "daily" },
  ): Effect.Effect<WikiSynthesizeResult, SuiteWikiError>;
  function synthesizeFor(
    projectId: ProjectId,
    options?: WikiSynthesizeOptions,
  ): Effect.Effect<string | WikiSynthesizeResult, SuiteWikiError> {
    return ensureEligible(projectId).pipe(
      Effect.flatMap(() => engine.synthesize(projectId, options)),
      Effect.flatMap((result): Effect.Effect<string | WikiSynthesizeResult, SuiteWikiError> => {
        if (options?.trigger === "daily") return Effect.succeed(result);
        if (result.runId === null) {
          return Effect.fail(new SuiteWikiError({ reason: "Could not start the wiki run." }));
        }
        return Effect.succeed(result.runId);
      }),
    );
  }

  return ProjectWiki.of({
    index: Effect.fnUntraced(function* (projectId: ProjectId) {
      yield* ensureEligible(projectId);
      return yield* engine.index(projectId);
    }),
    readPage: Effect.fnUntraced(function* (projectId: ProjectId, slug: string) {
      yield* ensureEligible(projectId);
      return yield* engine.readPage(projectId, slug);
    }),
    search: Effect.fnUntraced(function* (projectId: ProjectId, query: string) {
      yield* ensureEligible(projectId);
      return yield* engine.search(projectId, query);
    }),
    agentSnapshot: Effect.fnUntraced(function* (projectId: ProjectId) {
      yield* ensureEligible(projectId);
      return yield* engine.agentSnapshot(projectId);
    }),
    listRuns: Effect.fnUntraced(function* (projectId: ProjectId) {
      yield* ensureEligible(projectId);
      return yield* engine.listRuns(projectId);
    }),
    readRun: Effect.fnUntraced(function* (projectId: ProjectId, runId: string) {
      yield* ensureEligible(projectId);
      return yield* engine.readRun(projectId, runId);
    }),
    setEnabled: Effect.fnUntraced(function* (projectId: ProjectId, enabled: boolean) {
      yield* ensureEligible(projectId);
      return yield* engine.setEnabled(projectId, enabled);
    }),
    setSchedule: Effect.fnUntraced(function* (
      projectId: ProjectId,
      schedule?: WikiSchedule,
      autoApply?: boolean,
    ) {
      yield* ensureEligible(projectId);
      return yield* engine.setSchedule(projectId, schedule, autoApply);
    }),
    reconcile: Effect.fnUntraced(function* (projectId: ProjectId) {
      yield* ensureEligible(projectId);
      return yield* engine.reconcile(projectId);
    }),
    synthesize: synthesizeFor as ProjectWiki["Service"]["synthesize"],
    lint: Effect.fnUntraced(function* (projectId: ProjectId) {
      yield* ensureEligible(projectId);
      return yield* engine.lint(projectId);
    }),
    applyRun: Effect.fnUntraced(function* (
      projectId: ProjectId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      yield* ensureEligible(projectId);
      return yield* engine.applyRun(projectId, runId, slugs);
    }),
    rejectRun: Effect.fnUntraced(function* (
      projectId: ProjectId,
      runId: string,
      slugs?: ReadonlyArray<string>,
    ) {
      yield* ensureEligible(projectId);
      return yield* engine.rejectRun(projectId, runId, slugs);
    }),
    undoRun: Effect.fnUntraced(function* (projectId: ProjectId, runId: string) {
      yield* ensureEligible(projectId);
      return yield* engine.undoRun(projectId, runId);
    }),
  });
});

export const layer = Layer.effect(ProjectWiki, make);
