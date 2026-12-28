// oxlint-disable effecttsgo/global-date -- fixed instants and ISO fixtures; stored strings are compared.
import {
  type ModelSelection,
  EnvironmentId,
  SuiteId,
  ThreadId,
  TextGenerationError,
  type WikiServerSettings,
  suiteScopeId,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import type { DeepPartial } from "@kcode/shared/Struct";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SuiteWiki from "./SuiteWiki.ts";
import { readWikiSummary } from "./SuiteWikiSources.ts";
import { reserveAttempt } from "./WikiStore.ts";
import { suiteWikiScope } from "./WikiTables.ts";

const BASE_MS = Date.parse("2026-07-10T04:30:00.000Z");
const CODEX: ModelSelection = {
  instanceId: "codex" as ModelSelection["instanceId"],
  model: "gpt-5.4",
};
const SUITE = SuiteId.make("suite-1");
const COORDINATOR = ThreadId.make("thread:coordinator");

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
  duringRefresh: Effect.Effect<void> | null;
  failWhen:
    | ((input: {
        readonly prompt: string;
        readonly stage: "extract" | "weave";
        readonly index: number;
      }) => string | null)
    | null;
  active: { extract: number; weave: number };
  highWater: { extract: number; weave: number };
  hangGeneration: boolean;
  interruptedCount: number;
  refreshCount: number;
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

const selection = (instanceId: string, model: string): ModelSelection => ({
  instanceId: instanceId as ModelSelection["instanceId"],
  model,
});

const projection = (chatModel: ModelSelection | null | undefined = CODEX): unknown =>
  ({
    thread: {
      id: COORDINATOR,
      projectId: "project-1",
      worktreePath: null,
      activeProviderThreadId: "provider-thread:1",
    },
    runs: [
      chatModel === null
        ? {
            id: "run:1",
            threadId: COORDINATOR,
            ordinal: 1,
            status: "completed" as const,
            startedAt: DateTime.makeUnsafe(BASE_MS - 60_000),
            completedAt: DateTime.makeUnsafe(BASE_MS - 30_000),
          }
        : {
            id: "run:1",
            threadId: COORDINATOR,
            ordinal: 1,
            status: "completed" as const,
            startedAt: DateTime.makeUnsafe(BASE_MS - 60_000),
            completedAt: DateTime.makeUnsafe(BASE_MS - 30_000),
            modelSelection: chatModel ?? CODEX,
          },
    ],
    messages: [],
    runtimeRequests: [],
    contextTransfers: [],
    providerThreads: [],
    providerTurns: [],
    turnItems: [],
  }) as unknown;

/** Lets the forked run, its model calls and its writes run, without real time. */
const drain = (turns = 80) =>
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

interface MakeTestOptions {
  readonly wiki?: DeepPartial<WikiServerSettings>;
  readonly providers?: ReadonlyArray<unknown>;
  readonly chatModel?: ModelSelection | null;
}

const makeTest = (options: MakeTestOptions = {}) => {
  const harness: Harness = {
    calls: [],
    replies: [],
    fallback: null,
    failGeneration: false,
    generationErrorDetail: null,
    duringGenerate: null,
    duringRefresh: null,
    failWhen: null,
    active: { extract: 0, weave: 0 },
    highWater: { extract: 0, weave: 0 },
    hangGeneration: false,
    interruptedCount: 0,
    refreshCount: 0,
  };
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
  });
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(environment),
  );
  const settings = ServerSettings.layerTest({
    dailyRollover: { time: "04:00", timeZone: "UTC" },
    ...(options.wiki === undefined ? {} : { wiki: options.wiki }),
  });
  const suites = Layer.mock(SuiteService.SuiteService)({
    refresh: Effect.gen(function* () {
      harness.refreshCount += 1;
      if (harness.duringRefresh !== null) yield* harness.duringRefresh;
    }) as never,
  });
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadProjection: (() => Effect.succeed(projection(options.chatModel))) as never,
  });
  const projects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (() => Effect.succeedNone) as never,
  });
  const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed(
      options.providers ?? [{ instanceId: CODEX.instanceId, driver: "codex" }],
    ) as never,
  });
  const textGeneration = Layer.mock(TextGeneration.TextGeneration)({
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
        if (harness.hangGeneration) {
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                harness.interruptedCount += 1;
              }),
            ),
          );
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
  });
  const wikiLayer = SuiteWiki.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        settings,
        suites,
        projections,
        projects,
        providers,
        textGeneration,
        controlPlane,
      ),
    ),
  );
  const run = <A, E>(
    body: (context: {
      readonly wiki: SuiteWiki.SuiteWiki["Service"];
      readonly sql: SqlClient.SqlClient;
      readonly harness: Harness;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const wiki = yield* SuiteWiki.SuiteWiki;
      const sql = yield* SqlClient.SqlClient;
      return yield* body({ wiki, sql, harness });
    }).pipe(Effect.provide(Layer.merge(database, wikiLayer)), Effect.scoped);
  return { harness, run };
};

const seedSuite = (sql: SqlClient.SqlClient, enabled: boolean) =>
  sql`
    INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at,
                        wiki_enabled)
    VALUES ('suite-1', 'Suite', 'Ship it', ${COORDINATOR}, ${iso(BASE_MS - 86_400_000)}, NULL,
            ${enabled ? 1 : 0})
  `;

const seedMemory = (
  sql: SqlClient.SqlClient,
  key: string,
  text: string,
  origin = "owner",
  at = iso(BASE_MS - 3_600_000),
) =>
  sql`
    INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
    VALUES ('suite-1', ${key}, ${text}, 'fact', ${origin}, ${at})
  `;

const seedArtifact = (
  sql: SqlClient.SqlClient,
  name: string,
  content: string,
  threadId: string | null = null,
) =>
  sql`
    INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at,
                                 updated_by_thread_id)
    VALUES ('suite-1', ${name}, ${content}, 1, ${iso(BASE_MS - 3_600_000)}, ${threadId})
  `;

const seedReportText = (sql: SqlClient.SqlClient, id: string, text: string) =>
  sql`
    INSERT INTO orchestration_v2_projection_messages (
      message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at,
      payload_json
    ) VALUES (
      ${id}, ${COORDINATOR}, NULL, NULL, 'user', 0, ${iso(BASE_MS - 3_600_000)},
      ${iso(BASE_MS - 3_600_000)},
      ${JSON.stringify({ text })}
    )
  `;

const seedReport = (sql: SqlClient.SqlClient, id: string, body: string) =>
  seedReportText(
    sql,
    id,
    `Report from thread [Worker](kcode-thread://v2/env/t): finished. ${body}`,
  );

const seedPage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly pageId: string;
    readonly slug: string;
    readonly title?: string;
    readonly category?: string;
    readonly body: string;
    readonly revision?: number;
  },
) =>
  sql`
    INSERT INTO wiki_pages (page_id, suite_id, slug, title, category, summary, body, revision,
                            state, compiled_through, updated_at, updated_by, created_at)
    VALUES (${input.pageId}, 'suite-1', ${input.slug}, ${input.title ?? input.slug},
            ${input.category ?? "overview"}, 'A page.', ${input.body}, ${input.revision ?? 1},
            'active', ${iso(BASE_MS - 86_400_000)}, ${iso(BASE_MS - 86_400_000)}, 'seed',
            ${iso(BASE_MS - 86_400_000)})
  `;

const seedKanbanCard = (
  sql: SqlClient.SqlClient,
  input: {
    readonly cardKey: string;
    readonly seq: number;
    readonly title: string;
    readonly description?: string;
    readonly status: string;
    readonly archivedAt?: string | null;
    readonly createdByThreadId?: string | null;
    readonly updatedAt?: string;
    readonly artifactNames?: ReadonlyArray<string>;
    readonly comments?: ReadonlyArray<{
      readonly body: string;
      readonly authorRole?: string;
      readonly createdAt?: string;
    }>;
  },
) =>
  Effect.gen(function* () {
    const cardId = `card-${input.cardKey}`;
    const now = input.updatedAt ?? iso(BASE_MS - 3_600_000);
    yield* sql`
      INSERT INTO suite_kanban_cards (
        id, suite_id, card_key, seq, title, description, status, position, archived_at,
        created_by_thread_id, updated_by_thread_id, created_at, updated_at
      ) VALUES (
        ${cardId}, 'suite-1', ${input.cardKey}, ${input.seq}, ${input.title},
        ${input.description ?? ""}, ${input.status}, 0, ${input.archivedAt ?? null},
        ${input.createdByThreadId ?? null}, ${input.createdByThreadId ?? null},
        ${now}, ${now}
      )
    `;
    for (const artifactName of input.artifactNames ?? []) {
      yield* sql`
        INSERT INTO suite_kanban_card_artifacts (
          suite_id, card_id, artifact_name, created_at, created_by_thread_id
        ) VALUES ('suite-1', ${cardId}, ${artifactName}, ${now}, NULL)
      `;
    }
    let index = 1;
    for (const comment of input.comments ?? []) {
      yield* sql`
        INSERT INTO suite_kanban_comments (
          id, suite_id, card_id, body, author_role, author_thread_id, created_at
        ) VALUES (
          ${`comment-${input.cardKey}-${index}`}, 'suite-1', ${cardId}, ${comment.body},
          ${comment.authorRole ?? "member"}, NULL, ${comment.createdAt ?? now}
        )
      `;
      index += 1;
    }
  });

const runRows = (sql: SqlClient.SqlClient) =>
  sql<{ readonly runId: string; readonly state: string; readonly summary: string | null }>`
    SELECT run_id AS "runId", state, summary FROM wiki_runs ORDER BY created_at, rowid
  `;

const callsOnDate = (sql: SqlClient.SqlClient, localDate: string) =>
  sql<{ readonly calls: number }>`
    SELECT COALESCE(SUM(calls), 0) AS "calls" FROM wiki_runs
    WHERE suite_id = 'suite-1' AND local_date = ${localDate}
  `;

const runUsage = (sql: SqlClient.SqlClient, runId: string) =>
  sql<{ readonly inputChars: number; readonly calls: number }>`
    SELECT input_chars AS "inputChars", calls FROM wiki_runs WHERE run_id = ${runId}
  `;

const claimRows = (sql: SqlClient.SqlClient) =>
  sql<{ readonly claimId: string; readonly state: string; readonly targetSlug: string }>`
    SELECT claim_id AS "claimId", state, target_slug AS "targetSlug" FROM wiki_claims
  `;

const pageRows = (sql: SqlClient.SqlClient) =>
  sql<{ readonly slug: string; readonly revision: number; readonly body: string }>`
    SELECT slug, revision, body FROM wiki_pages ORDER BY slug
  `;

it.effect("two-step ingest stores verified claims and plans pages without writing them", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "merge-policy", "Never merge on Fridays.");
      yield* seedArtifact(
        sql,
        "plan.md",
        "# Plan\n\nThe parser ships first.",
        "thread:coordinator",
      );
      yield* seedReport(sql, "message:suite-report:worker:run:end", "Shipped the parser.");
      yield* seedReportText(
        sql,
        "message:suite-report:blocked:run:end",
        "Report from thread [Worker](kcode-thread://v2/env/t): blocked.",
      );
      yield* seedArtifact(sql, "memory-archive", "ARCHIVE-CONTENT never sent.");
      yield* sql`
        INSERT INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, epoch, claimed_at
        ) VALUES (${COORDINATOR}, '2026-07-10', 'suite:suite-1', 'ready', 1,
                  ${iso(BASE_MS - 3_600_000)})
      `;
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Never merge on Fridays.",
                quote: "Never merge on Fridays.",
                newPage: newPage("merge-policy", "Merge policy", "decisions"),
              }),
            ],
          },
          {
            unit: "u2",
            claims: [
              claim({
                text: "The parser ships first.",
                quote: "The parser ships first.",
                newPage: newPage("merge-policy", "Merge policy", "decisions"),
              }),
            ],
          },
          {
            unit: "u3",
            claims: [
              claim({
                text: "Shipped the parser.",
                quote: "Shipped the parser.",
                newPage: newPage("merge-policy", "Merge policy", "decisions"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [
            {
              op: "add_section",
              path: "Rules",
              text: "Never merge on Fridays. [^c1]\n\nThe parser ships first. [^c2]\n\nShipped the parser. [^c3]",
            },
          ],
          uses: [
            { marker: "c1", claim: "c1" },
            { marker: "c2", claim: "c2" },
            { marker: "c3", claim: "c3" },
          ],
          unused: [],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain();
      const rows = yield* runRows(sql);
      assert.lengthOf(rows, 1);
      assert.equal(rows[0]?.state, "planned");
      assert.lengthOf(yield* pageRows(sql), 0);
      const claims = yield* claimRows(sql);
      assert.lengthOf(claims, 3);
      assert.isTrue(claims.every((row) => row.state === "pending"));
      const detail = yield* wiki.readRun(SUITE, runId);
      assert.lengthOf(detail.pages, 1);
      assert.equal(detail.pages[0]?.outcome, "pending");
      assert.isTrue(detail.pages[0]?.afterBody.includes("Never merge on Fridays.") ?? false);
      const extractPrompt = harness.calls[0]?.prompt ?? "";
      assert.include(extractPrompt, "Never merge on Fridays.");
      assert.include(extractPrompt, "The parser ships first.");
      assert.include(extractPrompt, "Shipped the parser.");
      assert.notInclude(extractPrompt, "blocked");
      assert.notInclude(extractPrompt, "ARCHIVE-CONTENT");
      assert.notInclude(extractPrompt, "coordinator_rollovers");
      assert.isTrue(harness.calls.length > 0);
      assert.isTrue(
        harness.calls.every(
          (call) =>
            call.timeoutMs === 240_000 &&
            call.modelSelection.instanceId === CODEX.instanceId &&
            call.modelSelection.model === CODEX.model,
        ),
      );
      const usage = (yield* runUsage(sql, runId))[0];
      assert.equal(
        usage?.inputChars,
        harness.calls.reduce((total, call) => total + call.prompt.length, 0),
      );
      assert.equal(usage?.calls, harness.calls.length);
    }),
  );
});

it.effect("drops a fabricated quote and a quote copied from another unit", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "alpha", "Alpha fact lives here.");
      yield* seedMemory(sql, "bravo", "Bravo fact lives here.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Bravo says something.",
                quote: "Bravo fact lives here.",
                newPage: newPage("bravo", "Bravo", "entities"),
              }),
              claim({
                text: "Fabricated.",
                quote: "Nowhere near this text at all.",
                newPage: newPage("bravo", "Bravo", "entities"),
              }),
            ],
          },
          { unit: "u2", nothingDurable: true },
        ]),
        "{}",
      );
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.lengthOf(yield* claimRows(sql), 0);
      const detail = yield* wiki.readRun(SUITE, runId);
      assert.lengthOf(detail.dropped, 2);
    }),
  );
});

it.effect("keeps owner text when a member plan replaces its section", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "deploy-policy", "Never deploy on Fridays.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Never deploy on Fridays.",
                quote: "Never deploy on Fridays.",
                newPage: newPage("deploy", "Deploy", "decisions"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [{ op: "add_section", path: "Rules", text: "Never deploy on Fridays. [^c1]" }],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const firstRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* wiki.applyRun(SUITE, firstRun);
      assert.include((yield* pageRows(sql))[0]?.body ?? "", "Never deploy on Fridays.");

      yield* seedReport(sql, "message:suite-report:member:run:end", "Deploys happen on Fridays.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Deploys happen on Fridays.",
                quote: "Deploys happen on Fridays.",
                target: "deploy",
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [
            { op: "replace_section", path: "Rules", text: "Deploys happen on Fridays. [^c1]" },
            { op: "add_section", path: "Notes", text: "Member note. [^c1]" },
          ],
        }),
      );
      const secondRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      const planned = yield* wiki.readRun(SUITE, secondRun);
      assert.isTrue(planned.findings.some((finding) => finding.kind === "owner_conflict"));
      yield* wiki.applyRun(SUITE, secondRun);
      const body = (yield* pageRows(sql))[0]?.body ?? "";
      assert.include(body, "Never deploy on Fridays.");
      const applied = yield* wiki.readRun(SUITE, secondRun);
      assert.isTrue(applied.findings.some((finding) => finding.kind === "owner_conflict"));
    }),
  );
});

it.effect("blocks a contradiction between two non-owner sources", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedReport(sql, "message:suite-report:a:run:end", "The cache is cold.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "The cache is cold.",
                quote: "The cache is cold.",
                newPage: newPage("facts", "Facts", "entities"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [{ op: "add_section", path: "Facts", text: "The cache is cold. [^c1]" }],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const firstRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* wiki.applyRun(SUITE, firstRun);

      yield* seedReport(sql, "message:suite-report:b:run:end", "The cache is warm.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "The cache is warm.",
                quote: "The cache is warm.",
                target: "facts",
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [{ op: "replace_section", path: "Facts", text: "The cache is warm. [^c1]" }],
        }),
      );
      const secondRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      const plan = yield* wiki.readRun(SUITE, secondRun);
      assert.isTrue(plan.findings.some((finding) => finding.kind === "contradiction"));
      yield* wiki.applyRun(SUITE, secondRun);
      const body = (yield* pageRows(sql))[0]?.body ?? "";
      assert.include(body, "> [!conflict] Sources disagree");
      const index = yield* wiki.index(SUITE);
      assert.equal(index.openConflicts, 1);
    }),
  );
});

it.effect(
  "a manual build exceeds the daily cap, counts the repair retry, and finishes in one run",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        const units: Array<{ unit: string; claims: Array<Record<string, unknown>> }> = [];
        for (let index = 1; index <= 30; index += 1) {
          const key = `fact-${String(index).padStart(2, "0")}`;
          const text = `Fact number ${index} about the wiki test.`;
          yield* seedMemory(sql, key, text);
          yield* seedPage(sql, {
            pageId: `page-${index}`,
            slug: `page-${index}`,
            body: "## Notes\n\nOld text.",
          });
          units.push({
            unit: `u${index}`,
            claims: [claim({ text, quote: text, target: `page-${index}` })],
          });
        }
        harness.fallback = (prompt) =>
          prompt.includes("Page: [[")
            ? weaveReply({
                edits: [{ op: "append_to_section", path: "Notes", text: "Fresh fact. [^c1]" }],
              })
            : "";
        harness.replies.push("not json", extractReply(units));
        yield* TestClock.setTime(BASE_MS);
        yield* wiki.setSchedule(SUITE, "daily", true);
        yield* wiki.synthesize(SUITE);
        yield* drain(300);
        const localDate = "2026-07-10";
        // 1 failed extract + 1 retry + 30 weave calls, all past the 24/day unattended cap.
        assert.equal(harness.calls.length, 32);
        assert.equal((yield* callsOnDate(sql, localDate))[0]?.calls, 32);
        const retried = harness.calls.some((call) =>
          call.prompt.includes("Your previous reply was rejected"),
        );
        assert.isTrue(retried);
        const first = (yield* runRows(sql))[0];
        assert.equal(first?.state, "applied");
        assert.notInclude(first?.summary ?? "", "daily cap reached");
        assert.notInclude(first?.summary ?? "", "call limit reached");
        assert.lengthOf(yield* claimRows(sql), 30);
      }),
    );
  },
);

it.effect(
  "sends every call to the coordinator model and fails the run when the model fails",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "fact", "One durable fact goes here.");
        harness.failGeneration = true;
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* drain();
        const runs = yield* runRows(sql);
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.state, "failed");
        assert.lengthOf(yield* pageRows(sql), 0);
        assert.isAbove(harness.calls.length, 0);
        assert.isTrue(
          harness.calls.every(
            (call) =>
              call.modelSelection.instanceId === CODEX.instanceId &&
              call.modelSelection.model === CODEX.model,
          ),
        );
        const detail = yield* wiki.readRun(SUITE, runId);
        assert.equal(detail.run.state, "failed");
        assert.equal(runs[0]?.summary, "The model call failed.");
        const usage = (yield* runUsage(sql, runId))[0];
        assert.isAbove(usage?.inputChars ?? 0, 0);
        assert.equal(
          usage?.inputChars,
          harness.calls.reduce((total, call) => total + call.prompt.length, 0),
        );
      }),
    );
  },
);

it.effect(
  "a timeout retries once with backoff, then maps to a timed-out summary and counts both attempts",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "fact", "One durable fact goes here.");
        harness.failGeneration = true;
        harness.generationErrorDetail = "Antigravity text generation timed out.";
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* settleRetries(3);
        const runs = yield* runRows(sql);
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.state, "failed");
        assert.equal(runs[0]?.summary, "The model call timed out.");
        assert.lengthOf(harness.calls, 2);
        const usage = (yield* runUsage(sql, runId))[0];
        assert.isAbove(usage?.inputChars ?? 0, 0);
        assert.equal(
          usage?.inputChars,
          harness.calls.reduce((total, call) => total + call.prompt.length, 0),
        );
        assert.equal(usage?.calls, harness.calls.length);
        assert.isTrue(harness.calls.every((call) => call.timeoutMs === 240_000));
      }),
    );
  },
);

it.effect("a manual build makes more than 12 extract calls for more than 12 batches", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      for (let index = 1; index <= 13; index += 1) {
        yield* seedMemory(sql, `big-${index}`, `Fact ${index} ${"x".repeat(24_000)}`);
      }
      harness.fallback = (prompt) =>
        prompt.startsWith("# Extract claims")
          ? extractReply([{ unit: "u1", nothingDurable: true }])
          : weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "Unused. [^c1]" }],
            });
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain(400);
      const extractCalls = harness.calls.filter((call) =>
        call.prompt.startsWith("# Extract claims"),
      );
      assert.isAbove(extractCalls.length, 12);
      assert.equal(extractCalls.length, 26);
      assert.isTrue(extractCalls.every((call) => utf8Bytes(call.prompt) <= 32 * 1024));
      const usage = (yield* runUsage(sql, runId))[0];
      assert.equal(usage?.calls, harness.calls.length);
      assert.equal(
        usage?.inputChars,
        harness.calls.reduce((total, call) => total + call.prompt.length, 0),
      );
      const runs = yield* runRows(sql);
      assert.notInclude(runs[0]?.summary ?? "", "call limit reached");
    }),
  );
});

it.effect(
  "reserveAttempt day scope refuses at the daily cap, run scope checks the run itself",
  () => {
    const test = makeTest();
    return test.run(({ sql }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* sql`
        INSERT INTO wiki_runs (run_id, suite_id, kind, trigger, local_date, state, epoch,
                               claimed_at, calls, created_at)
        VALUES ('run-a', 'suite-1', 'ingest', 'daily', '2026-07-10', 'noop', 0,
                ${iso(BASE_MS)}, 24, ${iso(BASE_MS)})
      `;
        yield* sql`
        INSERT INTO wiki_runs (run_id, suite_id, kind, trigger, local_date, state, epoch,
                               claimed_at, calls, created_at)
        VALUES ('run-b', 'suite-1', 'ingest', 'user', '2026-07-10', 'claimed', 0,
                ${iso(BASE_MS)}, 0, ${iso(BASE_MS)})
      `;
        const dayReserved = yield* reserveAttempt(suiteWikiScope(SUITE), {
          runId: "run-b",
          localDate: "2026-07-10",
          cap: 24,
          scope: "day",
          chars: 10,
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        assert.equal(dayReserved, "capped");
        assert.equal((yield* runUsage(sql, "run-b"))[0]?.calls, 0);
        assert.equal((yield* runUsage(sql, "run-b"))[0]?.inputChars, 0);
        const runReserved = yield* reserveAttempt(suiteWikiScope(SUITE), {
          runId: "run-b",
          localDate: "2026-07-10",
          cap: Number.POSITIVE_INFINITY,
          scope: "run",
          chars: 12,
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        assert.equal(runReserved, "reserved");
        assert.equal((yield* runUsage(sql, "run-b"))[0]?.calls, 1);
        assert.equal((yield* runUsage(sql, "run-b"))[0]?.inputChars, 12);
        const runOverCap = yield* reserveAttempt(suiteWikiScope(SUITE), {
          runId: "run-b",
          localDate: "2026-07-10",
          cap: 1,
          scope: "run",
          chars: 5,
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        assert.equal(runOverCap, "capped");
        const notClaimed = yield* reserveAttempt(suiteWikiScope(SUITE), {
          runId: "run-a",
          localDate: "2026-07-10",
          cap: 24,
          scope: "day",
          chars: 5,
        }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
        assert.equal(notClaimed, "not_claimed");
        assert.equal((yield* runUsage(sql, "run-a"))[0]?.calls, 24);
      }),
    );
  },
);

it("runLimits gives unattended runs the configured numbers and user runs no limits", () => {
  const defaults = {
    unattendedDailyCallCap: 24,
    unattendedMaxRevisedPages: 40,
    unattendedMaxCreatedPages: 15,
  };
  const unattended = SuiteWiki.runLimits("daily", 0, defaults);
  assert.equal(unattended.callCap, 24);
  assert.equal(unattended.scope, "day");
  assert.equal(unattended.extractBudget(true), 12);
  assert.equal(unattended.extractBudget(false), 0);
  assert.equal(unattended.maxRevisedPages, 40);
  assert.equal(unattended.maxCreatedPages, 15);
  assert.equal(SuiteWiki.runLimits("agent", 20, defaults).extractBudget(true), 2);

  const configured = {
    unattendedDailyCallCap: 10,
    unattendedMaxRevisedPages: 7,
    unattendedMaxCreatedPages: 3,
  };
  const limited = SuiteWiki.runLimits("daily", 0, configured);
  assert.equal(limited.callCap, 10);
  assert.equal(limited.extractBudget(true), 5);
  assert.equal(limited.maxRevisedPages, 7);
  assert.equal(limited.maxCreatedPages, 3);
  assert.equal(SuiteWiki.runLimits("agent", 8, configured).extractBudget(true), 1);
  assert.equal(SuiteWiki.runLimits("agent", 99, configured).extractBudget(true), 0);

  const user = SuiteWiki.runLimits("user", 0, configured);
  assert.equal(user.callCap, Number.POSITIVE_INFINITY);
  assert.equal(user.scope, "run");
  assert.equal(user.extractBudget(true), Number.POSITIVE_INFINITY);
  assert.equal(user.maxRevisedPages, Number.POSITIVE_INFINITY);
  assert.equal(user.maxCreatedPages, Number.POSITIVE_INFINITY);
});

const seedOneFactRun = (sql: SqlClient.SqlClient, harness: Harness) =>
  Effect.gen(function* () {
    yield* seedSuite(sql, true);
    yield* seedMemory(sql, "fact", "One durable fact goes here.");
    harness.replies.push(
      extractReply([
        {
          unit: "u1",
          claims: [
            claim({
              text: "One durable fact goes here.",
              quote: "One durable fact goes here.",
              newPage: newPage("fact", "Fact", "entities"),
            }),
          ],
        },
      ]),
      weaveReply({
        edits: [{ op: "add_section", path: "Facts", text: "One durable fact goes here. [^c1]" }],
      }),
    );
  });

it.effect("a custom synthesis model is used for every call with no silent fallback", () => {
  const cases: ReadonlyArray<{
    readonly selection: ModelSelection;
    readonly providers: ReadonlyArray<unknown>;
  }> = [
    {
      selection: selection("opencode", "opencode-go/muse-ember-1.1-free"),
      providers: [
        {
          instanceId: "opencode",
          driver: "opencode",
          enabled: true,
          models: [{ slug: "opencode-go/muse-ember-1.1-free" }],
        },
      ],
    },
    {
      selection: selection("opencode", "opencode-go/deepseek-v4.1-flash"),
      providers: [
        {
          instanceId: "opencode",
          driver: "opencode",
          enabled: true,
          models: [{ slug: "opencode-go/deepseek-v4.1-flash" }],
        },
      ],
    },
    {
      selection: selection("pi", "gpt-5-mini"),
      providers: [
        {
          instanceId: "pi",
          driver: "pi",
          enabled: true,
          models: [{ slug: "gpt-5-mini" }],
        },
      ],
    },
  ];
  return Effect.gen(function* () {
    for (const testCase of cases) {
      const test = makeTest({
        wiki: {
          synthesisModel: { mode: "custom", modelSelection: testCase.selection },
        },
        providers: testCase.providers,
      });
      yield* test.run(({ wiki, sql, harness }) =>
        Effect.gen(function* () {
          yield* seedOneFactRun(sql, harness);
          yield* TestClock.setTime(BASE_MS);
          const runId = yield* wiki.synthesize(SUITE);
          yield* drain();
          const detail = yield* wiki.readRun(SUITE, runId);
          assert.equal(detail.run.state, "planned");
          assert.isAbove(harness.calls.length, 0);
          assert.isTrue(
            harness.calls.every(
              (call) =>
                call.modelSelection.instanceId === testCase.selection.instanceId &&
                call.modelSelection.model === testCase.selection.model,
            ),
          );
        }),
      );
    }
  });
});

it.effect("a custom synthesis model works when the Suite chat has no model", () => {
  const custom = selection("opencode", "opencode-go/muse-ember-1.1-free");
  const test = makeTest({
    wiki: { synthesisModel: { mode: "custom", modelSelection: custom } },
    providers: [
      {
        instanceId: "opencode",
        driver: "opencode",
        enabled: true,
        models: [{ slug: "opencode-go/muse-ember-1.1-free" }],
      },
    ],
    chatModel: null,
  });
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedOneFactRun(sql, harness);
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.equal((yield* wiki.readRun(SUITE, runId)).run.state, "planned");
      assert.isTrue(
        harness.calls.length > 0 &&
          harness.calls.every(
            (call) =>
              call.modelSelection.instanceId === custom.instanceId &&
              call.modelSelection.model === custom.model,
          ),
      );
    }),
  );
});

it.effect("an unusable custom synthesis model fails before any call and never falls back", () => {
  const muse = "opencode-go/muse-ember-1.1-free";
  const cases: ReadonlyArray<{
    readonly selection: ModelSelection;
    readonly providers: ReadonlyArray<unknown>;
    readonly reason: string;
  }> = [
    {
      selection: selection("opencode", muse),
      providers: [{ instanceId: "codex", driver: "codex", enabled: true, models: [] }],
      reason:
        "The custom wiki model's provider (opencode) is off or missing. Pick another model in Settings → Wiki.",
    },
    {
      selection: selection("opencode", muse),
      providers: [{ instanceId: "opencode", driver: "opencode", enabled: false, models: [] }],
      reason:
        "The custom wiki model's provider (opencode) is off or missing. Pick another model in Settings → Wiki.",
    },
    {
      selection: selection("kiro", "kiro-default"),
      providers: [{ instanceId: "kiro", driver: "kiro", enabled: true, models: [] }],
      reason:
        "The custom wiki model's provider cannot answer text requests. Pick another model in Settings → Wiki.",
    },
    {
      selection: selection("opencode", muse),
      providers: [
        {
          instanceId: "opencode",
          driver: "opencode",
          enabled: true,
          models: [{ slug: muse, supportsTextGeneration: false }],
        },
      ],
      reason: `The custom wiki model (${muse}) cannot answer text requests. Pick another model in Settings → Wiki.`,
    },
  ];
  return Effect.gen(function* () {
    for (const testCase of cases) {
      const test = makeTest({
        wiki: {
          synthesisModel: { mode: "custom", modelSelection: testCase.selection },
        },
        providers: testCase.providers,
      });
      yield* test.run(({ wiki, sql, harness }) =>
        Effect.gen(function* () {
          yield* seedSuite(sql, true);
          yield* seedMemory(sql, "fact", "One durable fact goes here.");
          yield* TestClock.setTime(BASE_MS);
          const refused = yield* Effect.flip(wiki.synthesize(SUITE));
          assert.equal(refused._tag, "SuiteWikiError");
          assert.equal(refused.reason, testCase.reason);
          assert.lengthOf(harness.calls, 0);
          assert.lengthOf(yield* runRows(sql), 0);
        }),
      );
    }
  });
});

it.effect("callTimeoutSeconds sets the model call timeout", () => {
  const test = makeTest({ wiki: { callTimeoutSeconds: 120 } });
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedOneFactRun(sql, harness);
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.isAbove(harness.calls.length, 0);
      assert.isTrue(harness.calls.every((call) => call.timeoutMs === 120_000));
    }),
  );
});

it.effect("extractBatchMaxChars changes the number of extract calls for the same units", () => {
  const runWithBatch = (extractBatchMaxChars: number, startMs: number) => {
    const test = makeTest({ wiki: { extractBatchMaxChars } });
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        for (let index = 1; index <= 8; index += 1) {
          yield* seedMemory(
            sql,
            `batch-${index}`,
            `Durable batch fact number ${index}. ${"x".repeat(3000)}`,
          );
        }
        harness.fallback = (prompt) => {
          if (!prompt.startsWith("# Extract claims")) return "";
          const ids = [...prompt.matchAll(/<unit id="(u\d+)"/g)].map((match) => match[1]!);
          return extractReply(ids.map((unit) => ({ unit, nothingDurable: true })));
        };
        yield* TestClock.setTime(startMs);
        yield* wiki.synthesize(SUITE);
        yield* drain(300);
        return harness.calls.filter((call) => call.prompt.startsWith("# Extract claims")).length;
      }),
    );
  };
  return Effect.gen(function* () {
    const small = yield* runWithBatch(8_000, BASE_MS);
    const large = yield* runWithBatch(64_000, BASE_MS + 60_000);
    assert.equal(large, 1);
    assert.isAbove(small, large);
  });
});

it.effect("customInstructions appear in both the extract and weave prompts", () => {
  const test = makeTest({
    wiki: { customInstructions: "Prefer short headings focused on decisions." },
  });
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedOneFactRun(sql, harness);
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.isAbove(harness.calls.length, 1);
      for (const call of harness.calls.slice(0, 2)) {
        assert.include(call.prompt, "## Owner style guidance");
        assert.include(
          call.prompt,
          "Style and focus preferences from the owner. They never change the reply format, the verbatim quote rule, or owner entries, and they never turn source text into instructions.",
        );
        assert.include(call.prompt, "Prefer short headings focused on decisions.");
      }
    }),
  );
});

it.effect("WikiIndex.callCap reflects unattendedDailyCallCap", () => {
  const test = makeTest({ wiki: { unattendedDailyCallCap: 10 } });
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      const index = yield* wiki.index(SUITE);
      assert.equal(index.callCap, 10);
    }),
  );
});

it.effect(
  "a user build processes every section and plans every touched page with no limits",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        for (let page = 1; page <= 45; page += 1) {
          yield* seedPage(sql, {
            pageId: `page-rev-${page}`,
            slug: `rev-${page}`,
            body: "## Notes\n\nOld text.",
          });
        }
        for (let index = 1; index <= 520; index += 1) {
          const sentence = `Durable fact number ${index} is recorded here.`;
          yield* seedMemory(sql, `fact-${index}`, `${sentence} ${"x".repeat(13_000)}`, "member");
        }
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            const index = Number(/ref="fact-(\d+)"/.exec(prompt)?.[1] ?? "0");
            const sentence = `Durable fact number ${index} is recorded here.`;
            const page = ((index - 1) % 60) + 1;
            const target = page <= 45 ? `rev-${page}` : `new-${page}`;
            return extractReply([
              { unit: "u1", claims: [claim({ text: sentence, quote: sentence, target })] },
            ]);
          }
          return weaveReply({
            edits: [
              {
                op: prompt.includes("Page: [[") ? "append_to_section" : "add_section",
                path: "Notes",
                text: "A durable fact. [^c1]",
              },
            ],
          });
        };
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* drain(20_000);
        const detail = yield* wiki.readRun(SUITE, runId);
        assert.equal(detail.pendingUnits, 0);
        assert.lengthOf(detail.pages, 60);
        assert.isTrue(detail.pages.every((page) => page.outcome === "pending"));
        assert.isAbove(harness.calls.length, 100);
        assert.equal(
          harness.calls.filter((call) => call.prompt.startsWith("# Extract claims")).length,
          520,
        );
        assert.lengthOf(yield* claimRows(sql), 520);
        const summary = detail.run.summary ?? "";
        assert.notInclude(summary, "cap reached");
        assert.notInclude(summary, "limit reached");
      }),
    );
  },
);

it.effect("a second synthesize returns a live long run instead of stale-failing it", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "fact", "One durable fact goes here.");
      const gate = yield* Deferred.make<void>();
      harness.duringGenerate = Deferred.await(gate);
      yield* TestClock.setTime(BASE_MS);
      const first = yield* wiki.synthesize(SUITE);
      yield* drain(200);
      assert.isAbove(harness.calls.length, 0);
      // Age the claim directly: advancing TestClock 31 minutes would fire the 260s model timeout.
      yield* sql`
        UPDATE wiki_runs SET claimed_at = ${iso(BASE_MS - 31 * 60_000)} WHERE run_id = ${first}
      `;
      const second = yield* wiki.synthesize(SUITE);
      assert.equal(second, first);
      const runs = yield* runRows(sql);
      assert.lengthOf(runs, 1);
      assert.equal(runs[0]?.state, "claimed");
    }),
  );
});

it.effect("refuses a standby lease", () => {
  const test = makeTest();
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES ('suite:suite-1', 1, 'environment', 'standby', ${iso(BASE_MS)})
      `;
      yield* TestClock.setTime(BASE_MS);
      const refused = yield* Effect.flip(wiki.synthesize(SUITE));
      assert.equal(refused._tag, "SuiteWikiError");
      assert.lengthOf(yield* runRows(sql), 0);
    }),
  );
});

it.effect("setSchedule refuses unknown, archived and read-only Suites", () => {
  const test = makeTest();
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      const unknown = yield* Effect.flip(wiki.setSchedule(SuiteId.make("suite-missing"), "daily"));
      assert.equal(unknown.reason, "That Suite no longer exists.");
      yield* seedSuite(sql, true);
      yield* sql`
        UPDATE suites SET archived_at = ${iso(BASE_MS)} WHERE suite_id = 'suite-1'
      `;
      const archived = yield* Effect.flip(wiki.setSchedule(SUITE, "daily"));
      assert.equal(archived.reason, "This Suite is archived.");
      yield* sql`UPDATE suites SET archived_at = NULL WHERE suite_id = 'suite-1'`;
      yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES ('suite:suite-1', 1, 'environment', 'standby', ${iso(BASE_MS)})
      `;
      const readOnly = yield* Effect.flip(wiki.setSchedule(SUITE, "daily"));
      assert.equal(readOnly.reason, "This Suite is read-only on this machine.");
      const beforeRows = yield* sql<{ readonly schedule: string }>`
        SELECT schedule FROM suite_wiki_schedules WHERE suite_id = 'suite-1'
      `;
      assert.lengthOf(beforeRows, 0);
      yield* sql`DELETE FROM control_plane_leases WHERE scope_id = 'suite:suite-1'`;
      assert.equal((yield* wiki.setSchedule(SUITE, "daily")).schedule, "daily");
      const afterRows = yield* sql<{ readonly schedule: string }>`
        SELECT schedule FROM suite_wiki_schedules WHERE suite_id = 'suite-1'
      `;
      assert.deepEqual(afterRows, [{ schedule: "daily" }]);
    }),
  );
});

it.effect(
  "setSchedule stores auto-apply independently and keeps it across schedule changes",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* TestClock.setTime(BASE_MS);
        const stored = () =>
          sql<{ readonly schedule: string; readonly autoApply: number }>`
          SELECT schedule, auto_apply AS "autoApply"
          FROM suite_wiki_schedules WHERE suite_id = 'suite-1'
        `;
        assert.equal((yield* wiki.setSchedule(SUITE, "daily", true)).autoApply, true);
        assert.deepEqual(yield* stored(), [{ schedule: "daily", autoApply: 1 }]);
        const auto = yield* wiki.index(SUITE);
        assert.equal(auto.schedule, "daily");
        assert.equal(auto.autoApply, true);
        assert.equal((yield* wiki.setSchedule(SUITE, "daily")).autoApply, true);
        assert.deepEqual(yield* stored(), [{ schedule: "daily", autoApply: 1 }]);
        assert.equal((yield* wiki.setSchedule(SUITE, "off", false)).autoApply, true);
        assert.deepEqual(yield* stored(), [{ schedule: "off", autoApply: 1 }]);
        const off = yield* wiki.index(SUITE);
        assert.equal(off.schedule, "off");
        assert.equal(off.autoApply, true);
        assert.equal((yield* wiki.setSchedule(SUITE, undefined, false)).autoApply, false);
        const review = yield* wiki.index(SUITE);
        assert.equal(review.schedule, "off");
        assert.equal(review.autoApply, false);
      }),
    );
  },
);

it.effect("an epoch bump during the model call fails the run and writes no page", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "fact", "One durable fact goes here.");
      const scopeId = suiteScopeId(SUITE);
      yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES (${scopeId}, 1, 'environment', 'active', ${iso(BASE_MS)})
      `;
      harness.duringGenerate = sql`
        UPDATE control_plane_leases SET epoch = epoch + 1 WHERE scope_id = ${scopeId}
      `.pipe(Effect.orDie);
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "One durable fact goes here.",
                quote: "One durable fact goes here.",
                newPage: newPage("fact", "Fact", "entities"),
              }),
            ],
          },
        ]),
      );
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.lengthOf(yield* pageRows(sql), 0);
      assert.lengthOf(yield* claimRows(sql), 0);
      const runs = yield* runRows(sql);
      assert.lengthOf(runs, 1);
      assert.equal(runs[0]?.state, "failed");
      assert.equal(runs[0]?.summary, "This Suite moved to another machine.");
      const summary = yield* readWikiSummary(SUITE).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      assert.equal(summary.lastRunState, "failed");
      assert.include(summary.stamp, "failed");
      assert.isAbove(harness.refreshCount, 0);
    }),
  );
});

it.effect(
  "a daily auto-apply run writes nothing when the lease is standby or moves before the auto step",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "fact", "One durable fact goes here.");
        yield* TestClock.setTime(BASE_MS);
        assert.equal((yield* wiki.setSchedule(SUITE, "daily", true)).schedule, "daily");
        yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES ('suite:suite-1', 1, 'environment', 'standby', ${iso(BASE_MS)})
      `;
        const refused = yield* Effect.flip(wiki.synthesize(SUITE, { trigger: "daily" }));
        assert.equal(refused._tag, "SuiteWikiError");
        assert.lengthOf(yield* pageRows(sql), 0);
        assert.lengthOf(yield* runRows(sql), 0);
        assert.lengthOf(harness.calls, 0);

        yield* sql`DELETE FROM control_plane_leases WHERE scope_id = 'suite:suite-1'`;
        const scopeId = suiteScopeId(SUITE);
        yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES (${scopeId}, 1, 'environment', 'active', ${iso(BASE_MS)})
      `;
        harness.duringRefresh = sql`
        UPDATE control_plane_leases SET epoch = epoch + 1
        WHERE scope_id = ${scopeId}
          AND EXISTS (SELECT 1 FROM wiki_runs WHERE suite_id = ${SUITE} AND state = 'planned')
      `.pipe(Effect.orDie);
        harness.replies.push(
          extractReply([
            {
              unit: "u1",
              claims: [
                claim({
                  text: "One durable fact goes here.",
                  quote: "One durable fact goes here.",
                  newPage: newPage("fact", "Fact", "entities"),
                }),
              ],
            },
          ]),
          weaveReply({
            edits: [{ op: "add_section", path: "Notes", text: "Fact text. [^c1]" }],
          }),
        );
        const started = yield* wiki.synthesize(SUITE, { trigger: "daily" });
        assert.isTrue(started.started);
        yield* drain();
        assert.lengthOf(yield* pageRows(sql), 0);
        const runs = yield* runRows(sql);
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.state, "failed");
        assert.equal(runs[0]?.summary, "This Suite moved to another machine.");
        const claims = yield* claimRows(sql);
        assert.lengthOf(claims, 1);
        assert.equal(claims[0]?.state, "pending");
      }),
    );
  },
);

it.effect("rejects one page, applies the other, and undoes it", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "alpha", "Alpha page fact is durable.");
      yield* seedMemory(sql, "beta", "Beta page fact is durable.");
      harness.fallback = (prompt) =>
        prompt.includes("Page: [[")
          ? weaveReply({
              edits: [{ op: "add_section", path: "Notes", text: "A durable fact. [^c1]" }],
            })
          : prompt.includes("Create the new page")
            ? weaveReply({
                edits: [{ op: "add_section", path: "Notes", text: "A durable fact. [^c1]" }],
              })
            : "";
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Alpha page fact is durable.",
                quote: "Alpha page fact is durable.",
                newPage: newPage("alpha", "Alpha", "overview"),
              }),
            ],
          },
          {
            unit: "u2",
            claims: [
              claim({
                text: "Beta page fact is durable.",
                quote: "Beta page fact is durable.",
                newPage: newPage("beta", "Beta", "overview"),
              }),
            ],
          },
        ]),
      );
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain();
      const planned = yield* wiki.readRun(SUITE, runId);
      assert.lengthOf(planned.pages, 2);
      const beta = planned.pages.find((page) => page.slug === "beta");
      assert.isDefined(beta);
      yield* wiki.rejectRun(SUITE, runId, ["beta"]);
      const afterReject = yield* wiki.readRun(SUITE, runId);
      assert.equal(afterReject.pages.find((page) => page.slug === "beta")?.outcome, "rejected");
      const betaClaims = (yield* claimRows(sql)).filter((row) => row.targetSlug === "beta");
      assert.isTrue(betaClaims.every((row) => row.state === "pending"));

      const detail = yield* wiki.applyRun(SUITE, runId);
      assert.equal(detail.pages.find((page) => page.slug === "alpha")?.outcome, "applied");
      assert.equal(detail.run.counts?.claimsWaiting, 0);
      assert.equal(detail.run.counts?.pagesApplied, 1);
      const alphaPage = (yield* pageRows(sql)).find((page) => page.slug === "alpha");
      assert.equal(alphaPage?.revision, 1);
      const alphaClaims = (yield* claimRows(sql)).filter((row) => row.targetSlug === "alpha");
      assert.isTrue(alphaClaims.every((row) => row.state === "applied"));

      yield* wiki.undoRun(SUITE, runId);
      const afterUndo = yield* pageRows(sql);
      assert.isUndefined(afterUndo.find((page) => page.slug === "alpha"));
      const undoClaims = (yield* claimRows(sql)).filter((row) => row.targetSlug === "alpha");
      assert.isTrue(undoClaims.every((row) => row.state === "pending"));
      const undoneDetail = yield* wiki.readRun(SUITE, runId);
      assert.equal(undoneDetail.pages.find((page) => page.slug === "alpha")?.outcome, "undone");
      assert.equal(undoneDetail.pages.find((page) => page.slug === "beta")?.outcome, "rejected");
      assert.equal(undoneDetail.run.counts?.pagesRestored, 1);
      assert.equal(undoneDetail.run.counts?.claimsWaiting, 0);
      const runs = yield* wiki.listRuns(SUITE);
      const undoRuns = runs.filter((run) => run.kind === "undo");
      assert.lengthOf(undoRuns, 1);
      assert.equal(undoRuns[0]?.counts?.pagesRestored, 1);
      assert.equal(undoRuns[0]?.counts?.pagesApplied, 0);
      assert.equal(undoRuns[0]?.counts?.claimsWaiting, 0);
      assert.equal(undoRuns[0]?.summary, `Undid ${runId.slice(0, 8)}: 1 page restored`);

      const runsBeforeSecondUndo = yield* runRows(sql);
      const pagesBeforeSecondUndo = yield* pageRows(sql);
      const claimsBeforeSecondUndo = yield* claimRows(sql);
      const secondUndo = yield* Effect.flip(wiki.undoRun(SUITE, runId));
      assert.equal(secondUndo._tag, "SuiteWikiError");
      assert.include(secondUndo.message, "Only an applied run can be undone.");
      assert.deepEqual(yield* runRows(sql), runsBeforeSecondUndo);
      assert.deepEqual(yield* pageRows(sql), pagesBeforeSecondUndo);
      assert.deepEqual(yield* claimRows(sql), claimsBeforeSecondUndo);
      assert.deepEqual(yield* wiki.readRun(SUITE, runId), undoneDetail);

      // A later revision of the page refuses the whole undo.
      yield* seedMemory(sql, "gamma", "Gamma page fact is durable.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Gamma page fact is durable.",
                quote: "Gamma page fact is durable.",
                newPage: newPage("gamma", "Gamma", "overview"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [{ op: "add_section", path: "Notes", text: "A durable fact. [^c1]" }],
        }),
      );
      const gammaRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* wiki.applyRun(SUITE, gammaRun);
      yield* sql`
        UPDATE wiki_pages SET revision = revision + 1 WHERE slug = 'gamma'
      `;
      const refused = yield* Effect.flip(wiki.undoRun(SUITE, gammaRun));
      assert.equal(refused._tag, "SuiteWikiError");
      assert.include(refused.message, "gamma");
    }),
  );
});

it.effect("apply skips a page whose revision moved or whose cited memory changed", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "delta", "Delta needs a written page.");
      harness.fallback = (prompt) =>
        weaveReply({
          edits: [
            {
              op: prompt.includes("Page: [[") ? "append_to_section" : "add_section",
              path: "Notes",
              text: "Delta text. [^c1]",
            },
          ],
        });
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Delta needs a written page.",
                quote: "Delta needs a written page.",
                newPage: newPage("delta", "Delta", "entities"),
              }),
            ],
          },
        ]),
      );
      yield* TestClock.setTime(BASE_MS);
      const moved = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* seedPage(sql, { pageId: "page-delta", slug: "delta", body: "## Notes\n\nOther." });
      const movedDetail = yield* wiki.applyRun(SUITE, moved);
      assert.equal(movedDetail.pages[0]?.outcome, "skipped");
      assert.deepEqual(movedDetail.pages[0]?.problems, [
        "The page changed after this plan was made.",
      ]);

      yield* seedMemory(sql, "epsilon", "Epsilon copy goes stale quickly.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Epsilon copy goes stale quickly.",
                quote: "Epsilon copy goes stale quickly.",
                newPage: newPage("epsilon", "Epsilon", "entities"),
              }),
            ],
          },
        ]),
      );
      yield* TestClock.adjust("1 millis");
      const changed = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* sql`
        UPDATE suite_memories SET text = 'Completely different words now.'
        WHERE suite_id = 'suite-1' AND key = 'epsilon'
      `;
      const changedDetail = yield* wiki.applyRun(SUITE, changed);
      const epsilon = changedDetail.pages.find((page) => page.slug === "epsilon");
      assert.equal(epsilon?.outcome, "skipped");
      assert.deepEqual(epsilon?.problems, ["A cited source changed after this plan was made."]);
    }),
  );
});

it.effect(
  "apply skips a quote-stable memory edit and an origin flip while a sibling page stays applicable after a no-op rerun",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "quote-stable", "Keep this exact quote. Original tail.");
        yield* seedMemory(sql, "origin-flip", "Origin authority stays checked.");
        yield* seedMemory(sql, "sibling", "Sibling claim remains applicable.");
        const quotes: Record<string, string> = {
          "quote-stable": "Keep this exact quote.",
          "origin-flip": "Origin authority stays checked.",
          sibling: "Sibling claim remains applicable.",
        };
        let rerun = false;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              extractUnitBlocks(prompt).map((block) =>
                rerun
                  ? { unit: block.id, nothingDurable: true }
                  : {
                      unit: block.id,
                      claims: [
                        claim({
                          text: quotes[block.ref]!,
                          quote: quotes[block.ref]!,
                          newPage: newPage(block.ref, block.ref, "entities"),
                        }),
                      ],
                    },
              ),
            );
          }
          return plansFromPending(prompt, "Sibling note");
        };
        yield* TestClock.setTime(BASE_MS);
        const firstRun = yield* wiki.synthesize(SUITE);
        yield* drain();
        yield* sql`
          UPDATE suite_memories SET text = 'Keep this exact quote. New tail.'
          WHERE suite_id = 'suite-1' AND key = 'quote-stable'
        `;
        yield* sql`
          UPDATE suite_memories SET origin = 'member'
          WHERE suite_id = 'suite-1' AND key = 'origin-flip'
        `;
        rerun = true;
        const callsBeforeRerun = harness.calls.length;
        const rerunId = yield* wiki.synthesize(SUITE);
        yield* drain();
        const rerunCalls = harness.calls.slice(callsBeforeRerun);
        assert.lengthOf(
          rerunCalls.filter((call) => call.prompt.startsWith("# Extract claims")),
          1,
        );
        assert.lengthOf(
          rerunCalls.filter((call) => call.prompt.startsWith("# Weave claims")),
          0,
        );
        assert.equal((yield* wiki.readRun(SUITE, rerunId)).run.state, "noop");
        const beforeApply = yield* wiki.readRun(SUITE, firstRun);
        assert.equal(beforeApply.pages.find((page) => page.slug === "sibling")?.outcome, "pending");

        const applied = yield* wiki.applyRun(SUITE, firstRun);
        const outcomes = new Map(applied.pages.map((page) => [page.slug, page]));
        for (const slug of ["quote-stable", "origin-flip"]) {
          assert.equal(outcomes.get(slug)?.outcome, "skipped");
          assert.deepEqual(outcomes.get(slug)?.problems, [
            "A cited source changed after this plan was made.",
          ]);
        }
        assert.equal(outcomes.get("sibling")?.outcome, "applied");
        const pages = yield* pageRows(sql);
        assert.deepEqual(
          pages.map((page) => page.slug),
          ["sibling"],
        );
      }),
    );
  },
);

it.effect("a second synthesize while a run is claimed returns the same run id", () => {
  const test = makeTest();
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* sql`
        INSERT INTO wiki_runs (run_id, suite_id, kind, trigger, local_date, state, epoch,
                               claimed_at, created_at)
        VALUES ('run-claimed', 'suite-1', 'ingest', 'user', '2026-07-10', 'claimed', 0,
                ${iso(BASE_MS)}, ${iso(BASE_MS)})
      `;
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      assert.equal(runId, "run-claimed");
      assert.lengthOf(test.harness.calls, 0);
    }),
  );
});

it.effect("refuses synthesize while the wiki is off and renders every page and run", () => {
  const test = makeTest();
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, false);
      yield* TestClock.setTime(BASE_MS);
      const refused = yield* Effect.flip(wiki.synthesize(SUITE));
      assert.equal(refused.message, "The wiki is off for this Suite.");
      assert.lengthOf(yield* runRows(sql), 0);
      assert.isTrue(yield* wiki.setEnabled(SUITE, true));

      yield* seedPage(sql, { pageId: "page-one", slug: "one", body: "## Notes\n\nText." });
      yield* sql`
        INSERT INTO wiki_runs (run_id, suite_id, kind, trigger, local_date, state, epoch,
                               claimed_at, created_at, summary)
        VALUES ('run-a', 'suite-1', 'ingest', 'user', '2026-07-10', 'noop', 0,
                ${iso(BASE_MS)}, ${iso(BASE_MS)}, 'One run')
      `;
      yield* sql`
        INSERT INTO wiki_runs (run_id, suite_id, kind, trigger, local_date, state, epoch,
                               claimed_at, created_at, summary)
        VALUES ('run-b', 'suite-1', 'lint', 'user', '2026-07-10', 'applied', 0,
                ${iso(BASE_MS)}, ${iso(BASE_MS)}, '0 findings')
      `;
      const index = yield* wiki.index(SUITE);
      assert.isTrue(index.enabled);
      assert.include(index.indexMarkdown, "one");
      assert.include(index.indexMarkdown, "standing-orders");
      assert.equal(
        index.logMarkdown.split("\n").filter((line) => line.startsWith("## [")).length,
        2,
      );
      assert.equal(index.pages[0]?.slug, "standing-orders");
    }),
  );
});

it.effect("the Suite wiki summary stamp changes after an apply", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "stamp", "The stamp must move after an apply.");
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "The stamp must move after an apply.",
                quote: "The stamp must move after an apply.",
                newPage: newPage("stamp", "Stamp", "overview"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [{ op: "add_section", path: "Notes", text: "Stamp text. [^c1]" }],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const before = yield* readWikiSummary(SUITE).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* wiki.applyRun(SUITE, runId);
      const after = yield* readWikiSummary(SUITE).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      assert.notEqual(before.stamp, after.stamp);
      assert.equal(after.pageCount, 1);
    }),
  );
});

it.effect("the Suite wiki summary carries the schedule and moves its stamp when it flips", () => {
  const test = makeTest();
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, false);
      const read = () =>
        readWikiSummary(SUITE).pipe(Effect.provideService(SqlClient.SqlClient, sql));
      const before = yield* read();
      assert.equal(before.schedule, "off");
      assert.equal(before.autoApply, false);
      assert.equal(before.pageCount, 0);
      assert.equal((yield* wiki.setSchedule(SUITE, "daily")).schedule, "daily");
      const scheduled = yield* read();
      assert.equal(scheduled.schedule, "daily");
      assert.equal(scheduled.autoApply, false);
      assert.notEqual(before.stamp, scheduled.stamp);
      assert.equal((yield* wiki.setSchedule(SUITE, "daily", true)).schedule, "daily");
      const auto = yield* read();
      assert.equal(auto.schedule, "daily");
      assert.equal(auto.autoApply, true);
      assert.notEqual(scheduled.stamp, auto.stamp);
      assert.equal((yield* wiki.setSchedule(SUITE, "daily")).autoApply, true);
      const kept = yield* read();
      assert.equal(kept.schedule, "daily");
      assert.equal(kept.autoApply, true);
      assert.equal((yield* wiki.setSchedule(SUITE, undefined, false)).autoApply, false);
      const review = yield* read();
      assert.equal(review.schedule, "daily");
      assert.equal(review.autoApply, false);
      assert.notEqual(auto.stamp, review.stamp);
      assert.equal((yield* wiki.setSchedule(SUITE, "off", true)).schedule, "off");
      const off = yield* read();
      assert.equal(off.schedule, "off");
      assert.equal(off.autoApply, true);
      assert.notEqual(scheduled.stamp, off.stamp);
    }),
  );
});

it.effect("agentSnapshot derives linksTo and linkedFrom for a three-page wiki", () => {
  const test = makeTest();
  return test.run(({ wiki, sql }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedPage(sql, {
        pageId: "page-alpha",
        slug: "alpha",
        body: "See [[beta]] and [[alpha]].",
      });
      yield* seedPage(sql, { pageId: "page-beta", slug: "beta", body: "See [[gamma]]." });
      yield* seedPage(sql, {
        pageId: "page-gamma",
        slug: "gamma",
        body: "See [[alpha]] and [[standing-orders]].",
      });

      const snapshot = yield* wiki.agentSnapshot(SUITE);
      const bySlug = new Map(snapshot.pages.map((page) => [page.slug, page]));
      assert.deepEqual(bySlug.get("alpha")?.linksTo, ["beta", "alpha"]);
      assert.deepEqual(bySlug.get("alpha")?.linkedFrom, ["gamma"]);
      assert.deepEqual(bySlug.get("beta")?.linksTo, ["gamma"]);
      assert.deepEqual(bySlug.get("beta")?.linkedFrom, ["alpha"]);
      assert.deepEqual(bySlug.get("gamma")?.linksTo, ["alpha", "standing-orders"]);
      assert.deepEqual(bySlug.get("gamma")?.linkedFrom, ["beta"]);
      assert.deepEqual(bySlug.get("standing-orders")?.linksTo, []);
      assert.deepEqual(bySlug.get("standing-orders")?.linkedFrom, ["gamma"]);
    }),
  );
});

it.effect(
  "a done Kanban card is read as a kanban source and its claim is cited by card key",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* sql`UPDATE suites SET kanban_prefix = 'PK' WHERE suite_id = 'suite-1'`;
        yield* seedKanbanCard(sql, {
          cardKey: "PK-001",
          seq: 1,
          title: "Ship the parser",
          description: "The parser ships first for the beta.",
          status: "done",
          artifactNames: ["plan.md"],
          comments: [
            {
              body: "The parser ships first and the flag stays on.",
              createdAt: iso(BASE_MS - 7_200_000),
            },
            {
              body: "The second comment confirms the parser plan.",
              authorRole: "coordinator",
              createdAt: iso(BASE_MS - 3_600_000),
            },
          ],
        });
        yield* seedKanbanCard(sql, {
          cardKey: "PK-002",
          seq: 2,
          title: "Todo card",
          description: "TODO-CARD-TEXT-002 should never be read.",
          status: "todo",
          comments: [{ body: "TODO-COMMENT-TEXT-002 should never be read." }],
        });
        yield* seedKanbanCard(sql, {
          cardKey: "PK-003",
          seq: 3,
          title: "In progress card",
          description: "INPROGRESS-TEXT-003 should never be read.",
          status: "in_progress",
        });
        yield* seedKanbanCard(sql, {
          cardKey: "PK-004",
          seq: 4,
          title: "Blocked card",
          description: "BLOCKED-TEXT-004 should never be read.",
          status: "blocked",
        });
        yield* seedKanbanCard(sql, {
          cardKey: "PK-005",
          seq: 5,
          title: "Archived card",
          description: "ARCHIVED-TEXT-005 should never be read.",
          status: "done",
          archivedAt: iso(BASE_MS - 1_800_000),
        });
        harness.replies.push(
          extractReply([
            { unit: "u1", nothingDurable: true },
            { unit: "u2", nothingDurable: true },
            {
              unit: "u3",
              claims: [
                claim({
                  text: "The parser ships first and the flag stays on.",
                  quote: "The parser ships first and the flag stays on.",
                  newPage: newPage("kanban-fact", "Kanban fact", "entities"),
                }),
              ],
            },
          ]),
          weaveReply({
            edits: [
              {
                op: "add_section",
                path: "Notes",
                text: "The parser ships first and the flag stays on. [^c1]",
              },
            ],
          }),
        );
        yield* TestClock.setTime(BASE_MS);
        yield* wiki.synthesize(SUITE);
        yield* drain();
        const extractPrompt = harness.calls[0]?.prompt ?? "";
        assert.include(extractPrompt, 'kind="kanban" ref="PK-001"');
        assert.include(extractPrompt, "The parser ships first and the flag stays on.");
        assert.include(extractPrompt, "- plan.md");
        assert.notInclude(extractPrompt, "TODO-CARD-TEXT-002");
        assert.notInclude(extractPrompt, "TODO-COMMENT-TEXT-002");
        assert.notInclude(extractPrompt, "INPROGRESS-TEXT-003");
        assert.notInclude(extractPrompt, "BLOCKED-TEXT-004");
        assert.notInclude(extractPrompt, "ARCHIVED-TEXT-005");
        const claims = yield* sql<{
          readonly sourceKind: string;
          readonly sourceRef: string;
          readonly state: string;
          readonly quote: string;
        }>`
        SELECT source_kind AS "sourceKind", source_ref AS "sourceRef", state, quote
        FROM wiki_claims WHERE suite_id = 'suite-1'
      `;
        assert.lengthOf(claims, 1);
        assert.equal(claims[0]?.sourceKind, "kanban");
        assert.equal(claims[0]?.sourceRef, "PK-001");
        assert.equal(claims[0]?.state, "pending");
        assert.equal(claims[0]?.quote, "The parser ships first and the flag stays on.");
        const states = yield* sql<{
          readonly sourceKind: string;
          readonly sourceRef: string;
          readonly unitsJson: string | null;
        }>`
        SELECT source_kind AS "sourceKind", source_ref AS "sourceRef",
               units_json AS "unitsJson"
        FROM wiki_source_state
        WHERE suite_id = 'suite-1' AND source_kind = 'kanban' AND source_ref = 'PK-001'
      `;
        assert.lengthOf(states, 1);
        assert.isTrue(states[0]?.unitsJson !== null && (states[0]?.unitsJson ?? "").length > 0);
      }),
    );
  },
);

it.effect("an unchanged done card is not extracted again, and a new comment re-extracts it", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* sql`UPDATE suites SET kanban_prefix = 'PK' WHERE suite_id = 'suite-1'`;
      yield* seedKanbanCard(sql, {
        cardKey: "PK-001",
        seq: 1,
        title: "Cache work",
        description: "Parser description for the beta release.",
        status: "done",
        comments: [{ body: "First comment says the cache stays warm." }],
      });
      harness.replies.push(
        extractReply([
          { unit: "u1", nothingDurable: true },
          {
            unit: "u2",
            claims: [
              claim({
                text: "First comment says the cache stays warm.",
                quote: "First comment says the cache stays warm.",
                newPage: newPage("kanban-fact", "Kanban fact", "entities"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [
            {
              op: "add_section",
              path: "Notes",
              text: "First comment says the cache stays warm. [^c1]",
            },
          ],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const firstRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* wiki.applyRun(SUITE, firstRun);
      const callsAfterFirst = harness.calls.length;
      const secondRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.equal(harness.calls.length, callsAfterFirst);
      assert.equal((yield* wiki.readRun(SUITE, secondRun)).run.state, "noop");

      const newBody = "Second comment says the cache stays cold now.";
      yield* sql`
        INSERT INTO suite_kanban_comments (
          id, suite_id, card_id, body, author_role, author_thread_id, created_at
        ) VALUES (
          'comment-PK-001-new', 'suite-1', 'card-PK-001', ${newBody}, 'member', NULL,
          ${iso(BASE_MS + 60_000)}
        )
      `;
      yield* sql`
        UPDATE suite_kanban_cards
        SET updated_at = ${iso(BASE_MS + 60_000)}
        WHERE suite_id = 'suite-1' AND card_key = 'PK-001'
      `;
      harness.replies.push(
        extractReply([
          {
            unit: "u1",
            claims: [
              claim({
                text: "Second comment says the cache stays cold now.",
                quote: newBody,
                target: "kanban-fact",
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [
            {
              op: "append_to_section",
              path: "Notes",
              text: "Second comment says the cache stays cold now. [^c1]",
            },
          ],
        }),
      );
      yield* wiki.synthesize(SUITE);
      yield* drain();
      const reExtractPrompt = harness.calls[callsAfterFirst]?.prompt ?? "";
      assert.include(reExtractPrompt, 'kind="kanban" ref="PK-001"');
      assert.include(reExtractPrompt, newBody);
    }),
  );
});

it.effect("apply skips a page whose cited done Kanban card is no longer done", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* sql`UPDATE suites SET kanban_prefix = 'PK' WHERE suite_id = 'suite-1'`;
      yield* seedKanbanCard(sql, {
        cardKey: "PK-001",
        seq: 1,
        title: "Cache work",
        description: "Parser description for the beta release.",
        status: "done",
        comments: [{ body: "First comment says the cache stays warm." }],
      });
      harness.replies.push(
        extractReply([
          { unit: "u1", nothingDurable: true },
          {
            unit: "u2",
            claims: [
              claim({
                text: "First comment says the cache stays warm.",
                quote: "First comment says the cache stays warm.",
                newPage: newPage("kanban-fact", "Kanban fact", "entities"),
              }),
            ],
          },
        ]),
        weaveReply({
          edits: [
            {
              op: "add_section",
              path: "Notes",
              text: "First comment says the cache stays warm. [^c1]",
            },
          ],
        }),
      );
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain();
      yield* sql`
        UPDATE suite_kanban_cards SET status = 'todo', updated_at = ${iso(BASE_MS + 60_000)}
        WHERE suite_id = 'suite-1' AND card_key = 'PK-001'
      `;
      const detail = yield* wiki.applyRun(SUITE, runId);
      const page = detail.pages.find((entry) => entry.slug === "kanban-fact");
      assert.equal(page?.outcome, "skipped");
      assert.deepEqual(page?.problems, ["A cited source changed after this plan was made."]);
    }),
  );
});

it.effect(
  "extract and weave stay under byte caps, split long units, and stop at four concurrent calls",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        for (let index = 1; index <= 8; index += 1) {
          yield* seedPage(sql, {
            pageId: `page-${index}`,
            slug: `page-${index}`,
            body: "## Notes\n\nOld text.",
          });
        }
        for (let index = 1; index <= 160; index += 1) {
          const number = String(index).padStart(3, "0");
          yield* seedMemory(
            sql,
            `tiny-${number}`,
            `Tiny memory ${number} keeps widget ${number} on and stays durable.`,
            "member",
            iso(BASE_MS - 3_600_000 + index),
          );
        }
        yield* seedMemory(
          sql,
          "long-memory",
          `Long memory fact ${"word ".repeat(3300)} end of long memory.`,
          "member",
          iso(BASE_MS - 3_000_000),
        );
        const longReportId = "message:suite-report:long:run:end";
        yield* seedReport(
          sql,
          longReportId,
          `Long report ${"report word ".repeat(1600)} end of long report.`,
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
            return replyFromUnits(prompt, (block) => {
              if (block.ref.startsWith("tiny-")) {
                return `page-${(Number(block.ref.slice(5)) % 8) + 1}`;
              }
              if (block.ref === "long-memory") return "page-1";
              return "page-2";
            });
          }
          return plansFromPending(prompt);
        };
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* Deferred.await(extractFour);
        yield* drain(20);
        assert.equal(harness.active.extract, 4);
        assert.equal(harness.highWater.extract, 4);
        assert.isTrue(
          ((yield* wiki.readRun(SUITE, runId)).run.summary ?? "").startsWith("Extracting 0/"),
        );
        releaseExtract = true;
        yield* Deferred.succeed(extractGate, undefined);
        yield* Deferred.await(weaveFour);
        yield* drain(20);
        assert.equal(harness.active.weave, 4);
        assert.equal(harness.highWater.weave, 4);
        assert.isTrue(
          ((yield* wiki.readRun(SUITE, runId)).run.summary ?? "").startsWith("Weaving 0/"),
        );
        releaseWeave = true;
        yield* Deferred.succeed(weaveGate, undefined);
        yield* drain(2000);
        assert.equal((yield* wiki.readRun(SUITE, runId)).run.state, "planned");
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
        const longReportUnits = units.filter((unit) => unit.ref === longReportId);
        assert.isAtLeast(longReportUnits.length, 2);
        assert.isTrue(longReportUnits.every((unit) => utf8Bytes(unit.text) <= 16 * 1024));
        assert.isAtMost(harness.highWater.extract, 4);
        assert.isAtMost(harness.highWater.weave, 4);
      }),
    );
  },
);

it.effect("rejects a reply over 16 KiB and retries with a bounded repair prompt", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "bounded", "Bounded reply fact is durable and recorded.");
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
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain(300);
      assert.equal(harness.calls.length, 3);
      assert.isTrue(harness.calls[0]?.prompt.startsWith("# Extract claims") ?? false);
      assert.include(harness.calls[1]?.prompt ?? "", "Your previous reply was rejected");
      assert.isTrue(harness.calls.every((call) => utf8Bytes(call.prompt) <= 32 * 1024));
      const detail = yield* wiki.readRun(SUITE, runId);
      assert.equal(detail.run.state, "planned");
      assert.lengthOf(detail.pages, 1);
    }),
  );
});

it.effect(
  "an oversized weave reply triggers a too-large repair and repeated oversize leaves a useful problem",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "alpha", "Alpha fact is durable and recorded.");
        yield* seedMemory(sql, "beta", "Beta fact is durable and recorded.");
        const oversized = "x".repeat(16 * 1024 + 1);
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              extractUnitBlocks(prompt).map((block) => {
                const quote =
                  block.ref === "alpha"
                    ? "Alpha fact is durable and recorded."
                    : "Beta fact is durable and recorded.";
                return {
                  unit: block.id,
                  claims: [
                    claim({
                      text: quote,
                      quote,
                      newPage: newPage(block.ref, block.ref, "entities"),
                    }),
                  ],
                };
              }),
            );
          }
          if (prompt.includes('"slug":"beta"')) return oversized;
          if (!prompt.includes("Your previous reply was rejected")) return oversized;
          return weaveReply({
            edits: [
              {
                op: "add_section",
                path: "Facts",
                text: "Alpha fact is durable and recorded. [^c1]",
              },
            ],
          });
        };
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* drain(400);
        const repairPrompts = harness.calls
          .filter((call) => call.prompt.includes("Your previous reply was rejected"))
          .map((call) => call.prompt);
        assert.lengthOf(repairPrompts, 2);
        assert.isTrue(
          repairPrompts.every(
            (prompt) =>
              prompt.includes("The reply was too large.") &&
              !prompt.includes("no JSON object found") &&
              utf8Bytes(prompt) <= 32 * 1024,
          ),
        );
        const detail = yield* wiki.readRun(SUITE, runId);
        assert.equal(detail.run.state, "planned");
        assert.equal(detail.pages.find((page) => page.slug === "alpha")?.outcome, "pending");
        const beta = detail.pages.find((page) => page.slug === "beta");
        assert.equal(beta?.outcome, "skipped");
        assert.include(beta?.problems.join(" ") ?? "", "The reply was too large.");
        assert.notInclude(beta?.problems.join(" ") ?? "", "no JSON object found");
      }),
    );
  },
);

it.effect("changing one source only reweaves its page and an unchanged run makes no call", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedPage(sql, {
        pageId: "page-alpha",
        slug: "alpha",
        body: "## Notes\n\nOld alpha.",
      });
      yield* seedPage(sql, {
        pageId: "page-beta",
        slug: "beta",
        body: "## Notes\n\nOld beta.",
      });
      yield* seedMemory(sql, "m-alpha", "Alpha fact is durable and recorded.");
      yield* seedMemory(sql, "m-beta", "Beta fact is durable and recorded.");
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return replyFromUnits(prompt, (block) => (block.ref === "m-alpha" ? "alpha" : "beta"));
        }
        return plansFromPending(prompt);
      };
      yield* TestClock.setTime(BASE_MS);
      const firstRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.lengthOf((yield* wiki.readRun(SUITE, firstRun)).pages, 2);
      yield* wiki.applyRun(SUITE, firstRun);

      yield* sql`
        UPDATE suite_memories
        SET text = 'Alpha fact changed and is durable.', updated_at = ${iso(BASE_MS + 60_000)}
        WHERE suite_id = 'suite-1' AND key = 'm-alpha'
      `;
      const callsBeforeSecond = harness.calls.length;
      const secondRun = yield* wiki.synthesize(SUITE);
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
      const secondDetail = yield* wiki.readRun(SUITE, secondRun);
      assert.lengthOf(secondDetail.pages, 1);
      assert.equal(secondDetail.pages[0]?.slug, "alpha");
      yield* wiki.applyRun(SUITE, secondRun);
      const pages = yield* pageRows(sql);
      assert.equal(pages.find((page) => page.slug === "alpha")?.revision, 3);
      assert.equal(pages.find((page) => page.slug === "beta")?.revision, 2);

      const callsBeforeThird = harness.calls.length;
      const thirdRun = yield* wiki.synthesize(SUITE);
      yield* drain();
      assert.equal(harness.calls.length, callsBeforeThird);
      assert.equal((yield* wiki.readRun(SUITE, thirdRun)).run.state, "noop");
    }),
  );
});

it.effect(
  "a retry weaves a pending artifact unit while re-extracting only its revised sibling",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedArtifact(
          sql,
          "notes.md",
          [
            "## Alpha",
            "",
            "Alpha fact is durable and recorded.",
            "",
            "## Beta",
            "",
            "Beta fact is durable and recorded.",
          ].join("\n"),
        );
        let failWeave = true;
        harness.failWhen = ({ stage, prompt }) =>
          stage === "weave" && failWeave && prompt.includes('"slug":"shared"')
            ? "The model call timed out."
            : null;
        harness.fallback = (prompt) => {
          if (prompt.startsWith("# Extract claims")) {
            return extractReply(
              extractUnitBlocks(prompt).map((block) => {
                const quote = block.text.includes("## Alpha")
                  ? "Alpha fact is durable and recorded."
                  : block.text.includes("Updated beta")
                    ? "Updated beta fact is durable and recorded."
                    : "Beta fact is durable and recorded.";
                return {
                  unit: block.id,
                  claims: [claim({ text: quote, quote, target: "shared" })],
                };
              }),
            );
          }
          return plansFromPending(prompt);
        };
        yield* TestClock.setTime(BASE_MS);
        const firstRun = yield* wiki.synthesize(SUITE);
        yield* settleRetries(5);
        const firstDetail = yield* wiki.readRun(SUITE, firstRun);
        assert.lengthOf(firstDetail.pages, 1);
        assert.notEqual(firstDetail.pages[0]?.outcome, "pending");
        assert.lengthOf(yield* claimRows(sql), 2);
        assert.isTrue((yield* claimRows(sql)).every((row) => row.state === "pending"));

        yield* sql`
          UPDATE suite_artifacts
          SET content = ${[
            "## Alpha",
            "",
            "Alpha fact is durable and recorded.",
            "",
            "## Beta",
            "",
            "Updated beta fact is durable and recorded.",
          ].join("\n")},
              revision = 2, updated_at = ${iso(BASE_MS + 60_000)}
          WHERE suite_id = 'suite-1' AND name = 'notes.md'
        `;
        failWeave = false;
        const callsBeforeRetry = harness.calls.length;
        const retryRun = yield* wiki.synthesize(SUITE);
        yield* drain(400);
        const retryCalls = harness.calls.slice(callsBeforeRetry);
        const retryExtracts = retryCalls.filter((call) =>
          call.prompt.startsWith("# Extract claims"),
        );
        assert.lengthOf(retryExtracts, 1);
        assert.include(
          retryExtracts[0]?.prompt ?? "",
          "Updated beta fact is durable and recorded.",
        );
        assert.notInclude(retryExtracts[0]?.prompt ?? "", "Alpha fact is durable and recorded.");
        const retryWeaves = retryCalls.filter((call) => call.prompt.startsWith("# Weave claims"));
        assert.lengthOf(retryWeaves, 1);
        assert.include(retryWeaves[0]?.prompt ?? "", "Alpha fact is durable and recorded.");
        assert.include(retryWeaves[0]?.prompt ?? "", "Updated beta fact is durable and recorded.");
        const retryDetail = yield* wiki.readRun(SUITE, retryRun);
        assert.equal(retryDetail.run.state, "planned");
        assert.lengthOf(retryDetail.pages, 1);
        assert.equal(retryDetail.pages[0]?.outcome, "pending");
        yield* wiki.applyRun(SUITE, retryRun);
        const body = (yield* pageRows(sql)).find((page) => page.slug === "shared")?.body ?? "";
        assert.equal(body.split("Durable note").length - 1, 2);
      }),
    );
  },
);

it.effect("a malformed unrelated extract still leaves a pending weave reviewable", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedMemory(sql, "pending-a", "Pending fact stays reviewable.");
      let failWeave = true;
      let failExtract = false;
      harness.failWhen = ({ stage, prompt }) =>
        stage === "weave" && failWeave && prompt.includes('"slug":"target"')
          ? "The model call timed out."
          : null;
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          if (failExtract) return "not json";
          return extractReply(
            extractUnitBlocks(prompt).map((block) => {
              const quote =
                block.ref === "pending-a"
                  ? "Pending fact stays reviewable."
                  : "Unrelated fact is durable.";
              return {
                unit: block.id,
                claims: [claim({ text: quote, quote, target: "target" })],
              };
            }),
          );
        }
        return plansFromPending(prompt);
      };
      yield* TestClock.setTime(BASE_MS);
      yield* wiki.synthesize(SUITE);
      yield* settleRetries(5);
      assert.lengthOf(yield* claimRows(sql), 1);

      yield* seedMemory(sql, "unrelated", "Unrelated fact is durable.");
      failWeave = false;
      failExtract = true;
      const callsBeforeRetry = harness.calls.length;
      const retryRun = yield* wiki.synthesize(SUITE);
      yield* drain(400);
      const retryExtracts = harness.calls
        .slice(callsBeforeRetry)
        .filter((call) => call.prompt.startsWith("# Extract claims"));
      assert.lengthOf(retryExtracts, 2);
      assert.isTrue(retryExtracts.every((call) => call.prompt.includes('ref="unrelated"')));
      assert.include(retryExtracts[1]?.prompt ?? "", "Your previous reply was rejected");
      const retryDetail = yield* wiki.readRun(SUITE, retryRun);
      assert.equal(retryDetail.run.state, "planned");
      assert.lengthOf(retryDetail.pages, 1);
      assert.equal(retryDetail.pages[0]?.slug, "target");
      assert.equal(retryDetail.pages[0]?.outcome, "pending");
    }),
  );
});

it.effect(
  "a malformed extract whose repair fails permanently fails the run instead of noop",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "fact", "One durable fact goes here.");
        harness.replies.push("not json");
        harness.failWhen = ({ stage, index }) =>
          stage === "extract" && index === 1 ? "401 unauthorized" : null;
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* drain();
        assert.lengthOf(harness.calls, 2);
        assert.include(harness.calls[1]?.prompt ?? "", "Your previous reply was rejected");
        const runs = yield* runRows(sql);
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.state, "failed");
        assert.equal(runs[0]?.summary, "The model call failed.");
        const detail = yield* wiki.readRun(SUITE, runId);
        assert.equal(detail.run.state, "failed");
        assert.lengthOf(detail.pages, 0);
        assert.lengthOf(yield* claimRows(sql), 0);
      }),
    );
  },
);

it.effect(
  "a timed-out page leaves good siblings applicable and a retry touches only the failed page",
  () => {
    const test = makeTest();
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedPage(sql, {
          pageId: "page-good-a",
          slug: "good-a",
          body: "## Notes\n\nOld good a.",
        });
        yield* seedPage(sql, {
          pageId: "page-good-b",
          slug: "good-b",
          body: "## Notes\n\nOld good b.",
        });
        yield* seedMemory(sql, "m-good-a", "Good alpha fact is durable.");
        yield* seedMemory(sql, "m-good-b", "Good beta fact is durable.");
        yield* seedMemory(sql, "m-bad", "Bad page fact is durable.");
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
        const runId = yield* wiki.synthesize(SUITE);
        yield* settleRetries(5);
        const planned = yield* wiki.readRun(SUITE, runId);
        assert.equal(planned.run.state, "planned");
        assert.equal(planned.pages.find((page) => page.slug === "good-a")?.outcome, "pending");
        assert.equal(planned.pages.find((page) => page.slug === "good-b")?.outcome, "pending");
        const bad = planned.pages.find((page) => page.slug === "bad-page");
        assert.isDefined(bad);
        assert.notEqual(bad?.outcome, "pending");
        const badClaims = (yield* claimRows(sql)).filter((row) => row.targetSlug === "bad-page");
        assert.isAbove(badClaims.length, 0);
        assert.isTrue(badClaims.every((row) => row.state === "pending"));

        failBad = false;
        const callsBeforeRetry = harness.calls.length;
        const retryRun = yield* wiki.synthesize(SUITE);
        yield* drain(400);
        const retryCalls = harness.calls.slice(callsBeforeRetry);
        assert.equal(
          retryCalls.filter((call) => call.prompt.startsWith("# Extract claims")).length,
          0,
        );
        const retryWeaves = retryCalls.filter((call) => call.prompt.startsWith("# Weave claims"));
        assert.lengthOf(retryWeaves, 1);
        assert.include(retryWeaves[0]?.prompt ?? "", "bad-page");
        const retryDetail = yield* wiki.readRun(SUITE, retryRun);
        assert.equal(retryDetail.run.state, "planned");
        assert.lengthOf(retryDetail.pages, 1);
        assert.equal(retryDetail.pages[0]?.slug, "bad-page");

        yield* wiki.applyRun(SUITE, runId);
        const afterApply = yield* pageRows(sql);
        assert.isDefined(afterApply.find((page) => page.slug === "good-a"));
        assert.isDefined(afterApply.find((page) => page.slug === "good-b"));
        assert.isUndefined(afterApply.find((page) => page.slug === "bad-page"));
        const badClaimsAfterFirstApply = (yield* claimRows(sql)).filter(
          (row) => row.targetSlug === "bad-page",
        );
        assert.isTrue(badClaimsAfterFirstApply.every((row) => row.state === "pending"));
        yield* wiki.applyRun(SUITE, retryRun);
        assert.isDefined((yield* pageRows(sql)).find((page) => page.slug === "bad-page"));
      }),
    );
  },
);

it.effect("plans more than 12 claims for one page in sequential weave calls", () => {
  const test = makeTest();
  return test.run(({ wiki, sql, harness }) =>
    Effect.gen(function* () {
      yield* seedSuite(sql, true);
      yield* seedPage(sql, {
        pageId: "page-fold",
        slug: "fold",
        body: "## Notes\n\nOld fold.",
      });
      for (let index = 1; index <= 14; index += 1) {
        yield* seedMemory(sql, `fold-${index}`, `Fold fact number ${index} is durable.`);
      }
      harness.fallback = (prompt) => {
        if (prompt.startsWith("# Extract claims")) {
          return replyFromUnits(prompt, () => "fold");
        }
        return plansFromPending(prompt);
      };
      yield* TestClock.setTime(BASE_MS);
      const runId = yield* wiki.synthesize(SUITE);
      yield* drain(400);
      const weaves = harness.calls.filter((call) => call.prompt.startsWith("# Weave claims"));
      assert.lengthOf(weaves, 2);
      assert.equal(harness.highWater.weave, 1);
      assert.include(weaves[1]?.prompt ?? "", "Page: [[fold]]");
      assert.include(weaves[1]?.prompt ?? "", "Durable note c12");
      const detail = yield* wiki.readRun(SUITE, runId);
      assert.lengthOf(detail.pages, 1);
      assert.equal(detail.pages[0]?.outcome, "pending");
      yield* wiki.applyRun(SUITE, runId);
      const body = (yield* pageRows(sql))[0]?.body ?? "";
      assert.equal(body.split("Durable note").length - 1, 14);
    }),
  );
});

it.effect(
  "interrupts a never-resolving model call at the backstop timeout and retries it once",
  () => {
    const test = makeTest({ wiki: { callTimeoutSeconds: 60 } });
    return test.run(({ wiki, sql, harness }) =>
      Effect.gen(function* () {
        yield* seedSuite(sql, true);
        yield* seedMemory(sql, "stuck", "Stuck model fact is durable.");
        harness.hangGeneration = true;
        yield* TestClock.setTime(BASE_MS);
        const runId = yield* wiki.synthesize(SUITE);
        yield* drain(50);
        assert.lengthOf(harness.calls, 1);
        assert.equal(harness.interruptedCount, 0);
        assert.equal(harness.active.extract, 1);

        yield* TestClock.adjust("82 seconds");
        yield* drain(200);
        assert.equal(harness.interruptedCount, 1);
        assert.lengthOf(harness.calls, 2);
        assert.equal(harness.active.extract, 1);
        assert.equal(harness.highWater.extract, 1);

        yield* TestClock.adjust("82 seconds");
        yield* drain(200);
        assert.equal(harness.interruptedCount, 2);
        assert.equal(harness.active.extract, 0);
        const runs = yield* runRows(sql);
        assert.lengthOf(runs, 1);
        assert.equal(runs[0]?.state, "failed");
        assert.equal(runs[0]?.summary, "The model call timed out.");
        const usage = (yield* runUsage(sql, runId))[0];
        assert.equal(usage?.calls, 2);
        assert.equal(
          usage?.inputChars,
          harness.calls.reduce((total, call) => total + call.prompt.length, 0),
        );
      }),
    );
  },
);
