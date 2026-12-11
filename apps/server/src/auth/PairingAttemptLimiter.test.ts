import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as PairingAttemptLimiter from "./PairingAttemptLimiter.ts";

const layer = Layer.mergeAll(PairingAttemptLimiter.layer, TestClock.layer());

const recordFailures = (peerAddress: string, count: number) =>
  Effect.gen(function* () {
    const limiter = yield* PairingAttemptLimiter.PairingAttemptLimiter;
    for (let index = 0; index < count; index += 1) {
      yield* limiter.recordFailure(peerAddress);
    }
  });

it.effect("locks only the peer after 5 failures, and the lock ends after 15 minutes", () =>
  Effect.gen(function* () {
    const limiter = yield* PairingAttemptLimiter.PairingAttemptLimiter;

    yield* recordFailures("peer-a", 4);
    assert.equal(yield* limiter.check("peer-a"), "ok");

    yield* limiter.recordFailure("peer-a");
    assert.equal(yield* limiter.check("peer-a"), "peer-locked");
    assert.equal(yield* limiter.check("peer-b"), "ok");

    yield* TestClock.adjust(Duration.minutes(15));
    assert.equal(yield* limiter.check("peer-a"), "ok");
  }).pipe(Effect.provide(layer)),
);

it.effect("clears a peer's failures on success", () =>
  Effect.gen(function* () {
    const limiter = yield* PairingAttemptLimiter.PairingAttemptLimiter;

    yield* recordFailures("peer-a", 4);
    yield* limiter.recordSuccess("peer-a");
    yield* recordFailures("peer-a", 4);
    assert.equal(yield* limiter.check("peer-a"), "ok");

    yield* limiter.recordFailure("peer-a");
    assert.equal(yield* limiter.check("peer-a"), "peer-locked");
  }).pipe(Effect.provide(layer)),
);

it.effect("locks every peer after 20 failures across peers, for 5 minutes", () =>
  Effect.gen(function* () {
    const limiter = yield* PairingAttemptLimiter.PairingAttemptLimiter;

    for (let index = 0; index < 20; index += 1) {
      yield* limiter.recordFailure(`peer-${index}`);
    }
    assert.equal(yield* limiter.check("peer-new"), "global-locked");

    yield* TestClock.adjust(Duration.minutes(5));
    assert.equal(yield* limiter.check("peer-new"), "ok");
  }).pipe(Effect.provide(layer)),
);

it.effect("does not count failures older than 10 minutes", () =>
  Effect.gen(function* () {
    const limiter = yield* PairingAttemptLimiter.PairingAttemptLimiter;

    yield* recordFailures("peer-a", 4);
    yield* TestClock.adjust(Duration.minutes(11));
    yield* recordFailures("peer-a", 4);
    assert.equal(yield* limiter.check("peer-a"), "ok");
  }).pipe(Effect.provide(layer)),
);

it.effect("caps the per-peer map at 1000 entries, dropping the oldest", () =>
  Effect.gen(function* () {
    const limiter = yield* PairingAttemptLimiter.PairingAttemptLimiter;

    yield* recordFailures("peer-oldest", 4);
    for (let index = 0; index < 999; index += 1) {
      yield* limiter.recordFailure(`peer-${index}`);
    }
    yield* limiter.recordFailure("peer-newest");
    yield* limiter.recordFailure("peer-oldest");

    yield* TestClock.adjust(Duration.minutes(6));
    assert.equal(yield* limiter.check("peer-oldest"), "ok");
  }).pipe(Effect.provide(layer)),
);
