// oxlint-disable effecttsgo/global-date -- fixed instants and ISO fixtures; stored strings are compared.
import { EnvironmentId, type ModelSelection, ProjectId, SuiteId, ThreadId } from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectKnowledge from "../projectKnowledge/ProjectKnowledge.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectWiki from "./ProjectWiki.ts";
import * as SuiteWiki from "./SuiteWiki.ts";
import * as WikiDailyPass from "./WikiDailyPass.ts";

const BASE_MS = Date.parse("2026-07-10T04:30:00.000Z");
const CODEX: ModelSelection = {
  instanceId: "codex" as ModelSelection["instanceId"],
  model: "gpt-5.4",
};

const iso = (ms: number): string => new Date(ms).toISOString();

interface Harness {
  calls: Array<{
    readonly prompt: string;
    readonly modelSelection: ModelSelection;
    readonly timeoutMs: number | undefined;
  }>;
  readonly threadIds: Map<string, ThreadId[]>;
  readonly projections: Map<string, unknown>;
  readonly scratchProjects: Set<ProjectId>;
  setThread: (projectId: ProjectId, threadId: ThreadId, model: ModelSelection | null) => void;
  setSuiteThread: (threadId: ThreadId, model: ModelSelection | null) => void;
}

const claim = (input: {
  readonly text: string;
  readonly quote: string;
  readonly newPage?: { readonly slug: string; readonly title: string; readonly category: string };
}): Record<string, unknown> => ({ ...input });

const extractReply = (
  units: ReadonlyArray<{
    readonly unit: string;
    readonly claims?: ReadonlyArray<unknown>;
    readonly nothingDurable?: boolean;
  }>,
): string => JSON.stringify({ units });

const weaveReply = (input: {
  readonly edits: ReadonlyArray<{
    readonly op: string;
    readonly path: string;
    readonly text: string;
  }>;
  readonly uses?: ReadonlyArray<{ readonly marker: string; readonly claim: string }>;
  readonly unused?: ReadonlyArray<{ readonly claim: string; readonly reason: string }>;
  readonly summary?: string;
}): string =>
  JSON.stringify({
    baseRevision: 0,
    summary: input.summary ?? "Updated.",
    edits: input.edits,
    uses: input.uses ?? [{ marker: "c1", claim: "c1" }],
    unused: input.unused ?? [],
  });

const projectionOf = (threadId: ThreadId, model: ModelSelection | null) =>
  ({
    thread: {
      id: threadId,
      projectId: "project-1",
      worktreePath: null,
      activeProviderThreadId: "provider-thread:1",
    },
    runs:
      model === null
        ? []
        : [
            {
              id: "run:1",
              threadId,
              ordinal: 1,
              status: "completed" as const,
              requestedAt: DateTime.makeUnsafe(BASE_MS - 60_000),
              startedAt: DateTime.makeUnsafe(BASE_MS - 60_000),
              completedAt: DateTime.makeUnsafe(BASE_MS - 30_000),
              modelSelection: model,
            },
          ],
    messages: [],
    runtimeRequests: [],
    contextTransfers: [],
    providerThreads: [],
    providerTurns: [],
    turnItems: [],
  }) as unknown;

const drain = (turns = 400) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < turns; turn += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 millis");
    }
  });

const fallbackReply = (prompt: string): string => {
  if (prompt.startsWith("# Extract claims")) {
    const units = [
      ...prompt.matchAll(
        /<unit id="(u\d+)" kind="[^"]+" ref="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/unit>/g,
      ),
    ].map((match) => {
      const id = match[1]!;
      const ref = match[2]!;
      const full = match[3]!.trim();
      const separator = full.indexOf(": ");
      const text = separator >= 0 ? full.slice(separator + 2).trim() : full;
      const quote = text.slice(0, 280);
      const slug = `page-${ref.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`
        .slice(0, 50)
        .replace(/-+$/g, "");
      return {
        unit: id,
        claims: [
          claim({ text: quote, quote, newPage: { slug, title: ref, category: "entities" } }),
        ],
      };
    });
    return extractReply(units);
  }
  return weaveReply({
    edits: [{ op: "add_section", path: "Notes", text: "Durable wiki fact. [^c1]" }],
    uses: [{ marker: "c1", claim: "c1" }],
    unused: [],
  });
};

const makeTest = (overrides: Parameters<typeof ServerSettings.layerTest>[0] = {}) => {
  const harness: Harness = {
    calls: [],
    threadIds: new Map(),
    projections: new Map(),
    scratchProjects: new Set(),
    setThread: (projectId, threadId, model) => {
      const key = String(projectId);
      const current = harness.threadIds.get(key);
      if (current === undefined) harness.threadIds.set(key, [threadId]);
      else if (!current.includes(threadId)) current.push(threadId);
      harness.projections.set(String(threadId), projectionOf(threadId, model));
    },
    setSuiteThread: (threadId, model) => {
      harness.projections.set(String(threadId), projectionOf(threadId, model));
    },
  };
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const base = Layer.merge(database, migrations);
  const environment = Layer.succeed(
    ServerEnvironment.ServerEnvironmentIdentity,
    ServerEnvironment.ServerEnvironmentIdentity.of({
      getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
    }),
  );
  const controlPlane = ControlPlane.layer.pipe(Layer.provide(base), Layer.provide(environment));
  const projectStore = ProjectStore.layer.pipe(Layer.provide(base));
  const projectKnowledge = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.merge(base, projectStore)),
  );
  const settings = ServerSettings.layerTest({
    dailyRollover: { time: "04:00", timeZone: "UTC" },
    ...overrides,
  });
  const suites = Layer.succeed(SuiteService.SuiteService, {
    refresh: Effect.void,
  } as never);
  const projections = Layer.succeed(ProjectionStore.ProjectionStoreV2, {
    listActiveThreads: ((projectId?: ProjectId) =>
      Effect.succeed(
        (projectId === undefined
          ? [...harness.threadIds.values()].flat()
          : (harness.threadIds.get(String(projectId)) ?? [])
        ).map((id) => ({ id })),
      )) as never,
    getThreadProjection: ((threadId: ThreadId) =>
      Effect.succeed(harness.projections.get(String(threadId)) ?? null)) as never,
    getThreadRecords: ((threadId: ThreadId) =>
      Effect.succeed({
        runs:
          (harness.projections.get(String(threadId)) as { runs?: unknown } | undefined)?.runs ?? [],
      })) as never,
  } as never);
  const providers = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([
      { instanceId: CODEX.instanceId, driver: "codex", enabled: true, models: [] },
    ]),
  } as never);
  const managedFolders = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    isScratchProject: (projectId: ProjectId) =>
      Effect.succeed(harness.scratchProjects.has(projectId)),
    scratchProjectState: (projectId: ProjectId) =>
      Effect.succeed(
        harness.scratchProjects.has(projectId) ? ("scratch" as const) : ("not-scratch" as const),
      ),
  } as never);
  const textGeneration = Layer.succeed(TextGeneration.TextGeneration, {
    generateAdvice: ((input: {
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
      readonly timeoutMs?: number | undefined;
    }) =>
      Effect.sync(() => {
        harness.calls.push({
          prompt: input.prompt,
          modelSelection: input.modelSelection,
          timeoutMs: input.timeoutMs,
        });
        return { advice: fallbackReply(input.prompt) };
      })) as never,
  } as never);
  const suiteWikiLayer = SuiteWiki.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        base,
        settings,
        suites,
        projections,
        projectStore,
        providers,
        textGeneration,
        controlPlane,
      ),
    ),
  );
  const projectWikiLayer = ProjectWiki.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        base,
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
  const run = <A, E, R>(
    body: (context: {
      readonly sql: SqlClient.SqlClient;
      readonly harness: Harness;
      readonly suiteWiki: SuiteWiki.SuiteWiki["Service"];
      readonly projectWiki: ProjectWiki.ProjectWiki["Service"];
    }) => Effect.Effect<A, E, R>,
  ) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const suiteWiki = yield* SuiteWiki.SuiteWiki;
      const projectWiki = yield* ProjectWiki.ProjectWiki;
      return yield* body({ sql, harness, suiteWiki, projectWiki });
    }).pipe(
      Effect.provide(
        Layer.mergeAll(database, settings, managedFolders, suiteWikiLayer, projectWikiLayer),
      ),
      Effect.scoped,
    );
  return { harness, run };
};

const seedSuite = (
  sql: SqlClient.SqlClient,
  suiteId: SuiteId,
  input: {
    readonly wikiEnabled?: boolean;
    readonly archivedAt?: string | null;
    readonly createdAt?: string;
  } = {},
) =>
  sql`
    INSERT INTO suites
      (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
    VALUES (
      ${suiteId}, ${String(suiteId)}, ${String(suiteId)}, 'Goal',
      ${ThreadId.make(`thread:${String(suiteId)}`)},
      ${input.createdAt ?? iso(BASE_MS - 86_400_000)}, ${input.archivedAt ?? null},
      ${(input.wikiEnabled ?? true) ? 1 : 0}
    )
  `;

const seedSuiteMemory = (sql: SqlClient.SqlClient, suiteId: SuiteId, key: string, text: string) =>
  sql`
    INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
    VALUES (${suiteId}, ${key}, ${text}, 'fact', 'owner', ${iso(BASE_MS - 3_600_000)})
  `;

const seedProject = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  input: {
    readonly deletedAt?: string | null;
    readonly createdAt?: string;
  } = {},
) =>
  sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
    VALUES (
      ${projectId}, ${String(projectId)}, ${`/tmp/${String(projectId)}`}, '[]',
      ${input.createdAt ?? iso(BASE_MS - 86_400_000)}, ${iso(BASE_MS - 86_400_000)},
      ${input.deletedAt ?? null}
    )
  `;

const seedProjectMemory = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  key: string,
  text: string,
) =>
  sql`
    INSERT INTO project_memories (project_id, key, text, kind, origin, updated_at)
    VALUES (${projectId}, ${key}, ${text}, 'fact', 'owner', ${iso(BASE_MS - 3_600_000)})
  `;

const suiteRuns = (sql: SqlClient.SqlClient, suiteId?: SuiteId) =>
  suiteId === undefined
    ? sql<{
        readonly runId: string;
        readonly suiteId: string;
        readonly state: string;
        readonly trigger: string;
        readonly localDate: string;
        readonly summary: string | null;
      }>`
        SELECT run_id AS "runId", suite_id AS "suiteId", state, trigger,
               local_date AS "localDate", summary
        FROM wiki_runs ORDER BY created_at, rowid
      `
    : sql<{
        readonly runId: string;
        readonly suiteId: string;
        readonly state: string;
        readonly trigger: string;
        readonly localDate: string;
        readonly summary: string | null;
      }>`
        SELECT run_id AS "runId", suite_id AS "suiteId", state, trigger,
               local_date AS "localDate", summary
        FROM wiki_runs WHERE suite_id = ${suiteId} ORDER BY created_at, rowid
      `;

const projectRuns = (sql: SqlClient.SqlClient, projectId?: ProjectId) =>
  projectId === undefined
    ? sql<{
        readonly runId: string;
        readonly projectId: string;
        readonly state: string;
        readonly trigger: string;
        readonly localDate: string;
        readonly summary: string | null;
      }>`
        SELECT run_id AS "runId", project_id AS "projectId", state, trigger,
               local_date AS "localDate", summary
        FROM project_wiki_runs ORDER BY created_at, rowid
      `
    : sql<{
        readonly runId: string;
        readonly projectId: string;
        readonly state: string;
        readonly trigger: string;
        readonly localDate: string;
        readonly summary: string | null;
      }>`
        SELECT run_id AS "runId", project_id AS "projectId", state, trigger,
               local_date AS "localDate", summary
        FROM project_wiki_runs WHERE project_id = ${projectId}
        ORDER BY created_at, rowid
      `;

const pageCount = (sql: SqlClient.SqlClient, table: "wiki_pages" | "project_wiki_pages") =>
  sql<{ readonly count: number }>`SELECT COUNT(*) AS "count" FROM ${sql.literal(table)}`.pipe(
    Effect.map((rows) => rows[0]?.count ?? 0),
  );

it.effect(
  "a Suite and a project both run in one pass, stop at review, and a second pass the same day starts nothing",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-daily");
    const PROJECT = ProjectId.make("project-daily");
    const SUITE_THREAD = ThreadId.make("thread:suite-daily");
    const PROJECT_THREAD = ThreadId.make("thread:project-daily");
    return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        yield* seedProject(sql, PROJECT);
        harness.setSuiteThread(SUITE_THREAD, CODEX);
        harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* projectWiki.setEnabled(PROJECT, true);
        assert.equal(yield* suiteWiki.setSchedule(SUITE, "daily"), "daily");
        assert.equal(yield* projectWiki.setSchedule(PROJECT, "daily"), "daily");
        yield* seedSuiteMemory(
          sql,
          SUITE,
          "suite-fact",
          "Suite daily fact is durable and recorded.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-fact",
          "Project daily fact is durable and recorded.",
        );
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 1);
        assert.equal(sRuns[0]?.trigger, "daily");
        assert.equal(sRuns[0]?.state, "planned");
        assert.equal(sRuns[0]?.localDate, "2026-07-10");
        assert.lengthOf(pRuns, 1);
        assert.equal(pRuns[0]?.trigger, "daily");
        assert.equal(pRuns[0]?.state, "planned");
        assert.equal(pRuns[0]?.localDate, "2026-07-10");
        assert.equal(yield* pageCount(sql, "wiki_pages"), 0);
        assert.equal(yield* pageCount(sql, "project_wiki_pages"), 0);
        assert.isAbove(harness.calls.length, 0);

        const callsAfterFirst = harness.calls.length;
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsAfterFirst);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
        assert.lengthOf(yield* projectRuns(sql, PROJECT), 1);
      }),
    );
  },
);

it.effect(
  "a daily pass skips unchanged sources while the newest ingest run waits for review, and runs after a change",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-daily-review");
    const PROJECT = ProjectId.make("project-daily-review");
    const SUITE_THREAD = ThreadId.make("thread:suite-daily-review");
    const PROJECT_THREAD = ThreadId.make("thread:project-daily-review");
    return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        yield* seedProject(sql, PROJECT);
        harness.setSuiteThread(SUITE_THREAD, CODEX);
        harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        yield* projectWiki.setEnabled(PROJECT, true);
        yield* projectWiki.setSchedule(PROJECT, "daily");
        yield* seedSuiteMemory(sql, SUITE, "suite-fact", "Suite daily review fact is durable.");
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-fact",
          "Project daily review fact is durable.",
        );
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
        assert.lengthOf(yield* projectRuns(sql, PROJECT), 1);
        assert.equal((yield* suiteRuns(sql, SUITE))[0]?.state, "planned");
        assert.equal((yield* projectRuns(sql, PROJECT))[0]?.state, "planned");
        const callsAfterDayOne = harness.calls.length;
        assert.isAbove(callsAfterDayOne, 0);

        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsAfterDayOne);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
        assert.lengthOf(yield* projectRuns(sql, PROJECT), 1);

        yield* sql`
          UPDATE suite_memories SET text = 'Suite changed fact is durable.',
            updated_at = ${iso(BASE_MS + 86_400_000)}
          WHERE suite_id = ${SUITE} AND key = 'suite-fact'
        `;
        yield* sql`
          UPDATE project_memories SET text = 'Project changed fact is durable.',
            updated_at = ${iso(BASE_MS + 86_400_000)}
          WHERE project_id = ${PROJECT} AND key = 'project-fact'
        `;
        yield* TestClock.setTime(BASE_MS + 2 * 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 2);
        assert.lengthOf(yield* projectRuns(sql, PROJECT), 2);
        assert.isAbove(harness.calls.length, callsAfterDayOne);
      }),
    );
  },
);

it.effect("the daily pass picks up scopes stored as daily-apply", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-daily-apply");
  const PROJECT = ProjectId.make("project-daily-apply");
  const SUITE_THREAD = ThreadId.make("thread:suite-daily-apply");
  const PROJECT_THREAD = ThreadId.make("thread:project-daily-apply");
  return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      yield* seedProject(sql, PROJECT);
      harness.setSuiteThread(SUITE_THREAD, CODEX);
      harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* projectWiki.setEnabled(PROJECT, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      yield* projectWiki.setSchedule(PROJECT, "daily", true);
      yield* seedSuiteMemory(
        sql,
        SUITE,
        "suite-fact",
        "Suite auto-apply fact is durable and recorded.",
      );
      yield* seedProjectMemory(
        sql,
        PROJECT,
        "project-fact",
        "Project auto-apply fact is durable and recorded.",
      );
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const sRuns = yield* suiteRuns(sql, SUITE);
      const pRuns = yield* projectRuns(sql, PROJECT);
      assert.lengthOf(sRuns, 1);
      assert.equal(sRuns[0]?.trigger, "daily");
      assert.lengthOf(pRuns, 1);
      assert.equal(pRuns[0]?.trigger, "daily");
    }),
  );
});

it.effect("off by default: no schedule runs nothing and makes no model call", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-off");
  const PROJECT = ProjectId.make("project-off");
  const SUITE_THREAD = ThreadId.make("thread:suite-off");
  const PROJECT_THREAD = ThreadId.make("thread:project-off");
  return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      yield* seedProject(sql, PROJECT);
      harness.setSuiteThread(SUITE_THREAD, CODEX);
      harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* projectWiki.setEnabled(PROJECT, true);
      yield* seedSuiteMemory(sql, SUITE, "suite-fact", "Suite off fact is durable and recorded.");
      yield* seedProjectMemory(
        sql,
        PROJECT,
        "project-fact",
        "Project off fact is durable and recorded.",
      );
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain(60);
      assert.lengthOf(harness.calls, 0);
      assert.lengthOf(yield* suiteRuns(sql), 0);
      assert.lengthOf(yield* projectRuns(sql), 0);
    }),
  );
});

it.effect("only opted-in, enabled, active and eligible scopes run", () => {
  const test = makeTest();
  const SUITE_ON = SuiteId.make("suite-on");
  const SUITE_OFF = SuiteId.make("suite-off");
  const SUITE_DISABLED = SuiteId.make("suite-disabled");
  const SUITE_ARCHIVED = SuiteId.make("suite-archived");
  const PROJECT_ON = ProjectId.make("project-on");
  const PROJECT_OFF = ProjectId.make("project-off");
  const PROJECT_DISABLED = ProjectId.make("project-disabled");
  const PROJECT_DELETED = ProjectId.make("project-deleted");
  const PROJECT_SCRATCH = ProjectId.make("project-scratch");
  return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
    Effect.gen(function* () {
      const createdAt = iso(BASE_MS - 86_400_000);
      yield* seedSuite(sql, SUITE_ON, { createdAt });
      yield* seedSuite(sql, SUITE_OFF, { createdAt });
      yield* seedSuite(sql, SUITE_DISABLED, { wikiEnabled: false, createdAt });
      yield* seedSuite(sql, SUITE_ARCHIVED, {
        archivedAt: iso(BASE_MS - 3_600_000),
        createdAt,
      });
      yield* seedProject(sql, PROJECT_ON, { createdAt });
      yield* seedProject(sql, PROJECT_OFF, { createdAt });
      yield* seedProject(sql, PROJECT_DISABLED, { createdAt });
      yield* seedProject(sql, PROJECT_DELETED, {
        deletedAt: iso(BASE_MS - 3_600_000),
        createdAt,
      });
      yield* seedProject(sql, PROJECT_SCRATCH, { createdAt });
      harness.scratchProjects.add(PROJECT_SCRATCH);
      for (const suiteId of [SUITE_ON, SUITE_OFF, SUITE_DISABLED, SUITE_ARCHIVED]) {
        harness.setSuiteThread(ThreadId.make(`thread:${String(suiteId)}`), CODEX);
      }
      for (const projectId of [
        PROJECT_ON,
        PROJECT_OFF,
        PROJECT_DISABLED,
        PROJECT_DELETED,
        PROJECT_SCRATCH,
      ]) {
        harness.setThread(projectId, ThreadId.make(`thread:${String(projectId)}`), CODEX);
      }
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE_ON, true);
      yield* suiteWiki.setSchedule(SUITE_ON, "daily");
      yield* suiteWiki.setEnabled(SUITE_OFF, true);
      yield* suiteWiki.setSchedule(SUITE_DISABLED, "daily");
      yield* sql`
        INSERT INTO suite_wiki_schedules (suite_id, schedule, updated_at)
        VALUES (${SUITE_ARCHIVED}, 'daily', ${iso(BASE_MS)})
      `;
      yield* projectWiki.setEnabled(PROJECT_ON, true);
      yield* projectWiki.setSchedule(PROJECT_ON, "daily");
      yield* projectWiki.setEnabled(PROJECT_OFF, true);
      yield* projectWiki.setSchedule(PROJECT_DISABLED, "daily");
      yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
        VALUES (${PROJECT_DELETED}, 1, 'daily', ${iso(BASE_MS)})
      `;
      yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
        VALUES (${PROJECT_SCRATCH}, 1, 'daily', ${iso(BASE_MS)})
      `;
      yield* sql`
        UPDATE project_knowledge SET wiki_schedule = 'off' WHERE project_id = ${PROJECT_OFF}
      `;
      yield* seedSuiteMemory(sql, SUITE_ON, "suite-fact", "Suite opted-in fact is durable.");
      yield* seedSuiteMemory(sql, SUITE_OFF, "suite-fact", "Suite off fact is durable.");
      yield* seedSuiteMemory(sql, SUITE_DISABLED, "suite-fact", "Suite disabled fact is durable.");
      yield* seedSuiteMemory(sql, SUITE_ARCHIVED, "suite-fact", "Suite archived fact is durable.");
      yield* seedProjectMemory(
        sql,
        PROJECT_ON,
        "project-fact",
        "Project opted-in fact is durable.",
      );
      yield* seedProjectMemory(sql, PROJECT_OFF, "project-fact", "Project off fact is durable.");
      yield* seedProjectMemory(
        sql,
        PROJECT_DISABLED,
        "project-fact",
        "Project disabled fact is durable.",
      );
      yield* seedProjectMemory(
        sql,
        PROJECT_DELETED,
        "project-fact",
        "Project deleted fact is durable.",
      );
      yield* seedProjectMemory(
        sql,
        PROJECT_SCRATCH,
        "project-fact",
        "Project scratch fact is durable.",
      );
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.lengthOf(yield* suiteRuns(sql, SUITE_ON), 1);
      assert.lengthOf(yield* suiteRuns(sql, SUITE_OFF), 0);
      assert.lengthOf(yield* suiteRuns(sql, SUITE_DISABLED), 0);
      assert.lengthOf(yield* suiteRuns(sql, SUITE_ARCHIVED), 0);
      assert.lengthOf(yield* projectRuns(sql, PROJECT_ON), 1);
      assert.lengthOf(yield* projectRuns(sql, PROJECT_OFF), 0);
      assert.lengthOf(yield* projectRuns(sql, PROJECT_DISABLED), 0);
      assert.lengthOf(yield* projectRuns(sql, PROJECT_DELETED), 0);
      assert.lengthOf(yield* projectRuns(sql, PROJECT_SCRATCH), 0);
      assert.isAbove(harness.calls.length, 0);
    }),
  );
});

it.effect("a scope with no changed sources makes zero model calls", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-unchanged");
  const PROJECT = ProjectId.make("project-unchanged");
  const SUITE_THREAD = ThreadId.make("thread:suite-unchanged");
  const PROJECT_THREAD = ThreadId.make("thread:project-unchanged");
  return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      yield* seedProject(sql, PROJECT);
      harness.setSuiteThread(SUITE_THREAD, CODEX);
      harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily");
      yield* projectWiki.setEnabled(PROJECT, true);
      yield* projectWiki.setSchedule(PROJECT, "daily");
      yield* seedSuiteMemory(sql, SUITE, "suite-fact", "Suite unchanged fact is durable.");
      yield* seedProjectMemory(sql, PROJECT, "project-fact", "Project unchanged fact is durable.");
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const suiteRunId = (yield* suiteRuns(sql, SUITE))[0]?.runId;
      const projectRunId = (yield* projectRuns(sql, PROJECT))[0]?.runId;
      assert.isDefined(suiteRunId);
      assert.isDefined(projectRunId);
      yield* suiteWiki.applyRun(SUITE, suiteRunId!);
      yield* projectWiki.applyRun(PROJECT, projectRunId!);
      const callsAfterFirst = harness.calls.length;

      yield* TestClock.setTime(BASE_MS + 86_400_000);
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.equal(harness.calls.length, callsAfterFirst);
      assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
      assert.lengthOf(yield* projectRuns(sql, PROJECT), 1);
    }),
  );
});

it.effect("a failing scope does not block the next scope", () => {
  const test = makeTest();
  const SUITE_BAD = SuiteId.make("suite-1-bad");
  const SUITE_GOOD = SuiteId.make("suite-2-good");
  const PROJECT_GOOD = ProjectId.make("project-1-good");
  const SUITE_BAD_THREAD = ThreadId.make("thread:suite-1-bad");
  const SUITE_GOOD_THREAD = ThreadId.make("thread:suite-2-good");
  const PROJECT_THREAD = ThreadId.make("thread:project-1-good");
  return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
    Effect.gen(function* () {
      const createdAt = iso(BASE_MS - 86_400_000);
      yield* seedSuite(sql, SUITE_BAD, { createdAt });
      yield* seedSuite(sql, SUITE_GOOD, { createdAt });
      yield* seedProject(sql, PROJECT_GOOD, { createdAt });
      harness.setSuiteThread(SUITE_BAD_THREAD, null);
      harness.setSuiteThread(SUITE_GOOD_THREAD, CODEX);
      harness.setThread(PROJECT_GOOD, PROJECT_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE_BAD, true);
      yield* suiteWiki.setSchedule(SUITE_BAD, "daily");
      yield* suiteWiki.setEnabled(SUITE_GOOD, true);
      yield* suiteWiki.setSchedule(SUITE_GOOD, "daily");
      yield* projectWiki.setEnabled(PROJECT_GOOD, true);
      yield* projectWiki.setSchedule(PROJECT_GOOD, "daily");
      yield* seedSuiteMemory(sql, SUITE_BAD, "bad-fact", "Suite bad fact is durable.");
      yield* seedSuiteMemory(sql, SUITE_GOOD, "good-fact", "Suite good fact is durable.");
      yield* seedProjectMemory(sql, PROJECT_GOOD, "good-fact", "Project good fact is durable.");
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.lengthOf(yield* suiteRuns(sql, SUITE_BAD), 0);
      assert.lengthOf(yield* suiteRuns(sql, SUITE_GOOD), 1);
      assert.lengthOf(yield* projectRuns(sql, PROJECT_GOOD), 1);
      assert.isAbove(harness.calls.length, 0);
    }),
  );
});

it.effect("the daily run uses the unattended call cap", () => {
  const test = makeTest({ wiki: { unattendedDailyCallCap: 4 } });
  const SUITE = SuiteId.make("suite-capped");
  const SUITE_THREAD = ThreadId.make("thread:suite-capped");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(SUITE_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily");
      for (let index = 1; index <= 5; index += 1) {
        yield* seedSuiteMemory(
          sql,
          SUITE,
          `fact-${index}`,
          `Durable capped fact number ${index} is recorded here.`,
        );
      }
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.equal(harness.calls.length, 4);
      const runs = yield* suiteRuns(sql, SUITE);
      assert.lengthOf(runs, 1);
      assert.equal(runs[0]?.trigger, "daily");
      assert.equal(runs[0]?.state, "planned");
      assert.include(runs[0]?.summary ?? "", "daily cap reached");
      const detail = yield* suiteWiki.readRun(SUITE, runs[0]!.runId);
      assert.lengthOf(detail.pages, 3);
      assert.equal(yield* pageCount(sql, "wiki_pages"), 0);
    }),
  );
});
