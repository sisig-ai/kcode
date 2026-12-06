import { assert, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RemoteCoordinatorOutboxModule from "./RemoteCoordinatorOutbox.ts";
import { RemoteCoordinatorOutbox } from "./RemoteCoordinatorOutbox.ts";

const environmentA = EnvironmentId.make("env-a");
const environmentB = EnvironmentId.make("env-b");

const layer = RemoteCoordinatorOutboxModule.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);

const queued = (dedupeKey: string, originEnvironmentId: EnvironmentId = environmentA) => ({
  originEnvironmentId,
  coordinatorThreadId: ThreadId.make("thread:maestro-a"),
  coordinatorRole: "maestro" as const,
  threadId: ThreadId.make("thread:worker"),
  threadTitle: "Fix the login bug",
  kind: "report" as const,
  text: `Report from thread ${dedupeKey}`,
  dedupeKey,
});

it.effect("returns queued rows at once, and only those after the cursor", () =>
  Effect.gen(function* () {
    const outbox = yield* RemoteCoordinatorOutbox;
    yield* outbox.enqueue(queued("one"));
    yield* outbox.enqueue(queued("two"));

    const all = yield* outbox.waitAfter(environmentA, 0, 25_000);
    assert.deepEqual(
      all.reports.map((report) => report.dedupeKey),
      ["one", "two"],
    );
    assert.equal(all.cursor, all.reports[1]!.id);

    const afterFirst = yield* outbox.waitAfter(environmentA, all.reports[0]!.id, 25_000);
    assert.deepEqual(
      afterFirst.reports.map((report) => report.dedupeKey),
      ["two"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("returns a row queued while it waits", () =>
  Effect.gen(function* () {
    const outbox = yield* RemoteCoordinatorOutbox;
    const waiting = yield* outbox.waitAfter(environmentA, 0, 25_000).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    yield* outbox.enqueue(queued("late"));

    const page = yield* Fiber.join(waiting);
    assert.deepEqual(
      page.reports.map((report) => report.dedupeKey),
      ["late"],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("returns nothing when the wait times out", () =>
  Effect.gen(function* () {
    const outbox = yield* RemoteCoordinatorOutbox;
    const waiting = yield* outbox.waitAfter(environmentA, 0, 5_000).pipe(Effect.forkChild);
    yield* Effect.yieldNow;
    // The wait registers its timeout once its first read finishes, which may take a turn.
    yield* TestClock.adjust("5 seconds");
    yield* Effect.yieldNow;
    yield* TestClock.adjust("5 seconds");

    const page = yield* Fiber.join(waiting);
    assert.deepEqual(page.reports, []);
    assert.equal(page.cursor, 0);
  }).pipe(Effect.provide(layer)),
);

it.effect("keeps each environment's rows apart", () =>
  Effect.gen(function* () {
    const outbox = yield* RemoteCoordinatorOutbox;
    yield* outbox.enqueue(queued("for-b", environmentB));
    yield* outbox.enqueue(queued("for-a"));

    const page = yield* outbox.waitAfter(environmentA, 0, 0);
    assert.deepEqual(
      page.reports.map((report) => report.dedupeKey),
      ["for-a"],
    );
  }).pipe(Effect.provide(layer)),
);
