import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runMigrations } from "../persistence/Migrations.ts";
import { drainIndex, semanticHits, type Encoder } from "./index.ts";
import { drainBatchOnce, newDrainState, startIndexLoop } from "./indexLoop.ts";

const hashOf = (token: string): number => {
  let hash = 0x811c9dc5;
  for (let index = 0; index < token.length; index++) {
    hash = Math.imul(hash ^ token.charCodeAt(index), 0x01000193) >>> 0;
  }
  return hash;
};

const fakeEncoder: Encoder = {
  embed(text: string): Float32Array {
    const vector = new Float32Array(256);
    for (const token of text.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
      vector[hashOf(token) % 256] = (vector[hashOf(token) % 256] ?? 0) + 1;
    }
    let norm = 0;
    for (const value of vector) norm += value * value;
    norm = Math.sqrt(norm);
    if (norm > 0) {
      for (let index = 0; index < vector.length; index++) vector[index] = vector[index]! / norm;
    }
    return vector;
  },
};

const signalingEncoder = (active: Deferred.Deferred<void>): Encoder => {
  let signaled = false;
  return {
    embed(text: string): Float32Array {
      if (!signaled) {
        signaled = true;
        Deferred.doneUnsafe(active, Exit.void);
      }
      return fakeEncoder.embed(text);
    },
  };
};

const at = "2026-01-01T00:00:00.000Z";

const seedSuite = Effect.fn("SemanticIndexLoopTest.seedSuite")(function* (
  sql: SqlClient.SqlClient,
  suiteId: string,
) {
  yield* sql`
    INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
    VALUES (${suiteId}, ${suiteId}, ${`slug-${suiteId}`}, '', ${`coord-${suiteId}`}, ${at}, NULL, 0)
  `;
});

const seedMemory = Effect.fn("SemanticIndexLoopTest.seedMemory")(function* (
  sql: SqlClient.SqlClient,
  suiteId: string,
  key: string,
  text: string,
) {
  yield* sql`
    INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at)
    VALUES (${suiteId}, ${key}, ${text}, 'fact', 'coordinator', ${at})
  `;
});

const pendingCount = (sql: SqlClient.SqlClient) =>
  sql<{ readonly n: number }>`SELECT count(*) AS n FROM semantic_pending`.pipe(
    Effect.map((rows) => rows[0]?.n ?? -1),
  );

const memoryHitIds = (suiteId: string, query: string) =>
  semanticHits({ query, domain: "memory", suiteId, limit: 100 }, fakeEncoder).pipe(
    Effect.map((hits) => hits.map((hit) => hit.id)),
  );

const pad2 = (value: number): string => String(value).padStart(2, "0");

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("semantic index loop", (it) => {
  it.effect("concurrent drains beside the background loop leave no pending work behind", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSuite(sql, "suite-concurrent");
      for (let index = 0; index < 30; index++) {
        yield* seedMemory(sql, "suite-concurrent", `mem-${pad2(index)}`, "ship on tuesday");
      }
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* startIndexLoop(fakeEncoder);
          const counts = yield* Effect.all(
            [drainIndex(fakeEncoder), drainIndex(fakeEncoder), drainIndex(fakeEncoder)],
            { concurrency: "unbounded" },
          );
          assert.isTrue(
            counts.reduce((sum, count) => sum + count, 0) >= 30,
            `counts ${counts.join(",")}`,
          );
          assert.equal(yield* pendingCount(sql), 0);
          // A queued background slice must not resurrect pending rows after the drains return.
          yield* TestClock.adjust("5 seconds");
          assert.equal(yield* pendingCount(sql), 0);
          const ids = yield* memoryHitIds("suite-concurrent", "ship tuesday");
          assert.include(ids, "mem-00");
          assert.include(ids, "mem-29");
          assert.equal(yield* drainIndex(fakeEncoder), 0);
        }),
      );
    }),
  );

  it.effect("backfill advances in every slice while writes keep succeeding", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSuite(sql, "suite-fair");
      for (let index = 0; index < 60; index++) {
        yield* seedMemory(
          sql,
          "suite-fair",
          `mem-bf-${pad2(index)}`,
          "ship on tuesday backfill payload",
        );
      }
      yield* sql`DELETE FROM semantic_pending`;
      yield* sql`
        UPDATE semantic_cursors SET cursor_suite_id = '', cursor_item_id = '', complete = 0
      `;
      const state = newDrainState();
      let memoryCompleteAtSlice = -1;
      for (let round = 1; round <= 20; round++) {
        yield* seedMemory(sql, "suite-fair", `zz-new-${pad2(round)}`, "mend bicycle continuous");
        const outcome = yield* drainBatchOnce(sql, fakeEncoder, state);
        assert.isTrue(outcome.progressed, `slice ${round} made no progress`);
        const cursors = yield* sql<{ readonly complete: number }>`
          SELECT complete FROM semantic_cursors WHERE domain = 'memory'
        `;
        if (cursors[0]?.complete === 1 && memoryCompleteAtSlice === -1) {
          memoryCompleteAtSlice = round;
        }
      }
      assert.isAbove(memoryCompleteAtSlice, 0, "memory backfill never completed");
      for (let round = 0; round < 30; round++) {
        const outcome = yield* drainBatchOnce(sql, fakeEncoder, state);
        if (!outcome.progressed) break;
      }
      assert.equal(yield* pendingCount(sql), 0);
      const ids = yield* memoryHitIds("suite-fair", "mend bicycle");
      assert.include(ids, "zz-new-20");
    }),
  );

  it.effect("poison rows back off between slices without starving later writes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSuite(sql, "suite-poison");
      for (let index = 0; index < 25; index++) {
        yield* seedMemory(sql, "suite-poison", `a-poison-${pad2(index)}`, "poison payload here");
      }
      yield* sql`
        UPDATE semantic_pending SET enqueued_at = '2026-01-01T00:00:00.000Z'
        WHERE domain = 'memory' AND suite_id = 'suite-poison'
      `;
      for (let index = 0; index < 3; index++) {
        yield* seedMemory(sql, "suite-poison", `z-good-${index}`, "ship on tuesday");
      }
      yield* sql`
        UPDATE semantic_pending SET enqueued_at = '2026-03-01T00:00:00.000Z'
        WHERE domain = 'memory' AND suite_id = 'suite-poison' AND item_id LIKE 'z-good-%'
      `;
      yield* sql`UPDATE semantic_cursors SET complete = 1`;
      const attempts = { poison: 0, fail: true };
      const encoder: Encoder = {
        embed(text: string): Float32Array {
          if (text.toLowerCase().includes("poison")) {
            attempts.poison += 1;
            if (attempts.fail) throw new Error("poison embed");
          }
          return fakeEncoder.embed(text);
        },
      };
      const state = newDrainState();
      const slice = () => drainBatchOnce(sql, encoder, state);

      const first = yield* slice();
      assert.equal(first.processed, 0);
      assert.equal(attempts.poison, 25);

      const second = yield* slice();
      assert.equal(second.processed, 3);
      assert.equal(attempts.poison, 25);
      assert.deepStrictEqual([...(yield* memoryHitIds("suite-poison", "ship tuesday"))].sort(), [
        "z-good-0",
        "z-good-1",
        "z-good-2",
      ]);

      const third = yield* slice();
      assert.equal(third.processed, 0);
      assert.equal(attempts.poison, 50);

      const fourth = yield* slice();
      assert.equal(fourth.processed, 0);
      assert.equal(attempts.poison, 50);

      attempts.fail = false;
      yield* slice();
      assert.equal(attempts.poison, 50);
      yield* slice();
      assert.equal(attempts.poison, 50);

      const retry = yield* slice();
      assert.equal(retry.processed, 25);
      assert.equal(attempts.poison, 75);
      const poisonIds = yield* memoryHitIds("suite-poison", "poison payload");
      assert.equal(poisonIds.length, 25);
      assert.include(poisonIds, "a-poison-00");
    }),
  );

  it.effect("interruption releases the drain lock for the next drain", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSuite(sql, "suite-interrupt");
      for (let index = 0; index < 80; index++) {
        yield* seedMemory(
          sql,
          "suite-interrupt",
          `int-${pad2(index)}`,
          "ship on tuesday interruption payload. ".repeat(20),
        );
      }
      const active = yield* Deferred.make<void>();
      const fiber = yield* drainIndex(signalingEncoder(active)).pipe(
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Deferred.await(active);
      yield* Fiber.interrupt(fiber);
      const interrupted = yield* Fiber.await(fiber);
      assert.isTrue(
        interrupted._tag === "Failure" && Cause.hasInterruptsOnly(interrupted.cause),
        "drain finished before it could be interrupted",
      );
      yield* drainIndex(fakeEncoder);
      assert.equal(yield* pendingCount(sql), 0);
      assert.include(yield* memoryHitIds("suite-interrupt", "ship tuesday"), "int-79");

      for (let index = 0; index < 40; index++) {
        yield* seedMemory(
          sql,
          "suite-interrupt",
          `bg-${pad2(index)}`,
          "mend the bicycle while the loop runs. ".repeat(20),
        );
      }
      const loopActive = yield* Deferred.make<void>();
      const loopScope = yield* Scope.make();
      yield* startIndexLoop(signalingEncoder(loopActive)).pipe(
        Effect.provideService(Scope.Scope, loopScope),
      );
      yield* Deferred.await(loopActive);
      yield* Scope.close(loopScope, Exit.void);
      yield* drainIndex(fakeEncoder);
      assert.equal(yield* pendingCount(sql), 0);
      assert.include(yield* memoryHitIds("suite-interrupt", "mend bicycle"), "bg-39");
    }),
  );

  it.effect("long documents index in bounded batches and unchanged passages stay untouched", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations();
      yield* seedSuite(sql, "suite-long");
      const text = `${"filler words pad the chunk stream. ".repeat(1400)}the harbor signal lantern briefing ends`;
      yield* seedMemory(sql, "suite-long", "long-doc", text);
      yield* drainIndex(fakeEncoder);

      const hits = yield* semanticHits(
        {
          query: "harbor signal lantern briefing",
          domain: "memory",
          suiteId: "suite-long",
          limit: 10,
        },
        fakeEncoder,
      );
      assert.equal(hits[0]?.id, "long-doc");
      assert.isTrue((hits[0]?.offset ?? 0) > 1_000, `offset ${hits[0]?.offset}`);

      const counts = yield* sql<{ readonly n: number }>`
        SELECT count(*) AS n FROM semantic_passages
        WHERE domain = 'memory' AND suite_id = 'suite-long' AND item_id = 'long-doc'
      `;
      const total = counts[0]?.n ?? 0;
      assert.isAbove(total, 25);

      yield* sql`
        UPDATE semantic_passages SET updated_at = 'sentinel'
        WHERE domain = 'memory' AND suite_id = 'suite-long' AND item_id = 'long-doc'
      `;
      yield* sql`
        INSERT INTO semantic_pending (domain, suite_id, item_id, version, enqueued_at)
        VALUES ('memory', 'suite-long', 'long-doc', 0, '2026-04-01T00:00:00.000Z')
      `;
      assert.isAbove(yield* drainIndex(fakeEncoder), 0);
      const untouched = yield* sql<{ readonly n: number }>`
        SELECT count(*) AS n FROM semantic_passages
        WHERE domain = 'memory' AND suite_id = 'suite-long' AND item_id = 'long-doc'
          AND updated_at = 'sentinel'
      `;
      assert.equal(untouched[0]?.n, total);
    }),
  );
});
