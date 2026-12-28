/** Runs the opt-in daily wiki pass for every scheduled Suite and project. */
import { ProjectId, SuiteId } from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import { projectKnowledgeEligible } from "../projectKnowledge/eligibility.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ProjectWiki from "./ProjectWiki.ts";
import { parseStoredSettings } from "./schedule.ts";
import * as SuiteWiki from "./SuiteWiki.ts";

export const runDailyWikiPass = Effect.fn("WikiDailyPass.run")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const suiteWiki = yield* SuiteWiki.SuiteWiki;
  const projectWiki = yield* ProjectWiki.ProjectWiki;

  const suites = yield* sql<{
    readonly suiteId: string;
    readonly schedule: string;
    readonly autoApply: number | null;
  }>`
      SELECT s.suite_id AS "suiteId", COALESCE(w.schedule, 'off') AS "schedule",
             w.auto_apply AS "autoApply"
      FROM suites s
      JOIN suite_wiki_schedules w ON w.suite_id = s.suite_id
      WHERE s.wiki_enabled = 1 AND s.archived_at IS NULL
        AND (w.auto_apply = 1 OR w.schedule IN ('daily', 'daily-apply'))
      ORDER BY s.created_at, s.suite_id
    `;
  for (const row of suites) {
    const { schedule, autoApply } = parseStoredSettings(row.schedule, row.autoApply);
    const suiteId = SuiteId.make(row.suiteId);
    if (autoApply) {
      yield* suiteWiki.reconcile(suiteId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("WikiDailyPass.suite-reconcile-failed", {
            suiteId: row.suiteId,
            cause,
          }),
        ),
      );
    }
    if (schedule !== "daily") continue;
    yield* suiteWiki.synthesize(suiteId, { trigger: "daily" }).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("WikiDailyPass.suite-failed", { suiteId: row.suiteId, cause }),
      ),
    );
  }

  const projects = yield* sql<{
    readonly projectId: string;
    readonly schedule: string;
    readonly autoApply: number | null;
  }>`
      SELECT p.project_id AS "projectId", COALESCE(k.wiki_schedule, 'off') AS "schedule",
             k.wiki_auto_apply AS "autoApply"
      FROM projection_projects p
      JOIN project_knowledge k ON k.project_id = p.project_id
      WHERE p.deleted_at IS NULL AND k.wiki_enabled = 1
        AND (k.wiki_auto_apply = 1 OR k.wiki_schedule IN ('daily', 'daily-apply'))
      ORDER BY p.created_at, p.project_id
    `;
  for (const row of projects) {
    const { schedule, autoApply } = parseStoredSettings(row.schedule, row.autoApply);
    const projectId = ProjectId.make(row.projectId);
    const eligible = yield* projectKnowledgeEligible(projectId);
    if (!eligible) continue;
    if (autoApply) {
      yield* projectWiki.reconcile(projectId).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("WikiDailyPass.project-reconcile-failed", {
            projectId,
            cause,
          }),
        ),
      );
    }
    if (schedule !== "daily") continue;
    yield* projectWiki.synthesize(projectId, { trigger: "daily" }).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("WikiDailyPass.project-failed", { projectId, cause }),
      ),
    );
  }
});

export class WikiDailyPass extends Context.Service<
  WikiDailyPass,
  {
    readonly run: Effect.Effect<void>;
  }
>()("kcode/wiki/WikiDailyPass") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const suiteWiki = yield* SuiteWiki.SuiteWiki;
  const projectWiki = yield* ProjectWiki.ProjectWiki;
  const settings = yield* ServerSettings.ServerSettingsService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const run = runDailyWikiPass().pipe(
    Effect.provideService(SqlClient.SqlClient, sql),
    Effect.provideService(SuiteWiki.SuiteWiki, suiteWiki),
    Effect.provideService(ProjectWiki.ProjectWiki, projectWiki),
    Effect.provideService(ServerSettings.ServerSettingsService, settings),
    Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders),
    Effect.catchCause((cause) => Effect.logWarning("WikiDailyPass.failed", { cause })),
  );
  return WikiDailyPass.of({ run });
});

export const layer = Layer.effect(WikiDailyPass, make);
