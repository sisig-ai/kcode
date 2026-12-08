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
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { SuiteSyncToolkit } from "../mcp/toolkits/suiteSync/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as SuiteMirror from "./SuiteMirror.ts";
import * as SuiteRemoteSync from "./SuiteRemoteSync.ts";
import * as SuiteService from "./SuiteService.ts";

const environmentId = EnvironmentId.make("environment");
const linkedEnvironmentId = EnvironmentId.make("environment-linked");
const linkedThread = ThreadId.make("thread:remote");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

const linkSessionId = "link:session";

/**
 * What an older linked machine does with the arguments it does not know: it refuses the whole call.
 * A real older build does exactly this, so a newer home cannot send them until the peer says it can.
 */
const OLDER_PEER_REFUSAL =
  'Invalid parameters for tool \'kcode_suite_sync\': Unknown arguments "suiteGoal", "memory"';

/** What an older linked machine answers: no memory fields. */
const asOlderResult = (result: SuiteMirror.SuiteSyncResult): SuiteMirror.SuiteSyncResult => {
  const {
    memoryStamp: _memoryStamp,
    memoryChanged: _memoryChanged,
    memoryRefusals: _memoryRefusals,
    memoryOrigins: _memoryOrigins,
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
        threadId === linkedThread ? ({ id: threadId, deletedAt: null } as never) : null,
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
  const suitesLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-remote-sync-test",
        stateDir: "/tmp/kcode-suite-remote-sync-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest({ defaultModelSelection: modelSelection })),
    Layer.provide(projectService),
    Layer.provide(threadService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(environment),
    Layer.provide(controlPlaneLayer),
    Layer.provide(NodeServices.layer),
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
              (params.suiteGoal !== undefined || params.memory !== undefined)
            ) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: OLDER_PEER_REFUSAL,
              });
            }
            const result = yield* mirror.sync(
              options.dropsAcks === true ? { ...params, acks: undefined } : params,
              linkSessionId,
            );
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
      }) => Effect.Effect<A, E>,
    ) =>
      Effect.gen(function* () {
        const sync = yield* SuiteRemoteSync.SuiteRemoteSync;
        const suites = yield* SuiteService.SuiteService;
        const mirror = yield* SuiteMirror.SuiteMirror;
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* sync.start();
            return yield* body({ suites, mirror });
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

it.effect("an older linked machine is sent no memory and the loop does not spin", () => {
  const harness = makeHarness({ legacyPeer: true });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, mirror }) {
      const suite = yield* startSuite(suites);
      yield* suites.writeMemory({
        suiteId: suite.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
      });
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      yield* drain;
      yield* drain;

      const settled = harness.calls.length;
      yield* drain;
      assert.strictEqual(harness.calls.length, settled, "the loop is not spinning");
      assert.isBelow(harness.calls.length, 6, "the loop holds its one call");
      for (const call of harness.calls) {
        assert.isUndefined(call.suiteGoal, "no call carried the goal");
        assert.isUndefined(call.memory, "no call carried the memory");
      }
      assert.deepStrictEqual(
        (yield* mirror.list(homeOf(suite.id))).map(({ name }) => name),
        ["plan.md"],
        "an artifact written here still reaches the older machine's copy",
      );
      assert.deepStrictEqual(
        (yield* suites.readMemories({ suiteId: suite.id })).map(({ key }) => key),
        ["goal-gate"],
      );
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
