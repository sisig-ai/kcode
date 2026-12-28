// oxlint-disable effecttsgo/global-date -- fixed instants and ISO fixtures; stored strings are compared.
import { type ModelSelection, ProjectId, ThreadId, TextGenerationError } from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectKnowledge from "../projectKnowledge/ProjectKnowledge.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ProjectWiki from "./ProjectWiki.ts";

const BASE_MS = Date.parse("2026-07-10T04:30:00.000Z");
const WORKSPACE_ROOT = "/tmp/wiki-workspace-root-secret";
const PROJECT = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const THREAD = ThreadId.make("thread:1");
const THREAD_B = ThreadId.make("thread:2");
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
  failGeneration: boolean;
  generationErrorDetail: string | null;
  duringGenerate:
    | Effect.Effect<void>
    | ((input: {
        readonly prompt: string;
        readonly stage: "extract" | "weave";
      }) => Effect.Effect<void>)
    | null;
  failWhen:
    | ((input: {
        readonly prompt: string;
        readonly stage: "extract" | "weave";
        readonly index: number;
      }) => string | null)
    | null;
  active: { extract: number; weave: number };
  highWater: { extract: number; weave: number };
  readonly threadIds: Map<string, ThreadId[]>;
  readonly projections: Map<string, unknown>;
  setThread: (
    projectId: ProjectId,
    threadId: ThreadId,
    model: ModelSelection | null,
    atMs?: number,
  ) => void;
}

const extractReply = (
  units: ReadonlyArray<{
    readonly unit: string;
    readonly claims?: ReadonlyArray<unknown>;
    readonly nothingDurable?: boolean;
  }>,
): string => JSON.stringify({ units });

const claim = (input: {
  readonly text: string;
  readonly quote: string;
  readonly target?: string;
  readonly newPage?: { readonly slug: string; readonly title: string; readonly category: string };
}): Record<string, unknown> => ({ ...input });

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

const newPage = (slug: string, title: string, category: string) => ({ slug, title, category });

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

interface ExtractUnitBlock {
  readonly id: string;
  readonly kind: string;
  readonly ref: string;
  readonly path: string | null;
  readonly text: string;
}

const extractUnitBlocks = (prompt: string): ExtractUnitBlock[] =>
  [
    ...prompt.matchAll(
      /<unit id="(u\d+)" kind="([^"]+)" ref="([^"]+)"(?: path="([^"]*)")?>\n([\s\S]*?)\n<\/unit>/g,
    ),
  ].map((match) => ({
    id: match[1]!,
    kind: match[2]!,
    ref: match[3]!,
    path: match[4] ?? null,
    text: match[5]!,
  }));

const pendingClaimLabels = (prompt: string): string[] =>
  [...prompt.matchAll(/^\[\^(c\d+)\] \(/gm)].map((match) => match[1]!);

const replyFromUnits = (prompt: string, targetOf: (block: ExtractUnitBlock) => string): string =>
  extractReply(
    extractUnitBlocks(prompt).map((block) => {
      const quote = block.text.replace(/\s+/g, " ").trim().slice(0, 120);
      return quote.length < 12
        ? { unit: block.id, nothingDurable: true }
        : {
            unit: block.id,
            claims: [claim({ text: quote, quote, target: targetOf(block) })],
          };
    }),
  );

const plansFromPending = (prompt: string, textPrefix = "Durable note"): string => {
  const labels = pendingClaimLabels(prompt);
  if (labels.length === 0) {
    return JSON.stringify({ baseRevision: 0, summary: "No change.", edits: [] });
  }
  return weaveReply({
    edits: [
      {
        op: prompt.includes("Page: [[") ? "append_to_section" : "add_section",
        path: "Notes",
        text: labels.map((label) => `${textPrefix} ${label} [^${label}]`).join("\n\n"),
      },
    ],
    uses: labels.map((label) => ({ marker: label, claim: label })),
    unused: [],
  });
};

const projectionOf = (threadId: ThreadId, model: ModelSelection | null, atMs = BASE_MS) =>
  ({
    thread: {
      id: threadId,
      projectId: PROJECT,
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
              requestedAt: DateTime.makeUnsafe(atMs - 60_000),
              startedAt: DateTime.makeUnsafe(atMs - 60_000),
              completedAt: DateTime.makeUnsafe(atMs - 30_000),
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

const drain = (turns = 120) =>
  Effect.gen(function* () {
    for (let turn = 0; turn < turns; turn += 1) {
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 millis");
    }
  });

/** Advances TestClock through timeout retry backoff without real time. */
const settleRetries = (cycles = 6) =>
  Effect.gen(function* () {
    for (let cycle = 0; cycle < cycles; cycle += 1) {
      yield* drain(40);
      yield* TestClock.adjust("10 seconds");
    }
    yield* drain(200);
  });

const makeTest = () => {
  const harness: Harness = {
    calls: [],
    replies: [],
    fallback: null,
    failGeneration: false,
    generationErrorDetail: null,
    duringGenerate: null,
    failWhen: null,
    active: { extract: 0, weave: 0 },
    highWater: { extract: 0, weave: 0 },
    threadIds: new Map(),
    projections: new Map(),
    setThread: (projectId, threadId, model, atMs) => {
      const key = String(projectId);
      const current = harness.threadIds.get(key);
      if (current === undefined) harness.threadIds.set(key, [threadId]);
      else if (!current.includes(threadId)) current.push(threadId);
      harness.projections.set(String(threadId), projectionOf(threadId, model, atMs));
    },
  };
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const base = Layer.merge(database, migrations);
  const projectStore = ProjectStore.layer.pipe(Layer.provide(base));
  const projectKnowledge = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.merge(base, projectStore)),
  );
  const settings = ServerSettings.layerTest({
    dailyRollover: { time: "04:00", timeZone: "UTC" },
    projectKnowledge: { enabled: true },
  });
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
    isScratchProject: () => Effect.succeed(false),
    scratchProjectState: () => Effect.succeed("not-scratch" as const),
  } as never);
  const textGeneration = Layer.succeed(TextGeneration.TextGeneration, {
    generateAdvice: ((input: {
      readonly prompt: string;
      readonly modelSelection: ModelSelection;
      readonly timeoutMs?: number | undefined;
    }) => {
      const stage: "extract" | "weave" = input.prompt.startsWith("# Extract claims")
        ? "extract"
        : "weave";
      return Effect.gen(function* () {
        const index = harness.calls.length;
        harness.calls.push({
          prompt: input.prompt,
          modelSelection: input.modelSelection,
          timeoutMs: input.timeoutMs,
        });
        harness.active[stage] += 1;
        harness.highWater[stage] = Math.max(harness.highWater[stage], harness.active[stage]);
        const during = harness.duringGenerate;
        if (during !== null) {
          yield* typeof during === "function" ? during({ prompt: input.prompt, stage }) : during;
        }
        if (harness.failGeneration) {
          return yield* new TextGenerationError({
            operation: "generateAdvice",
            detail: harness.generationErrorDetail ?? "boom",
          });
        }
        const failure = harness.failWhen?.({ prompt: input.prompt, stage, index }) ?? null;
        if (failure !== null) {
          return yield* new TextGenerationError({
            operation: "generateAdvice",
            detail: failure,
          });
        }
        const scripted = harness.replies.shift();
        const advice =
          scripted ?? (harness.fallback === null ? "" : harness.fallback(input.prompt));
        return { advice };
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            harness.active[stage] -= 1;
          }),
        ),
      );
    }) as never,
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
  const run = <A, E>(
    body: (context: {
      readonly wiki: ProjectWiki.ProjectWiki["Service"];
      readonly sql: SqlClient.SqlClient;
      readonly harness: Harness;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const wiki = yield* ProjectWiki.ProjectWiki;
      const sql = yield* SqlClient.SqlClient;
      return yield* body({ wiki, sql, harness });
    }).pipe(Effect.provide(Layer.merge(database, wikiLayer)), Effect.scoped);
  return { harness, run };
};

const seedProject = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  options: {
    readonly workspaceRoot?: string;
    readonly deletedAt?: string | null;
  } = {},
) =>
  sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
    VALUES (
      ${projectId}, ${String(projectId)}, ${options.workspaceRoot ?? WORKSPACE_ROOT}, '[]',
      ${iso(BASE_MS - 86_400_000)}, ${iso(BASE_MS - 86_400_000)}, ${options.deletedAt ?? null}
    )
  `;

const seedMemory = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  key: string,
  text: string,
  origin = "owner",
  at = iso(BASE_MS - 3_600_000),
) =>
  sql`
    INSERT INTO project_memories (project_id, key, text, kind, origin, updated_at)
    VALUES (${projectId}, ${key}, ${text}, 'fact', ${origin}, ${at})
  `;

const seedArtifact = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  name: string,
  content: string,
) =>
  sql`
    INSERT INTO project_artifacts
      (project_id, name, content, revision, updated_at, updated_by_thread_id)
    VALUES (${projectId}, ${name}, ${content}, 1, ${iso(BASE_MS - 3_600_000)}, NULL)
  `;

const seedPage = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  input: {
    readonly pageId: string;
    readonly slug: string;
    readonly body: string;
    readonly revision?: number;
  },
) =>
  Effect.gen(function* () {
    const revision = input.revision ?? 1;
    const at = iso(BASE_MS - 86_400_000);
    yield* sql`
      INSERT INTO project_wiki_pages
        (project_id, page_id, slug, title, category, summary, body, revision, state,
         compiled_through, updated_at, updated_by, created_at)
      VALUES (
        ${projectId}, ${input.pageId}, ${input.slug}, ${input.slug}, 'overview', 'A page.',
        ${input.body}, ${revision}, 'active', ${at}, ${at}, 'seed', ${at}
      )
    `;
    yield* sql`
      INSERT INTO project_wiki_page_revisions
        (project_id, page_id, revision, run_id, title, category, summary, body, author,
         created_at)
      VALUES (
        ${projectId}, ${input.pageId}, ${revision}, NULL, ${input.slug}, 'overview',
        'A page.', ${input.body}, 'seed', ${at}
      )
    `;
  });

const copyWikiRows = (sql: SqlClient.SqlClient, from: ProjectId, to: ProjectId) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO project_wiki_pages
        (project_id, page_id, slug, title, category, summary, body, revision, state,
         compiled_through, updated_at, updated_by, created_at)
      SELECT ${to}, page_id, slug, title, category, summary, body, revision, state,
             compiled_through, updated_at, updated_by, created_at
      FROM project_wiki_pages WHERE project_id = ${from}
    `;
    yield* sql`
      INSERT INTO project_wiki_page_revisions
        (project_id, page_id, revision, run_id, title, category, summary, body, author,
         created_at)
      SELECT ${to}, page_id, revision, run_id, title, category, summary, body, author, created_at
      FROM project_wiki_page_revisions WHERE project_id = ${from}
    `;
    yield* sql`
      INSERT INTO project_wiki_claims
        (project_id, claim_id, run_id, source_kind, source_ref, source_version, source_origin,
         source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category,
         state, page_id, marker, drop_reason, quote_state, created_at)
      SELECT ${to}, claim_id, run_id, source_kind, source_ref, source_version, source_origin,
             source_at, unit, unit_hash, quote, text, target_slug, target_title, target_category,
             state, page_id, marker, drop_reason, quote_state, created_at
      FROM project_wiki_claims WHERE project_id = ${from}
    `;
    yield* sql`
      INSERT INTO project_wiki_source_state
        (project_id, source_kind, source_ref, version, units_json, extracted_run_id,
         extracted_at)
      SELECT ${to}, source_kind, source_ref, version, units_json, extracted_run_id, extracted_at
      FROM project_wiki_source_state WHERE project_id = ${from}
    `;
    yield* sql`
      INSERT INTO project_wiki_runs
        (project_id, run_id, kind, trigger, local_date, state, epoch, claimed_at, attempts,
         next_attempt_at, model_json, calls, input_chars, plan_json, result_json, summary,
         undoes_run_id, created_at, applied_at)
      SELECT ${to}, run_id, kind, trigger, local_date, state, epoch, claimed_at, attempts,
             next_attempt_at, model_json, calls, input_chars, plan_json, result_json, summary,
             undoes_run_id, created_at, applied_at
      FROM project_wiki_runs WHERE project_id = ${from}
    `;
  });

const runRows = (sql: SqlClient.SqlClient, projectId?: ProjectId) =>
  projectId === undefined
    ? sql<{ readonly runId: string; readonly state: string; readonly trigger: string }>`
        SELECT run_id AS "runId", state, trigger FROM project_wiki_runs
        ORDER BY created_at, rowid
      `
    : sql<{ readonly runId: string; readonly state: string; readonly trigger: string }>`
        SELECT run_id AS "runId", state, trigger FROM project_wiki_runs
        WHERE project_id = ${projectId}
        ORDER BY created_at, rowid
      `;

const pageRows = (sql: SqlClient.SqlClient, projectId?: ProjectId) =>
  projectId === undefined
    ? sql<{ readonly slug: string; readonly revision: number; readonly body: string }>`
        SELECT slug, revision, body FROM project_wiki_pages ORDER BY slug
      `
    : sql<{ readonly slug: string; readonly revision: number; readonly body: string }>`
        SELECT slug, revision, body FROM project_wiki_pages
        WHERE project_id = ${projectId}
        ORDER BY slug
      `;

const claimRows = (sql: SqlClient.SqlClient, projectId: ProjectId) =>
  sql<{
    readonly claimId: string;
    readonly state: string;
    readonly targetSlug: string;
  }>`
    SELECT claim_id AS "claimId", state, target_slug AS "targetSlug"
    FROM project_wiki_claims
    WHERE project_id = ${projectId}
  `;

const wikiTables = [
  "project_wiki_pages",
  "project_wiki_page_revisions",
  "project_wiki_claims",
  "project_wiki_source_state",
  "project_wiki_runs",
] as const;

const assertNoWorkspacePath = (sql: SqlClient.SqlClient, root: string) =>
  Effect.gen(function* () {
    for (const table of wikiTables) {
      const rows = yield* sql<Record<string, unknown>>`SELECT * FROM ${sql.literal(table)}`;
      for (const row of rows) {
        for (const value of Object.values(row)) {
          if (typeof value === "string") assert.notInclude(value, root);
        }
      }
    }
  });

it.effect(
  "enables the wiki, compiles project memory and Artifacts into a reviewable plan, applies, reads, searches, lints and undoes",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedProject(sql, PROJECT);
        harness.setThread(PROJECT, THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        assert.isTrue(yield* wiki.setEnabled(PROJECT, true));
        yield* seedMemory(sql, PROJECT, "merge-policy", "Never merge on Fridays.");
        yield* seedArtifact(sql, PROJECT, "plan.md", "# Plan\n\nThe parser ships first.");
        harness.replies.push(
          extractReply([
            {
              unit: "u1",
              claims: [
                claim({
                  text: "Never merge on Fridays.",
                  quote: "Never merge on Fridays.",
                  newPage: newPage("project-rules", "Project rules", "decisions"),
                }),
              ],
            },
            {
              unit: "u2",
              claims: [
                claim({
                  text: "The parser ships first.",
                  quote: "The parser ships first.",
                  newPage: newPage("project-rules", "Project rules", "decisions"),
                }),
              ],
            },
          ]),
          weaveReply({
            edits: [
              {
                op: "add_section",
                path: "Rules",
                text: "Never merge on Fridays. [^c1]\n\nThe parser ships first. [^c2]",
              },
            ],
            uses: [
              { marker: "c1", claim: "c1" },
              { marker: "c2", claim: "c2" },
            ],
            unused: [],
          }),
        );
        const runId = yield* wiki.synthesize(PROJECT);
        yield* drain();
        const rows = yield* runRows(sql, PROJECT);
        assert.lengthOf(rows, 1);
        assert.equal(rows[0]?.state, "planned");
        assert.lengthOf(yield* pageRows(sql, PROJECT), 0);
        const planned = yield* wiki.readRun(PROJECT, runId);
        assert.lengthOf(planned.pages, 1);
        assert.equal(planned.pages[0]?.outcome, "pending");
        assert.isTrue(harness.calls.length > 0);
        assert.isTrue(
          harness.calls.every(
            (call) =>
              call.modelSelection.instanceId === CODEX.instanceId &&
              call.modelSelection.model === CODEX.model,
          ),
        );
        assert.include(harness.calls[0]?.prompt ?? "", "Never merge on Fridays.");
        assert.include(harness.calls[0]?.prompt ?? "", "The parser ships first.");

        const applied = yield* wiki.applyRun(PROJECT, runId);
        assert.equal(applied.pages[0]?.outcome, "applied");
        const page = yield* wiki.readPage(PROJECT, "project-rules");
        assert.include(page.body, "Never merge on Fridays.");
        const refs = page.citations.map(
          (citation) => `${citation.sourceKind}:${citation.sourceRef}`,
        );
        assert.include(refs, "memory:merge-policy");
        assert.include(refs, "artifact:plan.md");

        const hits = yield* wiki.search(PROJECT, "parser");
        assert.isTrue(hits.some((hit) => hit.slug === "project-rules"));
        const index = yield* wiki.index(PROJECT);
        assert.isTrue(index.enabled);
        assert.equal(index.schedule, "off");

        yield* assertNoWorkspacePath(sql, WORKSPACE_ROOT);

        yield* sql`
          UPDATE project_artifacts
          SET content = 'Rewritten.', revision = 2, updated_at = ${iso(BASE_MS + 1_000)}
          WHERE project_id = ${PROJECT} AND name = 'plan.md'
        `;
        const lint = yield* wiki.lint(PROJECT);
        assert.isTrue(lint.findings.some((finding) => finding.kind === "source_changed"));

        yield* wiki.undoRun(PROJECT, runId);
        assert.lengthOf(yield* pageRows(sql, PROJECT), 0);
        yield* assertNoWorkspacePath(sql, WORKSPACE_ROOT);
      }),
    );
  },
);

it.effect(
  "setSchedule stores auto-apply independently and keeps it across schedule changes",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedProject(sql, PROJECT);
        harness.setThread(PROJECT, THREAD, CODEX);
        yield* TestClock.setTime(BASE_MS);
        yield* wiki.setEnabled(PROJECT, true);
        const readRow = () =>
          sql<{
            readonly wikiEnabled: number;
            readonly wikiSchedule: string;
            readonly wikiAutoApply: number;
          }>`
          SELECT wiki_enabled AS "wikiEnabled", wiki_schedule AS "wikiSchedule",
                 wiki_auto_apply AS "wikiAutoApply"
          FROM project_knowledge WHERE project_id = ${PROJECT}
        `;
        assert.equal((yield* wiki.setSchedule(PROJECT, "daily")).schedule, "daily");
        const index = yield* wiki.index(PROJECT);
        assert.equal(index.schedule, "daily");
        assert.equal(index.autoApply, false);
        assert.isTrue(index.enabled);
        assert.deepEqual(yield* readRow(), [
          { wikiEnabled: 1, wikiSchedule: "daily", wikiAutoApply: 0 },
        ]);

        assert.equal((yield* wiki.setSchedule(PROJECT, "daily", true)).autoApply, true);
        const autoIndex = yield* wiki.index(PROJECT);
        assert.equal(autoIndex.schedule, "daily");
        assert.equal(autoIndex.autoApply, true);
        assert.deepEqual(yield* readRow(), [
          { wikiEnabled: 1, wikiSchedule: "daily", wikiAutoApply: 1 },
        ]);

        // Omitting autoApply keeps the saved setting; an older client's false on a schedule change does too.
        assert.equal((yield* wiki.setSchedule(PROJECT, "daily")).autoApply, true);
        assert.equal((yield* wiki.setSchedule(PROJECT, "off", false)).autoApply, true);
        const offAutoIndex = yield* wiki.index(PROJECT);
        assert.equal(offAutoIndex.schedule, "off");
        assert.equal(offAutoIndex.autoApply, true);
        assert.deepEqual(yield* readRow(), [
          { wikiEnabled: 1, wikiSchedule: "off", wikiAutoApply: 1 },
        ]);

        assert.equal((yield* wiki.setSchedule(PROJECT, undefined, false)).autoApply, false);
        const reviewIndex = yield* wiki.index(PROJECT);
        assert.equal(reviewIndex.schedule, "off");
        assert.equal(reviewIndex.autoApply, false);

        yield* wiki.setSchedule(PROJECT, "daily");
        yield* wiki.setEnabled(PROJECT, false);
        yield* wiki.setEnabled(PROJECT, true);
        assert.deepEqual(yield* readRow(), [
          { wikiEnabled: 1, wikiSchedule: "daily", wikiAutoApply: 0 },
        ]);
      }),
    );
  },
);

it.effect("default synthesis uses the newest run across the project's threads", () => {
  const test = makeTest();
  const older: ModelSelection = { instanceId: CODEX.instanceId, model: "older-model" };
  const newer: ModelSelection = { instanceId: CODEX.instanceId, model: "newer-model" };
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedProject(sql, PROJECT);
      harness.setThread(PROJECT, THREAD, older, BASE_MS - 60_000);
      harness.setThread(PROJECT, THREAD_B, newer, BASE_MS);
      yield* seedMemory(sql, PROJECT, "fact", "Project fact is durable.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Project fact is durable.",
                quote: "Project fact is durable.",
                newPage: newPage("project-fact", "Project fact", "overview"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [{ op: "add_section", path: "Notes", text: "Project fact is durable. [^c1]" }],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.setEnabled(PROJECT, true);
      const runId = yield* wiki.synthesize(PROJECT);
      yield* drain();
      assert.equal((yield* wiki.readRun(PROJECT, runId)).run.state, "planned");
      assert.isAbove(harness.calls.length, 0);
      assert.isTrue(
        harness.calls.every(
          (call) =>
            call.modelSelection.instanceId === newer.instanceId &&
            call.modelSelection.model === newer.model,
        ),
      );
    }),
  );
});

it.effect("refuses a project whose wiki is off and a deleted project", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedProject(sql, PROJECT);
      harness.setThread(PROJECT, THREAD, CODEX);
      yield* TestClock.setTime(BASE_MS);
      const off = yield* Effect.flip(wiki.synthesize(PROJECT));
      assert.equal(off.reason, "The wiki is off for this project.");
      assert.lengthOf(yield* runRows(sql, PROJECT), 0);

      yield* wiki.setEnabled(PROJECT, true);
      yield* sql`
        UPDATE projection_projects SET deleted_at = ${iso(BASE_MS)} WHERE project_id = ${PROJECT}
      `;
      const synthesized = yield* Effect.flip(wiki.synthesize(PROJECT));
      assert.equal(synthesized.reason, "This project is archived.");
      const enabled = yield* Effect.flip(wiki.setEnabled(PROJECT, true));
      assert.equal(enabled.reason, "This project was removed.");
      assert.lengthOf(yield* runRows(sql, PROJECT), 0);
    }),
  );
});

it.effect("two projects that share page_id, claim_id and run_id stay fully isolated", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedProject(sql, PROJECT);
      yield* seedProject(sql, PROJECT_B);
      harness.setThread(PROJECT, THREAD, CODEX);
      harness.setThread(PROJECT_B, THREAD_B, CODEX);
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.setEnabled(PROJECT, true);
      yield* wiki.setEnabled(PROJECT_B, true);
      yield* seedPage(sql, PROJECT, {
        pageId: "page-shared",
        slug: "shared-page",
        body: "## Notes\n\nOld text.",
      });
      yield* seedMemory(sql, PROJECT, "alpha", "Alpha fact is durable.");
      yield* seedMemory(sql, PROJECT, "beta", "Beta fact is durable.");
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) return "";
        const existing = prompt.includes("Page: [[");
        return weaveReply({
          edits: [
            {
              op: existing ? "append_to_section" : "add_section",
              path: "Notes",
              text: existing ? "Alpha fact is durable. [^c1]" : "Beta fact is durable. [^c1]",
            },
          ],
        });
      };
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Alpha fact is durable.",
                quote: "Alpha fact is durable.",
                target: "shared-page",
              }),
            ],
          },
          {
            unit: "u2",
            claims: [
              claim({
                text: "Beta fact is durable.",
                quote: "Beta fact is durable.",
                newPage: newPage("other", "Other", "overview"),
              }),
            ],
          },
        ]),
      );
      const runId = yield* wiki.synthesize(PROJECT);
      yield* drain();
      const planned = yield* wiki.readRun(PROJECT, runId);
      assert.lengthOf(planned.pages, 2);
      yield* copyWikiRows(sql, PROJECT, PROJECT_B);
      yield* sql`
          UPDATE project_wiki_pages SET body = '## Notes\n\nB only text.'
          WHERE project_id = ${PROJECT_B} AND page_id = 'page-shared'
        `;
      const bPageBefore = yield* wiki.readPage(PROJECT_B, "shared-page");
      assert.include(bPageBefore.body, "B only text.");
      assert.equal(bPageBefore.pageId, "page-shared");

      yield* wiki.rejectRun(PROJECT, runId, ["other"]);
      const bAfterReject = yield* wiki.readRun(PROJECT_B, runId);
      assert.equal(bAfterReject.run.state, "planned");
      assert.isTrue(bAfterReject.pages.every((page) => page.outcome === "pending"));

      const applied = yield* wiki.applyRun(PROJECT, runId);
      assert.equal(applied.pages.find((page) => page.slug === "shared-page")?.outcome, "applied");
      const aPage = yield* wiki.readPage(PROJECT, "shared-page");
      assert.include(aPage.body, "Alpha fact is durable.");
      const bPageAfterApply = yield* wiki.readPage(PROJECT_B, "shared-page");
      assert.include(bPageAfterApply.body, "B only text.");
      assert.equal(bPageAfterApply.revision, 1);
      const bRunAfterApply = yield* wiki.readRun(PROJECT_B, runId);
      assert.equal(bRunAfterApply.run.state, "planned");
      assert.equal(
        bRunAfterApply.pages.find((page) => page.slug === "shared-page")?.outcome,
        "pending",
      );
      const bClaimsAfterApply = yield* claimRows(sql, PROJECT_B);
      assert.isTrue(bClaimsAfterApply.length > 0);
      assert.isTrue(bClaimsAfterApply.every((row) => row.state === "pending"));

      const aClaimsBeforeUndo = yield* claimRows(sql, PROJECT);
      const bClaimsBeforeUndo = yield* claimRows(sql, PROJECT_B);
      yield* wiki.undoRun(PROJECT, runId);
      const aPageAfterUndo = yield* wiki.readPage(PROJECT, "shared-page");
      assert.include(aPageAfterUndo.body, "Old text.");
      const bPageAfterUndo = yield* wiki.readPage(PROJECT_B, "shared-page");
      assert.include(bPageAfterUndo.body, "B only text.");
      assert.equal(bPageAfterUndo.revision, 1);
      const bRunAfterUndo = yield* wiki.readRun(PROJECT_B, runId);
      assert.equal(bRunAfterUndo.run.state, "planned");
      assert.deepEqual(yield* claimRows(sql, PROJECT_B), bClaimsBeforeUndo);
      assert.notDeepEqual(yield* claimRows(sql, PROJECT), aClaimsBeforeUndo);
      const bRows = (yield* runRows(sql, PROJECT_B)).filter((row) => row.runId === runId);
      assert.lengthOf(bRows, 1);
      assert.equal(bRows[0]?.state, "planned");
      const aRows = (yield* runRows(sql, PROJECT)).filter((row) => row.runId === runId);
      assert.lengthOf(aRows, 1);
      assert.equal(aRows[0]?.state, "undone");
      yield* assertNoWorkspacePath(sql, WORKSPACE_ROOT);
    }),
  );
});

it.effect(
  "extract and weave stay under byte caps, split long memories, and stop at four concurrent calls",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedProject(sql, PROJECT);
        harness.setThread(PROJECT, THREAD, CODEX);
        for (let index = 1; index <= 8; index += 1) {
          yield* seedPage(sql, PROJECT, {
            pageId: `page-${index}`,
            slug: `page-${index}`,
            body: "## Notes\n\nOld text.",
          });
        }
        for (let index = 1; index <= 160; index += 1) {
          const number = String(index).padStart(3, "0");
          yield* seedMemory(
            sql,
            PROJECT,
            `tiny-${number}`,
            `Tiny memory ${number} keeps widget ${number} on and stays durable.`,
            "member",
            iso(BASE_MS - 3_600_000 + index),
          );
        }
        yield* seedMemory(
          sql,
          PROJECT,
          "long-memory",
          `Long memory fact ${"word ".repeat(3300)} end of long memory.`,
          "member",
          iso(BASE_MS - 3_000_000),
        );
        const extractGate = yield* Deferred.make<void>();
        const extractFour = yield* Deferred.make<void>();
        const weaveGate = yield* Deferred.make<void>();
        const weaveFour = yield* Deferred.make<void>();
        let releaseExtract = false;
        let releaseWeave = false;
        harness.duringGenerate = ({ stage }) => {
          if (stage === "extract" && !releaseExtract) {
            return Effect.gen(function* () {
              if (harness.active.extract === 4) {
                yield* Deferred.succeed(extractFour, undefined);
              }
              yield* Deferred.await(extractGate);
            });
          }
          if (stage === "weave" && !releaseWeave) {
            return Effect.gen(function* () {
              if (harness.active.weave === 4) {
                yield* Deferred.succeed(weaveFour, undefined);
              }
              yield* Deferred.await(weaveGate);
            });
          }
          return Effect.void;
        };
        let invalidOnce = true;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            if (invalidOnce) {
              invalidOnce = false;
              return "not json";
            }
            return replyFromUnits(prompt, (block) =>
              block.ref === "long-memory"
                ? "page-1"
                : `page-${(Number(block.ref.slice(5)) % 8) + 1}`,
            );
          }
          return plansFromPending(prompt);
        };
        yield* TestClock.setTime(BASE_MS);
        yield* wiki.setEnabled(PROJECT, true);
        const runId = yield* wiki.synthesize(PROJECT);
        yield* Deferred.await(extractFour);
        yield* drain(20);
        assert.equal(harness.active.extract, 4);
        assert.equal(harness.highWater.extract, 4);
        assert.isTrue(
          ((yield* wiki.readRun(PROJECT, runId)).run.summary ?? "").startsWith("Extracting 0/"),
        );
        releaseExtract = true;
        yield* Deferred.succeed(extractGate, undefined);
        yield* Deferred.await(weaveFour);
        yield* drain(20);
        assert.equal(harness.active.weave, 4);
        assert.equal(harness.highWater.weave, 4);
        assert.isTrue(
          ((yield* wiki.readRun(PROJECT, runId)).run.summary ?? "").startsWith("Weaving 0/"),
        );
        releaseWeave = true;
        yield* Deferred.succeed(weaveGate, undefined);
        yield* drain(2000);
        assert.equal((yield* wiki.readRun(PROJECT, runId)).run.state, "planned");
        assert.isAtMost(
          Math.max(...harness.calls.map((call) => utf8Bytes(call.prompt))),
          32 * 1024,
        );
        const repair = harness.calls.find((call) =>
          call.prompt.includes("Your previous reply was rejected"),
        );
        assert.isDefined(repair);
        assert.isAtMost(utf8Bytes(repair!.prompt), 32 * 1024);
        const extractPrompts = harness.calls
          .filter((call) => call.prompt.startsWith("# Extract claims"))
          .map((call) => call.prompt);
        const units = extractPrompts.flatMap((prompt) => extractUnitBlocks(prompt));
        const unitCounts = extractPrompts.map((prompt) => extractUnitBlocks(prompt).length);
        assert.equal(Math.max(...unitCounts), 32);
        const longMemoryUnits = units.filter((unit) => unit.ref === "long-memory");
        assert.isAtLeast(longMemoryUnits.length, 2);
        assert.isTrue(longMemoryUnits.every((unit) => utf8Bytes(unit.text) <= 16 * 1024));
        assert.isAtMost(harness.highWater.extract, 4);
        assert.isAtMost(harness.highWater.weave, 4);
      }),
    );
  },
);

it.effect("changing one project source only reweaves its page and no change makes no call", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedProject(sql, PROJECT);
      harness.setThread(PROJECT, THREAD, CODEX);
      yield* seedPage(sql, PROJECT, {
        pageId: "page-alpha",
        slug: "alpha",
        body: "## Notes\n\nOld alpha.",
      });
      yield* seedPage(sql, PROJECT, {
        pageId: "page-beta",
        slug: "beta",
        body: "## Notes\n\nOld beta.",
      });
      yield* seedMemory(sql, PROJECT, "m-alpha", "Alpha project fact is durable.");
      yield* seedMemory(sql, PROJECT, "m-beta", "Beta project fact is durable.");
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return replyFromUnits(prompt, (block) => (block.ref === "m-alpha" ? "alpha" : "beta"));
        }
        return plansFromPending(prompt);
      };
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.setEnabled(PROJECT, true);
      const firstRun = yield* wiki.synthesize(PROJECT);
      yield* drain();
      assert.lengthOf((yield* wiki.readRun(PROJECT, firstRun)).pages, 2);
      yield* wiki.applyRun(PROJECT, firstRun);

      yield* sql`
        UPDATE project_memories
        SET text = 'Alpha project fact changed.', updated_at = ${iso(BASE_MS + 60_000)}
        WHERE project_id = ${PROJECT} AND key = 'm-alpha'
      `;
      const callsBeforeSecond = harness.calls.length;
      const secondRun = yield* wiki.synthesize(PROJECT);
      yield* drain();
      const secondCalls = harness.calls.slice(callsBeforeSecond);
      assert.equal(
        secondCalls.filter((call) => call.prompt.startsWith("# Extract claims")).length,
        1,
      );
      assert.equal(
        secondCalls.filter((call) => call.prompt.startsWith("# Weave claims")).length,
        1,
      );
      const secondExtract = secondCalls.find((call) =>
        call.prompt.startsWith("# Extract claims"),
      )!.prompt;
      assert.include(secondExtract, 'ref="m-alpha"');
      assert.notInclude(secondExtract, 'ref="m-beta"');
      const secondWeave = secondCalls.find((call) =>
        call.prompt.startsWith("# Weave claims"),
      )!.prompt;
      assert.include(secondWeave, "Page: [[alpha]]");
      assert.notInclude(secondWeave, "Page: [[beta]]");
      const secondDetail = yield* wiki.readRun(PROJECT, secondRun);
      assert.lengthOf(secondDetail.pages, 1);
      assert.equal(secondDetail.pages[0]?.slug, "alpha");
      yield* wiki.applyRun(PROJECT, secondRun);
      const pages = yield* pageRows(sql, PROJECT);
      assert.equal(pages.find((page) => page.slug === "alpha")?.revision, 3);
      assert.equal(pages.find((page) => page.slug === "beta")?.revision, 2);

      const callsBeforeThird = harness.calls.length;
      const thirdRun = yield* wiki.synthesize(PROJECT);
      yield* drain();
      assert.equal(harness.calls.length, callsBeforeThird);
      assert.equal((yield* wiki.readRun(PROJECT, thirdRun)).run.state, "noop");
    }),
  );
});

it.effect("rejects a project reply over 16 KiB and retries with a bounded repair prompt", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedProject(sql, PROJECT);
      harness.setThread(PROJECT, THREAD, CODEX);
      yield* seedMemory(sql, PROJECT, "bounded", "Bounded project fact is durable and recorded.");
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          if (!prompt.includes("Your previous reply was rejected")) {
            return "x".repeat(16 * 1024 + 1);
          }
          return replyFromUnits(prompt, () => "bounded");
        }
        return plansFromPending(prompt);
      };
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.setEnabled(PROJECT, true);
      const runId = yield* wiki.synthesize(PROJECT);
      yield* drain(300);
      assert.equal(harness.calls.length, 3);
      assert.isTrue(harness.calls[0]?.prompt.startsWith("# Extract claims") ?? false);
      assert.include(harness.calls[1]?.prompt ?? "", "Your previous reply was rejected");
      assert.isTrue(harness.calls.every((call) => utf8Bytes(call.prompt) <= 32 * 1024));
      const detail = yield* wiki.readRun(PROJECT, runId);
      assert.equal(detail.run.state, "planned");
      assert.lengthOf(detail.pages, 1);
    }),
  );
});

it.effect(
  "a timed-out project page leaves good siblings applicable and retries only the failed page",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedProject(sql, PROJECT);
        harness.setThread(PROJECT, THREAD, CODEX);
        yield* seedPage(sql, PROJECT, {
          pageId: "page-good-a",
          slug: "good-a",
          body: "## Notes\n\nOld good a.",
        });
        yield* seedPage(sql, PROJECT, {
          pageId: "page-good-b",
          slug: "good-b",
          body: "## Notes\n\nOld good b.",
        });
        yield* seedMemory(sql, PROJECT, "m-good-a", "Good project alpha fact is durable.");
        yield* seedMemory(sql, PROJECT, "m-good-b", "Good project beta fact is durable.");
        yield* seedMemory(sql, PROJECT, "m-bad", "Bad project page fact is durable.");
        let failBad = true;
        harness.failWhen = ({ prompt, stage }) =>
          stage === "weave" && failBad && prompt.includes('"slug":"bad-page"')
            ? "The model call timed out."
            : null;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return replyFromUnits(prompt, (block) => {
              if (block.ref === "m-good-a") return "good-a";
              if (block.ref === "m-good-b") return "good-b";
              return "bad-page";
            });
          }
          return plansFromPending(prompt);
        };
        yield* TestClock.setTime(BASE_MS);
        yield* wiki.setEnabled(PROJECT, true);
        const runId = yield* wiki.synthesize(PROJECT);
        yield* settleRetries(5);
        const planned = yield* wiki.readRun(PROJECT, runId);
        assert.equal(planned.run.state, "planned");
        assert.equal(planned.pages.find((page) => page.slug === "good-a")?.outcome, "pending");
        assert.equal(planned.pages.find((page) => page.slug === "good-b")?.outcome, "pending");
        const bad = planned.pages.find((page) => page.slug === "bad-page");
        assert.isDefined(bad);
        assert.notEqual(bad?.outcome, "pending");

        yield* wiki.applyRun(PROJECT, runId);
        const afterApply = yield* pageRows(sql, PROJECT);
        assert.isDefined(afterApply.find((page) => page.slug === "good-a"));
        assert.isDefined(afterApply.find((page) => page.slug === "good-b"));
        assert.isUndefined(afterApply.find((page) => page.slug === "bad-page"));
        const badClaims = (yield* claimRows(sql, PROJECT)).filter(
          (row) => row.targetSlug === "bad-page",
        );
        assert.isAbove(badClaims.length, 0);
        assert.isTrue(badClaims.every((row) => row.state === "pending"));

        failBad = false;
        const callsBeforeRetry = harness.calls.length;
        const retryRun = yield* wiki.synthesize(PROJECT);
        yield* drain(400);
        const retryCalls = harness.calls.slice(callsBeforeRetry);
        assert.equal(
          retryCalls.filter((call) => call.prompt.startsWith("# Extract claims")).length,
          0,
        );
        const retryWeaves = retryCalls.filter((call) => call.prompt.startsWith("# Weave claims"));
        assert.lengthOf(retryWeaves, 1);
        assert.include(retryWeaves[0]?.prompt ?? "", "bad-page");
        const retryDetail = yield* wiki.readRun(PROJECT, retryRun);
        assert.equal(retryDetail.run.state, "planned");
        assert.lengthOf(retryDetail.pages, 1);
        assert.equal(retryDetail.pages[0]?.slug, "bad-page");
        yield* wiki.applyRun(PROJECT, retryRun);
        assert.isDefined((yield* pageRows(sql, PROJECT)).find((page) => page.slug === "bad-page"));
      }),
    );
  },
);

it.effect("plans more than 12 project claims for one page in sequential weave calls", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedProject(sql, PROJECT);
      harness.setThread(PROJECT, THREAD, CODEX);
      yield* seedPage(sql, PROJECT, {
        pageId: "page-fold",
        slug: "fold",
        body: "## Notes\n\nOld fold.",
      });
      for (let index = 1; index <= 14; index += 1) {
        yield* seedMemory(
          sql,
          PROJECT,
          `fold-${index}`,
          `Fold project fact number ${index} is durable.`,
        );
      }
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return replyFromUnits(prompt, () => "fold");
        }
        return plansFromPending(prompt);
      };
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.setEnabled(PROJECT, true);
      const runId = yield* wiki.synthesize(PROJECT);
      yield* drain(400);
      const weaves = harness.calls.filter((call) => call.prompt.startsWith("# Weave claims"));
      assert.lengthOf(weaves, 2);
      assert.equal(harness.highWater.weave, 1);
      assert.include(weaves[1]?.prompt ?? "", "Page: [[fold]]");
      assert.include(weaves[1]?.prompt ?? "", "Durable note c12");
      const detail = yield* wiki.readRun(PROJECT, runId);
      assert.lengthOf(detail.pages, 1);
      assert.equal(detail.pages[0]?.outcome, "pending");
      yield* wiki.applyRun(PROJECT, runId);
      const body = (yield* pageRows(sql, PROJECT))[0]?.body ?? "";
      assert.equal(body.split("Durable note").length - 1, 14);
    }),
  );
});
