import {
  EnvironmentId,
  MessageId,
  type ModelSelection,
  type OrchestrationV2Command,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  RunId,
  type Suite,
  SuiteNeedsYouItem,
  suiteScopeId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as SuiteService from "./SuiteService.ts";
import { isoAt } from "./sweep.ts";
import * as SuiteSweep from "./SuiteSweep.ts";

const START_MS = Date.parse("2026-07-01T09:00:00.000Z");
const HOUR_MS = 60 * 60 * 1000;
const MINUTE_MS = 60 * 1000;
const environmentId = EnvironmentId.make("environment");
const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

type DispatchCommand = Extract<OrchestrationV2Command, { readonly type: "message.dispatch" }>;
type ModelSetCommand = Extract<
  OrchestrationV2Command,
  { readonly type: "thread.model-selection.set" }
>;

interface Harness {
  readonly projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }>;
  readonly createdProjects: Array<{ readonly projectId: ProjectId; readonly title: string }>;
  readonly dispatched: Array<OrchestrationV2Command>;
  readonly shells: Map<string, OrchestrationV2ThreadShell>;
  readonly runs: Map<string, ReadonlyArray<OrchestrationV2Run>>;
}

interface TestContext {
  readonly suites: SuiteService.SuiteService["Service"];
  readonly sweep: SuiteSweep.SuiteSweepShape;
  readonly controlPlane: ControlPlane.ControlPlane["Service"];
  readonly sql: SqlClient.SqlClient;
  readonly harness: Harness;
}

const iso = isoAt;
const decodeSuiteNeedsYouItem = Schema.decodeSync(SuiteNeedsYouItem);

const shell = (input: {
  readonly id: ThreadId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly modelSelection?: ModelSelection;
  readonly updatedAtMs?: number;
  readonly title?: string;
  readonly status?: string;
  readonly activeRunId?: string | null;
  readonly latestRunId?: string | null;
  readonly settledAtMs?: number | null;
  readonly settledOverride?: "settled" | "active" | null;
  readonly pendingRequest?: {
    readonly id: string;
    readonly kind: string;
    readonly createdAtMs: number;
  } | null;
  readonly pullRequests?: ReadonlyArray<{
    readonly host: string;
    readonly repository: string;
    readonly number: number;
    readonly state: string;
  }>;
}) =>
  ({
    id: input.id,
    title: input.title ?? "Member",
    providerInstanceId: input.providerInstanceId ?? modelSelection.instanceId,
    modelSelection: input.modelSelection ?? modelSelection,
    status: input.status ?? "idle",
    activeRunId: input.activeRunId ?? null,
    latestRunId: input.latestRunId ?? null,
    updatedAt: DateTime.makeUnsafe(input.updatedAtMs ?? START_MS),
    settledAt:
      input.settledAtMs === undefined || input.settledAtMs === null
        ? null
        : DateTime.makeUnsafe(input.settledAtMs),
    settledOverride: input.settledOverride ?? null,
    pendingRuntimeRequest:
      input.pendingRequest === undefined || input.pendingRequest === null
        ? null
        : {
            id: input.pendingRequest.id,
            kind: input.pendingRequest.kind,
            createdAt: DateTime.makeUnsafe(input.pendingRequest.createdAtMs),
          },
    pullRequests: (input.pullRequests ?? []).map((link) => ({
      host: link.host,
      repository: link.repository,
      number: link.number,
      url: `https://${link.host}/${link.repository}/pull/${link.number}`,
      source: "manual",
      linkedAt: iso(START_MS),
      snapshot: {
        state: link.state,
        title: "Pull request",
        headBranch: "feature",
        baseBranch: "main",
        isDraft: false,
        updatedAt: null,
        syncedAt: iso(START_MS),
      },
      stack: null,
    })),
  }) as unknown as OrchestrationV2ThreadShell;

const runRecord = (input: {
  readonly messageId: string;
  readonly status: string;
  readonly output?: unknown;
}) =>
  ({
    id: RunId.make(`run:${input.messageId}`),
    threadId: ThreadId.make("thread"),
    ordinal: 1,
    userMessageId: MessageId.make(input.messageId),
    status: input.status,
    ...(input.output === undefined
      ? {}
      : { output: { value: input.output, submittedAt: iso(START_MS) } }),
  }) as unknown as OrchestrationV2Run;

const makeTest = () => {
  const harness: Harness = {
    projects: [],
    createdProjects: [],
    dispatched: [],
    shells: new Map(),
    runs: new Map(),
  };
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const platform = NodeServices.layer;
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const dependencies = Layer.mergeAll(
    Layer.succeed(ServerConfig.ServerConfig, {
      baseDir: "/tmp/kcode-suite-sweep-test",
      stateDir: "/tmp/kcode-suite-sweep-test/userdata",
    } as never),
    ServerSettings.layerTest({ defaultModelSelection: modelSelection }),
    Layer.mock(ProjectService.ProjectService)({
      getById: (projectId: ProjectId) =>
        Effect.sync(() =>
          Option.fromUndefinedOr(harness.projects.find((entry) => entry.projectId === projectId)),
        ) as never,
      create: (input: { readonly projectId: ProjectId; readonly title: string }) =>
        Effect.sync(() => {
          harness.createdProjects.push({ projectId: input.projectId, title: input.title });
          harness.projects.push({ projectId: input.projectId, deletedAt: null });
          return { id: input.projectId, title: input.title } as never;
        }),
    }),
    Layer.mock(WorkspacePaths.WorkspacePaths)({
      normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([]) as never,
    }),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: (() => Effect.succeed({ sequence: 1 })) as never,
    }),
    environment,
  );
  // A lease is adopted when the layer is built, so the schema is there before it.
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(
      Layer.merge(database, Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database))),
    ),
    Layer.provide(environment),
  );
  const suiteLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(dependencies),
    Layer.provide(platform),
    Layer.provide(controlPlane),
  );
  const sweepLayer = () =>
    SuiteSweep.layerService.pipe(
      Layer.provide(database),
      Layer.provide(suiteLayer),
      Layer.provide(dependencies),
      Layer.provide(platform),
      Layer.provide(controlPlane),
      Layer.provide(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: ((threadId: ThreadId) =>
            Effect.succeed(harness.shells.get(String(threadId)) ?? null)) as never,
          getThreadRecords: (() =>
            Effect.succeed({
              runs: [...harness.runs.entries()].flatMap(([messageId, runs]) =>
                runs.map((run) => ({ ...run, userMessageId: messageId })),
              ),
            })) as never,
        }),
      ),
      Layer.provide(
        Layer.mock(Orchestrator.OrchestratorV2)({
          dispatch: ((command: OrchestrationV2Command) =>
            Effect.sync(() => {
              harness.dispatched.push(command);
              return { sequence: harness.dispatched.length };
            })) as never,
        }),
      ),
    );
  const run = <A, E>(body: (context: TestContext) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START_MS);
      return yield* Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        const sweep = yield* SuiteSweep.SuiteSweep;
        const controlPlaneService = yield* ControlPlane.ControlPlane;
        const sql = yield* SqlClient.SqlClient;
        return yield* body({
          suites,
          sweep,
          controlPlane: controlPlaneService,
          sql,
          harness,
        });
      }).pipe(Effect.provide(Layer.mergeAll(database, suiteLayer, sweepLayer(), controlPlane)));
    });
  return {
    harness,
    run,
    /** A brand new SuiteSweep service over the same database, as after a server restart. */
    freshSweep: <A, E>(body: (sweep: SuiteSweep.SuiteSweepShape) => Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const sweep = yield* SuiteSweep.SuiteSweep;
        return yield* body(sweep);
      }).pipe(Effect.provide(sweepLayer())),
  };
};

const nowMs = Clock.currentTimeMillis;

const openDue = (
  suites: SuiteService.SuiteService["Service"],
  suite: Suite,
  outcome: string,
  atMs: number,
) =>
  suites.openCommitment({
    suiteId: suite.id,
    outcome,
    doneWhen: "It is done.",
    owner: "coordinator",
    source: "agent",
    dueAt: iso(atMs),
  });

const seedSuite = (
  suites: SuiteService.SuiteService["Service"],
  input: {
    readonly title: string;
    readonly members?: ReadonlyArray<{ readonly threadId: ThreadId; readonly title: string }>;
    readonly paused?: boolean;
    readonly enabled?: boolean;
    readonly dailyLimit?: number;
    readonly quietHours?: { start: string; end: string; timeZone: string } | null;
  },
) =>
  Effect.gen(function* () {
    const suite = yield* suites.create({ title: input.title });
    if (
      input.paused !== undefined ||
      input.enabled !== undefined ||
      input.dailyLimit !== undefined ||
      input.quietHours !== undefined
    ) {
      yield* suites.update({
        suiteId: suite.id,
        autonomy: {
          ...(input.paused === undefined ? {} : { paused: input.paused }),
          ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
          ...(input.dailyLimit === undefined ? {} : { dailyLimit: input.dailyLimit }),
          ...(input.quietHours === undefined ? {} : { quietHours: input.quietHours }),
        },
      });
    }
    for (const member of input.members ?? []) {
      yield* suites.addThread({
        suiteId: suite.id,
        threadId: member.threadId,
        title: member.title,
        source: "adopted",
      });
    }
    return yield* suites.get(suite.id);
  });

const dispatches = (harness: Harness): DispatchCommand[] =>
  harness.dispatched.filter(
    (command): command is DispatchCommand => command.type === "message.dispatch",
  );

const modelSets = (harness: Harness): ModelSetCommand[] =>
  harness.dispatched.filter(
    (command): command is ModelSetCommand => command.type === "thread.model-selection.set",
  );

it.effect("seven idle days dispatch no background turn", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, harness }) {
      const member = ThreadId.make("thread:idle");
      yield* seedSuite(suites, {
        title: "Idle",
        members: [{ threadId: member, title: "Idle member" }],
      });
      harness.shells.set(member, shell({ id: member }));

      for (let step = 0; step < 28; step++) {
        yield* TestClock.adjust("6 hours");
        yield* sweep.sweep;
      }

      assert.lengthOf(dispatches(harness), 0);
    }),
  );
});

it.effect("a repeating blocker wakes once and notifies once", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql, harness }) {
      const member = ThreadId.make("thread:blocked");
      const suite = yield* seedSuite(suites, {
        title: "Blocked",
        members: [{ threadId: member, title: "Blocked member" }],
      });
      harness.shells.set(
        member,
        shell({
          id: member,
          pendingRequest: { id: "request:blocked", kind: "approval", createdAtMs: START_MS },
        }),
      );

      yield* sweep.sweep;
      yield* TestClock.adjust("11 minutes");
      yield* sweep.sweep;
      assert.lengthOf(dispatches(harness), 1);

      const notified = yield* sql<{ readonly itemId: string; readonly notifiedAt: string | null }>`
        SELECT item_id AS "itemId", notified_at AS "notifiedAt"
        FROM suite_needs_you
        WHERE suite_id = ${suite.id}
      `;
      assert.lengthOf(notified, 1);
      const firstNotifiedAt = notified[0]?.notifiedAt;
      assert.isNotNull(firstNotifiedAt);

      for (let step = 0; step < 24; step++) {
        yield* TestClock.adjust("15 minutes");
        yield* sweep.sweep;
      }

      assert.lengthOf(dispatches(harness), 1);
      const again = yield* sql<{ readonly notifiedAt: string | null }>`
        SELECT notified_at AS "notifiedAt"
        FROM suite_needs_you
        WHERE suite_id = ${suite.id}
      `;
      assert.lengthOf(again, 1);
      assert.equal(again[0]?.notifiedAt, firstNotifiedAt);
    }),
  );
});

it.effect("an approval notifies at once inside quiet hours", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql, harness }) {
      const waiting = ThreadId.make("thread:waiting");
      const failed = ThreadId.make("thread:failed");
      const suite = yield* seedSuite(suites, {
        title: "Quiet",
        members: [
          { threadId: waiting, title: "Waiting member" },
          { threadId: failed, title: "Failed member" },
        ],
        quietHours: { start: "08:00", end: "18:00", timeZone: "UTC" },
      });
      yield* TestClock.setTime(Date.parse("2026-07-01T10:00:00.000Z"));
      harness.shells.set(
        waiting,
        shell({
          id: waiting,
          pendingRequest: {
            id: "request:quiet",
            kind: "approval",
            createdAtMs: Date.parse("2026-07-01T10:00:00.000Z"),
          },
        }),
      );
      harness.shells.set(
        failed,
        shell({
          id: failed,
          status: "failed",
          latestRunId: "run:failed",
          updatedAtMs: Date.parse("2026-07-01T10:00:00.000Z"),
        }),
      );

      yield* sweep.sweep;

      const first = yield* sql<{ readonly kind: string; readonly notifiedAt: string | null }>`
        SELECT kind, notified_at AS "notifiedAt"
        FROM suite_needs_you
        WHERE suite_id = ${suite.id}
        ORDER BY kind
      `;
      assert.deepEqual(
        first.map((row) => [row.kind, row.notifiedAt !== null]),
        [
          ["approval", true],
          ["failed", false],
        ],
      );
      assert.lengthOf(dispatches(harness), 0);

      yield* TestClock.adjust("9 hours");
      yield* sweep.sweep;
      yield* TestClock.adjust("30 minutes");
      yield* sweep.sweep;

      const later = yield* sql<{ readonly kind: string; readonly notifiedAt: string | null }>`
        SELECT kind, notified_at AS "notifiedAt"
        FROM suite_needs_you
        WHERE suite_id = ${suite.id} AND kind = 'failed'
      `;
      assert.lengthOf(later, 1);
      const notifiedAt = later[0]?.notifiedAt;
      assert.isNotNull(notifiedAt);

      yield* TestClock.adjust("1 hour");
      yield* sweep.sweep;
      const unchanged = yield* sql<{ readonly notifiedAt: string | null }>`
        SELECT notified_at AS "notifiedAt"
        FROM suite_needs_you
        WHERE suite_id = ${suite.id} AND kind = 'failed'
      `;
      assert.equal(unchanged[0]?.notifiedAt, notifiedAt);
    }),
  );
});

it.effect("a pending memory proposal is one Needs you item and approves away", () => {
  const test = makeTest();
  const runId = "run:memory:1";
  const updatedAt = iso(START_MS - 2 * HOUR_MS);
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql }) {
      const suite = yield* seedSuite(suites, { title: "Memory" });
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "note",
        text: "A member note.",
        kind: "fact",
        threadId: ThreadId.make("thread:memory"),
        updatedAt,
      });
      yield* seedConsolidationRun(sql, {
        suiteId: suite.id,
        runId,
        state: "planned",
        proposal: { updatedAt },
      });

      yield* sweep.sweep;
      const item = (yield* suites.get(suite.id)).needsYou.find(
        (candidate) => candidate.id === `memory-proposals:${runId}`,
      );
      assert.isDefined(item);
      assert.equal(item?.kind, "needs_user");
      assert.equal(item?.proposalRunId, runId);
      assert.equal(item?.title, "1 memory cleanups need your OK");

      const olderShape = { ...item! };
      delete olderShape.proposalRunId;
      const decoded = decodeSuiteNeedsYouItem(olderShape);
      assert.equal(decoded.kind, "needs_user");

      yield* suites.approveMemoryProposal({
        suiteId: suite.id,
        proposalId: `proposal:${runId}`,
      });
      yield* TestClock.adjust("31 seconds");
      yield* sweep.sweep;
      assert.isUndefined(
        (yield* suites.get(suite.id)).needsYou.find(
          (candidate) => candidate.id === `memory-proposals:${runId}`,
        ),
      );
    }),
  );
});

it.effect("dismissing a memory item dismisses its proposals and clears the run", () => {
  const test = makeTest();
  const runId = "run:memory:2";
  const updatedAt = iso(START_MS - 2 * HOUR_MS);
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql }) {
      const suite = yield* seedSuite(suites, { title: "Memory dismiss" });
      yield* seedConsolidationRun(sql, {
        suiteId: suite.id,
        runId,
        state: "planned",
        proposal: { updatedAt },
      });

      yield* sweep.sweep;
      const itemId = `memory-proposals:${runId}`;
      assert.isDefined(
        (yield* suites.get(suite.id)).needsYou.find((candidate) => candidate.id === itemId),
      );

      const dismissed = yield* suites.dismissNeedsYou({ suiteId: suite.id, itemId });
      assert.isTrue(dismissed.removed);
      const proposals = yield* sql<{ readonly state: string }>`
        SELECT state FROM memory_proposals WHERE run_id = ${runId}
      `;
      assert.deepEqual(
        proposals.map((row) => row.state),
        ["dismissed"],
      );
      const runs = yield* sql<{ readonly state: string; readonly reason: string | null }>`
        SELECT state, reason FROM memory_consolidation_runs WHERE run_id = ${runId}
      `;
      assert.deepEqual(
        runs.map((row) => [row.state, row.reason]),
        [["noop", "dismissed"]],
      );

      yield* TestClock.adjust("31 seconds");
      yield* sweep.sweep;
      assert.isUndefined(
        (yield* suites.get(suite.id)).needsYou.find((candidate) => candidate.id === itemId),
      );
    }),
  );
});

const seedConsolidationRun = (
  sql: SqlClient.SqlClient,
  input: {
    readonly suiteId: Suite["id"];
    readonly runId: string;
    readonly state: string;
    readonly proposal: { readonly updatedAt: string };
  },
) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO memory_consolidation_runs (
        run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
        snapshot_json, plan_json, dropped_json, chars_before, created_at
      ) VALUES (
        ${input.runId}, ${suiteScopeId(input.suiteId)}, ${input.suiteId}, '2026-07-01',
        'shadow', ${input.state}, 0, 'stamp', '[]',
        '{"lossless":[],"proposals":[],"notes":[],"rejected":0}', '[]', 0, ${iso(START_MS)}
      )
    `;
    yield* sql`
      INSERT INTO memory_proposals (
        proposal_id, scope_id, suite_id, run_id, op_json, sources_json, fingerprint,
        state, created_at
      ) VALUES (
        ${`proposal:${input.runId}`}, ${suiteScopeId(input.suiteId)}, ${input.suiteId},
        ${input.runId}, '{"op":"archive","key":"note","reason":"stale"}',
        ${JSON.stringify([
          {
            key: "note",
            text: "A member note.",
            kind: "fact",
            origin: "member",
            updatedAt: input.proposal.updatedAt,
          },
        ])},
        'fingerprint', 'pending', ${iso(START_MS)}
      )
    `;
  });

it.effect("the daily limit is never passed", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, harness }) {
      const suite = yield* seedSuite(suites, { title: "Capped", dailyLimit: 12 });
      const dispatchTimes: number[] = [];
      let seen = 0;

      for (let hour = 1; hour <= 48; hour++) {
        yield* TestClock.adjust("1 hour");
        const at = yield* nowMs;
        yield* openDue(suites, suite, `Check ${hour}`, at);
        yield* sweep.sweep;
        for (const command of dispatches(harness).slice(seen)) {
          dispatchTimes.push(at);
          harness.runs.set(command.messageId, [
            runRecord({
              messageId: command.messageId,
              status: "completed",
              output: { outcome: "nothing", summary: "Nothing to do." },
            }),
          ]);
        }
        seen = dispatches(harness).length;
      }

      // Two rolling days of twelve, never a thirteenth inside one window.
      assert.equal(dispatches(harness).length, 24);
      for (const start of dispatchTimes) {
        const inWindow = dispatchTimes.filter(
          (at) => at >= start && at < start + 24 * HOUR_MS,
        ).length;
        assert.isAtMost(inWindow, 12);
      }
    }),
  );
});

it.effect("a restart sends at most one catch-up wake", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql, harness }) {
      const suite = yield* seedSuite(suites, { title: "Restart" });
      const overdue = yield* openDue(suites, suite, "Overdue check", START_MS - 3 * HOUR_MS);
      yield* openDue(suites, suite, "Second overdue check", START_MS - 2 * HOUR_MS);
      yield* sql`
        INSERT INTO suite_wake_conditions
          (suite_id, condition_key, kind, label, first_seen_at, last_seen_at, woken_at, resolved_at)
        VALUES (
          ${suite.id}, ${`due:${overdue.id}:${overdue.dueAt}`}, 'due',
          ${`Commitment "${overdue.outcome}" is past its due time.`},
          ${iso(START_MS - 3 * HOUR_MS)}, ${iso(START_MS - 3 * HOUR_MS)}, NULL, NULL
        )
      `;
      yield* sql`
        INSERT INTO suite_wake_conditions
          (suite_id, condition_key, kind, label, first_seen_at, last_seen_at, woken_at, resolved_at)
        VALUES (
          ${suite.id}, 'approval:already-woken', 'approval', 'Old approval',
          ${iso(START_MS - 5 * HOUR_MS)}, ${iso(START_MS - 5 * HOUR_MS)},
          ${iso(START_MS - 4 * HOUR_MS)}, NULL
        )
      `;

      yield* sweep.sweep;
      assert.lengthOf(dispatches(harness), 1);
      const first = dispatches(harness)[0];
      assert.include(first?.text ?? "", "The server was offline");

      for (let step = 0; step < 8; step++) {
        yield* TestClock.adjust("15 minutes");
        yield* sweep.sweep;
      }
      assert.lengthOf(dispatches(harness), 1);

      yield* test.freshSweep((restarted) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("15 minutes");
          yield* restarted.sweep;
          yield* TestClock.adjust("15 minutes");
          yield* restarted.sweep;
        }),
      );
      assert.lengthOf(dispatches(harness), 1);
    }),
  );
});

it.effect("a paused or disabled Suite never wakes", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, harness }) {
      const member = ThreadId.make("thread:paused");
      const suite = yield* seedSuite(suites, {
        title: "Paused",
        members: [{ threadId: member, title: "Paused member" }],
        paused: true,
      });
      yield* TestClock.setTime(START_MS);
      harness.shells.set(
        member,
        shell({
          id: member,
          pendingRequest: {
            id: "request:paused",
            kind: "approval",
            createdAtMs: START_MS - 20 * MINUTE_MS,
          },
        }),
      );
      yield* openDue(suites, suite, "Overdue while paused", START_MS - HOUR_MS);

      yield* sweep.sweep;
      yield* TestClock.adjust("1 hour");
      yield* sweep.sweep;
      assert.lengthOf(dispatches(harness), 0);

      yield* suites.update({ suiteId: suite.id, autonomy: { paused: false } });
      yield* TestClock.adjust("1 minute");
      yield* sweep.sweep;

      assert.lengthOf(dispatches(harness), 1);
      const wake = dispatches(harness)[0];
      assert.include(wake?.text ?? "", "Overdue while paused");
      assert.include(wake?.text ?? "", "has waited");
    }),
  );
});

it.effect("a background turn records its structured outcome", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql, harness }) {
      const members = [
        ThreadId.make("thread:needs-user"),
        ThreadId.make("thread:nothing"),
        ThreadId.make("thread:silent"),
      ];
      const suiteOf = (title: string, member: ThreadId) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("1 minute");
          const suite = yield* seedSuite(suites, {
            title,
            members: [{ threadId: member, title: `${title} member` }],
          });
          harness.shells.set(
            member,
            shell({
              id: member,
              pendingRequest: {
                id: `request:${title}`,
                kind: "approval",
                createdAtMs: START_MS - 20 * MINUTE_MS,
              },
            }),
          );
          yield* sweep.sweep;
          const command = dispatches(harness).find(
            (candidate) => candidate.threadId === suite.coordinatorThreadId,
          );
          assert.isDefined(command);
          return { suite, command: command as DispatchCommand };
        });

      const needsUser = yield* suiteOf("Needs user", members[0]!);
      const nothing = yield* suiteOf("Nothing", members[1]!);
      const silent = yield* suiteOf("Silent", members[2]!);
      assert.lengthOf(dispatches(harness), 3);

      harness.runs.set(needsUser.command.messageId, [
        runRecord({
          messageId: needsUser.command.messageId,
          status: "completed",
          output: { outcome: "needs_user", summary: "Pick a database", checked: ["commitments"] },
        }),
      ]);
      harness.runs.set(nothing.command.messageId, [
        runRecord({
          messageId: nothing.command.messageId,
          status: "completed",
          output: { outcome: "nothing", summary: "All quiet.", checked: [] },
        }),
      ]);
      harness.runs.set(silent.command.messageId, [
        runRecord({ messageId: silent.command.messageId, status: "completed" }),
      ]);

      yield* TestClock.adjust("15 minutes");
      yield* sweep.sweep;

      const turns = yield* sql<{
        readonly suiteId: string;
        readonly outcome: string | null;
        readonly summary: string | null;
        readonly checkedJson: string;
      }>`
        SELECT suite_id AS "suiteId", outcome, summary, checked_json AS "checkedJson"
        FROM suite_background_turns
        ORDER BY dispatched_at
      `;
      assert.deepEqual(
        turns.map((turn) => [turn.suiteId, turn.outcome, turn.summary]),
        [
          [needsUser.suite.id, "needs_user", "Pick a database"],
          [nothing.suite.id, "nothing", "All quiet."],
          [silent.suite.id, "acted", "Finished without reporting an outcome."],
        ],
      );
      assert.equal(turns[0]?.checkedJson, '["commitments"]');

      const needsYou = yield* sql<{ readonly itemId: string; readonly kind: string }>`
        SELECT item_id AS "itemId", kind FROM suite_needs_you
        WHERE suite_id = ${needsUser.suite.id} AND kind = 'needs_user'
      `;
      assert.lengthOf(needsYou, 1);
      assert.equal(
        needsYou[0]?.itemId,
        `turn:${needsUser.command.messageId.replace("message:suite-wake:", "")}`,
      );
      const nothingNeedsYou = yield* sql<{ readonly itemId: string }>`
        SELECT item_id AS "itemId" FROM suite_needs_you
        WHERE suite_id = ${nothing.suite.id} AND kind = 'needs_user'
      `;
      assert.lengthOf(nothingNeedsYou, 0);
    }),
  );
});

it.effect("a stopped background turn settles as stopped and frees the next wake", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, sql, harness }) {
      const member = ThreadId.make("thread:stopped");
      const suite = yield* seedSuite(suites, {
        title: "Stopped",
        members: [{ threadId: member, title: "Stopped member" }],
      });
      harness.shells.set(
        member,
        shell({
          id: member,
          pendingRequest: {
            id: "request:stopped",
            kind: "approval",
            createdAtMs: START_MS - 20 * MINUTE_MS,
          },
        }),
      );

      yield* sweep.sweep;
      const command = dispatches(harness).find(
        (candidate) => candidate.threadId === suite.coordinatorThreadId,
      );
      assert.isDefined(command);
      harness.runs.set(command!.messageId, [
        runRecord({ messageId: command!.messageId, status: "interrupted" }),
      ]);

      yield* TestClock.adjust("15 minutes");
      yield* sweep.sweep;

      const turns = yield* sql<{
        readonly outcome: string | null;
        readonly summary: string | null;
        readonly checkedJson: string;
      }>`
        SELECT outcome, summary, checked_json AS "checkedJson"
        FROM suite_background_turns
        WHERE suite_id = ${suite.id}
      `;
      assert.deepEqual(
        turns.map((turn) => [turn.outcome, turn.summary, turn.checkedJson]),
        [["nothing", "You stopped this background check.", "[]"]],
      );
      const needsYou = yield* sql<{ readonly itemId: string }>`
        SELECT item_id AS "itemId" FROM suite_needs_you
        WHERE suite_id = ${suite.id} AND kind = 'needs_user'
      `;
      assert.lengthOf(needsYou, 0);

      // Nothing is outstanding, so a condition that comes due wakes the Suite again.
      yield* openDue(suites, suite, "Pick a release date", yield* nowMs);
      yield* TestClock.adjust("1 minute");
      yield* sweep.sweep;
      assert.lengthOf(dispatches(harness), 2);
    }),
  );
});

it.effect("the wake never interrupts an active turn", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, harness }) {
      const member = ThreadId.make("thread:active");
      yield* seedSuite(suites, {
        title: "Active",
        members: [{ threadId: member, title: "Active member" }],
      });
      harness.shells.set(
        member,
        shell({
          id: member,
          status: "running",
          activeRunId: "run:member",
          updatedAtMs: START_MS,
          pendingRequest: {
            id: "request:active",
            kind: "approval",
            createdAtMs: START_MS - 20 * MINUTE_MS,
          },
        }),
      );

      yield* sweep.sweep;

      assert.lengthOf(dispatches(harness), 1);
      const wake = dispatches(harness)[0];
      assert.deepEqual(wake?.dispatchMode, { type: "queue_after_active" });
      assert.isDefined(wake?.outputSchema);
      assert.equal(wake?.createdBy, "agent");
      assert.equal(wake?.creationSource, "server");
      assert.isTrue(String(wake?.messageId).startsWith("message:suite-wake:"));
      assert.isTrue(String(wake?.commandId).startsWith("server:suite-wake:"));
    }),
  );
});

const backgroundModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4-mini",
};

const seedWakeFor = (
  suites: SuiteService.SuiteService["Service"],
  harness: Harness,
  input: {
    readonly title: string;
    readonly member: ThreadId;
    readonly backgroundModelSelection: ModelSelection;
  },
) =>
  Effect.gen(function* () {
    const suite = yield* seedSuite(suites, {
      title: input.title,
      members: [{ threadId: input.member, title: `${input.title} member` }],
    });
    yield* suites.update({
      suiteId: suite.id,
      autonomy: { backgroundModelSelection: input.backgroundModelSelection },
    });
    harness.shells.set(
      input.member,
      shell({
        id: input.member,
        pendingRequest: {
          id: `request:${input.title}`,
          kind: "approval",
          createdAtMs: START_MS - 20 * MINUTE_MS,
        },
      }),
    );
    return suite;
  });

it.effect(
  "a background model of the same provider is used for the turn and the chat's model comes back",
  () => {
    const test = makeTest();
    return test.run(
      Effect.fnUntraced(function* ({ suites, sweep, harness }) {
        const member = ThreadId.make("thread:background-model");
        const suite = yield* seedWakeFor(suites, harness, {
          title: "Background model",
          member,
          backgroundModelSelection: backgroundModel,
        });
        harness.shells.set(
          suite.coordinatorThreadId,
          shell({
            id: suite.coordinatorThreadId,
            modelSelection,
            providerInstanceId: modelSelection.instanceId,
          }),
        );

        yield* sweep.sweep;

        assert.lengthOf(dispatches(harness), 1);
        const wake = dispatches(harness)[0] as DispatchCommand;
        assert.deepEqual(wake.modelSelection, backgroundModel);
        assert.lengthOf(modelSets(harness), 0);

        // The orchestrator adopts the dispatched model on the chat, so the shell now runs it.
        harness.shells.set(
          suite.coordinatorThreadId,
          shell({
            id: suite.coordinatorThreadId,
            modelSelection: backgroundModel,
            providerInstanceId: backgroundModel.instanceId,
          }),
        );

        harness.runs.set(wake.messageId, [
          runRecord({
            messageId: wake.messageId,
            status: "completed",
            output: { outcome: "acted", summary: "Handled it.", checked: [] },
          }),
        ]);
        yield* TestClock.adjust("15 minutes");
        yield* sweep.sweep;

        const restores = modelSets(harness);
        assert.lengthOf(restores, 1);
        assert.deepEqual(restores[0]?.modelSelection, {
          instanceId: modelSelection.instanceId,
          model: modelSelection.model,
        });
        assert.equal(String(restores[0]?.threadId), String(suite.coordinatorThreadId));
        const turnId = wake.messageId.slice("message:suite-wake:".length);
        assert.equal(String(restores[0]?.commandId), `server:suite-wake-restore:${turnId}`);

        for (let step = 0; step < 4; step++) {
          yield* TestClock.adjust("15 minutes");
          yield* sweep.sweep;
        }
        assert.lengthOf(modelSets(harness), 1);
      }),
    );
  },
);

it.effect("a background model of another provider is never used", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, harness }) {
      const member = ThreadId.make("thread:other-provider");
      const suite = yield* seedWakeFor(suites, harness, {
        title: "Other provider",
        member,
        backgroundModelSelection: {
          instanceId: ProviderInstanceId.make("claude"),
          model: "opus",
        },
      });
      harness.shells.set(
        suite.coordinatorThreadId,
        shell({
          id: suite.coordinatorThreadId,
          modelSelection,
          providerInstanceId: modelSelection.instanceId,
        }),
      );

      yield* sweep.sweep;

      assert.lengthOf(dispatches(harness), 1);
      const wake = dispatches(harness)[0] as DispatchCommand;
      assert.isUndefined(wake.modelSelection);

      harness.runs.set(wake.messageId, [
        runRecord({
          messageId: wake.messageId,
          status: "completed",
          output: { outcome: "nothing", summary: "All quiet.", checked: [] },
        }),
      ]);
      yield* TestClock.adjust("15 minutes");
      yield* sweep.sweep;

      assert.lengthOf(modelSets(harness), 0);
    }),
  );
});

it.effect("no restore when the chat's model is no longer the background model", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, harness }) {
      const member = ThreadId.make("thread:model-picked");
      const suite = yield* seedWakeFor(suites, harness, {
        title: "Model picked",
        member,
        backgroundModelSelection: backgroundModel,
      });
      harness.shells.set(
        suite.coordinatorThreadId,
        shell({
          id: suite.coordinatorThreadId,
          modelSelection,
          providerInstanceId: modelSelection.instanceId,
        }),
      );

      yield* sweep.sweep;

      assert.lengthOf(dispatches(harness), 1);
      const wake = dispatches(harness)[0] as DispatchCommand;
      assert.deepEqual(wake.modelSelection, backgroundModel);

      const picked: ModelSelection = {
        instanceId: modelSelection.instanceId,
        model: "gpt-5.2",
      };
      harness.shells.set(
        suite.coordinatorThreadId,
        shell({
          id: suite.coordinatorThreadId,
          modelSelection: picked,
          providerInstanceId: picked.instanceId,
        }),
      );
      harness.runs.set(wake.messageId, [
        runRecord({
          messageId: wake.messageId,
          status: "completed",
          output: { outcome: "acted", summary: "Handled it.", checked: [] },
        }),
      ]);
      yield* TestClock.adjust("15 minutes");
      yield* sweep.sweep;

      assert.lengthOf(modelSets(harness), 0);
    }),
  );
});

it.effect("a Suite this machine does not own is never swept", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ suites, sweep, controlPlane, sql, harness }) {
      const member = ThreadId.make("thread:standby");
      const suite = yield* seedSuite(suites, {
        title: "Standby",
        members: [{ threadId: member, title: "Standby member" }],
      });
      harness.shells.set(
        member,
        shell({
          id: member,
          pendingRequest: { id: "request:standby", kind: "approval", createdAtMs: START_MS },
        }),
      );
      yield* controlPlane.installStandby({
        scopeId: suiteScopeId(suite.id),
        epoch: 2,
        ownerEnvironmentId: EnvironmentId.make("environment-owner"),
      });

      yield* sweep.sweep;
      yield* TestClock.adjust("11 minutes");
      yield* sweep.sweep;

      assert.lengthOf(dispatches(harness), 0);
      const needsYou = yield* sql<{ readonly itemId: string }>`
        SELECT item_id AS "itemId" FROM suite_needs_you WHERE suite_id = ${suite.id}
      `;
      assert.lengthOf(needsYou, 0);
      const conditions = yield* sql<{ readonly key: string }>`
        SELECT condition_key AS "key" FROM suite_wake_conditions WHERE suite_id = ${suite.id}
      `;
      assert.lengthOf(conditions, 0);
    }),
  );
});
