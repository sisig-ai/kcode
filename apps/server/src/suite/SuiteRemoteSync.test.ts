import {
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
            return yield* mirror.sync(
              options.dropsAcks === true ? { ...params, acks: undefined } : params,
              linkSessionId,
            );
          }),
      } as never),
    ),
  ).pipe(Layer.provide(mirrorLayer));
  const syncLayer = SuiteRemoteSync.layer.pipe(
    Layer.provide(suitesLayer),
    Layer.provide(forwardingLayer),
    Layer.provide(environment),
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
        yield* runMigrations();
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
      assert.deepStrictEqual(
        yield* mirror.sync(
          {
            homeEnvironmentId: environmentId,
            suiteId: suite.id,
            suiteTitle: "Alpha",
            threadIds: [linkedThread],
            artifacts: [{ name: "plan.md", revision: 2 }],
            waitMs: 0,
          },
          linkSessionId,
        ),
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
      assert.deepStrictEqual(
        yield* mirror.sync(
          {
            homeEnvironmentId: environmentId,
            suiteId: suite.id,
            suiteTitle: "Alpha",
            threadIds: [linkedThread],
            artifacts: [],
            waitMs: 0,
          },
          linkSessionId,
        ),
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
      assert.deepStrictEqual(
        yield* mirror.sync(
          {
            homeEnvironmentId: environmentId,
            suiteId: suite.id,
            suiteTitle: "Alpha",
            threadIds: [linkedThread],
            artifacts: [{ name: "plan", revision: 2 }],
            waitMs: 0,
          },
          linkSessionId,
        ),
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
