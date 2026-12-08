import { ControlPlaneError, EnvironmentId, suiteScopeId } from "@kcode/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ControlPlane from "./ControlPlane.ts";

const here = EnvironmentId.make("environment-a");
const peer = EnvironmentId.make("environment-b");
const scope = suiteScopeId("suite-1");

const machineLayer = (environmentId: EnvironmentId) =>
  ControlPlane.layer.pipe(
    Layer.provide(
      Layer.provideMerge(
        Layer.effectDiscard(runMigrations()),
        NodeSqliteClient.layer({ filename: ":memory:" }),
      ),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );

const makeMachine = () =>
  Effect.gen(function* () {
    const context = yield* Layer.build(machineLayer(here));
    return Context.get(context, ControlPlane.ControlPlane);
  });

const failureOf = <A>(effect: Effect.Effect<A, ControlPlaneError>) =>
  effect.pipe(
    Effect.map(() => "no failure" as const),
    Effect.catchTags({ ControlPlaneError: (error) => Effect.succeed(error.reason) }),
  );

it.effect(
  "beginDrain is a compare-and-swap: stale epoch, a competing move, and its own retry",
  () =>
    Effect.gen(function* () {
      const controlPlane = yield* makeMachine();
      yield* controlPlane.ensureLease(scope);

      assert.strictEqual(
        yield* failureOf(
          controlPlane.beginDrain({
            scopeId: scope,
            transferId: "transfer-1",
            peerEnvironmentId: peer,
            expectEpoch: 2,
          }),
        ),
        "stale_epoch",
      );
      assert.strictEqual((yield* controlPlane.get(scope)).pipe(Option.getOrThrow).state, "active");

      yield* controlPlane.beginDrain({
        scopeId: scope,
        transferId: "transfer-1",
        peerEnvironmentId: peer,
        expectEpoch: 1,
      });
      const draining = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
      assert.strictEqual(draining.state, "draining");
      assert.strictEqual(draining.transferId, "transfer-1");
      assert.strictEqual(draining.transferPeerEnvironmentId, "environment-b");
      assert.isTrue(yield* controlPlane.isOwnedHere(scope));
      yield* controlPlane.assertWritable(scope);

      // Repeating the same move (a retry after a lost answer) succeeds without a second transfer.
      yield* controlPlane.beginDrain({
        scopeId: scope,
        transferId: "transfer-1",
        peerEnvironmentId: peer,
        expectEpoch: 1,
      });
      assert.strictEqual(
        yield* failureOf(
          controlPlane.beginDrain({
            scopeId: scope,
            transferId: "transfer-2",
            peerEnvironmentId: peer,
            expectEpoch: 1,
          }),
        ),
        "move_in_progress",
      );
    }),
);

it.effect("seal, abort and commitOut move the lease and stay idempotent", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    yield* controlPlane.ensureLease(scope);
    yield* controlPlane.beginDrain({
      scopeId: scope,
      transferId: "transfer-1",
      peerEnvironmentId: peer,
      expectEpoch: 1,
    });
    yield* controlPlane.touchTransfer(scope, "transfer-1");

    yield* controlPlane.seal(scope, "transfer-1");
    yield* controlPlane.seal(scope, "transfer-1");
    assert.strictEqual((yield* controlPlane.get(scope)).pipe(Option.getOrThrow).state, "sealed");
    assert.isFalse(yield* controlPlane.isOwnedHere(scope));
    assert.strictEqual(yield* failureOf(controlPlane.assertWritable(scope)), "not_owner");

    yield* controlPlane.commitOut({
      scopeId: scope,
      transferId: "transfer-1",
      newEpoch: 2,
      newOwnerEnvironmentId: peer,
    });
    // The answer was lost; repeating the same commit is not a second move.
    yield* controlPlane.commitOut({
      scopeId: scope,
      transferId: "transfer-1",
      newEpoch: 2,
      newOwnerEnvironmentId: peer,
    });
    const standby = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
    assert.strictEqual(standby.state, "standby");
    assert.strictEqual(standby.epoch, 2);
    assert.strictEqual(standby.ownerEnvironmentId, "environment-b");
    assert.strictEqual(standby.transferId, null);
    assert.isFalse(yield* controlPlane.isOwnedHere(scope));
    assert.deepStrictEqual(
      (yield* controlPlane.epochs(scope)).map((epoch) => [epoch.epoch, epoch.ownerEnvironmentId]),
      [
        [1, "environment-a"],
        [2, "environment-b"],
      ],
    );
    assert.deepStrictEqual(
      (yield* controlPlane.addressesOf(scope)).map((address) => String(address)),
      ["environment-b", "environment-a"],
    );

    // The move is gone once it commits, so a late commit for it is a stale intent.
    assert.strictEqual(
      yield* failureOf(
        controlPlane.commitOut({
          scopeId: scope,
          transferId: "transfer-1",
          newEpoch: 3,
          newOwnerEnvironmentId: peer,
        }),
      ),
      "transfer_aborted",
    );
    assert.strictEqual(yield* failureOf(controlPlane.abort(scope, "transfer-1")), "stale_epoch");
  }),
);

it.effect("abort returns a draining lease to active and a later commit fails", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    yield* controlPlane.ensureLease(scope);
    yield* controlPlane.beginDrain({
      scopeId: scope,
      transferId: "transfer-1",
      peerEnvironmentId: peer,
      expectEpoch: 1,
    });
    yield* controlPlane.seal(scope, "transfer-1");
    yield* controlPlane.abort(scope, "transfer-1");
    const active = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
    assert.strictEqual(active.state, "active");
    assert.strictEqual(active.transferId, null);
    assert.isTrue(yield* controlPlane.isOwnedHere(scope));
    yield* controlPlane.assertWritable(scope);
    // Aborting an already-active lease is not an error.
    yield* controlPlane.abort(scope, "transfer-1");

    assert.strictEqual(
      yield* failureOf(
        controlPlane.commitOut({
          scopeId: scope,
          transferId: "transfer-1",
          newEpoch: 2,
          newOwnerEnvironmentId: peer,
        }),
      ),
      "transfer_aborted",
    );
    assert.strictEqual(
      yield* failureOf(controlPlane.seal(scope, "transfer-1")),
      "unknown_transfer",
    );
  }),
);

it.effect("a standby lease is read-only here and assertWritable names the owner", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    // Nothing on this machine knows the scope yet.
    assert.isTrue(yield* controlPlane.isOwnedHere(scope));
    yield* controlPlane.assertWritable(scope);

    yield* controlPlane.installStandby({
      scopeId: scope,
      epoch: 2,
      ownerEnvironmentId: peer,
    });
    assert.isFalse(yield* controlPlane.isOwnedHere(scope));
    assert.strictEqual(yield* failureOf(controlPlane.assertWritable(scope)), "not_owner");
    // A newer local claim is not overwritten by an older standby installation.
    yield* controlPlane.activate({ scopeId: scope, epoch: 3, previousOwnerEnvironmentId: peer });
    assert.strictEqual(
      yield* failureOf(
        controlPlane.installStandby({ scopeId: scope, epoch: 2, ownerEnvironmentId: peer }),
      ),
      "stale_epoch",
    );
  }),
);

it.effect("installStandby and activate refuse a lease older than the local one", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    // A local standby copy at a newer epoch is not replaced by a resumed, older transfer.
    yield* controlPlane.installStandby({ scopeId: scope, epoch: 3, ownerEnvironmentId: peer });
    assert.strictEqual(
      yield* failureOf(
        controlPlane.installStandby({ scopeId: scope, epoch: 2, ownerEnvironmentId: peer }),
      ),
      "stale_epoch",
    );
    assert.strictEqual(
      yield* failureOf(
        controlPlane.activate({ scopeId: scope, epoch: 2, previousOwnerEnvironmentId: peer }),
      ),
      "stale_epoch",
    );
    const kept = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
    assert.strictEqual(kept.state, "standby");
    assert.strictEqual(kept.epoch, 3);
    assert.strictEqual(kept.ownerEnvironmentId, "environment-b");

    // A retried activation of the move this machine already made compares equal, not older.
    const retriedScope = suiteScopeId("suite-2");
    yield* controlPlane.activate({
      scopeId: retriedScope,
      epoch: 2,
      previousOwnerEnvironmentId: peer,
    });
    const retried = yield* controlPlane.activate({
      scopeId: retriedScope,
      epoch: 2,
      previousOwnerEnvironmentId: peer,
    });
    assert.strictEqual(retried.state, "active");
    assert.strictEqual(retried.epoch, 2);
    assert.strictEqual(retried.ownerEnvironmentId, "environment-a");
    assert.isTrue(yield* controlPlane.isOwnedHere(retriedScope));
    // Taking it over again at a newer epoch is a later move, not a regression.
    const activated = yield* controlPlane.activate({
      scopeId: retriedScope,
      epoch: 3,
      previousOwnerEnvironmentId: peer,
    });
    assert.strictEqual(activated.epoch, 3);
  }),
);

it.effect("breakGlass takes a dual-locked scope back above every epoch", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    const other = EnvironmentId.make("environment-c");
    yield* controlPlane.installStandby({ scopeId: scope, epoch: 3, ownerEnvironmentId: peer });
    yield* controlPlane.observe({
      scopeId: scope,
      epoch: 4,
      ownerEnvironmentId: other,
      state: "active",
    });
    assert.strictEqual((yield* controlPlane.get(scope)).pipe(Option.getOrThrow).state, "standby");

    const recovered = yield* controlPlane.breakGlass(scope);
    assert.strictEqual(recovered.state, "active");
    assert.strictEqual(recovered.epoch, 5);
    assert.strictEqual(recovered.ownerEnvironmentId, "environment-a");
    assert.strictEqual(recovered.transferId, null);
    assert.deepStrictEqual(
      (yield* controlPlane.epochs(scope)).map((epoch) => [epoch.epoch, epoch.forced]),
      [
        [3, false],
        [4, false],
        [5, true],
      ],
    );
    assert.isTrue(yield* controlPlane.isOwnedHere(scope));
  }),
);

it.effect("observe steps down only when the remote lease wins", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    yield* controlPlane.activate({ scopeId: scope, epoch: 2, previousOwnerEnvironmentId: peer });

    assert.deepStrictEqual(
      yield* controlPlane.observe({
        scopeId: scope,
        epoch: 1,
        ownerEnvironmentId: peer,
        state: "active",
      }),
      { steppedDown: false },
    );
    assert.deepStrictEqual(
      yield* controlPlane.observe({
        scopeId: scope,
        epoch: 2,
        ownerEnvironmentId: EnvironmentId.make("environment-0"),
        state: "active",
      }),
      { steppedDown: false },
    );
    // A standby claim is not an ownership claim.
    assert.deepStrictEqual(
      yield* controlPlane.observe({
        scopeId: scope,
        epoch: 9,
        ownerEnvironmentId: peer,
        state: "standby",
      }),
      { steppedDown: false },
    );
    assert.strictEqual((yield* controlPlane.get(scope)).pipe(Option.getOrThrow).epoch, 2);

    assert.deepStrictEqual(
      yield* controlPlane.observe({
        scopeId: scope,
        epoch: 3,
        ownerEnvironmentId: peer,
        state: "active",
      }),
      { steppedDown: true },
    );
    const standby = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
    assert.strictEqual(standby.state, "standby");
    assert.strictEqual(standby.epoch, 3);
    assert.strictEqual(standby.ownerEnvironmentId, "environment-b");
    assert.isFalse(yield* controlPlane.isOwnedHere(scope));
  }),
);

it.effect("the report cursor only moves forward", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    assert.strictEqual(yield* controlPlane.readCursor(here, peer), 0);
    yield* controlPlane.writeCursor(here, peer, 5);
    assert.strictEqual(yield* controlPlane.readCursor(here, peer), 5);
    yield* controlPlane.writeCursor(here, peer, 3);
    assert.strictEqual(yield* controlPlane.readCursor(here, peer), 5);
    yield* controlPlane.writeCursor(here, peer, 9);
    assert.strictEqual(yield* controlPlane.readCursor(here, peer), 9);
    assert.strictEqual(yield* controlPlane.readCursor(peer, here), 0);
  }),
);

it.effect("an exclusive gate waits out a shared holder", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    const holding = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const exclusive = yield* Effect.forkChild(
      controlPlane.withGate(
        scope,
        "exclusive",
      )(Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release)))),
    );
    yield* Deferred.await(holding);

    // The shared holder needs a permit the exclusive one is holding, so it cannot finish yet.
    const probe = yield* Effect.forkChild(
      controlPlane
        .withGate(
          scope,
          "shared",
        )(Effect.succeed("ran"))
        .pipe(Effect.timeoutOption(Duration.millis(50))),
    );
    yield* TestClock.adjust(Duration.millis(60));
    assert.isTrue(Option.isNone(yield* Fiber.join(probe)));

    yield* Deferred.succeed(release, undefined);
    yield* Fiber.join(exclusive);
    assert.strictEqual(yield* controlPlane.withGate(scope, "shared")(Effect.succeed("ran")), "ran");
  }),
);

it.effect("breakGlass takes an epoch above a claim a peer told us about", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    yield* controlPlane.installStandby({ scopeId: scope, epoch: 2, ownerEnvironmentId: peer });
    const recovered = yield* controlPlane.breakGlass(scope, 9);
    assert.strictEqual(recovered.state, "active");
    assert.strictEqual(recovered.epoch, 10);
    assert.strictEqual(recovered.ownerEnvironmentId, "environment-a");
  }),
);

it.effect("a claim that ties an owner already standing there goes to the owner", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    const lower = EnvironmentId.make("environment-0");
    yield* controlPlane.activate({ scopeId: scope, epoch: 3, previousOwnerEnvironmentId: peer });

    // The machine holding the epoch keeps it against a lower-sorting claim at the same epoch.
    assert.deepStrictEqual(
      yield* controlPlane.observe({
        scopeId: scope,
        epoch: 3,
        ownerEnvironmentId: lower,
        state: "active",
      }),
      { steppedDown: false },
    );
    // When the caller says the peer's claim already stands, the tie is the peer's.
    assert.deepStrictEqual(
      yield* controlPlane.observe({
        scopeId: scope,
        epoch: 3,
        ownerEnvironmentId: lower,
        state: "active",
        force: true,
      }),
      { steppedDown: true },
    );
    const lease = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
    assert.strictEqual(lease.state, "standby");
    assert.strictEqual(lease.epoch, 3);
    assert.strictEqual(lease.ownerEnvironmentId, "environment-0");
  }),
);

it.effect("installStandby refuses while this machine's lease has a transfer in flight", () =>
  Effect.gen(function* () {
    const controlPlane = yield* makeMachine();
    yield* controlPlane.ensureLease(scope);
    yield* controlPlane.beginDrain({
      scopeId: scope,
      transferId: "transfer-1",
      peerEnvironmentId: peer,
      expectEpoch: 1,
    });
    assert.strictEqual(
      yield* failureOf(
        controlPlane.installStandby({ scopeId: scope, epoch: 1, ownerEnvironmentId: peer }),
      ),
      "move_in_progress",
    );
    const draining = (yield* controlPlane.get(scope)).pipe(Option.getOrThrow);
    assert.strictEqual(draining.state, "draining");
    assert.strictEqual(draining.transferId, "transfer-1");
  }),
);
