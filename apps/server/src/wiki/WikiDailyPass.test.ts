// oxlint-disable effecttsgo/global-date -- fixed instants and ISO fixtures; stored strings are compared.
import {
  EnvironmentId,
  type ModelSelection,
  ProjectId,
  SuiteId,
  TextGenerationError,
  ThreadId,
} from "@kcode/contracts";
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
  replies: string[];
  fallback: ((prompt: string) => string) | null;
  duringGenerate: ((prompt: string) => Effect.Effect<void>) | null;
  respond: ((input: { readonly prompt: string; readonly index: number }) => string) | null;
  failWhen: ((input: { readonly prompt: string; readonly index: number }) => string | null) | null;
  duringProviders: Effect.Effect<void, SuiteWiki.SuiteWikiError> | null;
  readonly threadIds: Map<string, ThreadId[]>;
  readonly projections: Map<string, unknown>;
  readonly scratchProjects: Set<ProjectId>;
  setThread: (projectId: ProjectId, threadId: ThreadId, model: ModelSelection | null) => void;
  setSuiteThread: (threadId: ThreadId, model: ModelSelection | null) => void;
}

const claim = (input: {
  readonly text: string;
  readonly quote: string;
  readonly target?: string;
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

const pendingLabelFor = (prompt: string, text: string): string => {
  const line = prompt.split("\n").find((candidate) => candidate.includes(`): ${text}`));
  const match = line === undefined ? null : /^\[\^(c\d+)\]/.exec(line);
  if (match === null) throw new Error(`No pending claim for ${text}`);
  return match[1]!;
};

const newPage = (slug: string, title: string, category: string) => ({ slug, title, category });

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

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

const promptUnits = (prompt: string) =>
  [
    ...prompt.matchAll(/<unit id="(u\d+)" kind="[^"]+" ref="([^"]+)"[^>]*>\n([\s\S]*?)\n<\/unit>/g),
  ].map((match) => {
    const id = match[1]!;
    const ref = match[2]!;
    const full = match[3]!.trim();
    const separator = full.indexOf(": ");
    const text = separator >= 0 ? full.slice(separator + 2).trim() : full;
    return { id, ref, text };
  });

const slugOf = (ref: string): string =>
  `page-${ref.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`.slice(0, 50).replace(/-+$/g, "");

/** Advances TestClock through timeout retry backoff without real time. */
const settleRetries = (cycles = 5) =>
  Effect.gen(function* () {
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      yield* drain(40);
      yield* TestClock.adjust("10 seconds");
    }
    yield* drain(400);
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
    replies: [],
    fallback: null,
    duringGenerate: null,
    respond: null,
    failWhen: null,
    duringProviders: null,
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
    getProviders: Effect.gen(function* () {
      const during = harness.duringProviders;
      if (during !== null) {
        harness.duringProviders = null;
        yield* during;
      }
      return [{ instanceId: CODEX.instanceId, driver: "codex", enabled: true, models: [] }];
    }),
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
      Effect.gen(function* () {
        const index = harness.calls.length;
        harness.calls.push({
          prompt: input.prompt,
          modelSelection: input.modelSelection,
          timeoutMs: input.timeoutMs,
        });
        if (harness.duringGenerate !== null) yield* harness.duringGenerate(input.prompt);
        const failure = harness.failWhen?.({ prompt: input.prompt, index }) ?? null;
        if (failure !== null) {
          return yield* new TextGenerationError({
            operation: "generateAdvice",
            detail: failure,
          });
        }
        const scripted = harness.replies.shift();
        const advice =
          scripted ??
          (harness.respond !== null
            ? harness.respond({ prompt: input.prompt, index })
            : harness.fallback === null
              ? fallbackReply(input.prompt)
              : harness.fallback(input.prompt));
        return { advice };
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

const seedWikiPage = (sql: SqlClient.SqlClient, suiteId: SuiteId, slug: string) =>
  sql`
    INSERT INTO wiki_pages (
      page_id, suite_id, slug, title, category, summary, body, revision, state,
      compiled_through, updated_at, updated_by, created_at
    ) VALUES (
      ${`page-${slug}`}, ${suiteId}, ${slug}, ${slug}, 'overview', 'A page.',
      ${"## Notes\n\nOld text."}, 1, 'active', ${iso(BASE_MS - 86_400_000)},
      ${iso(BASE_MS - 86_400_000)}, 'seed', ${iso(BASE_MS - 86_400_000)}
    )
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

const seedSuiteArtifact = (
  sql: SqlClient.SqlClient,
  suiteId: SuiteId,
  name: string,
  content: string,
) =>
  sql`
    INSERT INTO suite_artifacts
      (suite_id, name, content, revision, updated_at, updated_by_thread_id)
    VALUES (${suiteId}, ${name}, ${content}, 1, ${iso(BASE_MS)}, NULL)
  `;

const seedProjectArtifact = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  name: string,
  content: string,
) =>
  sql`
    INSERT INTO project_artifacts
      (project_id, name, content, revision, updated_at, updated_by_thread_id)
    VALUES (${projectId}, ${name}, ${content}, 1, ${iso(BASE_MS)}, NULL)
  `;

const SUITE_WIKI_TEST_TABLES = {
  pages: "wiki_pages",
  claims: "wiki_claims",
  scopeColumn: "suite_id",
} as const;

const PROJECT_WIKI_TEST_TABLES = {
  pages: "project_wiki_pages",
  claims: "project_wiki_claims",
  scopeColumn: "project_id",
} as const;

const seedPageWithAppliedClaim = (
  sql: SqlClient.SqlClient,
  input: {
    readonly tables: {
      readonly pages: string;
      readonly claims: string;
      readonly scopeColumn: string;
    };
    readonly scopeId: string;
    readonly pageId: string;
    readonly slug: string;
    readonly body: string;
    readonly quote: string;
    readonly claimId: string;
    readonly origin?: string;
  },
) =>
  Effect.gen(function* () {
    const now = iso(BASE_MS - 7_200_000);
    yield* sql`
      INSERT INTO ${sql.literal(input.tables.pages)}
        (page_id, ${sql.literal(input.tables.scopeColumn)}, slug, title, category, summary, body,
         revision, state, compiled_through, updated_at, updated_by, created_at)
      VALUES (
        ${input.pageId}, ${input.scopeId}, ${input.slug}, ${input.slug}, 'entities', 'Seed page.',
        ${input.body}, 1, 'active', ${now}, ${now}, 'seed', ${now}
      )
    `;
    yield* sql`
      INSERT INTO ${sql.literal(input.tables.claims)}
        (claim_id, ${sql.literal(input.tables.scopeColumn)}, run_id, source_kind, source_ref,
         source_version, source_origin, source_at, unit, unit_hash, quote, text, target_slug,
         state, page_id, marker, quote_state, created_at)
      VALUES (
        ${input.claimId}, ${input.scopeId}, 'seed-run', 'memory', 'seed-claim', 'v1',
        ${input.origin ?? "member"}, ${now}, NULL, 'seed-hash', ${input.quote}, ${input.quote},
        ${input.slug}, 'applied', ${input.pageId}, 's1', 'valid', ${now}
      )
    `;
  });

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
        assert.equal((yield* suiteWiki.setSchedule(SUITE, "daily")).schedule, "daily");
        assert.equal((yield* projectWiki.setSchedule(PROJECT, "daily")).schedule, "daily");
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
  "a manual run that finishes between daily preflight and claim is not extracted again",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-daily-race");
    const SUITE_THREAD = ThreadId.make("thread:suite-daily-race");
    let manualRunId: string | null = null;
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(SUITE_THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        yield* seedSuiteMemory(
          sql,
          SUITE,
          "daily-race-fact",
          "Daily race fact is durable and recorded.",
        );
        harness.duringProviders = Effect.gen(function* () {
          harness.duringProviders = null;
          manualRunId = yield* suiteWiki.synthesize(SUITE);
          yield* drain();
        });
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.isDefined(manualRunId);
        const extractCalls = harness.calls.filter((call) =>
          call.prompt.startsWith("# Extract claims"),
        );
        assert.lengthOf(extractCalls, 1);
        const claims = yield* sql<{ readonly state: string }>`
          SELECT state FROM wiki_claims WHERE suite_id = ${SUITE}
        `;
        assert.lengthOf(claims, 1);
        assert.equal(claims[0]?.state, "pending");
        const runs = yield* suiteRuns(sql, SUITE);
        assert.equal(runs.find((run) => run.runId === manualRunId)?.state, "planned");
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
      assert.equal(sRuns[0]?.state, "applied");
      assert.equal(
        sRuns[0]?.summary,
        "1 source, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
      );
      assert.lengthOf(pRuns, 1);
      assert.equal(pRuns[0]?.trigger, "daily");
      assert.equal(pRuns[0]?.state, "applied");
      assert.equal(
        pRuns[0]?.summary,
        "1 source, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
      );
      const sPages = yield* sql<{ readonly slug: string; readonly body: string }>`
        SELECT slug, body FROM wiki_pages WHERE suite_id = ${SUITE}
      `;
      const pPages = yield* sql<{ readonly slug: string; readonly body: string }>`
        SELECT slug, body FROM project_wiki_pages WHERE project_id = ${PROJECT}
      `;
      assert.lengthOf(sPages, 1);
      assert.equal(sPages[0]?.slug, "page-suite-fact");
      assert.include(sPages[0]?.body ?? "", "Durable wiki fact.");
      assert.lengthOf(pPages, 1);
      assert.equal(pPages[0]?.slug, "page-project-fact");
      assert.include(pPages[0]?.body ?? "", "Durable wiki fact.");
      const sList = yield* suiteWiki.listRuns(SUITE);
      const pList = yield* projectWiki.listRuns(PROJECT);
      assert.equal(sList[0]?.autoApplied, true);
      assert.equal(sList[0]?.counts?.pagesHeld, 0);
      assert.equal(pList[0]?.autoApplied, true);
      assert.equal(pList[0]?.counts?.pagesHeld, 0);
      const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[0]!.runId);
      const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[0]!.runId);
      assert.equal(sDetail.run.autoApplied, true);
      assert.equal(sDetail.run.counts?.pagesHeld, 0);
      assert.equal(sDetail.pages[0]?.outcome, "applied");
      assert.equal(pDetail.run.autoApplied, true);
      assert.equal(pDetail.run.counts?.pagesHeld, 0);
      assert.equal(pDetail.pages[0]?.outcome, "applied");
      const sIndex = yield* suiteWiki.index(SUITE);
      const pIndex = yield* projectWiki.index(PROJECT);
      assert.include(
        sIndex.logMarkdown,
        "1 source, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
      );
      assert.include(sIndex.indexMarkdown, "page-suite-fact");
      assert.include(
        pIndex.logMarkdown,
        "1 source, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
      );
      assert.include(pIndex.indexMarkdown, "page-project-fact");
      const semantic = yield* sql<{
        readonly domain: string;
        readonly suiteId: string;
        readonly itemId: string;
      }>`
        SELECT domain, suite_id AS "suiteId", item_id AS "itemId" FROM semantic_pending
        WHERE (domain = 'wiki' AND suite_id = ${SUITE})
           OR (domain = 'project_wiki' AND suite_id = ${PROJECT})
      `;
      assert.isTrue(
        semantic.some(
          (row) =>
            row.domain === "wiki" &&
            row.suiteId === String(SUITE) &&
            row.itemId === "page-suite-fact",
        ),
      );
      assert.isTrue(
        semantic.some(
          (row) =>
            row.domain === "project_wiki" &&
            row.suiteId === String(PROJECT) &&
            row.itemId === "page-project-fact",
        ),
      );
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

it.effect("the unattended call cap still limits a daily auto-apply run", () => {
  const test = makeTest({ wiki: { unattendedDailyCallCap: 4 } });
  const SUITE = SuiteId.make("suite-auto-capped");
  const SUITE_THREAD = ThreadId.make("thread:suite-auto-capped");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(SUITE_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      for (let index = 1; index <= 5; index += 1) {
        yield* seedSuiteMemory(
          sql,
          SUITE,
          `fact-${index}`,
          `Durable auto capped fact number ${index} is recorded here.`,
        );
      }
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.equal(harness.calls.length, 4);
      const runs = yield* suiteRuns(sql, SUITE);
      assert.lengthOf(runs, 1);
      assert.equal(runs[0]?.state, "applied");
      assert.equal(
        runs[0]?.summary,
        "5 sources, 3 pages auto-applied, 0 pages skipped, 2 claims waiting; daily cap reached",
      );
      const detail = yield* suiteWiki.readRun(SUITE, runs[0]!.runId);
      assert.lengthOf(detail.pages, 3);
      assert.isTrue(detail.pages.every((page) => page.outcome === "applied"));
      assert.equal(yield* pageCount(sql, "wiki_pages"), 3);
    }),
  );
});

it.effect(
  "a second day revises the existing page automatically, keeps revision history, and undo restores it",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-daily-revise");
    const PROJECT = ProjectId.make("project-daily-revise");
    const SUITE_THREAD = ThreadId.make("thread:suite-daily-revise");
    const PROJECT_THREAD = ThreadId.make("thread:project-daily-revise");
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
          "Suite daily fact is durable and recorded.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-fact",
          "Project daily fact is durable and recorded.",
        );
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const slug = slugOf(ref);
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      ...(text.includes("revised")
                        ? { target: slug }
                        : { newPage: { slug, title: ref, category: "entities" } }),
                    }),
                  ],
                };
              }),
            );
          }
          const existing = prompt.includes("Page: [[");
          return weaveReply({
            edits: [
              {
                op: existing ? "append_to_section" : "add_section",
                path: "Notes",
                text: existing ? "Revised durable fact. [^c1]" : "Durable wiki fact. [^c1]",
              },
            ],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1Suite = (yield* suiteRuns(sql, SUITE))[0]!;
        const day1Project = (yield* projectRuns(sql, PROJECT))[0]!;
        assert.equal(day1Suite.state, "applied");
        assert.equal(day1Project.state, "applied");
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
          `)[0]?.body ?? "",
          "Durable wiki fact.",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
          `)[0]?.body ?? "",
          "Durable wiki fact.",
        );

        yield* sql`
          UPDATE suite_memories SET text = 'Suite revised fact is durable and recorded.',
            updated_at = ${iso(BASE_MS + 86_400_000)}
          WHERE suite_id = ${SUITE} AND key = 'suite-fact'
        `;
        yield* sql`
          UPDATE project_memories SET text = 'Project revised fact is durable and recorded.',
            updated_at = ${iso(BASE_MS + 86_400_000)}
          WHERE project_id = ${PROJECT} AND key = 'project-fact'
        `;
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const day2Suite = sRuns[1]!;
        const day2Project = pRuns[1]!;
        assert.equal(day2Suite.state, "applied");
        assert.equal(
          day2Suite.summary,
          "1 source, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
        );
        assert.equal(day2Project.state, "applied");
        assert.equal(
          day2Project.summary,
          "1 source, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
        );
        const suitePage = (yield* sql<{ readonly body: string; readonly revision: number }>`
          SELECT body, revision FROM wiki_pages
          WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
        `)[0];
        assert.equal(suitePage?.revision, 2);
        assert.include(suitePage?.body ?? "", "Durable wiki fact.");
        assert.include(suitePage?.body ?? "", "Revised durable fact.");
        const projectPage = (yield* sql<{ readonly body: string; readonly revision: number }>`
          SELECT body, revision FROM project_wiki_pages
          WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
        `)[0];
        assert.equal(projectPage?.revision, 2);
        assert.include(projectPage?.body ?? "", "Durable wiki fact.");
        assert.include(projectPage?.body ?? "", "Revised durable fact.");
        const suitePrev = yield* sql<{ readonly body: string }>`
          SELECT r.body FROM wiki_page_revisions r
          JOIN wiki_pages p ON p.page_id = r.page_id AND p.suite_id = r.suite_id
          WHERE r.suite_id = ${SUITE} AND p.slug = 'page-suite-fact' AND r.revision = 1
        `;
        assert.lengthOf(suitePrev, 1);
        assert.include(suitePrev[0]?.body ?? "", "Durable wiki fact.");
        assert.notInclude(suitePrev[0]?.body ?? "", "Revised durable fact.");
        const projectPrev = yield* sql<{ readonly body: string }>`
          SELECT r.body FROM project_wiki_page_revisions r
          JOIN project_wiki_pages p ON p.page_id = r.page_id AND p.project_id = r.project_id
          WHERE r.project_id = ${PROJECT} AND p.slug = 'page-project-fact' AND r.revision = 1
        `;
        assert.lengthOf(projectPrev, 1);
        assert.include(projectPrev[0]?.body ?? "", "Durable wiki fact.");
        assert.notInclude(projectPrev[0]?.body ?? "", "Revised durable fact.");

        yield* suiteWiki.undoRun(SUITE, day2Suite.runId);
        yield* projectWiki.undoRun(PROJECT, day2Project.runId);
        const suiteAfterUndo = (yield* sql<{ readonly body: string }>`
          SELECT body FROM wiki_pages
          WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
        `)[0];
        assert.include(suiteAfterUndo?.body ?? "", "Durable wiki fact.");
        assert.notInclude(suiteAfterUndo?.body ?? "", "Revised durable fact.");
        const projectAfterUndo = (yield* sql<{ readonly body: string }>`
          SELECT body FROM project_wiki_pages
          WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
        `)[0];
        assert.include(projectAfterUndo?.body ?? "", "Durable wiki fact.");
        assert.notInclude(projectAfterUndo?.body ?? "", "Revised durable fact.");
        const suiteDay2Claims = yield* sql<{ readonly state: string }>`
          SELECT state FROM wiki_claims
          WHERE suite_id = ${SUITE} AND run_id = ${day2Suite.runId}
        `;
        assert.lengthOf(suiteDay2Claims, 1);
        assert.isTrue(suiteDay2Claims.every((row) => row.state === "dropped"));
        const projectDay2Claims = yield* sql<{ readonly state: string }>`
          SELECT state FROM project_wiki_claims
          WHERE project_id = ${PROJECT} AND run_id = ${day2Project.runId}
        `;
        assert.lengthOf(projectDay2Claims, 1);
        assert.isTrue(projectDay2Claims.every((row) => row.state === "dropped"));
        assert.equal((yield* suiteWiki.readRun(SUITE, day2Suite.runId)).run.state, "undone");
        assert.equal((yield* projectWiki.readRun(PROJECT, day2Project.runId)).run.state, "undone");
      }),
    );
  },
);

it.effect(
  "an automatic daily run skips undone material, applies a clean page, and leaves no review queue",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-daily-undone");
    const PROJECT = ProjectId.make("project-daily-undone");
    const SUITE_THREAD = ThreadId.make("thread:suite-daily-undone");
    const PROJECT_THREAD = ThreadId.make("thread:project-daily-undone");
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
          "Suite daily fact is durable and recorded.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-fact",
          "Project daily fact is durable and recorded.",
        );
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const slug = slugOf(ref);
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      newPage: { slug, title: ref, category: "entities" },
                    }),
                  ],
                };
              }),
            );
          }
          return weaveReply({
            edits: [{ op: "add_section", path: "Notes", text: "Durable wiki fact. [^c1]" }],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1Suite = (yield* suiteRuns(sql, SUITE))[0]!;
        const day1Project = (yield* projectRuns(sql, PROJECT))[0]!;
        assert.equal(day1Suite.state, "applied");
        assert.equal(day1Project.state, "applied");

        yield* suiteWiki.undoRun(SUITE, day1Suite.runId);
        yield* projectWiki.undoRun(PROJECT, day1Project.runId);
        const sUndoneClaims = yield* sql<{
          readonly state: string;
          readonly dropReason: string | null;
        }>`
          SELECT state, drop_reason AS "dropReason" FROM wiki_claims WHERE suite_id = ${SUITE}
        `;
        assert.deepEqual(sUndoneClaims, [{ state: "dropped", dropReason: "undone" }]);
        const pUndoneClaims = yield* sql<{
          readonly state: string;
          readonly dropReason: string | null;
        }>`
          SELECT state, drop_reason AS "dropReason" FROM project_wiki_claims
          WHERE project_id = ${PROJECT}
        `;
        assert.deepEqual(pUndoneClaims, [{ state: "dropped", dropReason: "undone" }]);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);

        yield* seedSuiteMemory(
          sql,
          SUITE,
          "suite-extra",
          "Suite extra fact is durable and recorded.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-extra",
          "Project extra fact is durable and recorded.",
        );
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();

        const sDay2 = (yield* suiteRuns(sql, SUITE)).filter(
          (run) => run.trigger === "daily" && run.localDate === "2026-07-11",
        )[0];
        const pDay2 = (yield* projectRuns(sql, PROJECT)).filter(
          (run) => run.trigger === "daily" && run.localDate === "2026-07-11",
        )[0];
        assert.isDefined(sDay2);
        assert.isDefined(pDay2);
        if (sDay2 === undefined || pDay2 === undefined) return;
        assert.equal(sDay2.state, "applied");
        assert.equal(pDay2.state, "applied");
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
          `,
          0,
        );
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
          `,
          0,
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'page-suite-extra'
          `)[0]?.body ?? "",
          "Durable wiki fact.",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'page-project-extra'
          `)[0]?.body ?? "",
          "Durable wiki fact.",
        );
        const sDetail = yield* suiteWiki.readRun(SUITE, sDay2.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pDay2.runId);
        assert.equal(
          sDetail.pages.some((page) => page.slug === "page-suite-fact"),
          false,
        );
        assert.equal(
          pDetail.pages.some((page) => page.slug === "page-project-fact"),
          false,
        );
        assert.equal(sDetail.run.counts?.pagesHeld, 0);
        assert.equal(pDetail.run.counts?.pagesHeld, 0);
        assert.equal(sDetail.run.counts?.pagesPlanned, 0);
        assert.equal(pDetail.run.counts?.pagesPlanned, 0);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);
      }),
    );
  },
);

it.effect("a user-triggered synthesize with auto-apply on applies without review", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-user-auto");
  const PROJECT = ProjectId.make("project-user-auto");
  const SUITE_THREAD = ThreadId.make("thread:suite-user-auto");
  const PROJECT_THREAD = ThreadId.make("thread:project-user-auto");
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
      yield* seedSuiteMemory(sql, SUITE, "suite-fact", "Suite user fact is durable and recorded.");
      yield* seedProjectMemory(
        sql,
        PROJECT,
        "project-fact",
        "Project user fact is durable and recorded.",
      );
      yield* suiteWiki.synthesize(SUITE);
      yield* projectWiki.synthesize(PROJECT);
      yield* drain();
      const sRuns = yield* suiteRuns(sql, SUITE);
      const pRuns = yield* projectRuns(sql, PROJECT);
      assert.lengthOf(sRuns, 1);
      assert.equal(sRuns[0]?.trigger, "user");
      assert.equal(sRuns[0]?.state, "applied");
      assert.lengthOf(pRuns, 1);
      assert.equal(pRuns[0]?.trigger, "user");
      assert.equal(pRuns[0]?.state, "applied");
      assert.equal((yield* suiteWiki.readRun(SUITE, sRuns[0]!.runId)).run.autoApplied, true);
      assert.equal((yield* projectWiki.readRun(PROJECT, pRuns[0]!.runId)).run.autoApplied, true);
      assert.include(
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
        `)[0]?.body ?? "",
        "Durable wiki fact.",
      );
      assert.include(
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM project_wiki_pages
          WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
        `)[0]?.body ?? "",
        "Durable wiki fact.",
      );
      assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
      assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);
    }),
  );
});

it.effect(
  "an auto run preserves owner content when a member edit is refused, applies the clean page, and undo keeps undone material out",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-owner-auto");
    const PROJECT = ProjectId.make("project-owner-auto");
    const SUITE_THREAD = ThreadId.make("thread:suite-owner-auto");
    const PROJECT_THREAD = ThreadId.make("thread:project-owner-auto");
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
        yield* seedSuiteMemory(sql, SUITE, "suite-deploy-policy", "Suite never deploy on Fridays.");
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-deploy-policy",
          "Project never deploy on Fridays.",
        );
        const pageSlugForRef = (ref: string): string => {
          if (ref === "suite-deploy-policy" || ref === "suite-deploy-update") return "deploy";
          if (ref === "project-deploy-policy" || ref === "project-deploy-update")
            return "project-deploy";
          if (ref === "suite-release-note") return "release-note";
          return "project-release-note";
        };
        const isNewPageRef = (ref: string): boolean =>
          ref.endsWith("-policy") || ref.endsWith("-note");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const slug = pageSlugForRef(ref);
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      ...(isNewPageRef(ref)
                        ? { newPage: { slug, title: slug, category: "decisions" } }
                        : { target: slug }),
                    }),
                  ],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[deploy]]")) {
            return weaveReply({
              edits: [
                {
                  op: "replace_section",
                  path: "Rules",
                  text: "Deploys happen on Fridays. [^c1]",
                },
                { op: "add_section", path: "Notes", text: "Member note. [^c1]" },
              ],
            });
          }
          if (prompt.includes("Page: [[project-deploy]]")) {
            return weaveReply({
              edits: [
                {
                  op: "replace_section",
                  path: "Rules",
                  text: "Deploys happen on Fridays. [^c1]",
                },
                { op: "add_section", path: "Notes", text: "Member note. [^c1]" },
              ],
            });
          }
          if (prompt.includes('"slug":"release-note"')) {
            return weaveReply({
              edits: [
                {
                  op: "add_section",
                  path: "Notes",
                  text: "Release checklist is required. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"project-release-note"')) {
            return weaveReply({
              edits: [
                {
                  op: "add_section",
                  path: "Notes",
                  text: "Release checklist is required. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"deploy"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Rules", text: "Never deploy on Fridays. [^c1]" }],
            });
          }
          if (prompt.includes('"slug":"project-deploy"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Rules", text: "Never deploy on Fridays. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'deploy'
          `)[0]?.body ?? "",
          "Never deploy on Fridays. [^s1]",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-deploy'
          `)[0]?.body ?? "",
          "Never deploy on Fridays. [^s1]",
        );

        yield* seedSuiteArtifact(
          sql,
          SUITE,
          "suite-deploy-update",
          "Suite deploys happen on Fridays.",
        );
        yield* seedProjectArtifact(
          sql,
          PROJECT,
          "project-deploy-update",
          "Project deploys happen on Fridays.",
        );
        yield* seedSuiteMemory(
          sql,
          SUITE,
          "suite-release-note",
          "Suite release checklist is required.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-release-note",
          "Project release checklist is required.",
        );
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDay2 = sRuns[1]!;
        const pDay2 = pRuns[1]!;
        assert.equal(sDay2.state, "applied");
        assert.equal(pDay2.state, "applied");
        assert.equal(
          sDay2.summary,
          "3 sources, 2 pages auto-applied, 0 pages skipped, 0 claims waiting",
        );
        assert.equal(
          pDay2.summary,
          "3 sources, 2 pages auto-applied, 0 pages skipped, 0 claims waiting",
        );
        const deployBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'deploy'
          `)[0]?.body ?? "";
        assert.include(deployBody, "Never deploy on Fridays. [^s1]");
        assert.include(deployBody, "Member note.");
        assert.notInclude(deployBody, "Deploys happen on Fridays.");
        const projectDeployBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-deploy'
          `)[0]?.body ?? "";
        assert.include(projectDeployBody, "Never deploy on Fridays. [^s1]");
        assert.include(projectDeployBody, "Member note.");
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'release-note'
          `)[0]?.body ?? "",
          "Release checklist is required.",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-release-note'
          `)[0]?.body ?? "",
          "Release checklist is required.",
        );
        const sDetail = yield* suiteWiki.readRun(SUITE, sDay2.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pDay2.runId);
        assert.equal(sDetail.pages.find((page) => page.slug === "deploy")?.outcome, "applied");
        assert.isUndefined(sDetail.pages.find((page) => page.slug === "deploy")?.heldReason);
        assert.isTrue(sDetail.findings.some((finding) => finding.kind === "owner_conflict"));
        assert.equal(
          sDetail.pages.find((page) => page.slug === "release-note")?.outcome,
          "applied",
        );
        assert.equal(sDetail.run.autoApplied, true);
        assert.equal(sDetail.run.counts?.pagesHeld, 0);
        assert.equal(
          pDetail.pages.find((page) => page.slug === "project-deploy")?.outcome,
          "applied",
        );
        assert.isUndefined(
          pDetail.pages.find((page) => page.slug === "project-deploy")?.heldReason,
        );
        assert.equal(
          pDetail.pages.find((page) => page.slug === "project-release-note")?.outcome,
          "applied",
        );
        assert.equal(pDetail.run.autoApplied, true);
        assert.equal(pDetail.run.counts?.pagesHeld, 0);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);

        const callsBeforeNextDay = harness.calls.length;
        yield* TestClock.setTime(BASE_MS + 2 * 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsBeforeNextDay);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 2);
        assert.lengthOf(yield* projectRuns(sql, PROJECT), 2);

        yield* suiteWiki.undoRun(SUITE, sDay2.runId);
        yield* projectWiki.undoRun(PROJECT, pDay2.runId);
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'release-note'
          `,
          0,
        );
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-release-note'
          `,
          0,
        );
        const deployAfterUndo =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'deploy'
          `)[0]?.body ?? "";
        assert.include(deployAfterUndo, "Never deploy on Fridays. [^s1]");
        assert.notInclude(deployAfterUndo, "Member note.");
        const sAfterUndo = yield* suiteWiki.readRun(SUITE, sDay2.runId);
        assert.equal(sAfterUndo.run.state, "undone");
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);
      }),
    );
  },
);

it.effect("an auto run applies a contradiction as a conflict block without review", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-contradiction-auto");
  const PROJECT = ProjectId.make("project-contradiction-auto");
  const SUITE_THREAD = ThreadId.make("thread:suite-contradiction-auto");
  const PROJECT_THREAD = ThreadId.make("thread:project-contradiction-auto");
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
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is cold.");
      yield* seedProjectArtifact(sql, PROJECT, "project-facts-a", "The project cache is cold.");
      const slugFor = (ref: string): string =>
        ref.startsWith("suite-") ? "facts" : "project-facts";
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return extractReply(
            promptUnits(prompt).map(({ id, ref, text }) => ({
              unit: id,
              claims: [
                claim({
                  text,
                  quote: text,
                  ...(ref.endsWith("-a")
                    ? { newPage: { slug: slugFor(ref), title: "Facts", category: "entities" } }
                    : { target: slugFor(ref) }),
                }),
              ],
            })),
          );
        }
        if (prompt.includes("Page: [[facts]]")) {
          return weaveReply({
            edits: [{ op: "replace_section", path: "Facts", text: "The cache is warm. [^c1]" }],
          });
        }
        if (prompt.includes("Page: [[project-facts]]")) {
          return weaveReply({
            edits: [
              {
                op: "replace_section",
                path: "Facts",
                text: "The project cache is warm. [^c1]",
              },
            ],
          });
        }
        if (prompt.includes('"slug":"facts"')) {
          return weaveReply({
            edits: [{ op: "add_section", path: "Facts", text: "The cache is cold. [^c1]" }],
          });
        }
        if (prompt.includes('"slug":"project-facts"')) {
          return weaveReply({
            edits: [{ op: "add_section", path: "Facts", text: "The project cache is cold. [^c1]" }],
          });
        }
        return fallbackReply(prompt);
      };
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.include(
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
        `)[0]?.body ?? "",
        "The cache is cold.",
      );
      assert.include(
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM project_wiki_pages
          WHERE project_id = ${PROJECT} AND slug = 'project-facts'
        `)[0]?.body ?? "",
        "The project cache is cold.",
      );

      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-b", "The cache is warm.");
      yield* seedProjectArtifact(sql, PROJECT, "project-facts-b", "The project cache is warm.");
      yield* TestClock.setTime(BASE_MS + 86_400_000);
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const sRuns = yield* suiteRuns(sql, SUITE);
      const pRuns = yield* projectRuns(sql, PROJECT);
      assert.lengthOf(sRuns, 2);
      assert.lengthOf(pRuns, 2);
      assert.equal(sRuns[1]?.state, "applied");
      assert.equal(
        sRuns[1]?.summary,
        "2 sources, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
      );
      assert.equal(pRuns[1]?.state, "applied");
      assert.equal(
        pRuns[1]?.summary,
        "2 sources, 1 page auto-applied, 0 pages skipped, 0 claims waiting",
      );
      const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
      const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
      assert.equal(sDetail.pages[0]?.outcome, "applied");
      assert.isUndefined(sDetail.pages[0]?.heldReason);
      assert.equal(pDetail.pages[0]?.outcome, "applied");
      assert.isUndefined(pDetail.pages[0]?.heldReason);
      assert.equal(sDetail.run.counts?.pagesHeld, 0);
      assert.equal(pDetail.run.counts?.pagesHeld, 0);
      assert.isTrue(sDetail.findings.some((finding) => finding.kind === "contradiction"));
      assert.isTrue(pDetail.findings.some((finding) => finding.kind === "contradiction"));
      const suiteBody =
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
        `)[0]?.body ?? "";
      assert.include(suiteBody, "The cache is cold.");
      assert.include(suiteBody, "The cache is warm.");
      assert.include(suiteBody, "> [!conflict]");
      const projectBody =
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM project_wiki_pages
          WHERE project_id = ${PROJECT} AND slug = 'project-facts'
        `)[0]?.body ?? "";
      assert.include(projectBody, "The project cache is cold.");
      assert.include(projectBody, "The project cache is warm.");
      assert.include(projectBody, "> [!conflict]");
      assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
      assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);
    }),
  );
});

it.effect(
  "an auto run skips a page whose revision moved before the auto step and ends noop",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-stale-auto");
    const PROJECT = ProjectId.make("project-stale-auto");
    const SUITE_THREAD = ThreadId.make("thread:suite-stale-auto");
    const PROJECT_THREAD = ThreadId.make("thread:project-stale-auto");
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
          "Suite stale fact is durable and recorded.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-fact",
          "Project stale fact is durable and recorded.",
        );
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const slug = slugOf(ref);
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      ...(text.includes("changed")
                        ? { target: slug }
                        : { newPage: { slug, title: ref, category: "entities" } }),
                    }),
                  ],
                };
              }),
            );
          }
          const existing = prompt.includes("Page: [[");
          return weaveReply({
            edits: [
              {
                op: existing ? "append_to_section" : "add_section",
                path: "Notes",
                text: existing ? "Changed durable fact. [^c1]" : "Durable wiki fact. [^c1]",
              },
            ],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal((yield* suiteRuns(sql, SUITE))[0]?.state, "applied");
        assert.equal((yield* projectRuns(sql, PROJECT))[0]?.state, "applied");

        yield* sql`
        UPDATE suite_memories SET text = 'Suite changed fact is durable and recorded.',
          updated_at = ${iso(BASE_MS + 86_400_000)}
        WHERE suite_id = ${SUITE} AND key = 'suite-fact'
      `;
        yield* sql`
        UPDATE project_memories SET text = 'Project changed fact is durable and recorded.',
          updated_at = ${iso(BASE_MS + 86_400_000)}
        WHERE project_id = ${PROJECT} AND key = 'project-fact'
      `;
        harness.duringGenerate = (prompt) => {
          if (prompt.includes("Page: [[page-suite-fact]]")) {
            return sql`
            UPDATE wiki_pages
            SET revision = revision + 1, body = '## Notes\n\nConcurrent suite edit.'
            WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
          `.pipe(Effect.orDie);
          }
          if (prompt.includes("Page: [[page-project-fact]]")) {
            return sql`
            UPDATE project_wiki_pages
            SET revision = revision + 1, body = '## Notes\n\nConcurrent project edit.'
            WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
          `.pipe(Effect.orDie);
          }
          return Effect.void;
        };
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        assert.equal(sRuns[1]?.state, "noop");
        assert.equal(
          sRuns[1]?.summary,
          "1 source, 0 pages auto-applied, 1 page skipped, 1 claim waiting",
        );
        assert.equal(pRuns[1]?.state, "noop");
        assert.equal(
          pRuns[1]?.summary,
          "1 source, 0 pages auto-applied, 1 page skipped, 1 claim waiting",
        );
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.equal(sDetail.pages[0]?.outcome, "skipped");
        assert.deepEqual(sDetail.pages[0]?.problems, [
          "The page changed after this plan was made.",
        ]);
        assert.equal(pDetail.pages[0]?.outcome, "skipped");
        assert.deepEqual(pDetail.pages[0]?.problems, [
          "The page changed after this plan was made.",
        ]);
        const suiteBody =
          (yield* sql<{ readonly body: string }>`
          SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'page-suite-fact'
        `)[0]?.body ?? "";
        assert.include(suiteBody, "Concurrent suite edit.");
        assert.notInclude(suiteBody, "Changed durable fact.");
        const projectBody =
          (yield* sql<{ readonly body: string }>`
          SELECT body FROM project_wiki_pages
          WHERE project_id = ${PROJECT} AND slug = 'page-project-fact'
        `)[0]?.body ?? "";
        assert.include(projectBody, "Concurrent project edit.");
        assert.notInclude(projectBody, "Changed durable fact.");
        const suiteDay2Claims = yield* sql<{ readonly state: string }>`
        SELECT state FROM wiki_claims
        WHERE suite_id = ${SUITE} AND run_id = ${sRuns[1]!.runId}
      `;
        assert.lengthOf(suiteDay2Claims, 1);
        assert.isTrue(suiteDay2Claims.every((row) => row.state === "pending"));
        const projectDay2Claims = yield* sql<{ readonly state: string }>`
        SELECT state FROM project_wiki_claims
        WHERE project_id = ${PROJECT} AND run_id = ${pRuns[1]!.runId}
      `;
        assert.lengthOf(projectDay2Claims, 1);
        assert.isTrue(projectDay2Claims.every((row) => row.state === "pending"));
      }),
    );
  },
);

it.effect(
  "an auto run applies a contradiction once and later unrelated work does not re-plan it",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-waiting");
    const PROJECT = ProjectId.make("project-waiting");
    const SUITE_THREAD = ThreadId.make("thread:suite-waiting");
    const PROJECT_THREAD = ThreadId.make("thread:project-waiting");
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
        yield* seedPageWithAppliedClaim(sql, {
          tables: SUITE_WIKI_TEST_TABLES,
          scopeId: String(SUITE),
          pageId: "page-facts",
          slug: "facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-facts",
        });
        yield* seedPageWithAppliedClaim(sql, {
          tables: PROJECT_WIKI_TEST_TABLES,
          scopeId: String(PROJECT),
          pageId: "page-project-facts",
          slug: "project-facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-project-facts",
        });
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
        yield* seedProjectArtifact(sql, PROJECT, "project-facts-a", "The cache is warm.");
        let weaveOp: "replace_section" | "append_to_section" = "replace_section";
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const suite = ref.startsWith("suite-");
                if (ref.includes("other")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: suite ? "other" : "project-other",
                          title: "Other",
                          category: "entities",
                        },
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [claim({ text, quote: text, target: suite ? "facts" : "project-facts" })],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[facts]]") || prompt.includes("Page: [[project-facts]]")) {
            return weaveReply({
              edits: [
                {
                  op: weaveOp,
                  path: "Facts",
                  text: "The cache is warm. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"other"') || prompt.includes('"slug":"project-other"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Other fact. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sDay1 = (yield* suiteRuns(sql, SUITE))[0]!;
        const pDay1 = (yield* projectRuns(sql, PROJECT))[0]!;
        assert.equal(sDay1.state, "applied");
        assert.equal(pDay1.state, "applied");
        assert.equal(
          (yield* suiteWiki.readRun(SUITE, sDay1.runId)).pages.find((page) => page.slug === "facts")
            ?.outcome,
          "applied",
        );
        assert.equal(
          (yield* projectWiki.readRun(PROJECT, pDay1.runId)).pages.find(
            (page) => page.slug === "project-facts",
          )?.outcome,
          "applied",
        );

        weaveOp = "append_to_section";
        yield* seedSuiteMemory(sql, SUITE, "suite-other", "Suite other fact is durable.");
        yield* seedProjectMemory(sql, PROJECT, "project-other", "Project other fact is durable.");
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.equal(
          sDetail.pages.some((page) => page.slug === "facts"),
          false,
        );
        assert.equal(
          pDetail.pages.some((page) => page.slug === "project-facts"),
          false,
        );
        assert.equal(sDetail.pages.find((page) => page.slug === "other")?.outcome, "applied");
        assert.equal(
          pDetail.pages.find((page) => page.slug === "project-other")?.outcome,
          "applied",
        );
        const sBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "";
        assert.include(sBody, "The cache is cold.");
        assert.include(sBody, "> [!conflict]");
        assert.equal(sBody.split("> [!conflict]").length - 1, 1);
        const pBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-facts'
          `)[0]?.body ?? "";
        assert.include(pBody, "The cache is cold.");
        assert.include(pBody, "> [!conflict]");
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);
      }),
    );
  },
);

it.effect(
  "an auto run excludes a rejected claim without review and applies later clean work",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-rejected-hold");
    const PROJECT = ProjectId.make("project-rejected-hold");
    const SUITE_THREAD = ThreadId.make("thread:suite-rejected-hold");
    const PROJECT_THREAD = ThreadId.make("thread:project-rejected-hold");
    return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        yield* seedProject(sql, PROJECT);
        harness.setSuiteThread(SUITE_THREAD, CODEX);
        harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* projectWiki.setEnabled(PROJECT, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        yield* projectWiki.setSchedule(PROJECT, "daily");
        yield* seedPageWithAppliedClaim(sql, {
          tables: SUITE_WIKI_TEST_TABLES,
          scopeId: String(SUITE),
          pageId: "page-facts",
          slug: "facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-facts",
        });
        yield* seedPageWithAppliedClaim(sql, {
          tables: PROJECT_WIKI_TEST_TABLES,
          scopeId: String(PROJECT),
          pageId: "page-project-facts",
          slug: "project-facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-project-facts",
        });
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
        yield* seedProjectArtifact(sql, PROJECT, "project-facts-a", "The cache is warm.");
        let weaveOp: "replace_section" | "append_to_section" = "replace_section";
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const suite = ref.startsWith("suite-");
                if (ref.includes("other")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: suite ? "other" : "project-other",
                          title: "Other",
                          category: "entities",
                        },
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [claim({ text, quote: text, target: suite ? "facts" : "project-facts" })],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[facts]]") || prompt.includes("Page: [[project-facts]]")) {
            return weaveReply({
              edits: [
                {
                  op: weaveOp,
                  path: "Facts",
                  text: "The cache is warm. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"other"') || prompt.includes('"slug":"project-other"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Other fact. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sDay1 = (yield* suiteRuns(sql, SUITE))[0]!;
        const pDay1 = (yield* projectRuns(sql, PROJECT))[0]!;
        yield* suiteWiki.rejectRun(SUITE, sDay1.runId, ["facts"]);
        yield* projectWiki.rejectRun(PROJECT, pDay1.runId, ["project-facts"]);
        assert.equal(
          (yield* suiteWiki.readRun(SUITE, sDay1.runId)).pages.find((page) => page.slug === "facts")
            ?.outcome,
          "rejected",
        );
        assert.equal(
          (yield* projectWiki.readRun(PROJECT, pDay1.runId)).pages.find(
            (page) => page.slug === "project-facts",
          )?.outcome,
          "rejected",
        );

        yield* suiteWiki.setSchedule(SUITE, undefined, true);
        yield* projectWiki.setSchedule(PROJECT, undefined, true);
        weaveOp = "append_to_section";
        yield* seedSuiteMemory(sql, SUITE, "suite-other", "Suite other fact is durable.");
        yield* seedProjectMemory(sql, PROJECT, "project-other", "Project other fact is durable.");
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.equal(
          sDetail.pages.some((page) => page.slug === "facts"),
          false,
        );
        assert.equal(
          pDetail.pages.some((page) => page.slug === "project-facts"),
          false,
        );
        assert.equal(sDetail.pages.find((page) => page.slug === "other")?.outcome, "applied");
        assert.equal(
          pDetail.pages.find((page) => page.slug === "project-other")?.outcome,
          "applied",
        );
        const sBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "";
        assert.include(sBody, "The cache is cold.");
        assert.notInclude(sBody, "The cache is warm.");
        const pBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-facts'
          `)[0]?.body ?? "";
        assert.include(pBody, "The cache is cold.");
        assert.notInclude(pBody, "The cache is warm.");
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        assert.equal((yield* projectWiki.index(PROJECT)).pendingClaims, 0);
      }),
    );
  },
);

it.effect(
  "turning auto-apply on reconciles a planned review run and applies later clean work",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-review-leftover");
    const PROJECT = ProjectId.make("project-review-leftover");
    const SUITE_THREAD = ThreadId.make("thread:suite-review-leftover");
    const PROJECT_THREAD = ThreadId.make("thread:project-review-leftover");
    return test.run(({ sql, harness, suiteWiki, projectWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        yield* seedProject(sql, PROJECT);
        harness.setSuiteThread(SUITE_THREAD, CODEX);
        harness.setThread(PROJECT, PROJECT_THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* projectWiki.setEnabled(PROJECT, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        yield* projectWiki.setSchedule(PROJECT, "daily");
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is cold.");
        yield* seedProjectArtifact(sql, PROJECT, "project-facts-a", "The cache is cold.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const suite = ref.startsWith("suite-");
                if (ref.includes("other")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: suite ? "other" : "project-other",
                          title: "Other",
                          category: "entities",
                        },
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      newPage: {
                        slug: suite ? "facts" : "project-facts",
                        title: "Facts",
                        category: "entities",
                      },
                    }),
                  ],
                };
              }),
            );
          }
          if (prompt.includes('"slug":"facts"') || prompt.includes('"slug":"project-facts"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "The cache is cold. [^c1]" }],
            });
          }
          if (prompt.includes('"slug":"other"') || prompt.includes('"slug":"project-other"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Other fact. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sDay1 = (yield* suiteRuns(sql, SUITE))[0]!;
        const pDay1 = (yield* projectRuns(sql, PROJECT))[0]!;
        assert.equal(sDay1.state, "planned");
        assert.equal(pDay1.state, "planned");
        assert.equal(yield* pageCount(sql, "wiki_pages"), 0);
        assert.equal(yield* pageCount(sql, "project_wiki_pages"), 0);

        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* projectWiki.setSchedule(PROJECT, "daily", true);
        yield* seedSuiteMemory(sql, SUITE, "suite-other", "Suite other fact is durable.");
        yield* seedProjectMemory(sql, PROJECT, "project-other", "Project other fact is durable.");
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.equal(
          sDetail.pages.some((page) => page.slug === "facts"),
          false,
        );
        assert.equal(
          pDetail.pages.some((page) => page.slug === "project-facts"),
          false,
        );
        assert.equal(sDetail.pages.find((page) => page.slug === "other")?.outcome, "applied");
        assert.equal(
          pDetail.pages.find((page) => page.slug === "project-other")?.outcome,
          "applied",
        );
        assert.equal((yield* suiteWiki.readRun(SUITE, sDay1.runId)).run.state, "applied");
        assert.equal((yield* projectWiki.readRun(PROJECT, pDay1.runId)).run.state, "applied");
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "",
          "The cache is cold.",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-facts'
          `)[0]?.body ?? "",
          "The cache is cold.",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'other'
          `)[0]?.body ?? "",
          "Other fact.",
        );
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-other'
          `)[0]?.body ?? "",
          "Other fact.",
        );
      }),
    );
  },
);

it.effect(
  "an applied run whose page was edited later is not re-planned by the next automatic run",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-sticky-hold");
    const PROJECT = ProjectId.make("project-sticky-hold");
    const SUITE_THREAD = ThreadId.make("thread:suite-sticky-hold");
    const PROJECT_THREAD = ThreadId.make("thread:project-sticky-hold");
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
        yield* seedPageWithAppliedClaim(sql, {
          tables: SUITE_WIKI_TEST_TABLES,
          scopeId: String(SUITE),
          pageId: "page-facts",
          slug: "facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-facts",
        });
        yield* seedPageWithAppliedClaim(sql, {
          tables: PROJECT_WIKI_TEST_TABLES,
          scopeId: String(PROJECT),
          pageId: "page-project-facts",
          slug: "project-facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-project-facts",
        });
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
        yield* seedProjectArtifact(sql, PROJECT, "project-facts-a", "The cache is warm.");
        let weaveOp: "replace_section" | "append_to_section" = "replace_section";
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const suite = ref.startsWith("suite-");
                if (ref.includes("other")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: suite ? "other" : "project-other",
                          title: "Other",
                          category: "entities",
                        },
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [claim({ text, quote: text, target: suite ? "facts" : "project-facts" })],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[facts]]") || prompt.includes("Page: [[project-facts]]")) {
            return weaveReply({
              edits: [
                {
                  op: weaveOp,
                  path: "Facts",
                  text: "The cache is warm. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"other"') || prompt.includes('"slug":"project-other"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Other fact. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sDay1 = (yield* suiteRuns(sql, SUITE))[0]!;
        const pDay1 = (yield* projectRuns(sql, PROJECT))[0]!;
        assert.equal(sDay1.state, "applied");
        assert.equal(pDay1.state, "applied");
        const sRawPlan =
          (yield* sql<{ readonly planJson: string | null }>`
            SELECT plan_json AS "planJson" FROM wiki_runs WHERE run_id = ${sDay1.runId}
          `)[0]?.planJson ?? "";
        assert.notInclude(sRawPlan, '"heldReason"');
        yield* sql`
          UPDATE wiki_pages
          SET revision = revision + 1, body = '## Facts\n\nChanged page body. [^s1]'
          WHERE suite_id = ${SUITE} AND slug = 'facts'
        `;
        yield* sql`
          UPDATE project_wiki_pages
          SET revision = revision + 1, body = '## Facts\n\nChanged page body. [^s1]'
          WHERE project_id = ${PROJECT} AND slug = 'project-facts'
        `;

        weaveOp = "append_to_section";
        yield* seedSuiteMemory(sql, SUITE, "suite-other", "Suite other fact is durable.");
        yield* seedProjectMemory(sql, PROJECT, "project-other", "Project other fact is durable.");
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.equal(
          sDetail.pages.some((page) => page.slug === "facts"),
          false,
        );
        assert.equal(
          pDetail.pages.some((page) => page.slug === "project-facts"),
          false,
        );
        const sBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "";
        assert.include(sBody, "Changed page body.");
        assert.notInclude(sBody, "The cache is warm.");
        const pBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-facts'
          `)[0]?.body ?? "";
        assert.include(pBody, "Changed page body.");
        assert.notInclude(pBody, "The cache is warm.");
      }),
    );
  },
);

it.effect(
  "an auto run applies a non-owner addition alongside an owner page and an owner-only addition",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-owner-page");
    const PROJECT = ProjectId.make("project-owner-page");
    const SUITE_THREAD = ThreadId.make("thread:suite-owner-page");
    const PROJECT_THREAD = ThreadId.make("thread:project-owner-page");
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
        yield* seedSuiteMemory(sql, SUITE, "suite-owner-deploy", "Deploy on Fridays.");
        yield* seedSuiteMemory(sql, SUITE, "suite-owner-orders", "Owner orders are final.");
        yield* seedProjectMemory(sql, PROJECT, "project-owner-deploy", "Deploy on Fridays.");
        yield* seedProjectMemory(sql, PROJECT, "project-owner-orders", "Owner orders are final.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const suite = ref.startsWith("suite-");
                if (ref.endsWith("owner-deploy")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: suite ? "deploy" : "project-deploy",
                          title: "Deploy",
                          category: "decisions",
                        },
                      }),
                    ],
                  };
                }
                if (ref.endsWith("owner-orders")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: suite ? "orders" : "project-orders",
                          title: "Orders",
                          category: "decisions",
                        },
                      }),
                    ],
                  };
                }
                if (ref.includes("deploy-note")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        target: suite ? "deploy" : "project-deploy",
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      target: suite ? "orders" : "project-orders",
                    }),
                  ],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[deploy]]") || prompt.includes("Page: [[project-deploy]]")) {
            return weaveReply({
              edits: [
                {
                  op: "append_to_section",
                  path: "Rules",
                  text: "Member note about deploys. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes("Page: [[orders]]") || prompt.includes("Page: [[project-orders]]")) {
            return weaveReply({
              edits: [
                {
                  op: "append_to_section",
                  path: "Rules",
                  text: "Owner says deploy on Tuesdays too. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"deploy"') || prompt.includes('"slug":"project-deploy"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Rules", text: "Deploy on Fridays. [^c1]" }],
            });
          }
          if (prompt.includes('"slug":"orders"') || prompt.includes('"slug":"project-orders"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Rules", text: "Owner orders are final. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal((yield* suiteRuns(sql, SUITE))[0]?.state, "applied");
        assert.equal((yield* projectRuns(sql, PROJECT))[0]?.state, "applied");

        yield* seedSuiteArtifact(sql, SUITE, "suite-deploy-note", "Deploys happen on Fridays.");
        yield* seedProjectArtifact(
          sql,
          PROJECT,
          "project-deploy-note",
          "Project deploys happen on Fridays.",
        );
        yield* seedSuiteMemory(
          sql,
          SUITE,
          "suite-owner-extra",
          "Owner says deploy on Tuesdays too.",
        );
        yield* seedProjectMemory(
          sql,
          PROJECT,
          "project-owner-extra",
          "Owner says deploy on Tuesdays too.",
        );
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        const sDeploy = sDetail.pages.find((page) => page.slug === "deploy");
        const pDeploy = pDetail.pages.find((page) => page.slug === "project-deploy");
        assert.equal(sDeploy?.outcome, "applied");
        assert.isUndefined(sDeploy?.heldReason);
        assert.equal(pDeploy?.outcome, "applied");
        assert.isUndefined(pDeploy?.heldReason);
        assert.equal(sDetail.run.counts?.pagesHeld, 0);
        assert.equal(sDetail.pages.find((page) => page.slug === "orders")?.outcome, "applied");
        assert.equal(
          pDetail.pages.find((page) => page.slug === "project-orders")?.outcome,
          "applied",
        );
        const sDeployBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'deploy'
          `)[0]?.body ?? "";
        assert.include(sDeployBody, "Deploy on Fridays. [^s1]");
        assert.include(sDeployBody, "Member note about deploys.");
        const pDeployBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-deploy'
          `)[0]?.body ?? "";
        assert.include(pDeployBody, "Deploy on Fridays. [^s1]");
        assert.include(pDeployBody, "Member note about deploys.");
        const sOrdersBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'orders'
          `)[0]?.body ?? "";
        assert.include(sOrdersBody, "Owner orders are final. [^s1]");
        assert.include(sOrdersBody, "Owner says deploy on Tuesdays too. [^s2]");
        const pOrdersBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-orders'
          `)[0]?.body ?? "";
        assert.include(pOrdersBody, "Owner orders are final. [^s1]");
        assert.include(pOrdersBody, "Owner says deploy on Tuesdays too. [^s2]");
      }),
    );
  },
);

it.effect(
  "an auto run moves an older owner claim to Earlier when a newer owner memory replaces it",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-earlier-owner");
    const PROJECT = ProjectId.make("project-earlier-owner");
    const SUITE_THREAD = ThreadId.make("thread:suite-earlier-owner");
    const PROJECT_THREAD = ThreadId.make("thread:project-earlier-owner");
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
        yield* seedSuiteMemory(sql, SUITE, "suite-policy-old", "Deploy on Fridays.");
        yield* seedProjectMemory(sql, PROJECT, "project-policy-old", "Deploy on Fridays.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const suite = ref.startsWith("suite-");
                if (ref.includes("policy-new")) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        target: suite ? "policy" : "project-policy",
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      newPage: {
                        slug: suite ? "policy" : "project-policy",
                        title: "Policy",
                        category: "decisions",
                      },
                    }),
                  ],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[policy]]") || prompt.includes("Page: [[project-policy]]")) {
            return weaveReply({
              edits: [
                {
                  op: "replace_section",
                  path: "Rules",
                  text: "Deploy on Tuesdays now. [^c1]",
                },
              ],
            });
          }
          if (prompt.includes('"slug":"policy"') || prompt.includes('"slug":"project-policy"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Rules", text: "Deploy on Fridays. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal((yield* suiteRuns(sql, SUITE))[0]?.state, "applied");
        assert.equal((yield* projectRuns(sql, PROJECT))[0]?.state, "applied");

        yield* seedSuiteMemory(sql, SUITE, "suite-policy-new", "Deploy on Tuesdays now.");
        yield* seedProjectMemory(sql, PROJECT, "project-policy-new", "Deploy on Tuesdays now.");
        yield* sql`
          UPDATE suite_memories SET updated_at = ${iso(BASE_MS + 86_400_000)}
          WHERE suite_id = ${SUITE} AND key = 'suite-policy-new'
        `;
        yield* sql`
          UPDATE project_memories SET updated_at = ${iso(BASE_MS + 86_400_000)}
          WHERE project_id = ${PROJECT} AND key = 'project-policy-new'
        `;
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        const sDetail = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.lengthOf(sDetail.findings, 0);
        assert.lengthOf(pDetail.findings, 0);
        const sHeld = sDetail.pages.find((page) => page.slug === "policy");
        const pHeld = pDetail.pages.find((page) => page.slug === "project-policy");
        assert.equal(sHeld?.outcome, "applied");
        assert.isUndefined(sHeld?.heldReason);
        assert.equal(pHeld?.outcome, "applied");
        assert.isUndefined(pHeld?.heldReason);
        const sBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'policy'
          `)[0]?.body ?? "";
        assert.include(sBody, "Deploy on Fridays.");
        assert.include(sBody, "Tuesdays");
        assert.include(sBody, "## Earlier");
        const pBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM project_wiki_pages
            WHERE project_id = ${PROJECT} AND slug = 'project-policy'
          `)[0]?.body ?? "";
        assert.include(pBody, "Deploy on Fridays.");
        assert.include(pBody, "Tuesdays");
        assert.include(pBody, "## Earlier");
      }),
    );
  },
);

it.effect(
  "a capped auto run applies the pages it wove and leaves the rest for the next daily run",
  () => {
    const test = makeTest({ wiki: { unattendedDailyCallCap: 4 } });
    const SUITE = SuiteId.make("suite-cap-starve");
    const PROJECT = ProjectId.make("project-cap-starve");
    const SUITE_THREAD = ThreadId.make("thread:suite-cap-starve");
    const PROJECT_THREAD = ThreadId.make("thread:project-cap-starve");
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
        yield* seedPageWithAppliedClaim(sql, {
          tables: SUITE_WIKI_TEST_TABLES,
          scopeId: String(SUITE),
          pageId: "page-a-facts",
          slug: "a-facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-a-facts",
        });
        yield* seedPageWithAppliedClaim(sql, {
          tables: PROJECT_WIKI_TEST_TABLES,
          scopeId: String(PROJECT),
          pageId: "page-project-a-facts",
          slug: "a-facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-project-a-facts",
        });
        yield* seedSuiteArtifact(sql, SUITE, "suite-warm", "The cache is warm.");
        yield* seedProjectArtifact(sql, PROJECT, "project-warm", "The cache is warm.");
        for (const letter of ["b", "c", "d", "e"]) {
          yield* seedSuiteMemory(
            sql,
            SUITE,
            `suite-fact-${letter}`,
            `Suite fact ${letter} is durable and recorded.`,
          );
          yield* seedProjectMemory(
            sql,
            PROJECT,
            `project-fact-${letter}`,
            `Project fact ${letter} is durable and recorded.`,
          );
        }
        let heldAppend = false;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const factLetter = /fact-([b-e])$/.exec(ref)?.[1];
                if (factLetter !== undefined) {
                  return {
                    unit: id,
                    claims: [
                      claim({
                        text,
                        quote: text,
                        newPage: {
                          slug: `${factLetter}-facts`,
                          title: `Facts ${factLetter}`,
                          category: "entities",
                        },
                      }),
                    ],
                  };
                }
                return {
                  unit: id,
                  claims: [claim({ text, quote: text, target: "a-facts" })],
                };
              }),
            );
          }
          if (prompt.includes("Page: [[a-facts]]")) {
            return weaveReply({
              edits: [
                heldAppend
                  ? {
                      op: "append_to_section",
                      path: "Facts",
                      text: "The cache is warm. [^c1]",
                    }
                  : { op: "replace_section", path: "Facts", text: "The cache is warm. [^c1]" },
              ],
            });
          }
          for (const letter of ["b", "c", "d", "e"]) {
            if (prompt.includes(`"slug":"${letter}-facts"`)) {
              return weaveReply({
                edits: [
                  {
                    op: "add_section",
                    path: "Notes",
                    text: `Durable fact for ${letter}. [^c1]`,
                  },
                ],
              });
            }
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sDay1 = (yield* suiteRuns(sql, SUITE))[0]!;
        const pDay1 = (yield* projectRuns(sql, PROJECT))[0]!;
        assert.equal(sDay1.state, "applied");
        assert.equal(pDay1.state, "applied");
        assert.include(sDay1.summary ?? "", "daily cap reached");
        const sDetail1 = yield* suiteWiki.readRun(SUITE, sDay1.runId);
        const pDetail1 = yield* projectWiki.readRun(PROJECT, pDay1.runId);
        assert.equal(sDetail1.pages.find((page) => page.slug === "a-facts")?.outcome, "applied");
        assert.isUndefined(sDetail1.pages.find((page) => page.slug === "a-facts")?.heldReason);
        assert.equal(pDetail1.pages.find((page) => page.slug === "a-facts")?.outcome, "applied");
        assert.equal(sDetail1.pages.find((page) => page.slug === "b-facts")?.outcome, "applied");
        assert.equal(sDetail1.pages.find((page) => page.slug === "c-facts")?.outcome, "applied");
        assert.isUndefined(sDetail1.pages.find((page) => page.slug === "d-facts"));
        assert.isUndefined(sDetail1.pages.find((page) => page.slug === "e-facts"));
        assert.equal(yield* pageCount(sql, "wiki_pages"), 3);
        assert.equal(yield* pageCount(sql, "project_wiki_pages"), 3);
        const callsAfterDay1 = harness.calls.length;
        assert.equal(callsAfterDay1, 8);

        heldAppend = true;
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const sRuns = yield* suiteRuns(sql, SUITE);
        const pRuns = yield* projectRuns(sql, PROJECT);
        assert.lengthOf(sRuns, 2);
        assert.lengthOf(pRuns, 2);
        assert.isAbove(harness.calls.length, callsAfterDay1);
        const sDetail2 = yield* suiteWiki.readRun(SUITE, sRuns[1]!.runId);
        const pDetail2 = yield* projectWiki.readRun(PROJECT, pRuns[1]!.runId);
        assert.equal(
          sDetail2.pages.some((page) => page.slug === "a-facts"),
          false,
        );
        assert.equal(
          pDetail2.pages.some((page) => page.slug === "a-facts"),
          false,
        );
        assert.equal(sDetail2.pages.find((page) => page.slug === "d-facts")?.outcome, "applied");
        assert.equal(sDetail2.pages.find((page) => page.slug === "e-facts")?.outcome, "applied");
        assert.equal(pDetail2.pages.find((page) => page.slug === "d-facts")?.outcome, "applied");
        assert.equal(pDetail2.pages.find((page) => page.slug === "e-facts")?.outcome, "applied");
        assert.equal(yield* pageCount(sql, "wiki_pages"), 5);
        assert.equal(yield* pageCount(sql, "project_wiki_pages"), 5);
        const callsAfterDay2 = harness.calls.length;

        yield* TestClock.setTime(BASE_MS + 2 * 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsAfterDay2);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 2);
        assert.lengthOf(yield* projectRuns(sql, PROJECT), 2);
        const sBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'a-facts'
          `)[0]?.body ?? "";
        assert.include(sBody, "The cache is cold.");
        assert.include(sBody, "The cache is warm.");
        assert.include(sBody, "> [!conflict]");
      }),
    );
  },
);

it.effect(
  "an auto run applies a conflict block and drops a sibling unused claim without review",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-held-unused-skip");
    const THREAD = ThreadId.make("thread:suite-held-unused-skip");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* seedPageWithAppliedClaim(sql, {
          tables: SUITE_WIKI_TEST_TABLES,
          scopeId: String(SUITE),
          pageId: "page-facts",
          slug: "facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-facts",
        });
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-b", "The cache is lukewarm.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, text }) => ({
                unit: id,
                claims: [claim({ text, quote: text, target: "facts" })],
              })),
            );
          }
          const used = pendingLabelFor(prompt, "The cache is warm.");
          const unused = pendingLabelFor(prompt, "The cache is lukewarm.");
          return weaveReply({
            edits: [
              { op: "replace_section", path: "Facts", text: `The cache is warm. [^${used}]` },
            ],
            uses: [{ marker: used, claim: used }],
            unused: [{ claim: unused, reason: "duplicate_of_existing" }],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(day1.state, "applied");
        const detail = yield* suiteWiki.readRun(SUITE, day1.runId);
        const held = detail.pages.find((page) => page.slug === "facts");
        assert.equal(held?.outcome, "applied");
        assert.isUndefined(held?.heldReason);
        const body =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "";
        assert.include(body, "The cache is cold.");
        assert.include(body, "> [!conflict]");
        assert.notInclude(body, "lukewarm");
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        const callsAfterDay1 = harness.calls.length;
        for (let day = 1; day <= 3; day += 1) {
          yield* TestClock.setTime(BASE_MS + day * 86_400_000);
          yield* WikiDailyPass.runDailyWikiPass();
          yield* drain();
        }
        assert.equal(harness.calls.length, callsAfterDay1);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
      }),
    );
  },
);

it.effect(
  "a daily run after undo applies genuinely new evidence and keeps undone material out",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-undo-unused");
    const THREAD = ThreadId.make("thread:suite-undo-unused");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-b", "The cache is warm today.");
        let reapply = false;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: {
                      slug: ref === "suite-other" ? "other" : "facts",
                      title: ref === "suite-other" ? "Other" : "Facts",
                      category: "entities",
                    },
                  }),
                ],
              })),
            );
          }
          if (prompt.includes('"slug":"other"')) {
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Other fact is durable. [^c1]" }],
            });
          }
          if (reapply) {
            const tomorrow = pendingLabelFor(prompt, "The cache is warm tomorrow.");
            return weaveReply({
              edits: [
                {
                  op: "add_section",
                  path: "Facts",
                  text: `The cache is warm tomorrow. [^${tomorrow}]`,
                },
              ],
              uses: [{ marker: tomorrow, claim: tomorrow }],
              unused: [],
            });
          }
          const warm = pendingLabelFor(prompt, "The cache is warm.");
          const today = pendingLabelFor(prompt, "The cache is warm today.");
          return weaveReply({
            edits: [{ op: "add_section", path: "Facts", text: `The cache is warm. [^${warm}]` }],
            uses: [{ marker: warm, claim: warm }],
            unused: [{ claim: today, reason: "duplicate_of_existing" }],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(day1.state, "applied");
        yield* suiteWiki.undoRun(SUITE, day1.runId);
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `,
          0,
        );
        reapply = true;
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-c", "The cache is warm tomorrow.");
        yield* seedSuiteMemory(sql, SUITE, "suite-other", "Other fact is durable.");
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const runs = (yield* suiteRuns(sql, SUITE)).filter((run) => run.trigger === "daily");
        assert.lengthOf(runs, 2);
        const day2 = yield* suiteWiki.readRun(SUITE, runs[1]!.runId);
        const page = day2.pages.find((entry) => entry.slug === "facts");
        assert.equal(page?.outcome, "applied");
        assert.isUndefined(page?.heldReason);
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "",
          "The cache is warm tomorrow.",
        );
        const factClaims = yield* sql<{ readonly text: string; readonly state: string }>`
          SELECT text, state FROM wiki_claims
          WHERE suite_id = ${SUITE} AND target_slug = 'facts'
        `;
        assert.lengthOf(factClaims, 3);
        assert.equal(factClaims.find((row) => row.text === "The cache is warm.")?.state, "dropped");
        assert.equal(
          factClaims.find((row) => row.text === "The cache is warm today.")?.state,
          "dropped",
        );
        assert.equal(
          factClaims.find((row) => row.text === "The cache is warm tomorrow.")?.state,
          "applied",
        );
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
      }),
    );
  },
);

it.effect("a daily run after undo applies a new claim and drops the undone claims", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-undo-unused-new");
  const THREAD = ThreadId.make("thread:suite-undo-unused-new");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-b", "The cache is warm today.");
      let third = false;
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return extractReply(
            promptUnits(prompt).map(({ id, text }) => ({
              unit: id,
              claims: [
                claim({
                  text,
                  quote: text,
                  newPage: { slug: "facts", title: "Facts", category: "entities" },
                }),
              ],
            })),
          );
        }
        if (!third) {
          const warm = pendingLabelFor(prompt, "The cache is warm.");
          const today = pendingLabelFor(prompt, "The cache is warm today.");
          return weaveReply({
            edits: [{ op: "add_section", path: "Facts", text: `The cache is warm. [^${warm}]` }],
            uses: [{ marker: warm, claim: warm }],
            unused: [{ claim: today, reason: "duplicate_of_existing" }],
          });
        }
        const tomorrow = pendingLabelFor(prompt, "The cache is warm tomorrow.");
        return weaveReply({
          edits: [
            {
              op: "add_section",
              path: "Facts",
              text: `The cache is warm tomorrow. [^${tomorrow}]`,
            },
          ],
          uses: [{ marker: tomorrow, claim: tomorrow }],
          unused: [],
        });
      };
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
      assert.equal(day1.state, "applied");
      yield* suiteWiki.undoRun(SUITE, day1.runId);
      third = true;
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-c", "The cache is warm tomorrow.");
      yield* TestClock.setTime(BASE_MS + 86_400_000);
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const runs = (yield* suiteRuns(sql, SUITE)).filter((run) => run.trigger === "daily");
      assert.lengthOf(runs, 2);
      const day2 = yield* suiteWiki.readRun(SUITE, runs[1]!.runId);
      const page = day2.pages.find((entry) => entry.slug === "facts");
      assert.equal(page?.outcome, "applied");
      assert.isUndefined(page?.heldReason);
      assert.include(
        (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "",
        "The cache is warm tomorrow.",
      );
      const factClaims = yield* sql<{ readonly text: string; readonly state: string }>`
          SELECT text, state FROM wiki_claims
          WHERE suite_id = ${SUITE} AND target_slug = 'facts'
        `;
      assert.lengthOf(factClaims, 3);
      assert.equal(factClaims.find((row) => row.text === "The cache is warm.")?.state, "dropped");
      assert.equal(
        factClaims.find((row) => row.text === "The cache is warm today.")?.state,
        "dropped",
      );
      assert.equal(
        factClaims.find((row) => row.text === "The cache is warm tomorrow.")?.state,
        "applied",
      );
      assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
    }),
  );
});

it.effect(
  "an auto run retries a transient weave failure on the next day without a review queue",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-held-failed-skip");
    const THREAD = ThreadId.make("thread:suite-held-failed-skip");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* seedPageWithAppliedClaim(sql, {
          tables: SUITE_WIKI_TEST_TABLES,
          scopeId: String(SUITE),
          pageId: "page-facts",
          slug: "facts",
          body: "## Facts\n\nThe cache is cold. [^s1]",
          quote: "The cache is cold.",
          claimId: "seed-claim-facts",
        });
        yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
        yield* seedSuiteArtifact(sql, SUITE, "suite-other-a", "Other fact is durable.");
        let validOther = false;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    ...(ref === "suite-other-a"
                      ? { newPage: { slug: "other", title: "Other", category: "entities" } }
                      : { target: "facts" }),
                  }),
                ],
              })),
            );
          }
          if (prompt.includes("Page: [[facts]]")) {
            return weaveReply({
              edits: [{ op: "replace_section", path: "Facts", text: "The cache is warm. [^c1]" }],
            });
          }
          if (prompt.includes('"slug":"other"')) {
            if (!validOther) return "not json";
            return weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Other fact. [^c1]" }],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(day1.state, "applied");
        const detail = yield* suiteWiki.readRun(SUITE, day1.runId);
        const failed = detail.pages.find((page) => page.slug === "other");
        assert.equal(failed?.outcome, "skipped");
        assert.equal(detail.run.counts?.pagesHeld, 0);
        const callsAfterDay1 = harness.calls.length;
        validOther = true;
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.isAbove(harness.calls.length, callsAfterDay1);
        const runs = yield* suiteRuns(sql, SUITE);
        assert.lengthOf(runs, 2);
        const day2 = yield* suiteWiki.readRun(SUITE, runs[1]!.runId);
        assert.equal(day2.run.state, "applied");
        assert.equal(day2.pages.find((page) => page.slug === "other")?.outcome, "applied");
        assert.isUndefined(day2.pages.find((page) => page.slug === "other")?.heldReason);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        const callsAfterDay2 = harness.calls.length;
        yield* TestClock.setTime(BASE_MS + 2 * 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsAfterDay2);
      }),
    );
  },
);

it.effect("a later weave does not re-add a claim already applied in a conflict block", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-held-claim-unused");
  const THREAD = ThreadId.make("thread:suite-held-claim-unused");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      yield* seedPageWithAppliedClaim(sql, {
        tables: SUITE_WIKI_TEST_TABLES,
        scopeId: String(SUITE),
        pageId: "page-facts",
        slug: "facts",
        body: "## Facts\n\nThe cache is cold. [^s1]",
        quote: "The cache is cold.",
        claimId: "seed-claim-facts",
      });
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-b", "The cache is lukewarm.");
      let second = false;
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return extractReply(
            promptUnits(prompt).map(({ id, ref, text }) => ({
              unit: id,
              claims: [
                claim({
                  text,
                  quote: text,
                  ...(ref === "suite-other"
                    ? { newPage: { slug: "other", title: "Other", category: "entities" } }
                    : { target: "facts" }),
                }),
              ],
            })),
          );
        }
        if (prompt.includes('"slug":"other"')) {
          return weaveReply({
            edits: [{ op: "add_section", path: "Notes", text: "Other fact is durable. [^c1]" }],
          });
        }
        const warm = pendingLabelFor(prompt, "The cache is warm.");
        const lukewarm = pendingLabelFor(prompt, "The cache is lukewarm.");
        if (!second) {
          return weaveReply({
            edits: [
              { op: "replace_section", path: "Facts", text: `The cache is warm. [^${warm}]` },
            ],
            uses: [{ marker: warm, claim: warm }],
            unused: [{ claim: lukewarm, reason: "duplicate_of_existing" }],
          });
        }
        return weaveReply({
          edits: [
            {
              op: "append_to_section",
              path: "Facts",
              text: `The cache is lukewarm. [^${lukewarm}]`,
            },
          ],
          uses: [{ marker: lukewarm, claim: lukewarm }],
          unused: [{ claim: warm, reason: "duplicate_of_existing" }],
        });
      };
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
      assert.equal(day1.state, "applied");
      const day1Detail = yield* suiteWiki.readRun(SUITE, day1.runId);
      assert.equal(day1Detail.pages.find((page) => page.slug === "facts")?.outcome, "applied");
      second = true;
      yield* seedSuiteMemory(sql, SUITE, "suite-other", "Other fact is durable.");
      yield* TestClock.setTime(BASE_MS + 86_400_000);
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const runs = yield* suiteRuns(sql, SUITE);
      assert.lengthOf(runs, 2);
      const day2 = yield* suiteWiki.readRun(SUITE, runs[1]!.runId);
      assert.equal(
        day2.pages.some((page) => page.slug === "facts"),
        false,
      );
      assert.equal(day2.pages.find((page) => page.slug === "other")?.outcome, "applied");
      const claimRows = yield* sql<{ readonly text: string; readonly state: string }>`
          SELECT text, state FROM wiki_claims
          WHERE suite_id = ${SUITE} AND target_slug = 'facts'
        `;
      assert.equal(claimRows.filter((row) => row.state === "pending").length, 0);
      const body =
        (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "";
      assert.include(body, "The cache is cold.");
      assert.include(body, "> [!conflict]");
      assert.notInclude(body, "lukewarm");
    }),
  );
});

it.effect("an applied conflict block does not re-plan its claim after a later page edit", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-skipped-held-replan");
  const THREAD = ThreadId.make("thread:suite-skipped-held-replan");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      yield* seedPageWithAppliedClaim(sql, {
        tables: SUITE_WIKI_TEST_TABLES,
        scopeId: String(SUITE),
        pageId: "page-facts",
        slug: "facts",
        body: "## Facts\n\nThe cache is cold. [^s1]",
        quote: "The cache is cold.",
        claimId: "seed-claim-facts",
      });
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
      let append = false;
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return extractReply(
            promptUnits(prompt).map(({ id, text }) => ({
              unit: id,
              claims: [claim({ text, quote: text, target: "facts" })],
            })),
          );
        }
        return weaveReply({
          edits: [
            {
              op: append ? "append_to_section" : "replace_section",
              path: "Facts",
              text: "The cache is warm. [^c1]",
            },
          ],
        });
      };
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
      assert.equal(day1.state, "applied");
      const day1Detail = yield* suiteWiki.readRun(SUITE, day1.runId);
      assert.equal(day1Detail.pages.find((page) => page.slug === "facts")?.outcome, "applied");
      assert.isUndefined(day1Detail.pages.find((page) => page.slug === "facts")?.heldReason);
      yield* sql`
          UPDATE wiki_pages
          SET revision = revision + 1, body = '## Facts\n\nChanged page body. [^s1]'
          WHERE suite_id = ${SUITE} AND slug = 'facts'
        `;
      append = true;
      const callsAfterDay1 = harness.calls.length;
      yield* TestClock.setTime(BASE_MS + 86_400_000);
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      assert.equal(harness.calls.length, callsAfterDay1);
      assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
      assert.include(
        (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
          `)[0]?.body ?? "",
        "Changed page body.",
      );
      assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
    }),
  );
});

it.effect("an empty replace is refused while the safe addition on the same page applies", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-owner-conflict-checks");
  const THREAD = ThreadId.make("thread:suite-owner-conflict-checks");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      yield* seedPageWithAppliedClaim(sql, {
        tables: SUITE_WIKI_TEST_TABLES,
        scopeId: String(SUITE),
        pageId: "page-facts",
        slug: "facts",
        body: "## Facts\n\nThe cache is cold. [^s1]",
        quote: "The cache is cold.",
        claimId: "seed-claim-facts",
      });
      yield* seedSuiteArtifact(sql, SUITE, "suite-facts-a", "The cache is warm.");
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return extractReply(
            promptUnits(prompt).map(({ id, text }) => ({
              unit: id,
              claims: [claim({ text, quote: text, target: "facts" })],
            })),
          );
        }
        return weaveReply({
          edits: [
            { op: "replace_section", path: "Facts", text: "" },
            { op: "add_section", path: "Notes", text: "Other fact. [^c1]" },
          ],
        });
      };
      yield* WikiDailyPass.runDailyWikiPass();
      yield* drain();
      const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
      const detail = yield* suiteWiki.readRun(SUITE, day1.runId);
      const held = detail.pages.find((page) => page.slug === "facts");
      assert.equal(held?.outcome, "applied");
      assert.isUndefined(held?.heldReason);
      const body =
        (yield* sql<{ readonly body: string }>`
          SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'facts'
        `)[0]?.body ?? "";
      assert.include(body, "The cache is cold.");
      assert.include(body, "Other fact.");
    }),
  );
});

it.effect(
  "an auto run applies mixed owner and member plans and drops an unused owner claim without review",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-owner-claims");
    const THREAD = ThreadId.make("thread:suite-owner-claims");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* seedSuiteMemory(sql, SUITE, "suite-owner-mixed", "Owner rule for mixed.");
        yield* seedSuiteArtifact(sql, SUITE, "suite-member-mixed", "Member note for mixed.");
        yield* seedSuiteMemory(sql, SUITE, "suite-owner-leaves", "Owner rule for leaves.");
        yield* seedSuiteArtifact(sql, SUITE, "suite-member-leaves", "Member note for leaves.");
        yield* seedSuiteMemory(sql, SUITE, "suite-owner-orders", "Owner orders are final.");
        const slugFor = (ref: string): string => {
          if (ref.includes("mixed")) return "mixed";
          if (ref.includes("leaves")) return "leaves";
          return "orders";
        };
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => {
                const slug = slugFor(ref);
                return {
                  unit: id,
                  claims: [
                    claim({
                      text,
                      quote: text,
                      ...(ref.includes("owner")
                        ? { newPage: { slug, title: slug, category: "decisions" } }
                        : { target: slug }),
                    }),
                  ],
                };
              }),
            );
          }
          if (prompt.includes('"slug":"mixed"')) {
            const owner = pendingLabelFor(prompt, "Owner rule for mixed.");
            const member = pendingLabelFor(prompt, "Member note for mixed.");
            return weaveReply({
              edits: [
                {
                  op: "add_section",
                  path: "Rules",
                  text: `Owner rule for mixed. [^${owner}]\n\nMember note for mixed. [^${member}]`,
                },
              ],
              uses: [
                { marker: owner, claim: owner },
                { marker: member, claim: member },
              ],
              unused: [],
            });
          }
          if (prompt.includes('"slug":"leaves"')) {
            const owner = pendingLabelFor(prompt, "Owner rule for leaves.");
            const member = pendingLabelFor(prompt, "Member note for leaves.");
            return weaveReply({
              edits: [
                {
                  op: "add_section",
                  path: "Rules",
                  text: `Member note for leaves. [^${member}]`,
                },
              ],
              uses: [{ marker: member, claim: member }],
              unused: [{ claim: owner, reason: "off_topic" }],
            });
          }
          if (prompt.includes('"slug":"orders"')) {
            const owner = pendingLabelFor(prompt, "Owner orders are final.");
            return weaveReply({
              edits: [
                { op: "add_section", path: "Rules", text: `Owner orders are final. [^${owner}]` },
              ],
              uses: [{ marker: owner, claim: owner }],
              unused: [],
            });
          }
          return fallbackReply(prompt);
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
        const detail = yield* suiteWiki.readRun(SUITE, day1.runId);
        assert.equal(day1.state, "applied");
        const mixed = detail.pages.find((page) => page.slug === "mixed");
        const leaves = detail.pages.find((page) => page.slug === "leaves");
        const orders = detail.pages.find((page) => page.slug === "orders");
        assert.equal(mixed?.outcome, "applied");
        assert.isUndefined(mixed?.heldReason);
        assert.equal(leaves?.outcome, "applied");
        assert.isUndefined(leaves?.heldReason);
        assert.equal(orders?.outcome, "applied");
        const pages = yield* sql<{ readonly slug: string; readonly body: string }>`
        SELECT slug, body FROM wiki_pages WHERE suite_id = ${SUITE} ORDER BY slug
      `;
        assert.deepEqual(
          pages.map((page) => page.slug),
          ["leaves", "mixed", "orders"],
        );
        const bodyOf = (slug: string) => pages.find((page) => page.slug === slug)?.body ?? "";
        assert.include(bodyOf("mixed"), "Owner rule for mixed.");
        assert.include(bodyOf("mixed"), "Member note for mixed.");
        assert.include(bodyOf("leaves"), "Member note for leaves.");
        assert.include(bodyOf("orders"), "Owner orders are final.");
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
      }),
    );
  },
);

it.effect("a daily run reserves calls for a timeout retry and a repair retry", () => {
  const test = makeTest({ wiki: { unattendedDailyCallCap: 4 } });
  const SUITE = SuiteId.make("suite-daily-retries");
  const SUITE_THREAD = ThreadId.make("thread:suite-daily-retries");
  const FACT = "Durable daily timeout fact is recorded.";
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(SUITE_THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily");
      yield* seedSuiteMemory(sql, SUITE, "daily-retry-fact", FACT);
      harness.failWhen = ({ prompt, index }) =>
        index === 0 && prompt.startsWith("# Extract claims") ? "The model call timed out." : null;
      harness.respond = ({ prompt, index }) => {
        if (prompt.startsWith("# Extract claims")) {
          return extractReply([
            {
              unit: "u1",
              claims: [
                claim({
                  text: FACT,
                  quote: FACT,
                  newPage: newPage("daily-fact", "Daily fact", "entities"),
                }),
              ],
            },
          ]);
        }
        if (index === 2) return "not json";
        return weaveReply({
          edits: [{ op: "add_section", path: "Notes", text: `${FACT} [^c1]` }],
        });
      };
      yield* WikiDailyPass.runDailyWikiPass();
      yield* settleRetries(3);
      assert.lengthOf(harness.calls, 4);
      assert.isTrue(harness.calls[0]?.prompt.startsWith("# Extract claims") ?? false);
      assert.isTrue(harness.calls[1]?.prompt.startsWith("# Extract claims") ?? false);
      assert.isTrue(harness.calls[2]?.prompt.startsWith("# Weave claims") ?? false);
      assert.isTrue(harness.calls[3]?.prompt.startsWith("# Weave claims") ?? false);
      assert.include(harness.calls[3]?.prompt ?? "", "Your previous reply was rejected");
      assert.isTrue(harness.calls.every((call) => utf8Bytes(call.prompt) <= 32 * 1024));
      const usage = yield* sql<{ readonly calls: number; readonly inputChars: number }>`
        SELECT calls, input_chars AS "inputChars" FROM wiki_runs
        WHERE suite_id = ${SUITE}
      `;
      assert.lengthOf(usage, 1);
      assert.equal(usage[0]?.calls, 4);
      assert.equal(
        usage[0]?.inputChars,
        harness.calls.reduce((total, call) => total + call.prompt.length, 0),
      );
      const runs = yield* suiteRuns(sql, SUITE);
      assert.lengthOf(runs, 1);
      assert.equal(runs[0]?.state, "planned");
      assert.equal(yield* pageCount(sql, "wiki_pages"), 0);
    }),
  );
});

it.effect(
  "a default daily pass caps at 24 calls and the next day weaves only unfinished pages",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-daily-unfinished");
    const SUITE_THREAD = ThreadId.make("thread:suite-daily-unfinished");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(SUITE_THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        for (let index = 1; index <= 26; index += 1) {
          const number = String(index).padStart(2, "0");
          yield* seedWikiPage(sql, SUITE, `page-${number}`);
          yield* seedSuiteMemory(
            sql,
            SUITE,
            `daily-${number}`,
            `Daily page fact number ${number} is durable and recorded.`,
          );
        }
        let failedExtract = false;
        harness.respond = ({ prompt }) => {
          if (prompt.startsWith("# Extract claims")) {
            if (!failedExtract) {
              failedExtract = true;
              return "not json";
            }
            return extractReply(
              [...prompt.matchAll(/<unit id="(u\d+)" kind="[^"]+" ref="daily-(\d+)"[^>]*>/g)].map(
                (match) => {
                  const number = match[2]!;
                  const quote = `Daily page fact number ${number} is durable and recorded.`;
                  return {
                    unit: match[1]!,
                    claims: [claim({ text: quote, quote, target: `page-${number}` })],
                  };
                },
              ),
            );
          }
          return weaveReply({
            edits: [{ op: "append_to_section", path: "Notes", text: "Daily planned fact. [^c1]" }],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain(1000);
        const extractCalls = harness.calls.filter((call) =>
          call.prompt.startsWith("# Extract claims"),
        );
        assert.lengthOf(extractCalls, 2);
        assert.lengthOf(
          harness.calls.filter((call) => call.prompt.startsWith("# Weave claims")),
          22,
        );
        assert.lengthOf(harness.calls, 24);
        const firstRun = (yield* suiteRuns(sql, SUITE))[0];
        assert.equal(firstRun?.state, "planned");
        assert.include(firstRun?.summary ?? "", "daily cap reached");
        const firstDetail = yield* suiteWiki.readRun(SUITE, firstRun!.runId);
        assert.lengthOf(firstDetail.pages, 22);
        const firstSlugs = new Set(firstDetail.pages.map((page) => page.slug));

        yield* TestClock.setTime(BASE_MS + 86_400_000);
        const callsBeforeNextDay = harness.calls.length;
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain(1000);
        const nextCalls = harness.calls.slice(callsBeforeNextDay);
        assert.lengthOf(nextCalls, 4);
        assert.isTrue(nextCalls.every((call) => call.prompt.startsWith("# Weave claims")));
        const runs = yield* suiteRuns(sql, SUITE);
        assert.lengthOf(runs, 2);
        assert.equal(runs[1]?.state, "planned");
        const secondDetail = yield* suiteWiki.readRun(SUITE, runs[1]!.runId);
        assert.lengthOf(secondDetail.pages, 4);
        assert.isTrue(secondDetail.pages.every((page) => !firstSlugs.has(page.slug)));
        const claims = yield* sql<{ readonly state: string }>`
          SELECT state FROM wiki_claims WHERE suite_id = ${SUITE}
        `;
        assert.lengthOf(claims, 26);
        assert.isTrue(claims.every((row) => row.state === "pending"));
      }),
    );
  },
);

it.effect(
  "auto apply strips a secret paragraph, applies the safe remainder, and skips an all-secret edit without marking claims applied",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-secret-auto");
    const THREAD = ThreadId.make("thread:suite-secret-auto");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        const secret = ["Leaked key", "ghp_abcdefghijklmnopqrstuvwxyz0123"].join(" ");
        yield* seedSuiteMemory(sql, SUITE, "safe-fact", "The cache is warm and recorded.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: { slug: "safe", title: ref, category: "entities" },
                  }),
                ],
              })),
            );
          }
          const safe = pendingLabelFor(prompt, "The cache is warm and recorded.");
          return weaveReply({
            edits: [
              {
                op: "add_section",
                path: "Notes",
                text: `Safe fact. [^${safe}]\n\n${secret} [^${safe}]`,
              },
            ],
            uses: [{ marker: safe, claim: safe }],
            unused: [],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(day1.state, "applied");
        const safeBody =
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'safe'
          `)[0]?.body ?? "";
        assert.include(safeBody, "Safe fact.");
        assert.notInclude(safeBody, secret);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);

        yield* seedSuiteMemory(sql, SUITE, "secret-fact", "A leaked key is recorded here.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: { slug: "leaky", title: ref, category: "entities" },
                  }),
                ],
              })),
            );
          }
          const leaky = pendingLabelFor(prompt, "A leaked key is recorded here.");
          return weaveReply({
            edits: [{ op: "add_section", path: "Notes", text: `${secret} [^${leaky}]` }],
            uses: [{ marker: leaky, claim: leaky }],
            unused: [],
          });
        };
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day2 = (yield* suiteRuns(sql, SUITE))[1]!;
        assert.equal(day2.state, "noop");
        const day2Detail = yield* suiteWiki.readRun(SUITE, day2.runId);
        const leakyPlan = day2Detail.pages.find((page) => page.slug === "leaky");
        assert.equal(leakyPlan?.outcome, "skipped");
        assert.equal(day2Detail.run.counts?.pagesHeld, 0);
        assert.equal(day2Detail.run.counts?.pagesPlanned, 0);
        const leakyClaims = yield* sql<{ readonly state: string }>`
          SELECT state FROM wiki_claims WHERE suite_id = ${SUITE} AND target_slug = 'leaky'
        `;
        assert.lengthOf(leakyClaims, 1);
        assert.notEqual(leakyClaims[0]?.state, "applied");
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'leaky'
          `,
          0,
        );
      }),
    );
  },
);

it.effect(
  "reconcile applies a valid planned backlog, skips overlapping and stale plans, and is idempotent",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-reconcile");
    const THREAD = ThreadId.make("thread:suite-reconcile");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        yield* seedSuiteMemory(sql, SUITE, "fact-1", "Fact one is durable and recorded.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: { slug: "fact-page", title: "Fact page", category: "entities" },
                  }),
                ],
              })),
            );
          }
          const existing = prompt.includes("Page: [[");
          const text = prompt.includes("Fact two is durable and recorded.")
            ? "Fact two is durable and recorded."
            : "Fact one is durable and recorded.";
          const label = pendingLabelFor(prompt, text);
          return weaveReply({
            edits: [
              {
                op: existing ? "append_to_section" : "add_section",
                path: "Notes",
                text: `${text} [^${label}]`,
              },
            ],
            uses: [{ marker: label, claim: label }],
            unused: [],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const run1 = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(run1.state, "planned");
        assert.equal(yield* pageCount(sql, "wiki_pages"), 0);

        yield* seedSuiteArtifact(sql, SUITE, "extra", "Fact two is durable and recorded.");
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const runsBefore = yield* suiteRuns(sql, SUITE);
        assert.lengthOf(runsBefore, 2);
        assert.equal(runsBefore[1]?.state, "planned");

        yield* suiteWiki.setSchedule(SUITE, undefined, true);
        yield* drain();
        const run1After = yield* suiteWiki.readRun(SUITE, run1.runId);
        assert.equal(run1After.run.state, "applied");
        const run2After = yield* suiteWiki.readRun(SUITE, runsBefore[1]!.runId);
        assert.equal(run2After.run.state, "noop");
        const overlapping = run2After.pages.find((page) => page.slug === "fact-page");
        assert.equal(overlapping?.outcome, "skipped");
        assert.deepEqual(overlapping?.problems, ["The page changed after this plan was made."]);
        const afterReconcile = (yield* sql<{ readonly body: string; readonly revision: number }>`
            SELECT body, revision FROM wiki_pages
            WHERE suite_id = ${SUITE} AND slug = 'fact-page'
          `)[0];
        assert.include(afterReconcile?.body ?? "", "Fact one is durable and recorded.");
        assert.equal(afterReconcile?.revision, 1);

        yield* suiteWiki.reconcile(SUITE);
        yield* suiteWiki.reconcile(SUITE);
        const afterRepeated = (yield* sql<{ readonly body: string; readonly revision: number }>`
            SELECT body, revision FROM wiki_pages
            WHERE suite_id = ${SUITE} AND slug = 'fact-page'
          `)[0];
        assert.equal(afterRepeated?.revision, 1);
        assert.equal((yield* suiteWiki.readRun(SUITE, run1.runId)).run.state, "applied");
        assert.equal((yield* suiteWiki.readRun(SUITE, runsBefore[1]!.runId)).run.state, "noop");

        yield* TestClock.setTime(BASE_MS + 2 * 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const finalPage = (yield* sql<{ readonly body: string; readonly revision: number }>`
            SELECT body, revision FROM wiki_pages
            WHERE suite_id = ${SUITE} AND slug = 'fact-page'
          `)[0];
        assert.include(finalPage?.body ?? "", "Fact one is durable and recorded.");
        assert.include(finalPage?.body ?? "", "Fact two is durable and recorded.");
        assert.equal(finalPage?.revision, 2);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
      }),
    );
  },
);

it.effect(
  "disabling auto-apply mid-run leaves the run planned and re-enabling reconciles it",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-disable-mid-run");
    const THREAD = ThreadId.make("thread:suite-disable-mid-run");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* seedSuiteMemory(sql, SUITE, "fact-1", "Fact one is durable and recorded.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, ref, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: { slug: "fact-page", title: ref, category: "entities" },
                  }),
                ],
              })),
            );
          }
          const label = pendingLabelFor(prompt, "Fact one is durable and recorded.");
          return weaveReply({
            edits: [{ op: "add_section", path: "Notes", text: `Fact one. [^${label}]` }],
            uses: [{ marker: label, claim: label }],
            unused: [],
          });
        };
        let disabled = false;
        harness.duringGenerate = (prompt) =>
          !disabled && prompt.startsWith("# Weave")
            ? suiteWiki.setSchedule(SUITE, undefined, false).pipe(
                Effect.asVoid,
                Effect.orDie,
                Effect.tap(() =>
                  Effect.sync(() => {
                    disabled = true;
                  }),
                ),
              )
            : Effect.void;
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const runs = yield* suiteRuns(sql, SUITE);
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.state, "planned");
        assert.equal(yield* pageCount(sql, "wiki_pages"), 0);

        yield* suiteWiki.setSchedule(SUITE, undefined, true);
        yield* drain();
        const afterEnable = yield* suiteWiki.readRun(SUITE, runs[0]!.runId);
        assert.equal(afterEnable.run.state, "applied");
        assert.equal((yield* suiteWiki.index(SUITE)).autoApply, true);
        assert.include(
          (yield* sql<{ readonly body: string }>`
            SELECT body FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'fact-page'
          `)[0]?.body ?? "",
          "Fact one.",
        );
      }),
    );
  },
);

it.effect("turning Compile daily off and on keeps a saved auto-apply setting", () => {
  const test = makeTest();
  const SUITE = SuiteId.make("suite-toggle-daily");
  const THREAD = ThreadId.make("thread:suite-toggle-daily");
  return test.run(({ sql, harness, suiteWiki }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, SUITE);
      harness.setSuiteThread(THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* suiteWiki.setEnabled(SUITE, true);
      yield* suiteWiki.setSchedule(SUITE, "daily", true);
      assert.equal((yield* suiteWiki.setSchedule(SUITE, "off")).autoApply, true);
      const off = yield* suiteWiki.index(SUITE);
      assert.equal(off.schedule, "off");
      assert.equal(off.autoApply, true);
      assert.equal((yield* suiteWiki.setSchedule(SUITE, "daily")).autoApply, true);
      const on = yield* suiteWiki.index(SUITE);
      assert.equal(on.schedule, "daily");
      assert.equal(on.autoApply, true);
    }),
  );
});

it.effect(
  "an autonomous daily pass does not retry a terminally skipped claim every day without a source change",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-skip-churn");
    const THREAD = ThreadId.make("thread:suite-skip-churn");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily", true);
        yield* seedSuiteMemory(sql, SUITE, "fact-1", "Fact one is durable and recorded.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: { slug: "bad-page", title: "Bad page", category: "entities" },
                  }),
                ],
              })),
            );
          }
          return weaveReply({
            edits: [{ op: "replace_section", path: "Missing", text: "Fact one. [^c1]" }],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const day1 = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(day1.state, "noop");
        const detail = yield* suiteWiki.readRun(SUITE, day1.runId);
        const skipped = detail.pages.find((page) => page.slug === "bad-page");
        assert.equal(skipped?.outcome, "skipped");
        assert.equal(detail.run.counts?.pagesHeld, 0);
        const callsAfterDay1 = harness.calls.length;
        assert.isAbove(callsAfterDay1, 0);

        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsAfterDay1);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);

        yield* TestClock.setTime(BASE_MS + 2 * 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsAfterDay1);
        assert.lengthOf(yield* suiteRuns(sql, SUITE), 1);
      }),
    );
  },
);

it.effect(
  "enabling auto-apply after an undo under manual review drops the undone claims and starts no run",
  () => {
    const test = makeTest();
    const SUITE = SuiteId.make("suite-undo-then-auto");
    const THREAD = ThreadId.make("thread:suite-undo-then-auto");
    return test.run(({ sql, harness, suiteWiki }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, SUITE);
        harness.setSuiteThread(THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* suiteWiki.setEnabled(SUITE, true);
        yield* suiteWiki.setSchedule(SUITE, "daily");
        yield* seedSuiteMemory(sql, SUITE, "fact-1", "Fact one is durable and recorded.");
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              promptUnits(prompt).map(({ id, text }) => ({
                unit: id,
                claims: [
                  claim({
                    text,
                    quote: text,
                    newPage: { slug: "fact-page", title: "Fact page", category: "entities" },
                  }),
                ],
              })),
            );
          }
          const label = pendingLabelFor(prompt, "Fact one is durable and recorded.");
          return weaveReply({
            edits: [{ op: "add_section", path: "Notes", text: `Fact one. [^${label}]` }],
            uses: [{ marker: label, claim: label }],
            unused: [],
          });
        };
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        const run = (yield* suiteRuns(sql, SUITE))[0]!;
        assert.equal(run.state, "planned");
        yield* suiteWiki.applyRun(SUITE, run.runId);
        yield* suiteWiki.undoRun(SUITE, run.runId);
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 1);

        yield* suiteWiki.setSchedule(SUITE, undefined, true);
        yield* drain();
        assert.equal((yield* suiteWiki.index(SUITE)).pendingClaims, 0);
        const claimRow = (yield* sql<{
          readonly state: string;
          readonly dropReason: string | null;
        }>`
          SELECT state, drop_reason AS "dropReason" FROM wiki_claims
          WHERE suite_id = ${SUITE} AND target_slug = 'fact-page'
        `)[0];
        assert.deepEqual(claimRow, { state: "dropped", dropReason: "undone" });

        const callsBefore = harness.calls.length;
        yield* TestClock.setTime(BASE_MS + 86_400_000);
        yield* WikiDailyPass.runDailyWikiPass();
        yield* drain();
        assert.equal(harness.calls.length, callsBefore);
        assert.lengthOf(
          (yield* suiteRuns(sql, SUITE)).filter((entry) => entry.trigger === "daily"),
          1,
        );
        assert.lengthOf(
          yield* sql<{ readonly slug: string }>`
            SELECT slug FROM wiki_pages WHERE suite_id = ${SUITE} AND slug = 'fact-page'
          `,
          0,
        );
      }),
    );
  },
);
