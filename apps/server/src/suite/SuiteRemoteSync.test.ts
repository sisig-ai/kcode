import {
  SUITE_MEMORY_MAX_ENTRIES,
  EnvironmentId,
  type ModelSelection,
  type SuiteId,
  OrchestratorMcpFailure,
  type ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { SuiteSyncToolkit } from "../mcp/toolkits/suiteSync/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SuiteWiki from "../wiki/SuiteWiki.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as SuiteKanban from "../kanban/SuiteKanban.ts";
import * as KanbanRemote from "../kanban/kanbanRemote.ts";
import type { KanbanSyncOp } from "../kanban/kanbanSync.ts";
import * as SuiteMirror from "./SuiteMirror.ts";
import * as SuiteRemoteSync from "./SuiteRemoteSync.ts";
import * as SuiteService from "./SuiteService.ts";

const environmentId = EnvironmentId.make("environment");
const linkedEnvironmentId = EnvironmentId.make("environment-linked");
const linkedThread = ThreadId.make("thread:remote");
const linkedThread2 = ThreadId.make("thread:remote-2");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

const linkSessionId = "link:session";

/**
 * What an older linked machine does with the arguments it does not know: it refuses the whole call.
 * A real older build does exactly this, so a newer home cannot send them until the peer says it can.
 */
const OLDER_PEER_REFUSAL =
  'Invalid parameters for tool \'kcode_suite_sync\': Unknown arguments "suiteGoal", "memory", "wiki", "kanban"';

/** What an older linked machine answers: no memory or wiki fields. */
const asOlderResult = (result: SuiteMirror.SuiteSyncResult): SuiteMirror.SuiteSyncResult => {
  const {
    memoryStamp: _memoryStamp,
    memoryChanged: _memoryChanged,
    memoryRefusals: _memoryRefusals,
    memoryOrigins: _memoryOrigins,
    wikiStamp: _wikiStamp,
    kanbanRevision: _kanbanRevision,
    kanbanOps: _kanbanOps,
    settledThreadIds: _settledThreadIds,
    ...rest
  } = result;
  return rest;
};

const homeOf = (suiteId: SuiteId): SuiteMirror.SuiteMirrorHome => ({
  homeEnvironmentId: environmentId,
  suiteId,
  suiteTitle: "Alpha",
  linkSessionId,
});

const makeHarness = (
  options: {
    readonly paused?: boolean;
    /** How long a call that crosses to the other machine takes, as a real one does. */
    readonly latencyMs?: number;
    /** A peer that runs the call but never applies the acknowledgements it is given. */
    readonly dropsAcks?: boolean;
    /** A peer on an older KCode, which knows nothing of the Suite's goal or memory. */
    readonly legacyPeer?: boolean;
    /** A peer that shares memory but predates refused acknowledgements. */
    readonly noRefusals?: boolean;
    /** A peer that shares memory but predates an entry's origin, so it is sent entries without one. */
    readonly noOrigins?: boolean;
    /** The linked member threads are settled on that machine. */
    readonly linkedSettled?: boolean;
  } = {},
) => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const calls: Array<SuiteMirror.SuiteSyncInput> = [];
  // Holding every call at a gate lets a test make both sides edit one artifact first.
  // Every call waits at the gate while one is held, so a test can keep both sides apart.
  let gate: Deferred.Deferred<void> | null = options.paused === true ? Deferred.makeUnsafe() : null;
  const latency = Duration.millis(options.latencyMs ?? 0);
  let failures = 0;
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];

  const projectService = Layer.mock(ProjectService.ProjectService)({
    getById: (projectId: ProjectId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(projects.find((entry) => entry.projectId === projectId)),
      ) as never,
    create: (input: { readonly projectId: ProjectId; readonly title: string }) =>
      Effect.sync(() => {
        projects.push({ projectId: input.projectId, deletedAt: null });
        return { id: input.projectId, title: input.title } as never;
      }),
  });
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: () => Effect.succeed({ sequence: 0 } as never),
    getThreadShell: (threadId: ThreadId) =>
      Effect.succeed(
        threadId === linkedThread || threadId === linkedThread2
          ? ({
              id: threadId,
              deletedAt: null,
              settledOverride: options.linkedSettled === true ? "settled" : null,
            } as never)
          : null,
      ),
  });
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  // A lease is adopted when the layer is built, so the schema is there before it.
  const controlPlaneLayer = ControlPlane.layer.pipe(
    Layer.provide(
      Layer.merge(database, Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database))),
    ),
    Layer.provide(environment),
  );
  const settings = ServerSettings.layerTest({ defaultModelSelection: modelSelection });
  const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([]),
  });
  const suitesLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-remote-sync-test",
        stateDir: "/tmp/kcode-suite-remote-sync-test/userdata",
      } as never),
    ),
    Layer.provide(settings),
    Layer.provide(projectService),
    Layer.provide(threadService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(providerRegistry),
    Layer.provide(environment),
    Layer.provide(controlPlaneLayer),
    Layer.provide(NodeServices.layer),
  );
  const wikiLayer = SuiteWiki.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        settings,
        suitesLayer,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadProjection: (() => Effect.succeed(null)) as never,
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: (() => Effect.succeedNone) as never,
        }),
        providerRegistry,
        Layer.mock(TextGeneration.TextGeneration)({
          generateAdvice: (() => Effect.succeed({ advice: "" })) as never,
        }),
        controlPlaneLayer,
      ),
    ),
  );
  const kanbanLayer = SuiteKanban.layer.pipe(
    Layer.provide(database),
    Layer.provide(suitesLayer),
    Layer.provide(controlPlaneLayer),
  );
  const mirrorLayer = SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService));
  // The other machine's `kcode_suite_sync`, run against the same mirror a real peer keeps.
  const forwardingLayer = Layer.effect(
    PeerForwarding.PeerForwarding,
    Effect.map(SuiteMirror.SuiteMirror, (mirror) =>
      PeerForwarding.PeerForwarding.of({
        call: (
          _scope: McpInvocationContext.McpInvocationScope,
          tool: typeof SuiteSyncToolkit.tools.kcode_suite_sync,
          _environmentId: EnvironmentId,
          params: SuiteMirror.SuiteSyncInput,
        ) =>
          Effect.gen(function* () {
            calls.push(params);
            yield* Effect.sleep(latency);
            let held = gate;
            while (held !== null) {
              yield* Deferred.await(held);
              held = gate;
            }
            if (failures > 0) {
              failures -= 1;
              return yield* new OrchestratorMcpFailure({
                code: "orchestration_error",
                message: `${tool.name} did not run there.`,
              });
            }
            if (
              options.legacyPeer === true &&
              (params.suiteGoal !== undefined ||
                params.memory !== undefined ||
                params.wiki !== undefined ||
                params.kanban !== undefined)
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: OLDER_PEER_REFUSAL,
              });
            }
            const dropped =
              options.dropsAcks === true
                ? {
                    ...params,
                    acks: undefined,
                    ...(params.kanban === undefined
                      ? {}
                      : { kanban: { ...params.kanban, acks: undefined } }),
                  }
                : params;
            const result = yield* mirror.sync(dropped, linkSessionId);
            let shaped = result;
            if (options.noRefusals === true) {
              const { memoryRefusals: _memoryRefusals, ...rest } = shaped;
              shaped = rest;
            }
            if (options.noOrigins === true) {
              const { memoryOrigins: _memoryOrigins, ...rest } = shaped;
              shaped = rest;
            }
            return options.legacyPeer === true ? asOlderResult(shaped) : shaped;
          }),
      } as never),
    ),
  ).pipe(Layer.provide(mirrorLayer));
  const syncLayer = SuiteRemoteSync.layer.pipe(
    Layer.provide(suitesLayer),
    Layer.provide(forwardingLayer),
    Layer.provide(environment),
    Layer.provide(controlPlaneLayer),
    Layer.provide(wikiLayer),
    Layer.provide(kanbanLayer),
    Layer.provide(database),
  );

  return {
    calls,
    failNext: (count: number) => {
      failures = count;
    },
    hold: () =>
      Effect.sync(() => {
        gate = Deferred.makeUnsafe<void>();
      }),
    release: () => {
      const held = gate;
      gate = null;
      return held === null ? Effect.void : Deferred.succeed(held, undefined);
    },
    run: <A, E>(
      body: (tools: {
        readonly suites: SuiteService.SuiteService["Service"];
        readonly mirror: SuiteMirror.SuiteMirror["Service"];
        readonly wiki: SuiteWiki.SuiteWiki["Service"];
        readonly kanban: SuiteKanban.SuiteKanban["Service"];
        readonly sql: SqlClient.SqlClient;
        readonly controlPlane: ControlPlane.ControlPlane["Service"];
      }) => Effect.Effect<A, E, SqlClient.SqlClient>,
    ) =>
      Effect.gen(function* () {
        const sync = yield* SuiteRemoteSync.SuiteRemoteSync;
        const suites = yield* SuiteService.SuiteService;
        const mirror = yield* SuiteMirror.SuiteMirror;
        const wiki = yield* SuiteWiki.SuiteWiki;
        const kanban = yield* SuiteKanban.SuiteKanban;
        const sql = yield* SqlClient.SqlClient;
        const controlPlane = yield* ControlPlane.ControlPlane;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* sync.start();
            return yield* body({ suites, mirror, wiki, kanban, sql, controlPlane });
          }),
        );
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            database,
            suitesLayer,
            mirrorLayer,
            forwardingLayer,
            syncLayer,
            wikiLayer,
            kanbanLayer,
            environment,
            controlPlaneLayer,
          ),
        ),
      ),
  };
};

/** Lets the change stream, the pair loops and the calls between them run, without real time. */
const drain = Effect.gen(function* () {
  for (let turn = 0; turn < 50; turn += 1) {
    yield* Effect.yieldNow;
    yield* TestClock.adjust("1 millis");
  }
});

const startSuite = Effect.fnUntraced(function* (suites: SuiteService.SuiteService["Service"]) {
  const suite = yield* suites.create({ title: "Alpha" });
  yield* suites.addThread({
    suiteId: suite.id,
    environmentId: linkedEnvironmentId,
    threadId: linkedThread,
    title: "Remote",
    source: "launched",
  });
  return suite;
});

/** A Suite whose Kanban prefix is PK, for the card-key assertions below. */
const startKanbanSuite = Effect.fnUntraced(function* (
  suites: SuiteService.SuiteService["Service"],
) {
  const suite = yield* suites.create({ title: "Project KCode" });
  yield* suites.addThread({
    suiteId: suite.id,
    environmentId: linkedEnvironmentId,
    threadId: linkedThread,
    title: "Remote",
    source: "launched",
  });
  return suite;
});

const seedWikiPage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly suiteId: SuiteId;
    readonly pageId: string;
    readonly slug: string;
    readonly updatedAt: string;
    readonly body: string;
  },
) =>
  sql`
    INSERT INTO wiki_pages (page_id, suite_id, slug, title, category, summary, body, revision,
                            state, compiled_through, updated_at, updated_by, created_at)
    VALUES (${input.pageId}, ${input.suiteId}, ${input.slug}, ${input.slug}, 'decisions', 'Seeded.',
            ${input.body}, 1, 'active', ${input.updatedAt}, ${input.updatedAt}, 'seed',
            ${input.updatedAt})
  `;

/** A Suite with one compiled wiki page, settled on the linked machine. */
const startWikiSuite = Effect.fnUntraced(function* (
  suites: SuiteService.SuiteService["Service"],
  wiki: SuiteWiki.SuiteWiki["Service"],
  sql: SqlClient.SqlClient,
) {
  const suite = yield* startSuite(suites);
  yield* seedWikiPage(sql, {
    suiteId: suite.id,
    pageId: "page-merge",
    slug: "merge-policy",
    updatedAt: "2026-02-01T00:00:00.000Z",
    body: "Never merge on Fridays.",
  });
  yield* wiki.setEnabled(suite.id, true);
  yield* suites.writeMemory({
    suiteId: suite.id,
    key: "merge-day",
    text: "Never merge on Fridays.",
    kind: "preference",
    threadId: suite.coordinatorThreadId,
  });
  return suite;
});

const wikiSnapshotsOf = (calls: ReadonlyArray<SuiteMirror.SuiteSyncInput>) =>
  calls.flatMap((call) =>
    call.wiki?.snapshot === undefined ? [] : [{ call, snapshot: call.wiki.snapshot }],
  );

const remoteUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const applyRemoteOpsFor = (
  tools: {
    readonly suites: SuiteService.SuiteService["Service"];
    readonly kanban: SuiteKanban.SuiteKanban["Service"];
    readonly sql: SqlClient.SqlClient;
    readonly controlPlane: ControlPlane.ControlPlane["Service"];
  },
  input: {
    readonly suiteId: SuiteId;
    readonly sourceEnvironmentId: EnvironmentId;
    readonly ops: ReadonlyArray<KanbanSyncOp>;
    readonly controlPlane?: ControlPlane.ControlPlane["Service"];
    readonly kanbanService?: SuiteKanban.SuiteKanban["Service"];
  },
) =>
  KanbanRemote.applyRemoteOps(input).pipe(
    Effect.provideService(SqlClient.SqlClient, tools.sql),
    Effect.provideService(SuiteKanban.SuiteKanban, input.kanbanService ?? tools.kanban),
    Effect.provideService(SuiteService.SuiteService, tools.suites),
    Effect.provideService(ControlPlane.ControlPlane, input.controlPlane ?? tools.controlPlane),
  );

it.effect("a settled member there arrives here as settled", () => {
  const harness = makeHarness({ linkedSettled: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites }) {
      const suite = yield* startSuite(suites);
      yield* drain;

      const loaded = yield* suites.get(suite.id);
      assert.equal(loaded.members[0]?.settled, true);
    }),
  );
});

it.effect("a peer that reports no settled members changes nothing here", () => {
  const harness = makeHarness({ legacyPeer: true, linkedSettled: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites }) {
      const suite = yield* startSuite(suites);
      yield* drain;
      yield* drain;

      const loaded = yield* suites.get(suite.id);
      assert.isFalse("settled" in (loaded.members[0] ?? {}));
    }),
  );
});

it.effect("a held call returns well before a relay drops an idle connection", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites }) {
      yield* startSuite(suites);
      yield* drain;

      const held = harness.calls.at(-1);
      assert.isDefined(held);
      assert.isAbove(held?.waitMs ?? 0, 0, "the loop holds one call open");
      assert.isAtMost(
        held?.waitMs ?? 0,
        60_000,
        "a KCode Connect relay drops an idle call at ~100 s",
      );
    }),
  );
});

it.effect("a first sync pushes the Suite's text over several calls, not one large one", () => {
  const harness = makeHarness({ latencyMs: 2 });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const largest = "x".repeat(200_000);
      const names = ["a.txt", "b.txt", "c.txt", "d.txt", "e.txt", "f.txt"];
      for (const name of names) {
        yield* suites.writeArtifact({ suiteId: suite.id, name, content: largest });
      }
      yield* drain;
      yield* drain;

      for (const call of harness.calls) {
        const pushed = (call.contents ?? []).reduce(
          (total, entry) => total + entry.content.length,
          0,
        );
        assert.isAtMost(pushed, 1_000_000, "no single call carries the whole Suite");
      }
      assert.deepStrictEqual(
        (yield* mirror.list(homeOf(suite.id))).map(({ name }) => name),
        names,
        "the names left out of one call follow in the next",
      );
    }),
  );
});

it.effect("an artifact written here appears on the linked machine", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;

      const home = homeOf(suite.id);
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name, revision }) => ({ name, revision })),
        [{ name: "plan.md", revision: 1 }],
      );
      assert.strictEqual((yield* mirror.read({ home, name: "plan.md" })).content, "# Plan");
    }),
  );
});

it.effect("a member thread's edit arrives here and its copy ends clean at this revision", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      const home = homeOf(suite.id);

      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, edited there",
        threadId: linkedThread,
      });
      yield* drain;

      const stored = yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md" });
      assert.strictEqual(stored.revision, 2);
      assert.strictEqual(stored.content, "# Plan, edited there");
      const settled = yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [linkedThread],
          artifacts: [{ name: "plan.md", revision: 2 }],
          waitMs: 0,
        },
        linkSessionId,
      );
      assert.deepStrictEqual(
        { need: settled.need, changed: settled.changed },
        { need: [], changed: [] },
        "the mirror holds the home revision and has nothing left to hand over",
      );
    }),
  );
});

it.effect("a conflict copy never overwrites a real artifact with that name", () => {
  const harness = makeHarness({ paused: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      // The copy the other machine had before the two edits moved on from revision 1.
      yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [linkedThread],
          artifacts: [{ name: "plan.md", revision: 1 }],
          contents: [
            {
              name: "plan.md",
              revision: 1,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          waitMs: 0,
        },
        linkSessionId,
      );
      // A person's own artifact, named the way a conflict copy would be.
      yield* suites.writeArtifact({
        suiteId: suite.id,
        name: "plan.md (conflict)",
        content: "# A real artifact",
      });
      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, from there",
        threadId: linkedThread,
      });
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan, here" });
      yield* harness.release();
      yield* drain;

      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md (conflict)" })).content,
        "# A real artifact",
      );
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md (conflict) 2" })).content,
        "# Plan, from there",
      );
    }),
  );
});

it.effect("two edits of one artifact keep this text and save the other beside it", () => {
  const harness = makeHarness({ paused: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      // The copy the other machine had before the two edits moved on from revision 1.
      yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [linkedThread],
          artifacts: [{ name: "plan.md", revision: 1 }],
          contents: [
            {
              name: "plan.md",
              revision: 1,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          waitMs: 0,
        },
        linkSessionId,
      );
      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, from there",
        threadId: linkedThread,
      });
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan, here" });
      yield* harness.release();
      yield* drain;

      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md" })).content,
        "# Plan, here",
      );
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md (conflict)" })).content,
        "# Plan, from there",
      );
      const mirrored = yield* mirror.read({ home, name: "plan.md" });
      assert.strictEqual(mirrored.revision, 2);
      assert.strictEqual(mirrored.content, "# Plan, here");
    }),
  );
});

it.effect("an artifact a member creates there lands here once and goes clean there", () => {
  // A real call takes a moment, and this machine writes to the Suite while it is out.
  const harness = makeHarness({ latencyMs: 2 });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      const home = homeOf(suite.id);

      yield* mirror.write({
        home,
        name: "Remote note",
        content: "from there",
        threadId: linkedThread,
      });
      yield* drain;

      const stored = yield* suites.readArtifact({ suiteId: suite.id, name: "Remote note" });
      assert.strictEqual(stored.revision, 1);
      assert.strictEqual(stored.content, "from there");
      assert.deepStrictEqual(
        (yield* suites.listArtifacts(suite.id)).map(({ name }) => name),
        ["Remote note", "plan.md"],
        "a new artifact gets no conflict copy",
      );
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name, revision }) => ({ name, revision })),
        [
          { name: "Remote note", revision: 1 },
          { name: "plan.md", revision: 1 },
        ],
        "the copy there is clean at this revision",
      );

      const settled = harness.calls.length;
      yield* drain;
      yield* drain;
      assert.strictEqual(harness.calls.length, settled, "nothing is still moving");
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "Remote note" })).revision,
        1,
        "the artifact was applied once",
      );
    }),
  );
});

it.effect("a member's delete there removes the artifact here and clears the copy there", () => {
  const harness = makeHarness({ latencyMs: 2 });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      const home = homeOf(suite.id);

      yield* mirror.delete({ home, name: "plan.md" });
      yield* drain;

      assert.deepStrictEqual(yield* suites.listArtifacts(suite.id), []);
      assert.deepStrictEqual(yield* mirror.list(home), []);
      const settled = yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [linkedThread],
          artifacts: [],
          waitMs: 0,
        },
        linkSessionId,
      );
      assert.deepStrictEqual(
        { need: settled.need, changed: settled.changed },
        { need: [], changed: [] },
        "the delete was acknowledged",
      );
    }),
  );
});

it.effect("a member's delete there does not remove an artifact this side edited since", () => {
  const harness = makeHarness({ paused: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan", content: "# Plan" });
      // The copy the other machine had before this side moved on to revision 2.
      yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [linkedThread],
          artifacts: [{ name: "plan", revision: 1 }],
          contents: [
            {
              name: "plan",
              revision: 1,
              content: "# Plan",
              updatedAt: "2026-01-01T00:00:00.000Z",
            },
          ],
          waitMs: 0,
        },
        linkSessionId,
      );
      yield* mirror.delete({ home, name: "plan" });
      yield* suites.writeArtifact({
        suiteId: suite.id,
        name: "plan",
        content: "# Plan, here 2",
      });
      yield* harness.release();
      yield* drain;

      const stored = yield* suites.readArtifact({ suiteId: suite.id, name: "plan" });
      assert.strictEqual(stored.revision, 2);
      assert.strictEqual(stored.content, "# Plan, here 2");
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name, revision }) => ({ name, revision })),
        [{ name: "plan", revision: 2 }],
        "the copy takes this side's text back instead of staying deleted",
      );
      assert.strictEqual((yield* mirror.read({ home, name: "plan" })).content, "# Plan, here 2");
      const settled = yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [linkedThread],
          artifacts: [{ name: "plan", revision: 2 }],
          waitMs: 0,
        },
        linkSessionId,
      );
      assert.deepStrictEqual(
        { need: settled.need, changed: settled.changed },
        { need: [], changed: [] },
        "the copy is clean at this revision",
      );
    }),
  );
});

it.effect("a member's edit there is not doubled into a conflict while the call is out", () => {
  const harness = makeHarness({ latencyMs: 2 });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      const home = homeOf(suite.id);

      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, edited there",
        threadId: linkedThread,
      });
      yield* drain;

      assert.deepStrictEqual(
        (yield* suites.listArtifacts(suite.id)).map(({ name, revision }) => ({ name, revision })),
        [{ name: "plan.md", revision: 2 }],
        "one revision, no conflict copy",
      );
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md" })).content,
        "# Plan, edited there",
      );
      const mirrored = yield* mirror.read({ home, name: "plan.md" });
      assert.strictEqual(mirrored.revision, 2);
      assert.strictEqual(mirrored.content, "# Plan, edited there");
    }),
  );
});

it.effect("a change that only lost a race against its own text is not a conflict", () => {
  const harness = makeHarness({ paused: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      // The copy there was missing this artifact, so the member wrote it at base revision 0 with
      // the text this Suite already holds.
      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan",
        threadId: linkedThread,
      });
      yield* harness.release();
      yield* drain;

      assert.deepStrictEqual(
        (yield* suites.listArtifacts(suite.id)).map(({ name, revision }) => ({ name, revision })),
        [{ name: "plan.md", revision: 1 }],
        "no conflict copy of the text that is already there",
      );
      const mirrored = yield* mirror.read({ home, name: "plan.md" });
      assert.strictEqual(mirrored.revision, 1);
      yield* drain;
      assert.strictEqual((yield* mirror.list(home)).length, 1);
    }),
  );
});

it.effect("a conflict copy that already holds the text is not written again", () => {
  const harness = makeHarness({ paused: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan, here" });
      yield* harness.release();
      yield* drain;

      yield* harness.hold();
      yield* suites.writeArtifact({
        suiteId: suite.id,
        name: "plan.md",
        content: "# Plan, here 2",
      });
      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, from there",
        threadId: linkedThread,
      });
      yield* harness.release();
      yield* drain;
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md (conflict)" })).revision,
        1,
      );

      yield* harness.hold();
      yield* suites.writeArtifact({
        suiteId: suite.id,
        name: "plan.md",
        content: "# Plan, here 3",
      });
      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, from there",
        threadId: linkedThread,
      });
      yield* harness.release();
      yield* drain;

      const copy = yield* suites.readArtifact({
        suiteId: suite.id,
        name: "plan.md (conflict)",
      });
      assert.strictEqual(copy.content, "# Plan, from there");
      assert.strictEqual(copy.revision, 1, "the copy is not rewritten with the same text");
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md" })).content,
        "# Plan, here 3",
      );
    }),
  );
});

it.effect(
  "a copy that never takes an acknowledgement is retried on the wait, never in a spin",
  () => {
    const harness = makeHarness({ latencyMs: 2, dropsAcks: true });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror }) {
        const suite = yield* startSuite(suites);
        const home = homeOf(suite.id);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        yield* drain;
        yield* mirror.write({
          home,
          name: "Remote note",
          content: "from there",
          threadId: linkedThread,
        });
        yield* drain;
        assert.strictEqual(
          (yield* suites.readArtifact({ suiteId: suite.id, name: "Remote note" })).revision,
          1,
        );

        const settled = harness.calls.length;
        yield* TestClock.adjust("20 seconds");
        yield* drain;
        assert.strictEqual(
          harness.calls.length,
          settled,
          "nothing is retried before the wait is over",
        );

        yield* TestClock.adjust("11 seconds");
        yield* drain;
        assert.isBelow(
          harness.calls.length - settled,
          3,
          "one retry, not a spin, because the change still was not taken there",
        );
        assert.deepStrictEqual(
          (yield* suites.listArtifacts(suite.id)).map(({ name }) => name),
          ["Remote note", "plan.md"],
          "a change that is retried is still not copied into a conflict",
        );
        assert.strictEqual(
          (yield* suites.readArtifact({ suiteId: suite.id, name: "Remote note" })).revision,
          1,
        );
      }),
    );
  },
);

it.effect("a failing call is retried after the wait and the service keeps going", () => {
  const harness = makeHarness();
  harness.failNext(2);
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      assert.deepStrictEqual(yield* mirror.list(homeOf(suite.id)), []);

      for (let retry = 0; retry < 3; retry += 1) {
        yield* TestClock.adjust("31 seconds");
        yield* drain;
      }

      assert.deepStrictEqual(
        (yield* mirror.list(homeOf(suite.id))).map(({ name }) => name),
        ["plan.md"],
      );
    }),
  );
});

it.effect(
  "archiving a Suite tells the linked machine to drop its members and stops the loop",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror }) {
        const suite = yield* startSuite(suites);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        yield* drain;
        assert.deepStrictEqual(
          yield* mirror.suiteOfThread(linkedThread),
          Option.some(homeOf(suite.id)),
        );

        yield* suites.update({ suiteId: suite.id, archived: true });
        yield* drain;

        assert.isTrue(
          harness.calls.some((call) => call.threadIds.length === 0),
          "the last call names no members",
        );
        assert.deepStrictEqual(yield* mirror.suiteOfThread(linkedThread), Option.none());

        const settled = harness.calls.length;
        yield* drain;
        assert.strictEqual(harness.calls.length, settled, "the loop stopped");
      }),
    );
  },
);

it.effect("a memory written here appears on the linked machine, with the goal", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.update({ suiteId: suite.id, goal: "Ship 1.0" });
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
        kind: "project",
      });
      yield* drain;

      const read = yield* mirror.readMemories({ home: homeOf(suite.id) });
      assert.deepStrictEqual(read.suite, { title: "Alpha", goal: "Ship 1.0" });
      assert.deepStrictEqual(
        read.entries.map(({ key, text, kind }) => ({ key, text, kind })),
        [{ key: "goal-gate", text: "The changelog is the gate.", kind: "project" }],
      );
    }),
  );
});

it.effect(
  "a memory a member writes there lands here with its author and time, and goes clean",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror }) {
        const suite = yield* startSuite(suites);
        yield* drain;
        const home = homeOf(suite.id);

        yield* mirror.writeMemory({
          home,
          key: "goal-gate",
          text: "The changelog is the gate.",
          kind: "project",
          threadId: linkedThread,
        });
        yield* drain;

        const stored = yield* suites.readMemories({ suiteId: suite.id });
        assert.deepStrictEqual(
          stored.map(({ key, text, kind, updatedByThreadId }) => ({
            key,
            text,
            kind,
            updatedByThreadId,
          })),
          [
            {
              key: "goal-gate",
              text: "The changelog is the gate.",
              kind: "project",
              updatedByThreadId: linkedThread,
            },
          ],
        );
        assert.isString(stored[0]?.updatedAt);

        const settled = yield* mirror.sync(
          {
            homeEnvironmentId: environmentId,
            suiteId: suite.id,
            suiteTitle: "Alpha",
            threadIds: [linkedThread],
            artifacts: [],
            memory: { stamp: "stamp:after" },
            waitMs: 0,
          },
          linkSessionId,
        );
        assert.deepStrictEqual(
          settled.memoryChanged,
          [],
          "the change was acknowledged and cleared",
        );
      }),
    );
  },
);

it.effect("a member's forget there removes the memory here", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
        // The Suite agent's own fact, so a member may forget it.
        threadId: suite.coordinatorThreadId,
      });
      yield* drain;

      yield* mirror.forgetMemory({ home: homeOf(suite.id), key: "goal-gate" });
      yield* drain;

      assert.deepStrictEqual(yield* suites.readMemories({ suiteId: suite.id }), []);
    }),
  );
});

it.effect(
  "an older write from there loses to a newer one here, which that machine takes back",
  () => {
    const harness = makeHarness({ paused: true });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror }) {
        const suite = yield* startSuite(suites);
        const home = homeOf(suite.id);
        // The copy there holds this text before either side writes.
        yield* mirror.sync(
          {
            homeEnvironmentId: environmentId,
            suiteId: suite.id,
            suiteTitle: "Alpha",
            threadIds: [linkedThread],
            artifacts: [],
            suiteGoal: "",
            memory: {
              stamp: "stamp:old",
              entries: [
                {
                  key: "goal-gate",
                  text: "Nowhere's text.",
                  kind: "fact",
                  updatedAt: "1970-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
              ],
            },
            waitMs: 0,
          },
          linkSessionId,
        );

        yield* mirror.writeMemory({
          home,
          key: "goal-gate",
          text: "From there.",
          threadId: linkedThread,
        });
        yield* TestClock.adjust("1 second");
        yield* suites.writeMemory({
          suiteId: suite.id,
          key: "goal-gate",
          text: "Newer here.",
        });
        yield* harness.release();
        yield* drain;

        assert.strictEqual(
          (yield* suites.readMemories({ suiteId: suite.id })).find(({ key }) => key === "goal-gate")
            ?.text,
          "Newer here.",
          "the older write from there did not overwrite this one",
        );
        assert.strictEqual(
          (yield* mirror.readMemories({ home })).entries.find(({ key }) => key === "goal-gate")
            ?.text,
          "Newer here.",
          "that machine took this text back",
        );
      }),
    );
  },
);

it.effect("a member's change to the Suite agent's preference waits here as a proposal", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
        threadId: suite.coordinatorThreadId,
      });
      yield* drain;

      yield* mirror.writeMemory({
        home,
        key: "merge-policy",
        text: "Merge any day.",
        threadId: linkedThread,
      });
      yield* drain;

      const stored = yield* suites.readMemories({ suiteId: suite.id });
      const entry = <Entry extends { readonly key: string }>(
        entries: ReadonlyArray<Entry>,
        key: string,
      ) => entries.find((candidate) => candidate.key === key);
      assert.deepStrictEqual(
        entry(stored, "merge-policy"),
        {
          key: "merge-policy",
          text: "Never merge on Fridays.",
          kind: "preference",
          origin: "owner",
          updatedAt: entry(stored, "merge-policy")?.updatedAt ?? "",
          updatedByThreadId: suite.coordinatorThreadId,
        },
        "the user's decision is unchanged",
      );
      assert.deepStrictEqual(
        entry(stored, "merge-policy-proposal"),
        {
          key: "merge-policy-proposal",
          text: "Merge any day.",
          kind: "fact",
          origin: "member",
          updatedAt: entry(stored, "merge-policy-proposal")?.updatedAt ?? "",
          updatedByThreadId: linkedThread,
        },
        "the member's change waits under the proposal key",
      );

      const there = (yield* mirror.readMemories({ home })).entries;
      assert.strictEqual(
        entry(there, "merge-policy")?.text,
        "Never merge on Fridays.",
        "the copy there holds the user's decision and the proposal beside it",
      );
      assert.strictEqual(entry(there, "merge-policy-proposal")?.text, "Merge any day.");
      assert.deepStrictEqual(
        harness.calls.flatMap((call) =>
          (call.memory?.acks ?? []).filter((ack) => ack.refused !== undefined),
        ),
        [],
        "nothing was refused: the change was kept as a proposal",
      );
    }),
  );
});

it.effect("a member there cannot forget the Suite agent's preference either", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
        threadId: suite.coordinatorThreadId,
      });
      yield* drain;

      const refused = yield* mirror
        .forgetMemory({ home, key: "merge-policy", threadId: linkedThread })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "SuiteInputError");
      assert.strictEqual(
        refused._tag === "SuiteInputError" ? refused.reason : "",
        '"merge-policy" is the user\'s decision, so a thread cannot forget it. Propose the change instead: write the reason under the key merge-policy-proposal.',
        "that machine tells the thread to propose the change instead",
      );
      yield* drain;

      const kept = (entries: ReadonlyArray<{ readonly key: string }>) =>
        entries.some(({ key }) => key === "merge-policy");
      assert.isTrue(kept(yield* suites.readMemories({ suiteId: suite.id })));
      assert.isTrue(kept((yield* mirror.readMemories({ home })).entries));
    }),
  );
});

it.effect("a member there is refused a new key once the Suite's memory is full", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      for (let index = 0; index < SUITE_MEMORY_MAX_ENTRIES; index += 1) {
        yield* suites.writeMemory({
          suiteId: suite.id,
          key: `key-${index}`,
          text: `fact ${index}`,
          // The Suite agent's own facts, so a member may update one in place rather than proposing.
          threadId: suite.coordinatorThreadId,
        });
      }
      yield* drain;

      const refused = yield* mirror
        .writeMemory({ home, key: "one-more", text: "Too many.", threadId: linkedThread })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "SuiteInputError");
      assert.include(
        refused._tag === "SuiteInputError" ? refused.reason : "",
        "Suite memory is full (200 entries).",
      );

      yield* mirror.writeMemory({
        home,
        key: "key-7",
        text: "Updated there.",
        threadId: linkedThread,
      });
      yield* drain;
      const stored = yield* suites.readMemories({ suiteId: suite.id });
      assert.lengthOf(stored, SUITE_MEMORY_MAX_ENTRIES);
      assert.strictEqual(stored.find(({ key }) => key === "key-7")?.text, "Updated there.");
    }),
  );
});

it.effect("an older linked machine is sent no memory or kanban and the loop does not spin", () => {
  const harness = makeHarness({ legacyPeer: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, kanban }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
      });
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* kanban.createCard({
        suiteId: suite.id,
        title: "Plan the release",
        actor: { role: "coordinator", threadId: suite.coordinatorThreadId },
      });
      yield* drain;
      yield* drain;

      const settled = harness.calls.length;
      yield* drain;
      assert.strictEqual(harness.calls.length, settled, "the loop is not spinning");
      assert.isBelow(harness.calls.length, 6, "the loop holds its one call");
      for (const call of harness.calls) {
        assert.isUndefined(call.suiteGoal, "no call carried the goal");
        assert.isUndefined(call.memory, "no call carried the memory");
        assert.isUndefined(call.wiki, "no call carried the wiki");
        assert.isUndefined(call.kanban, "no call carried the kanban");
      }
      assert.strictEqual(
        (yield* kanban.listCards({ suiteId: suite.id })).total,
        1,
        "the card stays on the home machine",
      );
      assert.deepStrictEqual(
        (yield* mirror.list(homeOf(suite.id))).map(({ name }) => name),
        ["plan.md"],
        "an artifact written here still reaches the older machine's copy",
      );
      assert.deepStrictEqual(
        (yield* suites.readMemories({ suiteId: suite.id })).map(({ key }) => key),
        ["goal-gate"],
      );

      yield* suites.update({ suiteId: suite.id, archived: true });
      yield* drain;
      yield* drain;
      const finalCalls = harness.calls.filter((call) => call.threadIds.length === 0);
      assert.isTrue(finalCalls.length > 0, "the final call names no members");
      for (const call of finalCalls) {
        assert.isUndefined(call.kanban, "the legacy peer's final call carries no kanban");
      }
    }),
  );
});

it.effect("a linked machine that shares memory gets it right after the first answer", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.update({ suiteId: suite.id, goal: "Ship 1.0" });
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
        kind: "project",
      });
      yield* drain;

      const first = harness.calls[0];
      assert.ok(first !== undefined);
      assert.isUndefined(first.suiteGoal, "the first call asks without the goal");
      assert.isUndefined(first.memory, "the first call asks without the memory");
      assert.strictEqual(first.waitMs, 0, "the first call answers at once");
      assert.isTrue(
        harness.calls.some((call) => call.suiteGoal !== undefined && call.memory !== undefined),
        "a later call carries the goal and the memory",
      );

      const read = yield* mirror.readMemories({ home: homeOf(suite.id) });
      assert.deepStrictEqual(read.suite, { title: "Alpha", goal: "Ship 1.0" });
      assert.deepStrictEqual(
        read.entries.map(({ key }) => key),
        ["goal-gate"],
      );
    }),
  );
});

it.effect("a failed call asks again whether that machine shares memory", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      const home = homeOf(suite.id);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
      });
      yield* drain;
      assert.deepStrictEqual(
        (yield* mirror.readMemories({ home })).entries.map(({ key }) => key),
        ["goal-gate"],
        "the memory was shared before the failure",
      );

      harness.failNext(1);
      // The held call ends on its wait, and the call after it fails and waits before retrying.
      yield* TestClock.adjust("61 seconds");
      yield* drain;

      const before = harness.calls.length;
      yield* TestClock.adjust("31 seconds");
      yield* drain;
      const retried = harness.calls[before];
      assert.ok(retried !== undefined, "the pair called again after the wait");
      assert.isUndefined(retried.suiteGoal, "the retry asks again without the goal");
      assert.isUndefined(retried.memory, "the retry asks again without the memory");
      assert.isUndefined(retried.wiki, "the retry asks again without the wiki");
      assert.strictEqual(retried.waitMs, 0, "the retry answers at once");

      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "release",
        text: "1.0 ships on the 14th.",
      });
      yield* drain;
      yield* drain;
      assert.deepStrictEqual(
        (yield* mirror.readMemories({ home })).entries.map(({ key }) => key).sort(),
        ["goal-gate", "release"],
        "the memory flows again once the pair knows the machine shares it",
      );
    }),
  );
});

it.effect.each([{ noOrigins: false }, { noOrigins: true }])(
  "a memory entry carries its origin, and none is sent to an older peer (older peer: $noOrigins)",
  ({ noOrigins }) => {
    const harness = makeHarness({ noOrigins });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror }) {
        const suite = yield* startSuite(suites);
        const home = homeOf(suite.id);
        yield* suites.writeMemory({
          suiteId: suite.id,
          key: "merge-policy",
          text: "Never merge on Fridays.",
          kind: "preference",
          threadId: suite.coordinatorThreadId,
        });
        yield* drain;

        const pushed = harness.calls
          .flatMap((call) => call.memory?.entries ?? [])
          .filter((entry) => entry.key === "merge-policy");
        assert.isAbove(pushed.length, 0, "the memory reached that machine");
        assert.strictEqual(
          pushed[0]?.origin,
          noOrigins ? undefined : "owner",
          "a peer that reads no origin is sent an entry without one",
        );
        assert.strictEqual(
          (yield* mirror.readMemories({ home })).entries.find(({ key }) => key === "merge-policy")
            ?.origin,
          noOrigins ? "coordinator" : "owner",
        );

        // The stamp the older peer echoes is the one home keeps for it, so the loop holds, not spins.
        const settled = harness.calls.length;
        yield* drain;
        assert.isAtMost(harness.calls.length - settled, 1);
      }),
    );
  },
);

it.effect.each([{ noRefusals: false }, { noRefusals: true }])(
  "a change there to a key home forgot after it was made is refused, and never comes back (older peer: $noRefusals)",
  ({ noRefusals }) => {
    const harness = makeHarness({ paused: true, noRefusals });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror }) {
        const suite = yield* startSuite(suites);
        const home = homeOf(suite.id);
        yield* suites.writeMemory({
          suiteId: suite.id,
          key: "goal-gate",
          text: "The changelog is the gate.",
          threadId: suite.coordinatorThreadId,
        });
        // The copy there holds this entry before the two sides move apart.
        yield* mirror.sync(
          {
            homeEnvironmentId: environmentId,
            suiteId: suite.id,
            suiteTitle: "Alpha",
            threadIds: [linkedThread],
            artifacts: [],
            suiteGoal: "",
            memory: {
              stamp: "stamp:one",
              entries: [
                {
                  key: "goal-gate",
                  text: "The changelog is the gate.",
                  kind: "fact",
                  origin: "coordinator",
                  updatedAt: "1970-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
              ],
            },
            waitMs: 0,
          },
          linkSessionId,
        );

        yield* TestClock.adjust("1 second");
        yield* mirror.writeMemory({
          home,
          key: "goal-gate",
          text: "From there.",
          threadId: linkedThread,
        });
        yield* TestClock.adjust("1 second");
        yield* suites.forgetMemory({ suiteId: suite.id, key: "goal-gate" });
        yield* harness.release();
        yield* drain;
        yield* drain;

        assert.deepStrictEqual(
          (yield* suites.readMemories({ suiteId: suite.id })).map(({ key }) => key),
          [],
          "the forgotten key did not come back",
        );
        assert.deepStrictEqual(
          (yield* mirror.readMemories({ home })).entries.map(({ key }) => key),
          [],
          "that machine took home's forgotten state back",
        );
        const acks = harness.calls
          .flatMap((call) => call.memory?.acks ?? [])
          .filter((ack) => ack.key === "goal-gate");
        assert.lengthOf(acks, 1);
        assert.strictEqual(
          acks[0]?.refused,
          noRefusals ? undefined : '"goal-gate" was forgotten after this change was made.',
        );
      }),
    );
  },
);

it.effect("a machine that answers a wiki stamp gets the snapshot once, then only the stamp", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, wiki, sql }) {
      const suite = yield* startWikiSuite(suites, wiki, sql);
      yield* drain;
      yield* drain;

      const sent = wikiSnapshotsOf(harness.calls).filter(({ snapshot }) => snapshot.enabled);
      assert.strictEqual(sent.length, 1, "the enabled wiki snapshot is sent once");
      const at = harness.calls.indexOf(sent[0]!.call);
      for (const call of harness.calls.slice(at + 1)) {
        assert.isDefined(call.wiki, "later calls still carry the wiki stamp");
        assert.isUndefined(call.wiki?.snapshot, "later calls carry no snapshot");
      }

      const copy = yield* mirror.readWiki(homeOf(suite.id));
      assert.isTrue(Option.isSome(copy), "the copy there holds the wiki");
      const snapshot = Option.getOrThrow(copy);
      assert.isTrue(snapshot.enabled);
      assert.deepStrictEqual(snapshot.pages.map(({ slug }) => slug).sort(), [
        "merge-policy",
        "standing-orders",
      ]);
      assert.include(
        snapshot.pages.find(({ slug }) => slug === "standing-orders")?.body ?? "",
        "Never merge on Fridays.",
        "the standing-orders page rides along",
      );
    }),
  );
});

it.effect(
  "a changed wiki stamp sends the snapshot again: a new page, owner memory, wiki off; a non-owner memory does not",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror, wiki, sql }) {
        const suite = yield* startWikiSuite(suites, wiki, sql);
        const home = homeOf(suite.id);
        yield* drain;
        yield* drain;
        const enabledCount = () =>
          wikiSnapshotsOf(harness.calls).filter(({ snapshot }) => snapshot.enabled).length;
        assert.strictEqual(enabledCount(), 1);

        yield* seedWikiPage(sql, {
          suiteId: suite.id,
          pageId: "page-release",
          slug: "release-date",
          updatedAt: "2026-03-01T00:00:00.000Z",
          body: "The release ships in June.",
        });
        yield* wiki.setEnabled(suite.id, true);
        yield* drain;
        yield* drain;
        assert.strictEqual(
          enabledCount(),
          2,
          "a new page moves the stamp, so the snapshot rides again",
        );
        assert.include(
          Option.getOrThrow(yield* mirror.readWiki(home)).pages.map(({ slug }) => slug),
          "release-date",
        );

        yield* suites.writeMemory({
          suiteId: suite.id,
          key: "release-status",
          text: "The release thread is waiting on CI.",
          kind: "project",
          threadId: suite.coordinatorThreadId,
        });
        yield* drain;
        yield* drain;
        assert.strictEqual(
          enabledCount(),
          2,
          "a non-owner memory change does not move the folded stamp, so the snapshot does not ride again",
        );
        assert.isTrue(
          (yield* mirror.readMemories({ home })).entries.some(
            ({ key }) => key === "release-status",
          ),
          "the non-owner entry itself still reaches that machine",
        );

        yield* suites.writeMemory({
          suiteId: suite.id,
          key: "merge-day",
          text: "Never merge on Fridays, ever.",
          kind: "preference",
          threadId: suite.coordinatorThreadId,
        });
        yield* drain;
        yield* drain;
        assert.strictEqual(enabledCount(), 3, "an owner memory change moves the folded stamp");
        assert.include(
          Option.getOrThrow(yield* mirror.readWiki(home)).pages.find(
            ({ slug }) => slug === "standing-orders",
          )?.body ?? "",
          "Never merge on Fridays, ever.",
        );

        yield* wiki.setEnabled(suite.id, false);
        yield* drain;
        yield* drain;
        const off = wikiSnapshotsOf(harness.calls).filter(({ snapshot }) => !snapshot.enabled);
        assert.strictEqual(off.length, 1, "turning the wiki off sends the tiny off snapshot");
        const copy = Option.getOrThrow(yield* mirror.readWiki(home));
        assert.isFalse(copy.enabled);
        assert.deepStrictEqual(copy.pages, []);
      }),
    );
  },
);

it.effect("a null wiki stamp answer makes the home side send the snapshot again", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, wiki, sql }) {
      const suite = yield* startWikiSuite(suites, wiki, sql);
      yield* drain;
      yield* drain;
      const enabledCount = () =>
        wikiSnapshotsOf(harness.calls).filter(({ snapshot }) => snapshot.enabled).length;
      assert.strictEqual(enabledCount(), 1);

      // The linked machine loses its copy, as a restart there would: its members drop.
      yield* mirror.sync(
        {
          homeEnvironmentId: environmentId,
          suiteId: suite.id,
          suiteTitle: "Alpha",
          threadIds: [],
          artifacts: [],
          waitMs: 0,
        },
        linkSessionId,
      );
      assert.deepStrictEqual(yield* mirror.readWiki(homeOf(suite.id)), Option.none());

      yield* TestClock.adjust("61 seconds");
      yield* drain;
      yield* drain;
      assert.strictEqual(enabledCount(), 2, "the null answer is answered with the snapshot");
      assert.isTrue(Option.isSome(yield* mirror.readWiki(homeOf(suite.id))));
    }),
  );
});

it.effect("a peer with no member threads here is not sent a second wiki snapshot", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, wiki, sql }) {
      const suite = yield* suites.create({ title: "Alpha" });
      yield* suites.addThread({
        suiteId: suite.id,
        environmentId: linkedEnvironmentId,
        threadId: ThreadId.make("thread:ghost-remote"),
        title: "Ghost remote",
        source: "launched",
      });
      yield* seedWikiPage(sql, {
        suiteId: suite.id,
        pageId: "page-merge",
        slug: "merge-policy",
        updatedAt: "2026-02-01T00:00:00.000Z",
        body: "Never merge on Fridays.",
      });
      yield* wiki.setEnabled(suite.id, true);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "merge-day",
        text: "Never merge on Fridays.",
        kind: "preference",
        threadId: suite.coordinatorThreadId,
      });
      yield* drain;
      yield* drain;
      const enabledCount = () =>
        wikiSnapshotsOf(harness.calls).filter(({ snapshot }) => snapshot.enabled).length;
      assert.strictEqual(enabledCount(), 1, "the snapshot is sent once");

      yield* TestClock.adjust("61 seconds");
      yield* drain;
      yield* drain;
      yield* TestClock.adjust("61 seconds");
      yield* drain;
      yield* drain;
      assert.strictEqual(
        enabledCount(),
        1,
        "a peer with no members here answers the sent stamp, so no second snapshot rides",
      );
      assert.deepStrictEqual(
        yield* mirror.readWiki(homeOf(suite.id)),
        Option.none(),
        "that machine holds no wiki copy",
      );
    }),
  );
});

it.effect("an over-budget wiki sends the newest pages and counts the rest", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, wiki, sql }) {
      const suite = yield* startSuite(suites);
      yield* seedWikiPage(sql, {
        suiteId: suite.id,
        pageId: "page-old",
        slug: "older-page",
        updatedAt: "2026-01-01T00:00:00.000Z",
        body: "o".repeat(600_000),
      });
      yield* seedWikiPage(sql, {
        suiteId: suite.id,
        pageId: "page-new",
        slug: "newest-page",
        updatedAt: "2026-03-01T00:00:00.000Z",
        body: "n".repeat(600_001),
      });
      yield* wiki.setEnabled(suite.id, true);
      yield* drain;
      yield* drain;

      const sent = wikiSnapshotsOf(harness.calls).filter(({ snapshot }) => snapshot.enabled);
      assert.strictEqual(sent.length, 1);
      assert.strictEqual(sent[0]!.snapshot.omittedPages, 1, "one page is left out and counted");
      assert.deepStrictEqual(
        sent[0]!.snapshot.pages.map(({ slug }) => slug),
        ["standing-orders", "newest-page"],
        "the newest page rides, the older one waits",
      );

      const copy = Option.getOrThrow(yield* mirror.readWiki(homeOf(suite.id)));
      assert.strictEqual(copy.omittedPages, 1);
      assert.deepStrictEqual(
        copy.pages.map(({ slug }) => slug),
        ["standing-orders", "newest-page"],
      );
    }),
  );
});

it.effect(
  "re-delivering the same remote Kanban ops applies them once and answers the same acks",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools) {
        const { suites, kanban, sql } = tools;
        const suite = yield* startSuite(suites);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        const cardId = remoteUuid(1);
        const ops: ReadonlyArray<KanbanSyncOp> = [
          {
            opId: remoteUuid(11),
            kind: "card.create",
            cardId,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:00:00.000Z",
            title: "Original",
            description: "First version",
          },
          {
            opId: remoteUuid(12),
            kind: "comment.add",
            cardId,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:01:00.000Z",
            commentId: remoteUuid(2),
            body: "Hello there",
          },
          {
            opId: remoteUuid(13),
            kind: "card.update",
            cardId,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:02:00.000Z",
            title: "Updated",
            status: "in_progress",
            position: 0,
          },
          {
            opId: remoteUuid(14),
            kind: "artifact.link",
            cardId,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:03:00.000Z",
            artifact: "plan.md",
          },
        ];
        const input = { suiteId: suite.id, sourceEnvironmentId: linkedEnvironmentId, ops };

        const first = yield* applyRemoteOpsFor(tools, input);
        const afterFirst = yield* sql<{
          readonly revision: number;
          readonly nextSeq: number;
        }>`
        SELECT kanban_revision AS "revision", kanban_next_seq AS "nextSeq"
        FROM suites WHERE suite_id = ${suite.id}
      `;
        const second = yield* applyRemoteOpsFor(tools, input);
        const afterSecond = yield* sql<{
          readonly revision: number;
          readonly nextSeq: number;
        }>`
        SELECT kanban_revision AS "revision", kanban_next_seq AS "nextSeq"
        FROM suites WHERE suite_id = ${suite.id}
      `;

        assert.strictEqual(first.length, 4);
        assert.isTrue(first.every((ack) => ack.failed === undefined));
        assert.deepStrictEqual(second, first, "a re-delivery is answered, not re-run");
        assert.strictEqual(afterFirst[0]?.nextSeq, 2, "the card sequence advanced once");
        assert.strictEqual(afterSecond[0]?.nextSeq, 2, "the re-delivery allocated no sequence");
        assert.strictEqual(afterFirst[0]?.revision, 4, "each applied op bumped the revision once");
        assert.strictEqual(
          afterSecond[0]?.revision,
          afterFirst[0]?.revision,
          "the re-delivery did not bump the revision",
        );

        const card = yield* kanban.readCard({ suiteId: suite.id, card: cardId });
        assert.strictEqual(card.title, "Updated");
        assert.strictEqual(card.status, "in_progress");
        assert.deepStrictEqual(card.artifacts, ["plan.md"]);
        assert.deepStrictEqual(
          card.comments.map(({ body, authorRole }) => ({ body, authorRole })),
          [{ body: "Hello there", authorRole: "member" }],
          "exactly one comment was stored",
        );
        assert.strictEqual((yield* kanban.listCards({ suiteId: suite.id })).total, 1);
        const applied = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM suite_kanban_applied_ops WHERE suite_id = ${suite.id}
      `;
        assert.strictEqual(applied[0]?.count, 4);
      }),
    );
  },
);

it.effect(
  "a permanent failure in the middle of a remote Kanban batch does not stop later ops",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools) {
        const { suites, kanban } = tools;
        const suite = yield* startSuite(suites);
        const cardId = remoteUuid(21);
        const acks = yield* applyRemoteOpsFor(tools, {
          suiteId: suite.id,
          sourceEnvironmentId: linkedEnvironmentId,
          ops: [
            {
              opId: remoteUuid(31),
              kind: "card.create",
              cardId,
              threadId: linkedThread,
              createdAt: "2026-01-01T00:00:00.000Z",
              title: "Batch card",
            },
            {
              opId: remoteUuid(32),
              kind: "artifact.link",
              cardId,
              threadId: linkedThread,
              createdAt: "2026-01-01T00:01:00.000Z",
              artifact: "missing.md",
            },
            {
              opId: remoteUuid(33),
              kind: "comment.add",
              cardId,
              threadId: linkedThread,
              createdAt: "2026-01-01T00:02:00.000Z",
              commentId: remoteUuid(22),
              body: "Still applied",
            },
            {
              opId: remoteUuid(34),
              kind: "card.update",
              cardId,
              threadId: linkedThread,
              createdAt: "2026-01-01T00:03:00.000Z",
              title: "Batch card updated",
            },
          ],
        });

        assert.strictEqual(acks.length, 4);
        assert.isUndefined(acks[0]?.failed);
        assert.strictEqual(acks[1]?.failed, 'No artifact named "missing.md".');
        assert.isUndefined(acks[2]?.failed, "the comment after the failure was applied");
        assert.isUndefined(acks[3]?.failed, "the update after the failure was applied");
        const card = yield* kanban.readCard({ suiteId: suite.id, card: cardId });
        assert.strictEqual(card.title, "Batch card updated");
        assert.deepStrictEqual(card.artifacts, []);
        assert.deepStrictEqual(
          card.comments.map(({ body }) => body),
          ["Still applied"],
        );
      }),
    );
  },
);

it.effect("remote Kanban ops are authorized on the home machine, whatever the op claims", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools) {
      const { suites, kanban, sql } = tools;
      const suite = yield* startSuite(suites);
      const other = yield* suites.create({ title: "Other" });
      const revisionOf = (suiteId: SuiteId) =>
        sql<{ readonly revision: number }>`
          SELECT kanban_revision AS "revision" FROM suites WHERE suite_id = ${suiteId}
        `.pipe(Effect.map((rows) => rows[0]?.revision ?? -1));
      const appliedErrorOf = (opId: string) =>
        sql<{ readonly error: string | null }>`
          SELECT error FROM suite_kanban_applied_ops WHERE op_id = ${opId}
        `.pipe(Effect.map((rows) => rows[0]?.error ?? "no row"));
      const suiteRevisionAtStart = yield* revisionOf(suite.id);
      const otherCardId = remoteUuid(41);
      yield* kanban.createCard({
        suiteId: other.id,
        id: otherCardId,
        title: "Other card",
        actor: { role: "coordinator", threadId: other.coordinatorThreadId },
      });
      const at = "2026-01-01T00:00:00.000Z";

      const stranger = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops: [
          {
            opId: remoteUuid(42),
            kind: "card.create",
            cardId: remoteUuid(43),
            threadId: "thread:stranger",
            createdAt: at,
            title: "Sneaky",
          },
        ],
      });
      assert.strictEqual(stranger[0]?.failed, "This thread is not a member of this Suite.");
      assert.strictEqual(
        yield* appliedErrorOf(remoteUuid(42)),
        "This thread is not a member of this Suite.",
        "the refusal is recorded against the op",
      );
      assert.strictEqual(
        yield* revisionOf(suite.id),
        suiteRevisionAtStart,
        "a refused op does not move the revision",
      );

      const wrongEnvironment = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: environmentId,
        ops: [
          {
            opId: remoteUuid(44),
            kind: "card.create",
            cardId: remoteUuid(45),
            threadId: linkedThread,
            createdAt: at,
            title: "Wrong machine",
          },
        ],
      });
      assert.strictEqual(
        wrongEnvironment[0]?.failed,
        "This thread is not a member of this Suite.",
        "membership is judged on the environment the op came from",
      );
      assert.strictEqual(
        yield* appliedErrorOf(remoteUuid(44)),
        "This thread is not a member of this Suite.",
      );
      assert.strictEqual(yield* revisionOf(suite.id), suiteRevisionAtStart);
      assert.strictEqual((yield* kanban.listCards({ suiteId: suite.id })).total, 0);

      const otherRevision = yield* revisionOf(other.id);
      const crossSuite = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops: [
          {
            opId: remoteUuid(46),
            kind: "card.update",
            cardId: otherCardId,
            threadId: linkedThread,
            createdAt: at,
            title: "Hijacked",
          },
        ],
      });
      assert.include(crossSuite[0]?.failed ?? "", "No Kanban card");
      assert.include(
        yield* appliedErrorOf(remoteUuid(46)),
        "No Kanban card",
        "the cross-Suite refusal is recorded",
      );
      assert.strictEqual(yield* revisionOf(suite.id), suiteRevisionAtStart);
      assert.strictEqual(
        yield* revisionOf(other.id),
        otherRevision,
        "the other Suite's revision did not move either",
      );
      assert.strictEqual(
        (yield* kanban.readCard({ suiteId: other.id, card: otherCardId })).title,
        "Other card",
        "another Suite's card is untouched",
      );

      const cardId = remoteUuid(48);
      const created = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops: [
          {
            opId: remoteUuid(47),
            kind: "card.create",
            cardId,
            threadId: linkedThread,
            createdAt: at,
            title: "Legit card",
          },
        ],
      });
      assert.isUndefined(created[0]?.failed);
      const forged = JSON.parse(
        JSON.stringify({
          opId: remoteUuid(49),
          kind: "comment.add",
          cardId,
          threadId: linkedThread,
          createdAt: at,
          commentId: remoteUuid(50),
          body: "Forged labels",
          authorRole: "user",
          suiteId: other.id,
        }),
      ) as unknown as KanbanSyncOp;
      const forgedAcks = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops: [forged],
      });
      assert.isUndefined(forgedAcks[0]?.failed, "the forged fields are ignored, not read");
      const stored = yield* kanban.readCard({ suiteId: suite.id, card: cardId });
      assert.deepStrictEqual(
        stored.comments.map(({ body, authorRole, authorThreadId }) => ({
          body,
          authorRole,
          authorThreadId,
        })),
        [{ body: "Forged labels", authorRole: "member", authorThreadId: linkedThread }],
        "the comment is stored as a member's, on this Suite",
      );
      assert.deepStrictEqual(
        (yield* kanban.readCard({ suiteId: other.id, card: otherCardId })).comments,
        [],
        "nothing landed on the Suite the forged op named",
      );

      const archived = yield* suites.create({ title: "Archived suite" });
      const archivedThread = ThreadId.make("thread:remote-archived");
      yield* suites.addThread({
        suiteId: archived.id,
        environmentId: linkedEnvironmentId,
        threadId: archivedThread,
        title: "Remote archived",
        source: "launched",
      });
      yield* suites.update({ suiteId: archived.id, archived: true });
      const archivedRevision = yield* revisionOf(archived.id);
      const archivedAcks = yield* applyRemoteOpsFor(tools, {
        suiteId: archived.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops: [
          {
            opId: remoteUuid(51),
            kind: "card.create",
            cardId: remoteUuid(52),
            threadId: archivedThread,
            createdAt: at,
            title: "Too late",
          },
        ],
      });
      assert.strictEqual(archivedAcks[0]?.failed, "This Suite is archived.");
      assert.strictEqual(
        yield* appliedErrorOf(remoteUuid(51)),
        "This Suite is archived.",
        "the archived refusal is recorded",
      );
      assert.strictEqual(
        yield* revisionOf(archived.id),
        archivedRevision,
        "the archived Suite's revision did not move",
      );
      assert.strictEqual((yield* kanban.listCards({ suiteId: archived.id })).total, 0);
    }),
  );
});

it.effect(
  "a Kanban snapshot carries order, links, newest comments, counts and the revision it was read at",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools) {
        const { suites, kanban, sql } = tools;
        const suite = yield* startSuite(suites);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "a.md", content: "A" });
        yield* suites.writeArtifact({ suiteId: suite.id, name: "b.md", content: "B" });
        const actor = { role: "coordinator", threadId: suite.coordinatorThreadId } as const;
        const oldCard = yield* kanban.createCard({
          suiteId: suite.id,
          title: "Old done",
          status: "done",
          actor,
        });
        const newCard = yield* kanban.createCard({
          suiteId: suite.id,
          title: "New todo",
          status: "todo",
          actor,
        });
        const archivedCard = yield* kanban.createCard({
          suiteId: suite.id,
          title: "Archived newest",
          status: "todo",
          actor,
        });
        yield* kanban.updateCard({
          suiteId: suite.id,
          card: archivedCard.id,
          archived: true,
          actor,
        });
        yield* sql`
          UPDATE suite_kanban_cards SET updated_at = '2026-02-01T00:00:00.000Z'
          WHERE suite_id = ${suite.id} AND id = ${oldCard.id}
        `;
        yield* sql`
          UPDATE suite_kanban_cards SET updated_at = '2026-03-01T00:00:00.000Z'
          WHERE suite_id = ${suite.id} AND id = ${newCard.id}
        `;
        yield* sql`
          UPDATE suite_kanban_cards SET updated_at = '2026-04-01T00:00:00.000Z'
          WHERE suite_id = ${suite.id} AND id = ${archivedCard.id}
        `;
        for (const name of ["b.md", "a.md"]) {
          yield* sql`
            INSERT INTO suite_kanban_card_artifacts (
              suite_id, card_id, artifact_name, created_at, created_by_thread_id
            ) VALUES (${suite.id}, ${newCard.id}, ${name}, '2026-01-01T00:00:00.000Z', ${linkedThread})
          `;
        }
        for (let index = 0; index < 205; index += 1) {
          yield* sql`
            INSERT INTO suite_kanban_comments (
              id, suite_id, card_id, body, author_role, author_thread_id, created_at
            ) VALUES (
              ${`comment-${index}`}, ${suite.id}, ${newCard.id}, ${`Comment ${index}`}, 'member',
              ${linkedThread}, ${`2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`}
            )
          `;
        }
        yield* sql`
          INSERT INTO suite_kanban_comments (
            id, suite_id, card_id, body, author_role, author_thread_id, created_at
          ) VALUES (
            'comment-old', ${suite.id}, ${oldCard.id}, 'Old note', 'coordinator', NULL,
            '2026-02-01T00:00:00.000Z'
          )
        `;
        const suiteRow = yield* sql<{
          readonly prefix: string;
          readonly revision: number;
        }>`
          SELECT kanban_prefix AS "prefix", kanban_revision AS "revision"
          FROM suites WHERE suite_id = ${suite.id}
        `;
        const build = (budget: number) =>
          KanbanRemote.buildKanbanSnapshot(suite.id, budget).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
          );

        const full = yield* build(1_000_000);
        assert.strictEqual(full.prefix, suiteRow[0]?.prefix);
        assert.strictEqual(
          full.revision,
          suiteRow[0]?.revision,
          "the snapshot carries its revision",
        );
        assert.deepStrictEqual(
          full.snapshot.cards.map((card) => card.id),
          [newCard.id, oldCard.id, archivedCard.id],
          "non-archived cards first, newest first within each group",
        );
        assert.strictEqual(full.snapshot.omittedCards, 0);
        const newest = full.snapshot.cards[0];
        assert.deepStrictEqual(newest?.artifacts, ["a.md", "b.md"], "links ride in name order");
        assert.strictEqual(newest?.commentCount, 205, "the true comment total rides along");
        assert.strictEqual(newest?.comments.length, 200, "only the newest 200 comments ride");
        assert.strictEqual(
          newest?.comments[0]?.id,
          "comment-5",
          "the oldest kept comment is fifth",
        );
        assert.strictEqual(
          newest?.comments.at(-1)?.id,
          "comment-204",
          "the newest comment is last, in ascending order",
        );
        assert.strictEqual(full.snapshot.cards[1]?.commentCount, 1);

        const costs = full.snapshot.cards.map((card) => JSON.stringify(card).length);
        const firstOnly = yield* build(costs[0] ?? 0);
        assert.deepStrictEqual(
          firstOnly.snapshot.cards.map((card) => card.id),
          [newCard.id],
          "a budget that fits one card keeps one",
        );
        assert.strictEqual(firstOnly.snapshot.omittedCards, 2);
        const twoCards = yield* build((costs[0] ?? 0) + (costs[1] ?? 0));
        assert.deepStrictEqual(
          twoCards.snapshot.cards.map((card) => card.id),
          [newCard.id, oldCard.id],
        );
        assert.strictEqual(twoCards.snapshot.omittedCards, 1);
        const tiny = yield* build(1);
        assert.deepStrictEqual(
          tiny.snapshot.cards.map((card) => card.id),
          [newCard.id],
          "the first card always rides, even over budget",
        );
        assert.strictEqual(tiny.snapshot.omittedCards, 2);
      }),
    );
  },
);

it.effect(
  "a peer that answers a null Kanban revision is sent the snapshot once, and a failed call asks again without kanban",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, kanban, sql }) {
        const suite = yield* startSuite(suites);
        yield* kanban.createCard({
          suiteId: suite.id,
          title: "Snapshot card",
          actor: { role: "coordinator", threadId: suite.coordinatorThreadId },
        });
        yield* drain;
        yield* drain;

        assert.isUndefined(harness.calls[0]?.kanban, "the first call asks without kanban");
        const snapshotCalls = harness.calls.filter((call) => call.kanban?.snapshot !== undefined);
        assert.strictEqual(snapshotCalls.length, 1, "the snapshot is sent once");
        const sent = snapshotCalls[0]!.kanban!;
        const suiteRow = yield* sql<{
          readonly prefix: string;
          readonly revision: number;
        }>`
          SELECT kanban_prefix AS "prefix", kanban_revision AS "revision"
          FROM suites WHERE suite_id = ${suite.id}
        `;
        assert.strictEqual(sent.revision, suiteRow[0]?.revision);
        assert.strictEqual(sent.prefix, suiteRow[0]?.prefix);
        assert.deepStrictEqual(
          sent.snapshot?.cards.map((card) => card.title),
          ["Snapshot card"],
        );
        assert.strictEqual(sent.snapshot?.omittedCards, 0);

        harness.failNext(1);
        // The held call ends on its wait, and the call after it fails and waits before retrying.
        yield* TestClock.adjust("61 seconds");
        yield* drain;

        const before = harness.calls.length;
        yield* TestClock.adjust("31 seconds");
        yield* drain;
        const retried = harness.calls[before];
        assert.ok(retried !== undefined, "the pair called again after the wait");
        assert.isUndefined(retried.kanban, "the retry asks again without kanban");
        assert.strictEqual(retried.waitMs, 0, "the retry answers at once");

        yield* drain;
        assert.isTrue(
          harness.calls
            .slice(before + 1)
            .some(
              (call) =>
                call.kanban !== undefined &&
                call.kanban.snapshot === undefined &&
                call.kanban.revision === suiteRow[0]?.revision,
            ),
          "once the peer answers its revision again, later calls carry kanban without a snapshot",
        );
        assert.strictEqual(
          harness.calls.filter((call) => call.kanban?.snapshot !== undefined).length,
          1,
          "the snapshot was sent once in all",
        );
      }),
    );
  },
);

/** Runs a mirror Kanban write past its ack wait, for a machine that is not answering. */
const awaitPending = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* drain;
    yield* TestClock.adjust("3 seconds");
    return yield* Fiber.join(fiber);
  });

const outboxCountOf = (sql: SqlClient.SqlClient, state?: string) =>
  Effect.gen(function* () {
    const rows =
      state === undefined
        ? yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS "count" FROM suite_kanban_outbox
          `
        : yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS "count" FROM suite_kanban_outbox WHERE state = ${state}
          `;
    return rows[0]?.count ?? 0;
  });

it.effect(
  "a linked member creates a card and edits, comments and links it on both machines",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
        const suite = yield* startKanbanSuite(suites);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        yield* drain;
        yield* drain;
        const home = homeOf(suite.id);
        assert.isTrue(yield* mirror.kanban.shared(home), "the board is shared here");

        const created = yield* mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          title: "Ship it",
          description: "First version",
          status: "todo",
        });
        assert.strictEqual(created.cardKey, "PK-001");
        assert.isTrue(created.created);
        assert.isUndefined(created.pending);
        const creatorRows = yield* sql<{ readonly createdBy: string | null }>`
        SELECT created_by_thread_id AS "createdBy" FROM suite_kanban_cards
        WHERE suite_id = ${suite.id} AND id = ${created.id}
      `;
        assert.strictEqual(creatorRows[0]?.createdBy, linkedThread);

        const retitled = yield* mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          card: "PK-001",
          title: "Ship it now",
        });
        assert.strictEqual(retitled.cardKey, "PK-001");
        assert.strictEqual(retitled.title, "Ship it now");
        assert.isFalse(retitled.created);

        const moved = yield* mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          card: "PK-001",
          status: "in_progress",
          position: 0,
        });
        assert.strictEqual(moved.status, "in_progress");

        const commented = yield* mirror.kanban.comment({
          home,
          threadId: linkedThread,
          card: "PK-001",
          body: "Started work",
        });
        assert.strictEqual(commented.cardKey, "PK-001");
        assert.strictEqual(commented.authorRole, "member");
        assert.isUndefined(commented.pending);

        const linked = yield* mirror.kanban.link({
          home,
          threadId: linkedThread,
          card: "PK-001",
          artifact: "plan.md",
          linked: true,
        });
        assert.deepStrictEqual(linked.artifacts, ["plan.md"]);
        assert.strictEqual(linked.cardKey, "PK-001");

        const mirrored = yield* mirror.kanban.read({
          home,
          threadId: linkedThread,
          card: "PK-001",
          commentLimit: 50,
          commentOffset: 0,
        });
        const homeCard = yield* kanban.readCard({ suiteId: suite.id, card: "PK-001" });
        assert.strictEqual(mirrored.title, homeCard.title);
        assert.strictEqual(mirrored.status, homeCard.status);
        assert.deepStrictEqual([...mirrored.artifacts], [...homeCard.artifacts]);
        assert.deepStrictEqual(
          mirrored.comments.map(({ body, authorRole, authorThreadId }) => ({
            body,
            authorRole,
            authorThreadId,
          })),
          homeCard.comments.map(({ body, authorRole, authorThreadId }) => ({
            body,
            authorRole,
            authorThreadId,
          })),
        );
        assert.deepStrictEqual(
          homeCard.comments.map(({ authorRole }) => authorRole),
          ["member"],
        );

        const listed = yield* mirror.kanban.list({
          home,
          threadId: linkedThread,
          limit: 50,
          offset: 0,
        });
        assert.strictEqual(listed.total, 1);
        assert.strictEqual(listed.cards[0]?.cardKey, "PK-001");
        assert.strictEqual(listed.cards[0]?.artifactCount, 1);
      }),
    );
  },
);

it.effect(
  "an offline linked member's card, comment and link drain in order after reconnect",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
        const suite = yield* startKanbanSuite(suites);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        yield* drain;
        yield* drain;
        const home = homeOf(suite.id);
        assert.isTrue(yield* mirror.kanban.shared(home));

        yield* harness.hold();
        const cardId = remoteUuid(71);
        const created = yield* awaitPending(
          mirror.kanban.upsert({
            home,
            threadId: linkedThread,
            id: cardId,
            title: "Offline card",
            description: "Made offline",
          }),
        );
        assert.strictEqual(created.id, cardId);
        assert.strictEqual(created.cardKey, null);
        assert.isTrue(created.pending);

        const commented = yield* awaitPending(
          mirror.kanban.comment({
            home,
            threadId: linkedThread,
            card: cardId,
            body: "Offline note",
          }),
        );
        assert.isTrue(commented.pending);
        assert.strictEqual(commented.cardKey, null);

        const linked = yield* awaitPending(
          mirror.kanban.link({
            home,
            threadId: linkedThread,
            card: cardId,
            artifact: "plan.md",
            linked: true,
          }),
        );
        assert.isTrue(linked.pending);
        assert.deepStrictEqual([...linked.artifacts], ["plan.md"]);

        const pendingRead = yield* mirror.kanban.read({
          home,
          threadId: linkedThread,
          card: cardId,
          commentLimit: 50,
          commentOffset: 0,
        });
        assert.strictEqual(pendingRead.cardKey, null);
        assert.isTrue(pendingRead.pending);
        assert.strictEqual(pendingRead.title, "Offline card");

        assert.strictEqual(yield* outboxCountOf(sql, "pending"), 3);

        yield* harness.release();
        yield* drain;
        yield* drain;
        yield* drain;

        const homeCard = yield* kanban.readCard({ suiteId: suite.id, card: cardId });
        assert.strictEqual(homeCard.cardKey, "PK-001");
        assert.deepStrictEqual(
          homeCard.comments.map(({ body }) => body),
          ["Offline note"],
        );
        assert.deepStrictEqual([...homeCard.artifacts], ["plan.md"]);

        const mirrored = yield* mirror.kanban.read({
          home,
          threadId: linkedThread,
          card: cardId,
          commentLimit: 50,
          commentOffset: 0,
        });
        assert.strictEqual(mirrored.cardKey, "PK-001");
        assert.isUndefined(mirrored.pending);
        assert.deepStrictEqual(
          mirrored.comments.map(({ body }) => body),
          ["Offline note"],
        );
        assert.deepStrictEqual([...mirrored.artifacts], ["plan.md"]);
        assert.strictEqual(yield* outboxCountOf(sql), 0, "the outbox drained");
      }),
    );
  },
);

it.effect("dropped Kanban acknowledgements re-deliver the ops without applying them twice", () => {
  const harness = makeHarness({ dropsAcks: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
      const suite = yield* startKanbanSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      yield* drain;
      const home = homeOf(suite.id);
      assert.isTrue(yield* mirror.kanban.shared(home));

      const cardId = remoteUuid(81);
      const created = yield* awaitPending(
        mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          id: cardId,
          title: "Dropped ack card",
        }),
      );
      // The acknowledgement was dropped, but the snapshot already carried the card and its key,
      // so the create answers confirmed: no pending, and the property is carried by the key.
      assert.isUndefined(created.pending);
      assert.strictEqual(created.cardKey, "PK-001");
      const commented = yield* awaitPending(
        mirror.kanban.comment({
          home,
          threadId: linkedThread,
          card: cardId,
          body: "Once only",
        }),
      );
      // A comment whose acknowledgement was dropped stays pending: its write is not confirmed.
      assert.isTrue(commented.pending);
      assert.strictEqual(commented.cardKey, "PK-001");
      yield* drain;
      yield* TestClock.adjust("31 seconds");
      yield* drain;
      yield* TestClock.adjust("31 seconds");
      yield* drain;

      assert.strictEqual((yield* kanban.listCards({ suiteId: suite.id })).total, 1);
      const card = yield* kanban.readCard({ suiteId: suite.id, card: cardId });
      assert.deepStrictEqual(
        card.comments.map(({ body }) => body),
        ["Once only"],
        "exactly one comment was stored",
      );
      const suiteRows = yield* sql<{
        readonly revision: number;
        readonly nextSeq: number;
      }>`
        SELECT kanban_revision AS "revision", kanban_next_seq AS "nextSeq"
        FROM suites WHERE suite_id = ${suite.id}
      `;
      assert.strictEqual(suiteRows[0]?.nextSeq, 2, "the sequence advanced once");
      assert.strictEqual(suiteRows[0]?.revision, 2, "re-deliveries bumped nothing");
    }),
  );
});

it.effect(
  "a refused link reaches its caller online and its thread in the list note offline",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
        const suite = yield* startKanbanSuite(suites);
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        yield* drain;
        yield* drain;
        const home = homeOf(suite.id);

        const created = yield* mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          title: "Batch card",
        });
        assert.strictEqual(created.cardKey, "PK-001");

        const refused = yield* Effect.flip(
          mirror.kanban.link({
            home,
            threadId: linkedThread,
            card: "PK-001",
            artifact: "missing.md",
            linked: true,
          }),
        );
        assert.strictEqual(refused._tag, "SuiteInputError");
        assert.strictEqual(
          refused._tag === "SuiteInputError" ? refused.reason : "",
          'No artifact named "missing.md".',
        );
        assert.strictEqual(yield* outboxCountOf(sql), 0, "the caller took the refusal");

        yield* harness.hold();
        const linkFiber = yield* Effect.forkChild(
          mirror.kanban.link({
            home,
            threadId: linkedThread,
            card: "PK-001",
            artifact: "missing2.md",
            linked: true,
          }),
        );
        yield* drain;
        const commentFiber = yield* Effect.forkChild(
          mirror.kanban.comment({
            home,
            threadId: linkedThread,
            card: "PK-001",
            body: "Still applied",
          }),
        );
        yield* drain;
        yield* TestClock.adjust("3 seconds");
        assert.isTrue((yield* Fiber.join(linkFiber)).pending);
        assert.isTrue((yield* Fiber.join(commentFiber)).pending);

        yield* harness.release();
        yield* drain;
        yield* drain;
        yield* drain;

        const card = yield* kanban.readCard({ suiteId: suite.id, card: "PK-001" });
        assert.deepStrictEqual(
          card.comments.map(({ body }) => body),
          ["Still applied"],
          "the valid comment in the batch was applied",
        );
        assert.deepStrictEqual([...card.artifacts], []);
        assert.strictEqual(yield* outboxCountOf(sql, "pending"), 0);
        assert.strictEqual(yield* outboxCountOf(sql, "failed"), 1);

        const listed = yield* mirror.kanban.list({
          home,
          threadId: linkedThread,
          limit: 50,
          offset: 0,
        });
        assert.include(
          listed.note ?? "",
          'The Suite\'s own machine refused: No artifact named "missing2.md".',
        );
        assert.strictEqual(yield* outboxCountOf(sql), 0, "the refusal was reported once");
        const again = yield* mirror.kanban.list({
          home,
          threadId: linkedThread,
          limit: 50,
          offset: 0,
        });
        assert.isUndefined(again.note);
      }),
    );
  },
);

it.effect(
  "a retryable home failure acks nothing and the next delivery applies the ops in order",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools) {
        const { suites, kanban, sql } = tools;
        const suite = yield* startKanbanSuite(suites);
        let failuresLeft = 1;
        const flakyKanban: typeof kanban = {
          ...kanban,
          createCard: (input) =>
            Effect.suspend(() => {
              if (failuresLeft > 0) {
                failuresLeft -= 1;
                return Effect.fail(
                  new SuiteService.SuiteStoreError({
                    operation: "create",
                    cause: new Error("store down"),
                  }),
                );
              }
              return kanban.createCard(input);
            }),
        };
        const applyFlaky = (ops: ReadonlyArray<KanbanSyncOp>) =>
          KanbanRemote.applyRemoteOps({
            suiteId: suite.id,
            sourceEnvironmentId: linkedEnvironmentId,
            ops,
          }).pipe(
            Effect.provideService(SqlClient.SqlClient, sql),
            Effect.provideService(SuiteKanban.SuiteKanban, flakyKanban),
            Effect.provideService(SuiteService.SuiteService, suites),
            Effect.provideService(ControlPlane.ControlPlane, tools.controlPlane),
          );
        const firstId = remoteUuid(91);
        const secondId = remoteUuid(92);
        const ops: ReadonlyArray<KanbanSyncOp> = [
          {
            opId: remoteUuid(93),
            kind: "card.create",
            cardId: firstId,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:00:00.000Z",
            title: "First",
          },
          {
            opId: remoteUuid(94),
            kind: "card.create",
            cardId: secondId,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:01:00.000Z",
            title: "Second",
          },
        ];

        const firstAcks = yield* applyFlaky(ops);
        assert.deepStrictEqual(firstAcks, [], "a retryable failure acks no op");
        assert.strictEqual((yield* kanban.listCards({ suiteId: suite.id })).total, 0);
        const appliedRows = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM suite_kanban_applied_ops WHERE suite_id = ${suite.id}
      `;
        assert.strictEqual(appliedRows[0]?.count, 0);

        const secondAcks = yield* applyRemoteOpsFor(tools, {
          suiteId: suite.id,
          sourceEnvironmentId: linkedEnvironmentId,
          ops,
        });
        assert.strictEqual(secondAcks.length, 2);
        assert.deepStrictEqual(
          secondAcks.map((ack) => ack.card?.cardKey),
          ["PK-001", "PK-002"],
          "the ops applied in order",
        );
        assert.strictEqual(
          (yield* kanban.readCard({ suiteId: suite.id, card: firstId })).title,
          "First",
        );
        assert.strictEqual(
          (yield* kanban.readCard({ suiteId: suite.id, card: secondId })).title,
          "Second",
        );
      }),
    );
  },
);

it.effect("two linked writers and a home edit converge on both copies and the revision", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
      const suite = yield* suites.create({ title: "Project KCode" });
      yield* suites.addThread({
        suiteId: suite.id,
        environmentId: linkedEnvironmentId,
        threadId: linkedThread,
        title: "Remote one",
        source: "launched",
      });
      yield* suites.addThread({
        suiteId: suite.id,
        environmentId: linkedEnvironmentId,
        threadId: linkedThread2,
        title: "Remote two",
        source: "launched",
      });
      const actor = { role: "coordinator", threadId: suite.coordinatorThreadId } as const;
      yield* kanban.createCard({ suiteId: suite.id, title: "Original", actor });
      yield* drain;
      yield* drain;
      const home = homeOf(suite.id);
      assert.isTrue(yield* mirror.kanban.shared(home));

      yield* mirror.kanban.upsert({
        home,
        threadId: linkedThread,
        card: "PK-001",
        title: "From writer one",
      });
      yield* mirror.kanban.upsert({
        home,
        threadId: linkedThread2,
        card: "PK-001",
        status: "blocked",
        position: 0,
      });
      yield* kanban.updateCard({
        suiteId: suite.id,
        card: "PK-001",
        title: "From home",
        status: "done",
        actor,
      });
      yield* drain;
      yield* drain;
      yield* drain;

      const homeCard = yield* kanban.readCard({ suiteId: suite.id, card: "PK-001" });
      const mirrored = yield* mirror.kanban.read({
        home,
        threadId: linkedThread,
        card: "PK-001",
        commentLimit: 50,
        commentOffset: 0,
      });
      assert.strictEqual(homeCard.title, "From home");
      assert.strictEqual(mirrored.title, homeCard.title);
      assert.strictEqual(mirrored.status, homeCard.status);
      const suiteRows = yield* sql<{ readonly revision: number }>`
        SELECT kanban_revision AS "revision" FROM suites WHERE suite_id = ${suite.id}
      `;
      const boardRows = yield* sql<{ readonly revision: number | null }>`
        SELECT revision FROM suite_mirror_kanban_boards
        WHERE home_environment_id = ${environmentId}
          AND suite_id = ${suite.id}
          AND link_session_id = ${linkSessionId}
      `;
      assert.strictEqual(boardRows[0]?.revision, suiteRows[0]?.revision);
    }),
  );
});

it.effect("the 201st pending Kanban write is refused and nothing is inserted", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
      const suite = yield* startKanbanSuite(suites);
      const card = yield* kanban.createCard({
        suiteId: suite.id,
        title: "Full outbox card",
        actor: { role: "coordinator", threadId: suite.coordinatorThreadId },
      });
      yield* drain;
      yield* drain;
      const home = homeOf(suite.id);
      assert.isTrue(yield* mirror.kanban.shared(home));

      for (let index = 0; index < 200; index += 1) {
        const op: KanbanSyncOp = {
          opId: remoteUuid(1000 + index),
          kind: "comment.add",
          cardId: card.id,
          threadId: linkedThread,
          createdAt: "2026-01-01T00:00:00.000Z",
          commentId: remoteUuid(2000 + index),
          body: `Queued ${index}`,
        };
        yield* sql`
          INSERT INTO suite_kanban_outbox (
            op_id, home_environment_id, suite_id, link_session_id, kind, card_id, thread_id,
            payload_json, created_at
          ) VALUES (
            ${op.opId}, ${environmentId}, ${suite.id}, ${linkSessionId}, ${op.kind}, ${card.id},
            ${linkedThread}, ${JSON.stringify(op)}, ${op.createdAt}
          )
        `;
      }
      assert.strictEqual(yield* outboxCountOf(sql, "pending"), 200);

      const refused = yield* Effect.flip(
        mirror.kanban.comment({
          home,
          threadId: linkedThread,
          card: "PK-001",
          body: "One too many",
        }),
      );
      assert.strictEqual(refused._tag, "SuiteInputError");
      assert.strictEqual(
        refused._tag === "SuiteInputError" ? refused.reason : "",
        "The Suite's own machine has not taken the last 200 Kanban changes from this machine, so this one was not queued. Try again when it is connected.",
      );
      assert.strictEqual(yield* outboxCountOf(sql, "pending"), 200);
    }),
  );
});

const kanbanRevisionOf = (sql: SqlClient.SqlClient, suiteId: SuiteId) =>
  sql<{ readonly revision: number }>`
    SELECT kanban_revision AS "revision" FROM suites WHERE suite_id = ${suiteId}
  `.pipe(Effect.map((rows) => rows[0]?.revision ?? -1));

const appliedCountOf = (sql: SqlClient.SqlClient, suiteId: SuiteId) =>
  sql<{ readonly count: number }>`
    SELECT COUNT(*) AS "count" FROM suite_kanban_applied_ops WHERE suite_id = ${suiteId}
  `.pipe(Effect.map((rows) => rows[0]?.count ?? -1));

it.effect(
  "a Kanban op whose applied record cannot be written applies nothing and applies once when retried",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* (tools) {
        const { suites, kanban, sql } = tools;
        const suite = yield* startKanbanSuite(suites);
        const card = yield* kanban.createCard({
          suiteId: suite.id,
          title: "Original",
          actor: { role: "coordinator", threadId: suite.coordinatorThreadId },
        });
        const revisionBefore = yield* kanbanRevisionOf(sql, suite.id);
        yield* sql`
          CREATE TRIGGER suite_kanban_record_block
          BEFORE INSERT ON suite_kanban_applied_ops
          BEGIN SELECT RAISE(ABORT, 'record blocked'); END
        `;
        const ops: ReadonlyArray<KanbanSyncOp> = [
          {
            opId: remoteUuid(3001),
            kind: "card.update",
            cardId: card.id,
            threadId: linkedThread,
            createdAt: "2026-01-01T00:00:00.000Z",
            title: "Changed",
          },
        ];

        const blocked = yield* applyRemoteOpsFor(tools, {
          suiteId: suite.id,
          sourceEnvironmentId: linkedEnvironmentId,
          ops,
        });
        assert.deepStrictEqual(blocked, [], "the op got no acknowledgement");
        assert.strictEqual(
          (yield* kanban.readCard({ suiteId: suite.id, card: card.id })).title,
          "Original",
          "the update is not visible after the rollback",
        );
        assert.strictEqual(yield* kanbanRevisionOf(sql, suite.id), revisionBefore);
        assert.strictEqual(yield* appliedCountOf(sql, suite.id), 0);

        yield* sql`DROP TRIGGER suite_kanban_record_block`;
        const applied = yield* applyRemoteOpsFor(tools, {
          suiteId: suite.id,
          sourceEnvironmentId: linkedEnvironmentId,
          ops,
        });
        assert.strictEqual(applied.length, 1);
        assert.isUndefined(applied[0]?.failed);
        assert.strictEqual(
          (yield* kanban.readCard({ suiteId: suite.id, card: card.id })).title,
          "Changed",
        );
        assert.strictEqual(yield* kanbanRevisionOf(sql, suite.id), revisionBefore + 1);
        assert.strictEqual(yield* appliedCountOf(sql, suite.id), 1, "applied exactly once");

        const again = yield* applyRemoteOpsFor(tools, {
          suiteId: suite.id,
          sourceEnvironmentId: linkedEnvironmentId,
          ops,
        });
        assert.deepStrictEqual(again, applied, "a re-delivery is answered, not re-run");
        assert.strictEqual(yield* kanbanRevisionOf(sql, suite.id), revisionBefore + 1);
      }),
    );
  },
);

it.effect("Kanban ops wait unrecorded while this machine does not own the Suite", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools) {
      const { suites, kanban, sql } = tools;
      const suite = yield* startKanbanSuite(suites);
      let owned = false;
      const fakeControlPlane: ControlPlane.ControlPlane["Service"] = {
        ...tools.controlPlane,
        isOwnedHere: () => Effect.succeed(owned),
      };
      const cardId = remoteUuid(3101);
      const ops: ReadonlyArray<KanbanSyncOp> = [
        {
          opId: remoteUuid(3102),
          kind: "card.create",
          cardId,
          threadId: linkedThread,
          createdAt: "2026-01-01T00:00:00.000Z",
          title: "Waiting card",
        },
        {
          opId: remoteUuid(3103),
          kind: "comment.add",
          cardId,
          threadId: linkedThread,
          createdAt: "2026-01-01T00:01:00.000Z",
          commentId: remoteUuid(3104),
          body: "Later",
        },
      ];

      const refused = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops,
        controlPlane: fakeControlPlane,
      });
      assert.deepStrictEqual(refused, [], "no acknowledgements without the lease");
      assert.strictEqual(yield* appliedCountOf(sql, suite.id), 0, "nothing was recorded");
      assert.strictEqual((yield* kanban.listCards({ suiteId: suite.id })).total, 0);

      owned = true;
      const applied = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops,
        controlPlane: fakeControlPlane,
      });
      assert.strictEqual(applied.length, 2);
      assert.isTrue(
        applied.every((ack) => ack.failed === undefined),
        "the ops apply in order",
      );
      assert.strictEqual(applied[0]?.card?.cardKey, "PK-001");
      assert.isString(applied[1]?.commentCreatedAt);
      assert.strictEqual(yield* appliedCountOf(sql, suite.id), 2);
      assert.deepStrictEqual(
        (yield* kanban.readCard({ suiteId: suite.id, card: cardId })).comments.map(
          ({ body }) => body,
        ),
        ["Later"],
      );
    }),
  );
});

it.effect("a read-only refusal from the Kanban service is retryable and records nothing", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* (tools) {
      const { suites, kanban, sql } = tools;
      const suite = yield* startKanbanSuite(suites);
      const readOnlyKanban: SuiteKanban.SuiteKanban["Service"] = {
        ...kanban,
        createCard: () =>
          Effect.fail(
            new SuiteService.SuiteReadOnlyError({
              suiteId: suite.id,
              ownerEnvironmentId: linkedEnvironmentId,
              message: "This Suite is read-only here.",
            }),
          ),
      };
      const ops: ReadonlyArray<KanbanSyncOp> = [
        {
          opId: remoteUuid(3201),
          kind: "card.create",
          cardId: remoteUuid(3202),
          threadId: linkedThread,
          createdAt: "2026-01-01T00:00:00.000Z",
          title: "Read-only card",
        },
      ];

      const refused = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops,
        kanbanService: readOnlyKanban,
      });
      assert.deepStrictEqual(refused, [], "a read-only refusal gets no acknowledgement");
      assert.strictEqual(yield* appliedCountOf(sql, suite.id), 0, "nothing was recorded");
      assert.strictEqual((yield* kanban.listCards({ suiteId: suite.id })).total, 0);

      const applied = yield* applyRemoteOpsFor(tools, {
        suiteId: suite.id,
        sourceEnvironmentId: linkedEnvironmentId,
        ops,
      });
      assert.strictEqual(applied[0]?.card?.cardKey, "PK-001");
      assert.strictEqual(yield* appliedCountOf(sql, suite.id), 1);
    }),
  );
});

it.effect("artifacts still sync both ways while the mirror Kanban tables are failing", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror, sql }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      yield* drain;
      const home = homeOf(suite.id);
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name }) => name),
        ["plan.md"],
        "the board and copy settled before the failure",
      );

      yield* sql`DROP TABLE suite_mirror_kanban_boards`;
      yield* suites.writeArtifact({ suiteId: suite.id, name: "next.md", content: "# Next" });
      yield* drain;
      yield* drain;
      assert.deepStrictEqual(
        (yield* mirror.list(home)).map(({ name }) => name).sort(),
        ["next.md", "plan.md"],
        "an artifact written here still reaches the mirror",
      );

      yield* mirror.write({
        home,
        name: "plan.md",
        content: "# Plan, edited there",
        threadId: linkedThread,
      });
      yield* drain;
      yield* drain;
      assert.strictEqual(
        (yield* suites.readArtifact({ suiteId: suite.id, name: "plan.md" })).content,
        "# Plan, edited there",
        "a mirror artifact edit still reaches home",
      );
      assert.isTrue(
        harness.calls.slice(-3).every((call) => call.kanban !== undefined),
        "answers without a kanban revision do not flip the peer to no-kanban",
      );
    }),
  );
});

it.effect(
  "a refusal from a timed-out write is noted once on that thread's next comment, not another thread's",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
        const suite = yield* suites.create({ title: "Project KCode" });
        yield* suites.addThread({
          suiteId: suite.id,
          environmentId: linkedEnvironmentId,
          threadId: linkedThread,
          title: "Remote one",
          source: "launched",
        });
        yield* suites.addThread({
          suiteId: suite.id,
          environmentId: linkedEnvironmentId,
          threadId: linkedThread2,
          title: "Remote two",
          source: "launched",
        });
        yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        yield* drain;
        yield* drain;
        const home = homeOf(suite.id);
        assert.isTrue(yield* mirror.kanban.shared(home));

        const first = yield* mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          title: "First card",
        });
        assert.strictEqual(first.cardKey, "PK-001");
        const second = yield* mirror.kanban.upsert({
          home,
          threadId: linkedThread,
          title: "Second card",
        });
        assert.strictEqual(second.cardKey, "PK-002");

        yield* harness.hold();
        const refusedLink = yield* awaitPending(
          mirror.kanban.link({
            home,
            threadId: linkedThread,
            card: "PK-001",
            artifact: "missing.md",
            linked: true,
          }),
        );
        assert.isTrue(refusedLink.pending, "the caller timed out before the refusal arrived");
        yield* harness.release();
        yield* drain;
        yield* drain;
        yield* drain;
        assert.strictEqual(yield* outboxCountOf(sql, "failed"), 1, "the refusal waits as failed");

        const otherComment = yield* mirror.kanban.comment({
          home,
          threadId: linkedThread2,
          card: "PK-002",
          body: "Other thread note",
        });
        assert.isUndefined(otherComment.note, "another thread is not told of the refusal");
        assert.strictEqual(
          yield* outboxCountOf(sql, "failed"),
          1,
          "the other thread's call did not consume the refusal",
        );

        const noted = yield* mirror.kanban.comment({
          home,
          threadId: linkedThread,
          card: "PK-002",
          body: "My note",
        });
        assert.include(
          noted.note ?? "",
          'The Suite\'s own machine refused: No artifact named "missing.md".',
        );
        assert.strictEqual(yield* outboxCountOf(sql, "failed"), 0, "the refusal was reported once");

        const again = yield* mirror.kanban.comment({
          home,
          threadId: linkedThread,
          card: "PK-002",
          body: "Again",
        });
        assert.isUndefined(again.note, "the refusal reaches the thread once only");
        assert.deepStrictEqual(
          (yield* kanban.readCard({ suiteId: suite.id, card: "PK-002" })).comments.map(
            ({ body }) => body,
          ),
          ["Other thread note", "My note", "Again"],
        );
      }),
    );
  },
);

it.effect(
  "a retryable Kanban failure at loop level tries twice quickly, waits, then applies in order",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, mirror, kanban, sql }) {
        const suite = yield* startKanbanSuite(suites);
        yield* drain;
        yield* drain;
        const home = homeOf(suite.id);
        assert.isTrue(yield* mirror.kanban.shared(home));

        yield* sql`
          CREATE TRIGGER suite_kanban_record_block_loop
          BEFORE INSERT ON suite_kanban_applied_ops
          BEGIN SELECT RAISE(ABORT, 'record blocked'); END
        `;
        const before = harness.calls.length;
        const cardId = remoteUuid(4001);
        const created = yield* awaitPending(
          mirror.kanban.upsert({ home, threadId: linkedThread, id: cardId, title: "Loop card" }),
        );
        assert.isTrue(created.pending);
        const commented = yield* awaitPending(
          mirror.kanban.comment({
            home,
            threadId: linkedThread,
            card: cardId,
            body: "Loop note",
          }),
        );
        assert.isTrue(commented.pending);
        assert.strictEqual(yield* outboxCountOf(sql, "pending"), 2);

        yield* drain;
        yield* drain;
        const settled = harness.calls.length;
        assert.isAtMost(
          settled - before,
          3,
          "two quick attempts, then the pair waits instead of spinning",
        );
        yield* TestClock.adjust("20 seconds");
        yield* drain;
        assert.strictEqual(harness.calls.length, settled, "nothing retries before the wait ends");
        assert.strictEqual(
          (yield* kanban.listCards({ suiteId: suite.id })).total,
          0,
          "nothing applied while the record is blocked",
        );
        assert.strictEqual(yield* appliedCountOf(sql, suite.id), 0);

        yield* sql`DROP TRIGGER suite_kanban_record_block_loop`;
        yield* TestClock.adjust("11 seconds");
        yield* drain;
        yield* drain;
        yield* drain;
        const homeCard = yield* kanban.readCard({ suiteId: suite.id, card: cardId });
        assert.strictEqual(homeCard.cardKey, "PK-001");
        assert.deepStrictEqual(
          homeCard.comments.map(({ body }) => body),
          ["Loop note"],
          "the ops applied in order after the wait",
        );
        assert.strictEqual(yield* appliedCountOf(sql, suite.id), 2);
        assert.strictEqual(yield* outboxCountOf(sql), 0, "the outbox drained");
      }),
    );
  },
);
