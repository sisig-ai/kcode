import {
  CommandId,
  ControlPlaneError,
  EnvironmentId,
  MessageId,
  type OrchestrationV2ServerCommand,
  type PeerLink,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as ControlPlane from "./ControlPlane.ts";
import * as ControlPlaneChat from "./ControlPlaneChat.ts";
import * as ControlPlaneSource from "./ControlPlaneSource.ts";
import * as SuiteSnapshot from "./SuiteSnapshot.ts";

const here = EnvironmentId.make("environment-source");
const target = EnvironmentId.make("environment-target");
const other = EnvironmentId.make("environment-other");
const suiteId = SuiteId.make("suite-move");
const scope = suiteScopeId(suiteId);
const chatThread = ThreadId.make("thread:suite-chat");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const instanceId = ProviderInstanceId.make("codex");
// A suite move never starts a provider turn; the runs these tests hold are deferred or queued.
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("A Suite move starts no provider process"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const peerLink = (
  environmentId: EnvironmentId,
  label: string,
  access: PeerLink["access"],
): PeerLink => ({
  environmentId,
  label,
  urls: ["http://127.0.0.1:1"],
  access,
  linkedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  expiresAt: DateTime.makeUnsafe("2030-01-01T00:00:00.000Z"),
  lastReachedAt: null,
  lastError: null,
});

const layerLinks = (links: ReadonlyArray<PeerLink>) =>
  Layer.mock(PeerLinks.PeerLinks)({
    names: Effect.succeed(
      links.map((link) => ({ environmentId: link.environmentId, label: link.label })),
    ),
    get: (environmentId: EnvironmentId) =>
      Effect.succeed(
        Option.fromUndefinedOr(links.find((link) => link.environmentId === environmentId)),
      ),
  });

/** One machine: a real orchestrator on an in-memory database, its leases, and the move source. */
const layerMachine = (options: {
  readonly links?: ReadonlyArray<PeerLink>;
  /** The watchdog's own timing, so a test steps it rather than waiting it out. */
  readonly timing?: {
    readonly interval: Duration.Duration;
    readonly contactTimeout: Duration.Duration;
  };
}) => {
  const database = SqlitePersistence.layerMemory;
  const identity = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(here),
  });
  const projections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    {
      name: "control-plane-source",
      runtimePolicyOverride: {
        cwd: "/tmp/kcode-control-plane-source",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  );
  const controlPlane = ControlPlane.layer.pipe(Layer.provide(database), Layer.provide(identity));
  const snapshots = SuiteSnapshot.layer.pipe(
    Layer.provide(orchestration),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  const chat = ControlPlaneChat.layer.pipe(
    Layer.provide(orchestration),
    Layer.provide(projections),
  );
  const timing = options.timing;
  const sourceLayer =
    timing === undefined
      ? ControlPlaneSource.layer
      : ControlPlaneSource.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ControlPlaneSource.WatchdogInterval, timing.interval),
              Layer.succeed(ControlPlaneSource.TransferContactTimeout, timing.contactTimeout),
            ),
          ),
        );
  const source = sourceLayer.pipe(
    Layer.provide(chat),
    Layer.provide(snapshots),
    // A move republishes the Suite list here; its rows are this test's own business.
    Layer.provide(Layer.mock(SuiteService.SuiteService)({ refresh: Effect.void })),
    Layer.provide(controlPlane),
    Layer.provide(layerLinks(options.links ?? [])),
    Layer.provide(identity),
  );
  // Everything below shares one database, so a lease write and the projection read are one store.
  return Layer.mergeAll(orchestration, projections, controlPlane, snapshots, source).pipe(
    Layer.provideMerge(database),
  );
};

interface Machine {
  readonly engine: Orchestrator.OrchestratorV2["Service"];
  readonly source: ControlPlaneSource.ControlPlaneSource["Service"];
  readonly controlPlane: ControlPlane.ControlPlane["Service"];
  readonly sql: SqlClient.SqlClient;
}

/** Builds one machine for one test, so a lease and the thread ids never leak between tests. */
const withMachine = <A, E>(
  options: {
    readonly links?: ReadonlyArray<PeerLink>;
    readonly timing?: {
      readonly interval: Duration.Duration;
      readonly contactTimeout: Duration.Duration;
    };
  },
  body: (machine: Machine) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(layerMachine(options));
    return yield* body({
      engine: Context.get(context, Orchestrator.OrchestratorV2),
      source: Context.get(context, ControlPlaneSource.ControlPlaneSource),
      controlPlane: Context.get(context, ControlPlane.ControlPlane),
      sql: Context.get(context, SqlClient.SqlClient),
    });
  });

/** The Suite's launch chat and its row, as a user would have created them. */
const seedSuite = (machine: Machine) =>
  Effect.gen(function* () {
    yield* machine.engine.dispatch({
      type: "thread.create",
      createdBy: "system",
      creationSource: "server",
      commandId: CommandId.make("command:create-suite-chat"),
      threadId: chatThread,
      projectId: ProjectId.make("project:suites"),
      title: "Ship the thing",
      titleRenamed: true,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* machine.sql`
      INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at)
      VALUES (${suiteId}, 'Ship the thing', '', ${chatThread}, '2026-01-01T00:00:00.000Z', NULL)
    `;
  });

type DispatchMode = Extract<
  OrchestrationV2ServerCommand,
  { readonly type: "message.dispatch" }
>["dispatchMode"];

/** A turn on the chat: `defer_start` holds it as running without a provider, queue puts one behind it. */
const sendMessage = (machine: Machine, id: string, dispatchMode: DispatchMode) =>
  machine.engine.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:${id}`),
    threadId: chatThread,
    messageId: MessageId.make(id),
    text: "Carry on.",
    attachments: [],
    dispatchMode,
  });

const reasonOf = <A>(effect: Effect.Effect<A, ControlPlaneError>) =>
  effect.pipe(
    Effect.match({ onFailure: (error) => error.reason, onSuccess: () => "no failure" as const }),
  );

const handoffOf = (machine: Machine) =>
  machine.engine
    .getThreadProjection(chatThread)
    .pipe(Effect.map((projection) => projection.thread.handoff ?? null));

const runStatuses = (machine: Machine) =>
  machine.engine
    .getThreadProjection(chatThread)
    .pipe(Effect.map((projection) => projection.runs.map((run) => run.status)));

it.effect("prepare, seal, export and commit hand the Suite over and freeze its chat", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);

      const described = yield* machine.source.describe();
      assert.strictEqual(described.describe?.environmentId, here);
      assert.deepStrictEqual(described.describe?.fullAccessLinkTo, [target]);
      assert.lengthOf(described.describe?.scopes ?? [], 1);
      assert.strictEqual(described.describe?.scopes[0]?.lease.state, "active");
      assert.strictEqual(described.describe?.scopes[0]?.lease.epoch, 1);

      const prepared = yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      assert.strictEqual(prepared.error, undefined);
      assert.strictEqual(prepared.lease?.state, "draining");
      assert.strictEqual(prepared.runningTurn, false);

      const sealed = yield* machine.source.seal({
        action: "seal",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        waitMs: 0,
      });
      assert.strictEqual(sealed.sealed, true);
      assert.strictEqual(sealed.lease?.state, "sealed");
      assert.strictEqual((yield* handoffOf(machine))?.state, "departing");

      const exported = yield* machine.source.exportSnapshot({
        action: "export",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
      });
      assert.isDefined(exported.snapshot);
      assert.strictEqual(exported.error, undefined);

      const committed = yield* machine.source.commit({
        action: "commit",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        newEpoch: 2,
      });
      assert.strictEqual(committed.error, undefined);
      assert.strictEqual(committed.lease?.state, "standby");
      assert.strictEqual(committed.lease?.epoch, 2);
      assert.strictEqual(committed.lease?.ownerEnvironmentId, target);
      assert.deepStrictEqual(yield* handoffOf(machine), {
        state: "departed",
        handoffId: "transfer-1",
        environmentId: target,
        label: "Target",
        threadId: chatThread,
      });

      // What a Suite write here checks: the Suite is read-only once the target owns it.
      assert.strictEqual(yield* reasonOf(machine.controlPlane.assertWritable(scope)), "not_owner");
      const refused = yield* Effect.flip(
        sendMessage(machine, "message:one", { type: "defer_start" }),
      );
      assert.strictEqual(refused._tag, "OrchestratorThreadMovedError");
    }),
  ),
);

it.effect("a turn holds the seal, and move_now stops the chat so the seal goes through", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      yield* sendMessage(machine, "message:one", { type: "defer_start" });
      yield* sendMessage(machine, "message:two", { type: "queue_after_active" });
      assert.deepStrictEqual(yield* runStatuses(machine), ["preparing", "queued"]);

      const prepared = yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      assert.strictEqual(prepared.runningTurn, true);

      const waiting = yield* machine.source.seal({
        action: "seal",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        waitMs: 0,
      });
      assert.strictEqual(waiting.sealed, false);
      assert.strictEqual(waiting.runningTurn, true);
      assert.strictEqual(waiting.lease?.state, "draining");
      assert.strictEqual(yield* handoffOf(machine), null);

      const moved = yield* machine.source.moveNow({
        action: "move_now",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
      });
      assert.strictEqual(moved.error, undefined);
      assert.deepStrictEqual(yield* runStatuses(machine), ["interrupted", "cancelled"]);

      const sealed = yield* machine.source.seal({
        action: "seal",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        waitMs: 0,
      });
      assert.strictEqual(sealed.sealed, true);
    }),
  ),
);

it.effect("a slow gate holder does not keep the seal past its wait", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      // A Suite mutation still holds the shared gate, which the seal's exclusive gate waits out.
      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      yield* Effect.forkChild(
        machine.controlPlane.withGate(
          scope,
          "shared",
        )(Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release)))),
      );
      yield* Deferred.await(holding);

      const sealing = yield* Effect.forkChild(
        machine.source.seal({
          action: "seal",
          callerEnvironmentId: target,
          scopeId: scope,
          transferId: "transfer-1",
          waitMs: 0,
        }),
      );
      // The gate is still held a poll step later, so the seal gives up instead of hanging on it.
      yield* TestClock.adjust(Duration.seconds(2));
      const sealed = yield* Fiber.join(sealing);
      assert.strictEqual(sealed.sealed, false);
      assert.strictEqual(sealed.error, undefined);
      assert.strictEqual(
        (yield* machine.controlPlane.get(scope)).pipe(Option.getOrThrow).state,
        "draining",
      );

      // Once the holder lets go, the seal goes through.
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual(
        (yield* machine.source.seal({
          action: "seal",
          callerEnvironmentId: target,
          scopeId: scope,
          transferId: "transfer-1",
          waitMs: 0,
        })).sealed,
        true,
      );
    }),
  ),
);

it.effect("abort releases the chat, keeps the Suite here, and a late commit is refused", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      yield* machine.source.seal({
        action: "seal",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        waitMs: 0,
      });
      assert.strictEqual((yield* handoffOf(machine))?.state, "departing");

      const aborted = yield* machine.source.abort({
        action: "abort",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
      });
      assert.strictEqual(aborted.aborted, true);
      assert.strictEqual(aborted.lease?.state, "active");
      assert.strictEqual(aborted.lease?.epoch, 1);
      assert.strictEqual(aborted.lease?.transferId, null);
      assert.strictEqual(yield* handoffOf(machine), null);

      // The chat takes messages again, so the Suite is usable here.
      yield* sendMessage(machine, "message:one", { type: "defer_start" });
      assert.deepStrictEqual(yield* runStatuses(machine), ["preparing"]);

      const late = yield* machine.source.commit({
        action: "commit",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        newEpoch: 2,
      });
      assert.strictEqual(late.error?.reason, "transfer_aborted");
    }),
  ),
);

it.effect("a watchdog takes a sealed Suite back when its target stops calling", () =>
  withMachine(
    {
      links: [peerLink(target, "Target", "full-access")],
      timing: { interval: Duration.hours(1), contactTimeout: Duration.seconds(30) },
    },
    (machine) =>
      Effect.gen(function* () {
        yield* seedSuite(machine);
        yield* machine.source.prepare({
          action: "prepare",
          callerEnvironmentId: target,
          scopeId: scope,
          transferId: "transfer-1",
          expectEpoch: 1,
        });
        yield* machine.source.seal({
          action: "seal",
          callerEnvironmentId: target,
          scopeId: scope,
          transferId: "transfer-1",
          waitMs: 0,
        });
        assert.strictEqual((yield* handoffOf(machine))?.state, "departing");

        // Well inside the contact timeout, the move still belongs to the target.
        yield* TestClock.adjust(Duration.seconds(20));
        yield* machine.source.runWatchdogOnce();
        assert.strictEqual(
          (yield* machine.controlPlane.get(scope)).pipe(Option.getOrThrow).state,
          "sealed",
        );

        // Past it, a target that stopped calling loses the Suite.
        yield* TestClock.adjust(Duration.seconds(11));
        yield* machine.source.runWatchdogOnce();
        const reverted = (yield* machine.controlPlane.get(scope)).pipe(Option.getOrThrow);
        assert.strictEqual(reverted.state, "active");
        assert.strictEqual(reverted.transferId, null);
        assert.strictEqual(yield* handoffOf(machine), null);
      }),
  ),
);

it.effect("prepare needs a full-access link back, and one move at a time", () =>
  withMachine({ links: [peerLink(target, "Target", "read-only")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      const refused = yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      assert.strictEqual(refused.error?.reason, "preflight_failed");
      assert.strictEqual(yield* handoffOf(machine), null);
    }),
  ).pipe(
    Effect.andThen(
      withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
        Effect.gen(function* () {
          yield* seedSuite(machine);
          yield* machine.source.prepare({
            action: "prepare",
            callerEnvironmentId: target,
            scopeId: scope,
            transferId: "transfer-1",
            expectEpoch: 1,
          });
          const second = yield* machine.source.prepare({
            action: "prepare",
            callerEnvironmentId: target,
            scopeId: scope,
            transferId: "transfer-2",
            expectEpoch: 1,
          });
          assert.strictEqual(second.error?.reason, "move_in_progress");
        }),
      ),
    ),
  ),
);

it.effect("a newer announced lease demotes this machine and points the chat at its owner", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      const demoted = yield* machine.source.announce({
        action: "announce",
        callerEnvironmentId: target,
        scopeId: scope,
        epoch: 2,
        ownerEnvironmentId: target,
        state: "active",
      });
      assert.strictEqual(demoted.steppedDown, true);
      assert.strictEqual(demoted.lease?.state, "standby");
      assert.strictEqual(demoted.lease?.epoch, 2);
      const handoff = yield* handoffOf(machine);
      assert.strictEqual(handoff?.state, "departed");
      assert.strictEqual(handoff?.environmentId, target);
      assert.strictEqual(handoff?.state === "departed" ? handoff.threadId : null, chatThread);

      // An older claim loses, and changes nothing here.
      const older = yield* machine.source.announce({
        action: "announce",
        callerEnvironmentId: other,
        scopeId: scope,
        epoch: 1,
        ownerEnvironmentId: other,
        state: "active",
      });
      assert.strictEqual(older.steppedDown, false);
      const lease = (yield* machine.controlPlane.get(scope)).pipe(Option.getOrThrow);
      assert.strictEqual(lease.epoch, 2);
      assert.strictEqual(lease.ownerEnvironmentId, target);
    }),
  ),
);

it.effect("a commit answers the same when the target asks again", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      yield* machine.source.seal({
        action: "seal",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        waitMs: 0,
      });
      const commit = {
        action: "commit" as const,
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        newEpoch: 2,
      };
      const first = yield* machine.source.commit(commit);
      const second = yield* machine.source.commit(commit);
      assert.strictEqual(first.error, undefined);
      assert.deepStrictEqual(second, first);
    }),
  ),
);

it.effect("describe reports an unadopted Suite as owned here without writing a lease", () =>
  withMachine({}, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      const described = yield* machine.source.describe();
      const reported = described.describe?.scopes[0];
      assert.strictEqual(reported?.lease.state, "active");
      assert.strictEqual(reported?.lease.epoch, 1);
      assert.strictEqual(reported?.lease.ownerEnvironmentId, here);
      const rows = yield* machine.sql`SELECT scope_id FROM control_plane_leases`;
      assert.deepStrictEqual(rows, []);
    }),
  ),
);

it.effect("every step of a move has to come from the peer the move belongs to", () =>
  withMachine({ links: [peerLink(target, "Target", "full-access")] }, (machine) =>
    Effect.gen(function* () {
      yield* seedSuite(machine);
      yield* machine.source.prepare({
        action: "prepare",
        callerEnvironmentId: target,
        scopeId: scope,
        transferId: "transfer-1",
        expectEpoch: 1,
      });
      const fromOther = [
        yield* machine.source.seal({
          action: "seal",
          callerEnvironmentId: other,
          scopeId: scope,
          transferId: "transfer-1",
          waitMs: 0,
        }),
        yield* machine.source.exportSnapshot({
          action: "export",
          callerEnvironmentId: other,
          scopeId: scope,
          transferId: "transfer-1",
        }),
        yield* machine.source.moveNow({
          action: "move_now",
          callerEnvironmentId: other,
          scopeId: scope,
          transferId: "transfer-1",
        }),
        yield* machine.source.commit({
          action: "commit",
          callerEnvironmentId: other,
          scopeId: scope,
          transferId: "transfer-1",
          newEpoch: 2,
        }),
        yield* machine.source.abort({
          action: "abort",
          callerEnvironmentId: other,
          scopeId: scope,
          transferId: "transfer-1",
        }),
      ];
      assert.deepStrictEqual(
        fromOther.map((step) => step.error?.reason),
        [
          "unknown_transfer",
          "unknown_transfer",
          "unknown_transfer",
          "unknown_transfer",
          "unknown_transfer",
        ],
      );
      // The peer the move belongs to can still drive it.
      assert.strictEqual(
        (yield* machine.source.seal({
          action: "seal",
          callerEnvironmentId: target,
          scopeId: scope,
          transferId: "transfer-1",
          waitMs: 0,
        })).sealed,
        true,
      );
    }),
  ),
);
