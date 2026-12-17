import { type ModelSelection, ProjectId } from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectWiki from "../wiki/ProjectWiki.ts";
import * as ProjectKnowledge from "./ProjectKnowledge.ts";

const BASE_MS = Date.parse("2026-07-10T04:30:00.000Z");
const PROJECT = ProjectId.make("project-wiki-notify");
const CODEX: ModelSelection = {
  instanceId: "codex" as ModelSelection["instanceId"],
  model: "gpt-5.4",
};

const drain = (turns = 120) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < turns; turn += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 millis");
    }
  });

const seedProject = (sql: SqlClient.SqlClient) => sql`
  INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
  VALUES (
    ${PROJECT}, 'Project wiki notify', '/tmp/project-wiki-notify', '[]',
    '2026-07-09T04:30:00.000Z', '2026-07-09T04:30:00.000Z', NULL
  )
`;

const seedMemory = (sql: SqlClient.SqlClient, key: string, text: string) => sql`
  INSERT INTO project_memories (project_id, key, text, kind, origin, updated_at)
  VALUES (${PROJECT}, ${key}, ${text}, 'fact', 'owner', '2026-07-10T03:30:00.000Z')
`;

it.effect(
  "project wiki enable, schedule, run finish and page apply each emit a summary change",
  () => {
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
    const base = Layer.merge(database, migrations);
    const projectStore = ProjectStore.layer.pipe(Layer.provide(base));
    const projectKnowledge = ProjectKnowledge.layer.pipe(
      Layer.provide(Layer.merge(base, projectStore)),
    );
    const replies: Array<string> = [];
    const settings = ServerSettings.layerTest({
      dailyRollover: { time: "04:00", timeZone: "UTC" },
      projectKnowledge: { enabled: true },
      wiki: { synthesisModel: { mode: "custom", modelSelection: CODEX } },
    });
    const projections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
      listActiveThreads: () => Effect.succeed([]),
      getThreadProjection: () => Effect.succeed(null),
      getThreadRecords: () => Effect.succeed({ runs: [] }),
    } as never);
    const providers = Layer.succeed(ProviderRegistry.ProviderRegistry, {
      getProviders: Effect.succeed([
        { instanceId: CODEX.instanceId, driver: "codex", enabled: true, models: [] },
      ]),
    } as never);
    const managedFolders = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
      isScratchProject: () => Effect.succeed(false),
      scratchProjectState: () => Effect.succeed("not-scratch" as const),
    } as never);
    const textGeneration = Layer.succeed(TextGeneration.TextGeneration, {
      generateAdvice: () =>
        Effect.sync(() => ({
          advice: replies.shift() ?? "",
        })),
    } as never);
    const wikiLayer = ProjectWiki.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          database,
          settings,
          projectStore,
          projectKnowledge,
          projections,
          providers,
          managedFolders,
          textGeneration,
        ),
      ),
    );

    return Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const wiki = yield* ProjectWiki.ProjectWiki;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql);
      yield* TestClock.setTime(BASE_MS);

      const events = yield* Queue.unbounded<{ readonly projectId: ProjectId }>();
      yield* knowledge.changes.pipe(
        Stream.runForEach((change) => Queue.offer(events, change)),
        Effect.forkScoped,
      );
      yield* Effect.yieldNow;

      yield* wiki.setEnabled(PROJECT, true);
      assert.equal((yield* Queue.take(events)).projectId, PROJECT);

      yield* wiki.setSchedule(PROJECT, "daily");
      assert.equal((yield* Queue.take(events)).projectId, PROJECT);

      yield* seedMemory(sql, "no-claim", "No durable fact here.");
      replies.push(JSON.stringify({ units: [{ unit: "u1", nothingDurable: true }] }));
      yield* wiki.synthesize(PROJECT);
      yield* drain();
      assert.equal((yield* Queue.take(events)).projectId, PROJECT);

      yield* seedMemory(sql, "tabs", "Use tabs for indentation.");
      replies.push(
        JSON.stringify({
          units: [
            {
              unit: "u1",
              claims: [
                {
                  text: "Use tabs for indentation.",
                  quote: "Use tabs for indentation.",
                  newPage: { slug: "style", title: "Style", category: "runbooks" },
                },
              ],
            },
          ],
        }),
        JSON.stringify({
          baseRevision: 0,
          summary: "Style rules.",
          edits: [{ op: "add_section", path: "Rules", text: "Use tabs. [^c1]" }],
          uses: [{ marker: "c1", claim: "c1" }],
          unused: [],
        }),
      );
      const runId = yield* wiki.synthesize(PROJECT);
      yield* drain();
      assert.equal((yield* Queue.take(events)).projectId, PROJECT);
      assert.equal((yield* Queue.take(events)).projectId, PROJECT);

      yield* wiki.applyRun(PROJECT, runId);
      assert.equal((yield* Queue.take(events)).projectId, PROJECT);
    }).pipe(Effect.provide(Layer.mergeAll(base, projectKnowledge, wikiLayer)), Effect.scoped);
  },
);
