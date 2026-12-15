// oxlint-disable effecttsgo/global-date -- fixed test instants and ISO fixtures; the assertions compare stored strings, not elapsed time.
import {
  type DailyRolloverServerSettings,
  EnvironmentId,
  type ModelSelection,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2Run,
  type Suite,
  SuiteId,
  ThreadId,
  suiteScopeId,
  TextGenerationError,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as TestClock from "effect/testing/TestClock";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import { MemoryConsolidation } from "../consolidation/MemoryConsolidation.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import type { ContinuityCheckpoint } from "./checkpoint.ts";
import * as DailyRollover from "./DailyRollover.ts";
import * as RolloverStore from "./RolloverStore.ts";

const BASE_MS = Date.parse("2026-07-10T04:30:00.000Z");
const environmentId = EnvironmentId.make("environment");
const SUITE_THREAD = ThreadId.make("thread:coordinator");
const PROVIDER_THREAD = "provider-thread:1";
const CODEX: ModelSelection = {
  instanceId: "codex" as ModelSelection["instanceId"],
  model: "gpt-5.4",
};

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

const iso = (ms: number): string => new Date(ms).toISOString();

type RolloverProjection = Parameters<typeof DailyRollover.rolloverGuard>[0]["records"];

interface Harness {
  readonly suites: Suite[];
  readonly projections: Map<string, RolloverProjection>;
  readonly calls: string[];
  readonly consolidationCalls: string[];
  reply: unknown;
  failGeneration: boolean;
  onGenerate?: () => void;
}

interface RolloverRowView {
  readonly localDate: string;
  readonly state: string;
  readonly reason: string | null;
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
  readonly checkpointJson: string | null;
  readonly modelJson: string | null;
  readonly coveredFromOrdinal: number | null;
  readonly coveredToOrdinal: number | null;
  readonly readyAt: string | null;
}

const checkpoint = (localDate: string, overrides: Partial<ContinuityCheckpoint> = {}) =>
  ({
    version: 1,
    localDate,
    previousLocalDate: null,
    coveredRuns: { from: null, to: 0 },
    direction: "Earlier work",
    momentum: "It moved",
    dayOutcomes: [],
    nextActions: [],
    ledger: [],
    userMessages: [],
    dropped: { source: 0, quote: 0, health: 0 },
    ...overrides,
  }) as ContinuityCheckpoint;

const ledgerItem = {
  id: "L2026-07-09-1",
  kind: "open_question" as const,
  quote: "Which database?",
  gloss: "Pick one",
  source: { messageId: "message:old", role: "user" as const, at: iso(BASE_MS - 86_400_000) },
  firstSeen: "2026-07-09",
  status: "open" as const,
};

const suiteOf = (id: string, threadId: ThreadId): Suite =>
  ({
    id: SuiteId.make(id),
    title: id,
    goal: "Ship it",
    instructions: "",
    color: "blue",
    icon: null,
    coordinatorThreadId: threadId,
    createdAt: iso(BASE_MS - 30 * 86_400_000),
    archivedAt: null,
    members: [],
    artifacts: [],
    memoryCount: 0,
    commitments: [],
    autonomy: { enabled: true, paused: false, dailyLimit: 8, quietHours: null },
    authority: "conservative",
    attention: { notifyApprovals: true, notifyFailures: true },
    activity: [],
    needsYou: [],
  }) as unknown as Suite;

const userMessage = (input: {
  readonly id: string;
  readonly runId: string;
  readonly atMs: number;
  readonly text?: string;
  readonly senderThreadId?: ThreadId;
}): OrchestrationV2ConversationMessage =>
  ({
    id: input.id,
    threadId: SUITE_THREAD,
    runId: input.runId,
    nodeId: null,
    role: "user",
    text: input.text ?? "Ship the thing",
    attachments: [],
    streaming: false,
    createdBy: "user",
    creationSource: "user",
    createdAt: DateTime.makeUnsafe(input.atMs),
    updatedAt: DateTime.makeUnsafe(input.atMs),
    ...(input.senderThreadId === undefined ? {} : { senderThreadId: input.senderThreadId }),
  }) as unknown as OrchestrationV2ConversationMessage;

const assistantMessage = (input: {
  readonly id: string;
  readonly runId: string;
  readonly atMs: number;
  readonly text?: string;
}): OrchestrationV2ConversationMessage =>
  ({
    id: input.id,
    threadId: SUITE_THREAD,
    runId: input.runId,
    nodeId: null,
    role: "assistant",
    text: input.text ?? "Done",
    attachments: [],
    streaming: false,
    createdBy: "agent",
    creationSource: "provider",
    createdAt: DateTime.makeUnsafe(input.atMs),
    updatedAt: DateTime.makeUnsafe(input.atMs),
  }) as unknown as OrchestrationV2ConversationMessage;

const runOf = (input: {
  readonly ordinal: number;
  readonly messageId: string;
  readonly startedAtMs: number;
  readonly completedAtMs: number | null;
  readonly status?: OrchestrationV2Run["status"];
}): OrchestrationV2Run =>
  ({
    id: `run:${input.ordinal}`,
    threadId: SUITE_THREAD,
    ordinal: input.ordinal,
    providerInstanceId: CODEX.instanceId,
    modelSelection: CODEX,
    providerThreadId: PROVIDER_THREAD,
    userMessageId: input.messageId,
    rootNodeId: null,
    activeAttemptId: null,
    status: input.status ?? "completed",
    requestedAt: DateTime.makeUnsafe(input.startedAtMs),
    startedAt: DateTime.makeUnsafe(input.startedAtMs),
    completedAt: input.completedAtMs === null ? null : DateTime.makeUnsafe(input.completedAtMs),
    checkpointId: null,
    contextHandoffId: null,
  }) as unknown as OrchestrationV2Run;

const projectionOf = (input: {
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly messages: ReadonlyArray<OrchestrationV2ConversationMessage>;
  readonly thinkingTokens?: number;
  readonly threadId?: ThreadId;
}): RolloverProjection =>
  ({
    thread: {
      id: input.threadId ?? SUITE_THREAD,
      projectId: "suites",
      title: "Coordinator",
      providerInstanceId: CODEX.instanceId,
      modelSelection: CODEX,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: PROVIDER_THREAD,
      lineage: { relationshipToParent: "root" },
      forkedFrom: null,
      createdAt: DateTime.makeUnsafe(BASE_MS - 30 * 86_400_000),
      updatedAt: DateTime.makeUnsafe(BASE_MS),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      deletedAt: null,
    },
    runs: input.runs,
    messages: input.messages,
    runtimeRequests: [],
    contextTransfers: [],
    providerThreads: [
      {
        id: PROVIDER_THREAD,
        driver: "codex",
        providerInstanceId: CODEX.instanceId,
      },
    ],
    providerTurns: [
      {
        id: "provider-turn:1",
        providerThreadId: PROVIDER_THREAD,
        status: "completed",
        ordinal: 1,
        tokenUsage: {
          usedTokens: input.thinkingTokens ?? 50_000,
          updatedAt: iso(BASE_MS),
        },
      },
    ],
    turnItems: [],
  }) as unknown as RolloverProjection;

const dayWithOneRun = (input?: { readonly completedAtMs?: number; readonly threadId?: ThreadId }) =>
  projectionOf({
    ...(input?.threadId === undefined ? {} : { threadId: input.threadId }),
    runs: [
      runOf({
        ordinal: 1,
        messageId: "message:1",
        startedAtMs: (input?.completedAtMs ?? BASE_MS - 60 * 60_000) - 60 * 60_000,
        completedAtMs: input?.completedAtMs ?? BASE_MS - 60 * 60_000,
      }),
    ],
    messages: [
      userMessage({
        id: "message:1",
        runId: "run:1",
        atMs: (input?.completedAtMs ?? BASE_MS - 60 * 60_000) - 60 * 60_000,
      }),
      assistantMessage({
        id: "message:1:assistant",
        runId: "run:1",
        atMs: input?.completedAtMs ?? BASE_MS - 60 * 60_000,
      }),
    ],
  });

const deltaFor = (
  messageIds: ReadonlyArray<string>,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> => ({
  direction: "Ship the release",
  momentum: "The branch is cut",
  dayOutcomes: [],
  nextActions: [],
  newItems: [],
  itemUpdates: [],
  userMessages: messageIds.map((messageId) => ({ messageId, disposition: "chatter" })),
  ...overrides,
});

const rolloverRows = (
  sql: SqlClient.SqlClient,
): Effect.Effect<ReadonlyArray<RolloverRowView>, SqlError.SqlError> =>
  sql<RolloverRowView>`
    SELECT local_date AS "localDate", state, reason, attempts,
           next_attempt_at AS "nextAttemptAt", checkpoint_json AS "checkpointJson",
           model_json AS "modelJson", covered_from_ordinal AS "coveredFromOrdinal",
           covered_to_ordinal AS "coveredToOrdinal", ready_at AS "readyAt"
    FROM coordinator_rollovers
    ORDER BY local_date
  `;

const seedRollover = (
  sql: SqlClient.SqlClient,
  input: {
    readonly localDate: string;
    readonly state: string;
    readonly readyAt?: string;
    readonly checkpoint?: ContinuityCheckpoint;
    readonly coveredToOrdinal?: number;
    readonly attempts?: number;
    readonly nextAttemptAt?: string;
    readonly threadId?: ThreadId;
  },
): Effect.Effect<void, SqlError.SqlError> => {
  const threadId = input.threadId ?? SUITE_THREAD;
  return sql`
    INSERT INTO coordinator_rollovers (
      thread_id, local_date, scope_id, state, epoch, claimed_at, covered_from_ordinal,
      covered_to_ordinal, checkpoint_json, attempts, next_attempt_at, ready_at
    ) VALUES (
      ${threadId}, ${input.localDate}, ${suiteScopeId("suite-1")}, ${input.state}, 0,
      ${iso(BASE_MS - 86_400_000)}, NULL, ${input.coveredToOrdinal ?? 0},
      ${input.checkpoint === undefined ? null : encodeJson(input.checkpoint)},
      ${input.attempts ?? 0}, ${input.nextAttemptAt ?? null}, ${input.readyAt ?? null}
    )
  `.pipe(Effect.asVoid);
};

const makeTest = (overrides: { readonly dailyRollover?: DailyRolloverServerSettings } = {}) => {
  const harness: Harness = {
    suites: [],
    projections: new Map(),
    calls: [],
    consolidationCalls: [],
    reply: deltaFor(["message:1"]),
    failGeneration: false,
  };
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(environment),
  );
  const settings = ServerSettings.layerTest(
    overrides.dailyRollover === undefined ? {} : { dailyRollover: overrides.dailyRollover },
  );
  const suites = Layer.mock(SuiteService.SuiteService)({
    list: Effect.sync(() => [...harness.suites]) as never,
    get: ((suiteId: string) => {
      const found = harness.suites.find((suite) => String(suite.id) === String(suiteId));
      return found === undefined ? Effect.die("missing suite") : Effect.succeed(found);
    }) as never,
  });
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadProjection: ((threadId: ThreadId) => {
      const found = harness.projections.get(String(threadId));
      return found === undefined ? Effect.die("missing projection") : Effect.succeed(found);
    }) as never,
    getThreadRecords: ((threadId: ThreadId, fields: ReadonlyArray<string>) => {
      const found = harness.projections.get(String(threadId));
      if (found === undefined) return Effect.die("missing projection");
      const record = found as unknown as Record<string, unknown>;
      return Effect.succeed(
        Object.fromEntries([
          ["thread", record.thread],
          ...fields.map((field) => [field, record[field]]),
        ]),
      );
    }) as never,
    getShellSnapshot: (() =>
      Effect.succeed({
        schemaVersion: 1,
        snapshotSequence: 0,
        threads: [],
        archivedThreads: [],
      })) as never,
  });
  const projects = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (() => Effect.succeedNone) as never,
  });
  const providers = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([{ instanceId: CODEX.instanceId, driver: "codex" }]) as never,
  });
  const textGeneration = Layer.mock(TextGeneration.TextGeneration)({
    generateAdvice: ((input: { readonly prompt: string }) => {
      harness.calls.push(input.prompt);
      harness.onGenerate?.();
      return harness.failGeneration
        ? Effect.fail(new TextGenerationError({ operation: "generateAdvice", detail: "boom" }))
        : Effect.succeed({ advice: encodeJson(harness.reply) });
    }) as never,
  });
  const store = RolloverStore.layer.pipe(Layer.provide(database));
  const consolidation = Layer.mock(MemoryConsolidation)({
    runForSuite: ((input: { readonly suiteId: string }) => {
      harness.consolidationCalls.push(`suite:${input.suiteId}`);
      return Effect.succeed(null);
    }) as never,
    runForMaestro: (() => {
      harness.consolidationCalls.push("maestro");
      return Effect.succeed(null);
    }) as never,
  });
  const layer = DailyRollover.layerService.pipe(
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
        store,
        consolidation,
      ),
    ),
  );
  const run = <A, E>(
    body: (context: {
      readonly daily: DailyRollover.DailyRollover["Service"];
      readonly sql: SqlClient.SqlClient;
    }) => Effect.Effect<A, E, RolloverStore.RolloverStore>,
  ) =>
    Effect.gen(function* () {
      const daily = yield* DailyRollover.DailyRollover;
      const sql = yield* SqlClient.SqlClient;
      return yield* body({ daily, sql });
    }).pipe(Effect.provide(Layer.mergeAll(database, layer, store)));
  return { harness, run };
};

// The setting defaults to off, so a pass reads nothing beyond settings.
it.effect("ships off: a pass writes no row and calls no model", () => {
  const test = makeTest();
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(yield* rolloverRows(sql), 0);
      assert.lengthOf(test.harness.calls, 0);
    }),
  );
});

it.effect("consolidation never runs while the feature is off", () => {
  const test = makeTest();
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(test.harness.consolidationCalls, 0);
      assert.lengthOf(yield* rolloverRows(sql), 0);
    }),
  );
});

it.effect("the 04:00 boundary starts a new local day", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(
    String(SUITE_THREAD),
    dayWithOneRun({ completedAtMs: Date.parse("2026-07-10T02:00:00.000Z") }),
  );
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* seedRollover(sql, {
        localDate: "2026-07-09",
        state: "ready",
        readyAt: "2026-07-09T04:00:00.000Z",
        checkpoint: checkpoint("2026-07-09"),
      });
      yield* TestClock.setTime(Date.parse("2026-07-10T03:59:00.000Z"));
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 0);
      assert.lengthOf(
        (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10"),
        0,
      );

      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 1);
      const today = (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10");
      assert.lengthOf(today, 1);
      assert.equal(today[0]?.state, "ready");
    }),
  );
});

it.effect("a run completed ten minutes ago is not quiet yet", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(
    String(SUITE_THREAD),
    dayWithOneRun({ completedAtMs: BASE_MS - 10 * 60_000 }),
  );
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(yield* rolloverRows(sql), 0);
      assert.lengthOf(test.harness.calls, 0);
    }),
  );
});

it.effect("a trivial day writes a skipped row without a model call", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* seedRollover(sql, {
        localDate: "2026-07-09",
        state: "ready",
        readyAt: "2026-07-09T04:00:00.000Z",
        checkpoint: checkpoint("2026-07-09", { coveredRuns: { from: null, to: 1 } }),
      });
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 0);
      const today = (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10");
      assert.lengthOf(today, 1);
      assert.equal(today[0]?.state, "skipped");
      assert.equal(today[0]?.reason, "trivial");
    }),
  );
});

it.effect("a standby or draining lease writes no row", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  const standbyThread = ThreadId.make("thread:standby");
  const drainingThread = ThreadId.make("thread:draining");
  test.harness.suites.push(suiteOf("suite-standby", standbyThread));
  test.harness.suites.push(suiteOf("suite-draining", drainingThread));
  test.harness.projections.set(String(standbyThread), dayWithOneRun({ threadId: standbyThread }));
  test.harness.projections.set(String(drainingThread), dayWithOneRun({ threadId: drainingThread }));
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES ('suite:suite-standby', 2, 'environment-other', 'active', ${iso(BASE_MS)})
      `;
      yield* sql`
        INSERT INTO control_plane_leases (scope_id, epoch, owner_environment_id, state, updated_at)
        VALUES ('suite:suite-draining', 2, ${environmentId}, 'draining', ${iso(BASE_MS)})
      `;
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(yield* rolloverRows(sql), 0);
      assert.lengthOf(test.harness.calls, 0);
    }),
  );
});

it.effect("a run started while generating discards the checkpoint", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  test.harness.onGenerate = () => {
    const existing = test.harness.projections.get(String(SUITE_THREAD));
    if (existing === undefined) return;
    test.harness.projections.set(
      String(SUITE_THREAD),
      projectionOf({
        runs: [
          ...existing.runs,
          runOf({
            ordinal: 2,
            messageId: "message:2",
            startedAtMs: BASE_MS,
            completedAtMs: null,
            status: "running",
          }),
        ],
        messages: existing.messages,
      }),
    );
  };
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 1);
      const today = (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10");
      assert.lengthOf(today, 1);
      assert.equal(today[0]?.state, "failed");
      assert.equal(today[0]?.reason, "new_run");
      assert.isNull(today[0]?.checkpointJson ?? null);
      assert.isNotNull(today[0]?.nextAttemptAt ?? null);
    }),
  );
});

it.effect("a due day stores the checkpoint and the next pass makes no second call", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  test.harness.reply = deltaFor(["message:1"], {
    dayOutcomes: [{ text: "Release shipped", messageIds: ["message:1"] }],
    newItems: [
      {
        kind: "promise",
        quote: "Ship the thing",
        gloss: "The owner asked for it",
        messageId: "message:1",
      },
    ],
  });
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* seedRollover(sql, {
        localDate: "2026-07-09",
        state: "ready",
        readyAt: "2026-07-09T04:00:00.000Z",
        checkpoint: checkpoint("2026-07-09", { ledger: [ledgerItem] }),
      });
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 1);
      const today = (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10");
      assert.lengthOf(today, 1);
      assert.equal(today[0]?.state, "ready");
      assert.isNotNull(today[0]?.readyAt ?? null);
      assert.isNotNull(today[0]?.modelJson ?? null);
      assert.deepEqual([today[0]?.coveredFromOrdinal, today[0]?.coveredToOrdinal], [0, 1]);
      const stored = decodeJson(today[0]?.checkpointJson ?? "{}") as ContinuityCheckpoint;
      assert.equal(stored.localDate, "2026-07-10");
      assert.deepEqual(stored.coveredRuns, { from: 0, to: 1 });
      assert.deepEqual(stored.userMessages, [
        { messageId: "message:1", at: iso(BASE_MS - 120 * 60_000), text: "Ship the thing" },
      ]);
      // The old item is carried byte-identical; the new one is appended.
      assert.lengthOf(stored.ledger, 2);
      assert.deepEqual(stored.ledger[0], ledgerItem);
      assert.equal(stored.ledger[1]?.kind, "promise");
      assert.equal(stored.ledger[1]?.quote, "Ship the thing");
      assert.equal(stored.ledger[1]?.firstSeen, "2026-07-10");

      yield* TestClock.adjust("2 minutes");
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 1);
      assert.lengthOf(
        (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10"),
        1,
      );
    }),
  );
});

it.effect("three model failures end in a failed row", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  test.harness.failGeneration = true;
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      yield* TestClock.adjust("30 minutes");
      yield* daily.runPass;
      yield* TestClock.adjust("2 hours");
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 3);
      const today = (yield* rolloverRows(sql)).filter((row) => row.localDate === "2026-07-10");
      assert.lengthOf(today, 1);
      assert.equal(today[0]?.state, "failed");
      assert.equal(today[0]?.attempts, 3);
      assert.isNull(today[0]?.checkpointJson ?? null);
    }),
  );
});

it.effect("a wake-up after several missed days produces one rollover", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  const messages = [1, 2, 3, 4].flatMap((ordinal) => [
    userMessage({
      id: `message:${ordinal}`,
      runId: `run:${ordinal}`,
      atMs: BASE_MS - (8 - ordinal) * 12 * 60 * 60_000,
      text: `Day ${ordinal}`,
    }),
    assistantMessage({
      id: `message:${ordinal}:assistant`,
      runId: `run:${ordinal}`,
      atMs: BASE_MS - (8 - ordinal) * 12 * 60 * 60_000 + 60_000,
      text: `Did day ${ordinal}`,
    }),
  ]);
  test.harness.projections.set(
    String(SUITE_THREAD),
    projectionOf({
      runs: [1, 2, 3, 4].map((ordinal) =>
        runOf({
          ordinal,
          messageId: `message:${ordinal}`,
          startedAtMs: BASE_MS - (8 - ordinal) * 12 * 60 * 60_000,
          completedAtMs: BASE_MS - (8 - ordinal) * 12 * 60 * 60_000 + 60_000,
        }),
      ),
      messages,
    }),
  );
  test.harness.reply = deltaFor(["message:1", "message:2", "message:3", "message:4"]);
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* seedRollover(sql, {
        localDate: "2026-07-06",
        state: "ready",
        readyAt: "2026-07-06T04:00:00.000Z",
        checkpoint: checkpoint("2026-07-06", { coveredRuns: { from: null, to: 0 } }),
      });
      yield* TestClock.setTime(Date.parse("2026-07-10T06:00:00.000Z"));
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 1);
      const rows = yield* rolloverRows(sql);
      assert.lengthOf(rows, 2);
      assert.equal(rows[1]?.localDate, "2026-07-10");
      assert.equal(rows[1]?.state, "ready");
      const stored = decodeJson(rows[1]?.checkpointJson ?? "{}") as ContinuityCheckpoint;
      assert.deepEqual(stored.coveredRuns, { from: 0, to: 4 });
    }),
  );
});

it.effect("a late generator cannot overwrite a ready or applied row", () => {
  const test = makeTest();
  return test.run(({ sql }) =>
    Effect.gen(function* () {
      const store = yield* RolloverStore.RolloverStore;
      yield* seedRollover(sql, {
        localDate: "2026-07-09",
        state: "applied",
        readyAt: "2026-07-09T04:00:00.000Z",
        checkpoint: checkpoint("2026-07-09", { coveredRuns: { from: null, to: 1 } }),
      });
      yield* seedRollover(sql, {
        localDate: "2026-07-10",
        state: "ready",
        readyAt: "2026-07-10T04:00:00.000Z",
        checkpoint: checkpoint("2026-07-10", { coveredRuns: { from: 1, to: 1 } }),
      });
      const before = yield* rolloverRows(sql);
      for (const localDate of ["2026-07-09", "2026-07-10"]) {
        yield* store.discardForNewRun({ threadId: SUITE_THREAD, localDate, now: iso(BASE_MS) });
        yield* store.markReady({
          threadId: SUITE_THREAD,
          localDate,
          checkpointJson: encodeJson(checkpoint(localDate)),
          modelJson: encodeJson(CODEX),
          inputChars: 10,
          now: iso(BASE_MS),
        });
        yield* store.recordAttemptFailure({ threadId: SUITE_THREAD, localDate, now: iso(BASE_MS) });
      }
      assert.deepEqual(yield* rolloverRows(sql), before);
    }),
  );
});

it.effect("three new-run discards exhaust the local day and a fourth pass calls no model", () => {
  const test = makeTest({
    dailyRollover: {
      enabled: true,
      consolidation: "shadow",
      time: "04:00",
      timeZone: "UTC",
      modelSelection: null,
    },
  });
  test.harness.suites.push(suiteOf("suite-1", SUITE_THREAD));
  test.harness.projections.set(String(SUITE_THREAD), dayWithOneRun());
  let pass = 0;
  test.harness.onGenerate = () => {
    pass += 1;
    const existing = test.harness.projections.get(String(SUITE_THREAD));
    if (existing === undefined) return;
    const atMs = BASE_MS + (pass - 1) * 31 * 60_000;
    test.harness.projections.set(
      String(SUITE_THREAD),
      projectionOf({
        runs: [
          ...existing.runs,
          runOf({
            ordinal: existing.runs.length + 1,
            messageId: `message:extra-${pass}`,
            startedAtMs: atMs,
            completedAtMs: atMs,
          }),
        ],
        messages: existing.messages,
      }),
    );
  };
  return test.run(({ daily, sql }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(BASE_MS);
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 1);
      yield* TestClock.adjust("31 minutes");
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 2);
      yield* TestClock.adjust("121 minutes");
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 3);
      const afterThree = (yield* rolloverRows(sql)).find((row) => row.localDate === "2026-07-10");
      assert.equal(afterThree?.state, "failed");
      assert.equal(afterThree?.reason, "new_run");
      assert.equal(afterThree?.attempts, 3);
      assert.isNull(afterThree?.nextAttemptAt ?? null);

      yield* TestClock.adjust("31 minutes");
      yield* daily.runPass;
      assert.lengthOf(test.harness.calls, 3);
      const afterFour = (yield* rolloverRows(sql)).find((row) => row.localDate === "2026-07-10");
      assert.equal(afterFour?.attempts, 3);
    }),
  );
});

it.effect("a generating row is not ready, so a wake-up is not blocked", () => {
  const test = makeTest();
  return test.run(({ sql }) =>
    Effect.gen(function* () {
      const store = yield* RolloverStore.RolloverStore;
      yield* seedRollover(sql, { localDate: "2026-07-10", state: "generating" });
      assert.isNull(yield* store.readyFor(SUITE_THREAD));
    }),
  );
});
