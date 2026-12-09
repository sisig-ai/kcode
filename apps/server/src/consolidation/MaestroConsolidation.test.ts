import { type ConsolidationOp, type MaestroMemoryEntry } from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as MaestroMemoryStore from "../maestro/MaestroMemory.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import {
  MaestroConsolidation,
  eraseArchivedEntries,
  layer as maestroConsolidationLayer,
  type MaestroConsolidationShape,
} from "./MaestroConsolidation.ts";
import type { ConsolidationSource, VerifiedOp } from "./plan.ts";

const makeHarness = () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const memoryLayer = MaestroMemoryStore.layer.pipe(
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), {
        prefix: "kcode-maestro-consolidation-test-",
      }).pipe(Layer.provideMerge(NodeServices.layer)),
    ),
  );
  const consolidationLayer = maestroConsolidationLayer.pipe(
    Layer.provide(Layer.mergeAll(database, migrations, memoryLayer)),
  );
  const services = Layer.mergeAll(database, memoryLayer, consolidationLayer, NodeServices.layer);
  return {
    run: <A, E, R>(
      body: (input: {
        readonly memory: MaestroMemoryStore.MaestroMemory["Service"];
        readonly consolidation: MaestroConsolidationShape;
      }) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const memory = yield* MaestroMemoryStore.MaestroMemory;
        const consolidation = yield* MaestroConsolidation;
        return yield* body({ memory, consolidation });
      }).pipe(Effect.provide(services)),
  };
};

const sourcesOf = (
  snapshot: ReadonlyArray<MaestroMemoryEntry>,
  keys: ReadonlyArray<string>,
): ReadonlyArray<ConsolidationSource> =>
  keys.map((key) => {
    const entry = snapshot.find((candidate) => candidate.key === key);
    if (entry === undefined) throw new Error(`The test wrote no memory named ${key}.`);
    return {
      key: entry.key,
      text: entry.text,
      kind: entry.kind,
      origin: null,
      updatedAt: entry.updatedAt,
    };
  });

const verified = (
  snapshot: ReadonlyArray<MaestroMemoryEntry>,
  op: ConsolidationOp,
): VerifiedOp => ({
  op,
  sources: sourcesOf(snapshot, op.op === "merge" ? op.sourceKeys : [op.key]),
});

interface RunSeed {
  readonly runId: string;
  readonly snapshot: ReadonlyArray<MaestroMemoryEntry>;
  readonly state?: string;
  readonly localDate?: string;
  readonly appliedJson?: string | null;
}

const seedRun = (seed: RunSeed) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO memory_consolidation_runs (
        run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
        snapshot_json, applied_json, chars_before, created_at
      ) VALUES (
        ${seed.runId}, 'maestro', NULL, ${seed.localDate ?? "2026-12-01"}, 'auto',
        ${seed.state ?? "planned"}, 0, 'before', ${JSON.stringify(seed.snapshot)},
        ${seed.appliedJson ?? null}, ${null}, '2026-12-01T04:00:00.000Z'
      )
    `;
  });

const seedProposal = (input: {
  readonly proposalId: string;
  readonly runId: string;
  readonly op: ConsolidationOp;
  readonly sources: ReadonlyArray<ConsolidationSource>;
  readonly state?: string;
  readonly fingerprint?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO memory_proposals (
        proposal_id, scope_id, suite_id, run_id, op_json, sources_json, fingerprint, state,
        created_at
      ) VALUES (
        ${input.proposalId}, 'maestro', NULL, ${input.runId}, ${JSON.stringify(input.op)},
        ${JSON.stringify(input.sources)}, ${input.fingerprint ?? "fingerprint"},
        ${input.state ?? "pending"}, '2026-12-01T04:00:00.000Z'
      )
    `;
  });

const insertArchive = (input: {
  readonly archiveId: string;
  readonly runId: string;
  readonly key: string;
  readonly text: string;
  readonly reason?: string;
  readonly archivedAt?: string;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO memory_archive (
        archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
        updated_by_thread_id, reason, replaced_by, archived_at
      ) VALUES (
        ${input.archiveId}, 'maestro', NULL, ${input.runId}, ${input.key}, ${input.text},
        'fact', NULL, '2026-11-01T00:00:00.000Z', NULL, ${input.reason ?? "archive: stale"},
        NULL, ${input.archivedAt ?? "2026-12-01T04:00:00.000Z"}
      )
    `;
  });

const runState = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly state: string;
      readonly appliedJson: string | null;
      readonly stampAfter: string | null;
      readonly charsAfter: number | null;
    }>`
      SELECT state, applied_json AS "appliedJson", stamp_after AS "stampAfter",
             chars_after AS "charsAfter"
      FROM memory_consolidation_runs WHERE run_id = ${runId}
    `;
    const row = rows[0];
    assert.isDefined(row);
    return row;
  });

const archiveKeys = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly key: string }>`
      SELECT key FROM memory_archive WHERE scope_id = 'maestro' ORDER BY rowid
    `;
    return rows.map((row) => row.key);
  });

it.effect("apply archives and removes in one file write, and undo puts the entries back", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      const first = yield* memory.write({ key: "a", text: "A fact.", kind: "fact" });
      const second = yield* memory.write({ key: "b", text: "B fact.", kind: "project" });
      const snapshot = yield* memory.read();
      yield* seedRun({ runId: "run-1", snapshot });

      const result = yield* consolidation.apply({
        runId: "run-1",
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [
          verified(snapshot, { op: "archive", key: "a", reason: "stale" }),
          verified(snapshot, { op: "forget", key: "b", reason: "duplicate_of:a" }),
        ],
      });

      assert.deepEqual([...result.applied].sort(), ["a", "b"]);
      assert.deepEqual(result.skipped, []);
      assert.deepEqual(yield* memory.read(), []);
      assert.deepEqual((yield* archiveKeys()).sort(), ["a", "b"]);
      const applied = yield* runState("run-1");
      assert.equal(applied.state, "applied");
      assert.isNotNull(applied.stampAfter);
      assert.equal(applied.charsAfter, 0);
      const appliedJson = JSON.parse(applied.appliedJson ?? "{}") as {
        readonly hashBefore?: string;
        readonly hashAfter?: string;
      };
      assert.equal(typeof appliedJson.hashBefore, "string");
      assert.equal(typeof appliedJson.hashAfter, "string");
      assert.notEqual(appliedJson.hashBefore, appliedJson.hashAfter);

      const undone = yield* consolidation.undo({ runId: "run-1" });
      assert.deepEqual([...undone.restored].sort(), ["a", "b"]);
      assert.deepEqual(undone.skipped, []);
      const restored = yield* memory.read();
      assert.deepEqual(
        restored
          .map(({ key, text, kind }) => ({ key, text, kind }))
          .sort((left, right) => left.key.localeCompare(right.key)),
        [
          { key: "a", text: first.entry.text, kind: "fact" },
          { key: "b", text: second.entry.text, kind: "project" },
        ],
      );
      // The archive stays readable after an undo, and the run is undone once.
      assert.deepEqual((yield* archiveKeys()).sort(), ["a", "b"]);
      assert.equal((yield* runState("run-1")).state, "undone");
      assert.deepEqual(yield* consolidation.undo({ runId: "run-1" }), {
        restored: [],
        skipped: [],
      });
    }),
  );
});

it.effect("apply skips a key whose version changed after the plan", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      yield* memory.write({ key: "gate", text: "CI is the gate." });
      const snapshot = yield* memory.read();
      yield* seedRun({ runId: "run-1", snapshot });
      yield* TestClock.adjust("1 second");
      yield* memory.write({ key: "gate", text: "A person is the gate." });

      const result = yield* consolidation.apply({
        runId: "run-1",
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [verified(snapshot, { op: "archive", key: "gate", reason: "stale" })],
      });

      assert.deepEqual(result, { applied: [], skipped: ["gate"] });
      assert.deepEqual(yield* archiveKeys(), []);
      assert.equal((yield* memory.read())[0]?.text, "A person is the gate.");
    }),
  );
});

it.effect("apply refuses new text, which waits for the user as a proposal", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      yield* memory.write({ key: "gate", text: "CI is the gate." });
      const snapshot = yield* memory.read();
      yield* seedRun({ runId: "run-1", snapshot });

      const refused = yield* consolidation
        .apply({
          runId: "run-1",
          appliedAt: "2026-12-09T04:00:00.000Z",
          ops: [
            verified(snapshot, {
              op: "rewrite",
              key: "gate",
              text: "A person is the gate.",
              reason: "tighten",
            }),
          ],
        })
        .pipe(Effect.flip);

      assert.equal(refused._tag, "MaestroConsolidationError");
      assert.equal((yield* runState("run-1")).state, "planned");
    }),
  );
});

it.effect("settle marks a run failed before the batch wrote and removes its archive rows", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      const saved = yield* memory.write({ key: "a", text: "A fact." });
      const hashBefore = yield* memory.fileHash;
      yield* seedRun({
        runId: "run-1",
        snapshot: [saved.entry],
        state: "applying",
        appliedJson: JSON.stringify({
          ops: [{ op: "archive", key: "a", reason: "stale" }],
          hashBefore,
          hashAfter: "an-expected-hash-that-never-arrived",
        }),
      });
      yield* insertArchive({ archiveId: "archive-1", runId: "run-1", key: "a", text: "A fact." });

      yield* consolidation.settleApplyingRuns;

      assert.equal((yield* runState("run-1")).state, "failed");
      assert.deepEqual(yield* archiveKeys(), []);
      assert.equal((yield* memory.read())[0]?.key, "a");
    }),
  );
});

it.effect("settle marks a run applied when the batch wrote and keeps its archive rows", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      const saved = yield* memory.write({ key: "a", text: "A fact." });
      const hashBefore = yield* memory.fileHash;
      const batch = yield* memory.applyBatch({
        ops: [{ kind: "remove", key: "a", expectedUpdatedAt: saved.entry.updatedAt }],
      });
      yield* seedRun({
        runId: "run-1",
        snapshot: [saved.entry],
        state: "applying",
        appliedJson: JSON.stringify({
          ops: [{ op: "archive", key: "a", reason: "stale" }],
          hashBefore,
          hashAfter: batch.hashAfter,
        }),
      });
      yield* insertArchive({ archiveId: "archive-1", runId: "run-1", key: "a", text: "A fact." });

      yield* consolidation.settleApplyingRuns;

      const run = yield* runState("run-1");
      assert.equal(run.state, "applied");
      assert.isNotNull(run.stampAfter);
      assert.deepEqual(yield* archiveKeys(), ["a"]);
      assert.deepEqual(yield* memory.read(), []);
    }),
  );
});

it.effect(
  "approve rewrites an owner entry as the owner's decision and archives the old text",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ memory, consolidation }) {
        yield* memory.write({
          key: "merge-policy",
          text: "Never merge on Fridays.",
          kind: "preference",
        });
        const snapshot = yield* memory.read();
        yield* seedProposal({
          proposalId: "proposal-1",
          runId: "run-1",
          op: {
            op: "rewrite",
            key: "merge-policy",
            text: "Never merge without a green build.",
            reason: "tighten",
          },
          sources: sourcesOf(snapshot, ["merge-policy"]),
        });

        const approved = yield* consolidation.approveProposal({ proposalId: "proposal-1" });
        assert.equal(approved.state, "approved");
        assert.isNotNull(approved.resolvedAt);
        const entry = (yield* memory.read())[0];
        assert.equal(entry?.text, "Never merge without a green build.");
        assert.equal(entry?.kind, "preference");
        assert.deepEqual(yield* archiveKeys(), ["merge-policy"]);
      }),
    );
  },
);

it.effect("approve turns a proposal stale when a source changed, and dismiss resolves it", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      yield* memory.write({ key: "policy", text: "Old policy." });
      const snapshot = yield* memory.read();
      yield* seedProposal({
        proposalId: "proposal-1",
        runId: "run-1",
        op: { op: "rewrite", key: "policy", text: "New policy.", reason: "tighten" },
        sources: sourcesOf(snapshot, ["policy"]),
      });
      yield* TestClock.adjust("1 second");
      yield* memory.write({ key: "policy", text: "A later policy." });

      const stale = yield* consolidation.approveProposal({ proposalId: "proposal-1" });
      assert.equal(stale.state, "stale");
      assert.equal((yield* memory.read())[0]?.text, "A later policy.");
      assert.deepEqual(yield* archiveKeys(), []);

      yield* seedProposal({
        proposalId: "proposal-2",
        runId: "run-1",
        op: { op: "rewrite", key: "policy", text: "New policy.", reason: "tighten" },
        sources: sourcesOf(yield* memory.read(), ["policy"]),
      });
      const dismissed = yield* consolidation.dismissProposal({ proposalId: "proposal-2" });
      assert.equal(dismissed.state, "dismissed");
    }),
  );
});

it.effect("recall finds an owner preference, an archived entry and a checkpoint quote", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ memory, consolidation }) {
      yield* memory.write({
        key: "pref-friday",
        text: "Never merge on a Friday.",
        kind: "preference",
      });
      yield* memory.write({ key: "status", text: "The Friday deploy shipped.", kind: "fact" });
      yield* insertArchive({
        archiveId: "archive-1",
        runId: "run-1",
        key: "old-release",
        text: "The Friday release slipped.",
        reason: "archive: stale",
      });
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, epoch, claimed_at, checkpoint_json
        ) VALUES (
          'thread:maestro', '2026-11-30', 'maestro', 'ready', 0, '2026-11-30T23:00:00.000Z',
          ${JSON.stringify({
            ledger: [{ quote: "We ship on Friday again.", gloss: "Owner plan." }],
            direction: "Friday release.",
          })}
        )
      `;

      const text = yield* consolidation.recall({ query: "friday" });
      const lines = text.split("\n");
      assert.include(lines[0] ?? "", "[preference] pref-friday");
      assert.include(text, "[archived fact] old-release: The Friday release slipped.");
      assert.include(text, '"We ship on Friday again." - Owner plan.');
      assert.isAtMost(text.length, 4_000 + 200);
    }),
  );
});

it.effect("a hand forget erases the archive rows for the key", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* () {
      yield* insertArchive({ archiveId: "archive-1", runId: "run-1", key: "mine", text: "Mine." });
      yield* insertArchive({
        archiveId: "archive-2",
        runId: "run-1",
        key: "other",
        text: "Other.",
      });

      yield* eraseArchivedEntries("mine");

      assert.deepEqual(yield* archiveKeys(), ["other"]);
    }),
  );
});
