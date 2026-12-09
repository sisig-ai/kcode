import {
  type ConsolidationOp,
  EnvironmentId,
  type MemoryConsolidationSource,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  type SuiteId,
  type SuiteMemoryEntry,
  suiteScopeId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import type { ConsolidationSource, VerifiedOp } from "../consolidation/plan.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "./SuiteService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";

const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const environmentId = EnvironmentId.make("environment");
const member = ThreadId.make("thread:member");

const makeLayer = () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(environment),
  );
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];
  const service = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-consolidation-test",
        stateDir: "/tmp/kcode-suite-consolidation-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest({ defaultModelSelection: modelSelection })),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (projectId: ProjectId) =>
          Effect.sync(() =>
            Option.fromUndefinedOr(projects.find((entry) => entry.projectId === projectId)),
          ) as never,
        create: (input: { readonly projectId: ProjectId; readonly title: string }) =>
          Effect.sync(() => {
            projects.push({ projectId: input.projectId, deletedAt: null });
            return { id: input.projectId, title: input.title } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: () => Effect.succeed({ sequence: 1 } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([]) as never,
      }),
    ),
    Layer.provide(environment),
    Layer.provide(controlPlane),
    Layer.provide(NodeServices.layer),
  );
  return {
    run: <A, E, R>(
      body: (service: SuiteService.SuiteService["Service"]) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        return yield* body(suites);
      }).pipe(Effect.provide(Layer.mergeAll(database, service, controlPlane))),
  };
};

interface RunSeed {
  readonly runId: string;
  readonly suiteId: SuiteId;
  readonly snapshot: ReadonlyArray<SuiteMemoryEntry>;
  readonly state?: string;
  readonly epoch?: number;
  readonly localDate?: string;
}

const seedRun = (seed: RunSeed) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO memory_consolidation_runs (
        run_id, scope_id, suite_id, local_date, mode, state, epoch, stamp_before,
        snapshot_json, chars_before, created_at
      ) VALUES (
        ${seed.runId}, ${suiteScopeId(seed.suiteId)}, ${seed.suiteId},
        ${seed.localDate ?? "2026-12-01"}, 'auto', ${seed.state ?? "planned"},
        ${seed.epoch ?? 1}, 'before', ${JSON.stringify(seed.snapshot)},
        ${seed.snapshot.reduce((total, entry) => total + entry.text.length, 0)},
        '2026-12-01T04:00:00.000Z'
      )
    `;
  });

const seedProposal = (input: {
  readonly proposalId: string;
  readonly suiteId: SuiteId;
  readonly runId: string;
  readonly op: ConsolidationOp;
  readonly sources: ReadonlyArray<MemoryConsolidationSource>;
  readonly fingerprint?: string;
  readonly state?: string;
  readonly resolvedAt?: string | null;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO memory_proposals (
        proposal_id, scope_id, suite_id, run_id, op_json, sources_json, fingerprint, state,
        created_at, resolved_at
      ) VALUES (
        ${input.proposalId}, ${suiteScopeId(input.suiteId)}, ${input.suiteId}, ${input.runId},
        ${JSON.stringify(input.op)}, ${JSON.stringify(input.sources)},
        ${input.fingerprint ?? "fingerprint"}, ${input.state ?? "pending"},
        '2026-12-01T04:00:00.000Z', ${input.resolvedAt ?? null}
      )
    `;
  });

const sourcesOf = (
  entries: ReadonlyArray<SuiteMemoryEntry>,
  keys: ReadonlyArray<string>,
): ReadonlyArray<ConsolidationSource> =>
  keys.map((key) => {
    const entry = entries.find((candidate) => candidate.key === key);
    if (entry === undefined) throw new Error(`The test wrote no memory named ${key}.`);
    return {
      key: entry.key,
      text: entry.text,
      kind: entry.kind,
      origin: entry.origin ?? "coordinator",
      updatedAt: entry.updatedAt,
    };
  });

const verified = (entries: ReadonlyArray<SuiteMemoryEntry>, op: ConsolidationOp): VerifiedOp => ({
  op,
  sources: sourcesOf(entries, op.op === "merge" ? op.sourceKeys : [op.key]),
});

const occurrences = (haystack: string, needle: string): number => haystack.split(needle).length - 1;

const archiveRows = (suiteId: SuiteId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql<{
      readonly key: string;
      readonly text: string;
      readonly reason: string;
      readonly replacedBy: string | null;
    }>`
      SELECT key, text, reason, replaced_by AS "replacedBy" FROM memory_archive
      WHERE suite_id = ${suiteId}
      ORDER BY rowid
    `;
  });

const runState = (runId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{
      readonly state: string;
      readonly appliedJson: string | null;
      readonly appliedAt: string | null;
      readonly undoneAt: string | null;
      readonly stampAfter: string | null;
      readonly charsAfter: number | null;
    }>`
      SELECT state, applied_json AS "appliedJson", applied_at AS "appliedAt",
             undone_at AS "undoneAt", stamp_after AS "stampAfter", chars_after AS "charsAfter"
      FROM memory_consolidation_runs WHERE run_id = ${runId}
    `;
    const row = rows[0];
    assert.isDefined(row);
    return row;
  });

const historyCount = (suiteId: SuiteId, key: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS "count" FROM suite_memory_history
      WHERE suite_id = ${suiteId} AND key = ${key}
    `;
    return rows[0]?.count ?? 0;
  });

it.effect("apply archives and removes in one transaction and leaves other rows alone", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Alpha" });
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "deploy",
        text: "Ship to staging first.",
        threadId: member,
      });
      yield* TestClock.adjust("1 second");
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "reviewer",
        text: "Ask the old reviewer.",
        threadId: member,
      });
      yield* TestClock.adjust("1 second");
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "reviewer",
        text: "Ask the new reviewer.",
        threadId: member,
      });
      yield* service.writeArtifact({
        suiteId: suite.id,
        name: "decisions-log",
        content: "# Decisions\nKeep me.",
      });
      yield* service.writeArtifact({
        suiteId: suite.id,
        name: "status-log",
        content: "# Status\nKeep me too.",
      });
      yield* service.openCommitment({
        suiteId: suite.id,
        outcome: "Ship the release",
        doneWhen: "It is live.",
        owner: "coordinator",
        source: "agent",
        reliesOn: ["deploy"],
      });

      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });
      const result = yield* service.applyConsolidation({
        suiteId: suite.id,
        runId: "run-1",
        epoch: 1,
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [
          verified(snapshot, { op: "archive", key: "deploy", reason: "stale" }),
          verified(snapshot, {
            op: "forget",
            key: "reviewer",
            reason: "duplicate_of:deploy",
          }),
        ],
      });

      assert.deepEqual(result, { applied: ["deploy", "reviewer"], skipped: [] });
      assert.deepEqual(yield* service.readMemories({ suiteId: suite.id }), []);
      // The history kept for undo survives a consolidation removal.
      assert.isAbove(yield* historyCount(suite.id, "reviewer"), 0);

      const archived = yield* archiveRows(suite.id);
      assert.deepEqual(
        archived.map(({ key, reason }) => ({ key, reason })),
        [
          { key: "deploy", reason: "archive: stale" },
          { key: "reviewer", reason: "duplicate_of:deploy" },
        ],
      );
      assert.equal(archived[0]?.text, "Ship to staging first.");

      const artifact = yield* service.readArtifact({ suiteId: suite.id, name: "memory-archive" });
      assert.equal(artifact.revision, 1);
      assert.include(artifact.content, "## 2026-12-09 run run-1");
      assert.include(
        artifact.content,
        "- key: deploy; kind: fact; origin: member; reason: archive: stale",
      );
      assert.include(artifact.content, "> Ship to staging first.");
      assert.equal(occurrences(artifact.content, "<!-- kcode-archive:"), 2);

      assert.equal(
        (yield* service.readArtifact({ suiteId: suite.id, name: "decisions-log" })).content,
        "# Decisions\nKeep me.",
      );
      assert.equal(
        (yield* service.readArtifact({ suiteId: suite.id, name: "status-log" })).content,
        "# Status\nKeep me too.",
      );
      // An archive changes no decision, so nothing is flagged.
      const commitments = yield* service.listCommitments({ suiteId: suite.id });
      assert.equal(commitments[0]?.flag, null);

      const run = yield* runState("run-1");
      assert.equal(run.state, "applied");
      assert.equal(run.appliedAt, "2026-12-09T04:00:00.000Z");
      assert.isNotNull(run.stampAfter);
      assert.equal(run.charsAfter, 0);
      assert.deepEqual((JSON.parse(run.appliedJson ?? "[]") as ReadonlyArray<unknown>).length, 2);
    }),
  );
});

it.effect("a stale lease epoch refuses apply and undo and writes nothing", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const controlPlane = yield* ControlPlane.ControlPlane;
      const suite = yield* service.create({ title: "Moves away" });
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "tone",
        text: "Plain",
        threadId: member,
      });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });

      const refused = yield* service
        .applyConsolidation({
          suiteId: suite.id,
          runId: "run-1",
          epoch: 0,
          appliedAt: "2026-12-09T04:00:00.000Z",
          ops: [verified(snapshot, { op: "archive", key: "tone", reason: "stale" })],
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "SuiteConsolidationError");
      assert.deepEqual(yield* archiveRows(suite.id), []);
      assert.equal((yield* service.readMemories({ suiteId: suite.id }))[0]?.text, "Plain");
      assert.equal((yield* runState("run-1")).state, "planned");

      yield* controlPlane.installStandby({
        scopeId: suiteScopeId(suite.id),
        epoch: 2,
        ownerEnvironmentId: EnvironmentId.make("env-other"),
      });
      const readOnlyApply = yield* service
        .applyConsolidation({
          suiteId: suite.id,
          runId: "run-1",
          epoch: 2,
          appliedAt: "2026-12-09T04:00:00.000Z",
          ops: [verified(snapshot, { op: "archive", key: "tone", reason: "stale" })],
        })
        .pipe(Effect.flip);
      assert.equal(readOnlyApply._tag, "SuiteReadOnlyError");
      const readOnlyUndo = yield* service
        .undoConsolidation({ suiteId: suite.id, runId: "run-1" })
        .pipe(Effect.flip);
      assert.equal(readOnlyUndo._tag, "SuiteReadOnlyError");
    }),
  );
});

it.effect("the tombstone keeps the consumed version, so a later write is accepted", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const sql = yield* SqlClient.SqlClient;
      const suite = yield* service.create({ title: "Tombstone" });
      const written = yield* service.writeMemory({
        suiteId: suite.id,
        key: "deploy",
        text: "Ship on Fridays.",
        threadId: member,
      });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });
      yield* service.applyConsolidation({
        suiteId: suite.id,
        runId: "run-1",
        epoch: 1,
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [verified(snapshot, { op: "archive", key: "deploy", reason: "stale" })],
      });

      const tombstones = yield* sql<{ readonly forgottenAt: string }>`
        SELECT forgotten_at AS "forgottenAt" FROM suite_memory_tombstones
        WHERE suite_id = ${suite.id} AND key = 'deploy'
      `;
      assert.equal(tombstones[0]?.forgottenAt, written.entry.updatedAt);

      // A copy of the version that was consumed is still refused.
      const sameDate = yield* service
        .writeMemory({
          suiteId: suite.id,
          key: "deploy",
          text: "Ship on Fridays.",
          threadId: member,
          updatedAt: written.entry.updatedAt,
          origin: "member",
        })
        .pipe(Effect.flip);
      assert.equal(sameDate._tag, "SuiteInputError");

      yield* TestClock.adjust("1 minute");
      const later = yield* service.writeMemory({
        suiteId: suite.id,
        key: "deploy",
        text: "Ship on Mondays now.",
        threadId: member,
        origin: "member",
      });
      assert.equal(later.entry.text, "Ship on Mondays now.");
    }),
  );
});

it.effect("apply skips a key that changed after the plan", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "V6" });
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "gate",
        text: "CI is the gate.",
        threadId: member,
      });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });
      yield* TestClock.adjust("1 minute");
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "gate",
        text: "A person is the gate.",
        threadId: member,
      });

      const result = yield* service.applyConsolidation({
        suiteId: suite.id,
        runId: "run-1",
        epoch: 1,
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [verified(snapshot, { op: "archive", key: "gate", reason: "stale" })],
      });

      assert.deepEqual(result, { applied: [], skipped: ["gate"] });
      assert.equal(
        (yield* service.readMemories({ suiteId: suite.id }))[0]?.text,
        "A person is the gate.",
      );
      assert.deepEqual(yield* archiveRows(suite.id), []);
      const artifacts = yield* service.listArtifacts(suite.id);
      assert.deepEqual(
        artifacts.map((artifact) => artifact.name),
        [],
      );
    }),
  );
});

it.effect("apply refuses new text, which waits for the user as a proposal", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "No new text" });
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "gate",
        text: "CI is the gate.",
        threadId: member,
      });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });

      const refused = yield* service
        .applyConsolidation({
          suiteId: suite.id,
          runId: "run-1",
          epoch: 1,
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

      assert.equal(refused._tag, "SuiteConsolidationError");
      assert.equal(
        (yield* service.readMemories({ suiteId: suite.id }))[0]?.text,
        "CI is the gate.",
      );
      assert.deepEqual(yield* archiveRows(suite.id), []);
      assert.equal((yield* runState("run-1")).state, "planned");
    }),
  );
});

it.effect("the memory-archive artifact does not append an entry whose marker is present", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const sql = yield* SqlClient.SqlClient;
      const suite = yield* service.create({ title: "Marker" });
      const written = yield* service.writeMemory({
        suiteId: suite.id,
        key: "deploy",
        text: "Ship to staging first.",
        threadId: member,
      });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });
      yield* service.applyConsolidation({
        suiteId: suite.id,
        runId: "run-1",
        epoch: 1,
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [verified(snapshot, { op: "archive", key: "deploy", reason: "stale" })],
      });
      const first = yield* service.readArtifact({ suiteId: suite.id, name: "memory-archive" });
      assert.equal(first.revision, 1);
      assert.equal(occurrences(first.content, "<!-- kcode-archive:"), 1);

      // The same version arrives again from a linked machine, so a second run removes it again.
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at, updated_by_thread_id)
        VALUES (${suite.id}, 'deploy', ${written.entry.text}, 'fact', 'member',
                ${written.entry.updatedAt}, ${member})
      `;
      yield* sql`
        DELETE FROM suite_memory_tombstones WHERE suite_id = ${suite.id} AND key = 'deploy'
      `;
      yield* seedRun({
        runId: "run-2",
        suiteId: suite.id,
        localDate: "2026-12-02",
        snapshot: yield* service.readMemories({ suiteId: suite.id }),
      });
      yield* service.applyConsolidation({
        suiteId: suite.id,
        runId: "run-2",
        epoch: 1,
        appliedAt: "2026-12-10T04:00:00.000Z",
        ops: [
          verified(yield* service.readMemories({ suiteId: suite.id }), {
            op: "archive",
            key: "deploy",
            reason: "stale",
          }),
        ],
      });

      const second = yield* service.readArtifact({ suiteId: suite.id, name: "memory-archive" });
      assert.equal(second.revision, 1);
      assert.equal(second.content, first.content);
      assert.equal(occurrences(second.content, "<!-- kcode-archive:"), 1);
    }),
  );
});

it.effect("undo restores what the run removed, skips a later write, and is idempotent", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Undo" });
      for (const key of ["a", "b", "c"]) {
        yield* service.writeMemory({
          suiteId: suite.id,
          key,
          text: `${key} one.`,
          threadId: member,
        });
        yield* TestClock.adjust("1 second");
      }
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedRun({ runId: "run-1", suiteId: suite.id, snapshot });
      yield* service.applyConsolidation({
        suiteId: suite.id,
        runId: "run-1",
        epoch: 1,
        appliedAt: "2026-12-09T04:00:00.000Z",
        ops: [
          verified(snapshot, { op: "archive", key: "a", reason: "stale" }),
          verified(snapshot, { op: "archive", key: "b", reason: "stale" }),
          verified(snapshot, { op: "forget", key: "c", reason: "duplicate_of:a" }),
        ],
      });
      assert.deepEqual(yield* service.readMemories({ suiteId: suite.id }), []);

      yield* TestClock.adjust("1 minute");
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "b",
        text: "B written later.",
        threadId: member,
      });

      const undone = yield* service.undoConsolidation({ suiteId: suite.id, runId: "run-1" });
      assert.deepEqual(undone, { restored: ["a", "c"], skipped: ["b"] });
      const memories = yield* service.readMemories({ suiteId: suite.id });
      assert.deepEqual(
        memories
          .map(({ key, text }) => ({ key, text }))
          .toSorted((left, right) => left.key.localeCompare(right.key)),
        [
          { key: "a", text: "a one." },
          { key: "b", text: "B written later." },
          { key: "c", text: "c one." },
        ],
      );
      // The archive stays readable after an undo.
      assert.lengthOf(yield* archiveRows(suite.id), 3);
      assert.equal((yield* runState("run-1")).state, "undone");
      assert.isNotNull((yield* runState("run-1")).undoneAt);

      const again = yield* service.undoConsolidation({ suiteId: suite.id, runId: "run-1" });
      assert.deepEqual(again, { restored: [], skipped: [] });
      assert.lengthOf(yield* service.readMemories({ suiteId: suite.id }), 3);
    }),
  );
});

it.effect(
  "approve rewrites an owner entry as the owner's decision and archives the old text",
  () => {
    const suites = makeLayer();
    return suites.run(
      Effect.fnUntraced(function* (service) {
        const suite = yield* service.create({ title: "Approve" });
        yield* service.writeMemory({
          suiteId: suite.id,
          key: "merge-policy",
          text: "Never merge on Fridays.",
          kind: "preference",
        });
        const snapshot = yield* service.readMemories({ suiteId: suite.id });
        const op = {
          op: "rewrite",
          key: "merge-policy",
          text: "Never merge without a green build.",
          reason: "tighten",
        } as const;
        yield* seedProposal({
          proposalId: "proposal-1",
          suiteId: suite.id,
          runId: "run-1",
          op,
          sources: sourcesOf(snapshot, ["merge-policy"]),
        });

        const approved = yield* service.approveMemoryProposal({
          suiteId: suite.id,
          proposalId: "proposal-1",
        });
        assert.equal(approved.state, "approved");
        assert.isNotNull(approved.resolvedAt);

        const entry = (yield* service.readMemories({ suiteId: suite.id }))[0];
        assert.equal(entry?.text, "Never merge without a green build.");
        assert.equal(entry?.origin, "owner");
        assert.equal(entry?.updatedByThreadId, null);
        assert.equal(entry?.kind, "preference");

        const archived = yield* archiveRows(suite.id);
        assert.deepEqual(
          archived.map(({ key, text, reason, replacedBy }) => ({ key, text, reason, replacedBy })),
          [
            {
              key: "merge-policy",
              text: "Never merge on Fridays.",
              reason: "approved rewrite",
              replacedBy: "merge-policy",
            },
          ],
        );
        const artifact = yield* service.readArtifact({ suiteId: suite.id, name: "memory-archive" });
        assert.include(artifact.content, "> Never merge on Fridays.");
      }),
    );
  },
);

it.effect("approve turns a proposal stale when a source changed", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Stale" });
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
      });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedProposal({
        proposalId: "proposal-1",
        suiteId: suite.id,
        runId: "run-1",
        op: { op: "rewrite", key: "merge-policy", text: "Merge any day.", reason: "tighten" },
        sources: sourcesOf(snapshot, ["merge-policy"]),
      });
      yield* TestClock.adjust("1 minute");
      yield* service.writeMemory({
        suiteId: suite.id,
        key: "merge-policy",
        text: "Never merge on release days.",
        kind: "preference",
      });

      const stale = yield* service.approveMemoryProposal({
        suiteId: suite.id,
        proposalId: "proposal-1",
      });
      assert.equal(stale.state, "stale");
      assert.equal(
        (yield* service.readMemories({ suiteId: suite.id }))[0]?.text,
        "Never merge on release days.",
      );
      assert.deepEqual(yield* archiveRows(suite.id), []);
    }),
  );
});

it.effect(
  "approve merges into one key and moves the commitments that relied on the sources",
  () => {
    const suites = makeLayer();
    return suites.run(
      Effect.fnUntraced(function* (service) {
        const suite = yield* service.create({ title: "Merge" });
        for (const [key, text] of [
          ["a", "Ship to staging."],
          ["b", "Then to production."],
          ["c", "The changelog is the gate."],
        ] as const) {
          yield* service.writeMemory({ suiteId: suite.id, key, text, threadId: member });
          yield* TestClock.adjust("1 second");
        }
        const commitment = yield* service.openCommitment({
          suiteId: suite.id,
          outcome: "Ship the release",
          doneWhen: "It is live.",
          owner: "coordinator",
          source: "agent",
          reliesOn: ["a", "b", "c"],
        });
        const snapshot = yield* service.readMemories({ suiteId: suite.id });
        yield* seedProposal({
          proposalId: "proposal-1",
          suiteId: suite.id,
          runId: "run-1",
          op: {
            op: "merge",
            sourceKeys: ["a", "b"],
            newKey: "ship",
            text: "Ship to staging, then to production.",
            kind: "fact",
            reason: "same rule",
          },
          sources: sourcesOf(snapshot, ["a", "b"]),
        });
        yield* TestClock.adjust("1 minute");

        const approved = yield* service.approveMemoryProposal({
          suiteId: suite.id,
          proposalId: "proposal-1",
        });
        assert.equal(approved.state, "approved");
        assert.deepEqual(
          (yield* service.readMemories({ suiteId: suite.id }))
            .map(({ key, origin }) => ({ key, origin }))
            .toSorted((left, right) => left.key.localeCompare(right.key)),
          [
            { key: "c", origin: "member" },
            { key: "ship", origin: "owner" },
          ],
        );
        assert.deepEqual(
          (yield* service.listCommitments({ suiteId: suite.id })).find(
            (candidate) => candidate.id === commitment.id,
          )?.reliesOn,
          ["ship", "c"],
        );
        assert.deepEqual(
          (yield* archiveRows(suite.id)).map(({ key, replacedBy }) => ({ key, replacedBy })),
          [
            { key: "a", replacedBy: "ship" },
            { key: "b", replacedBy: "ship" },
          ],
        );

        // A merge cannot take a key that already holds another entry.
        yield* service.writeMemory({ suiteId: suite.id, key: "x", text: "X.", threadId: member });
        yield* service.writeMemory({ suiteId: suite.id, key: "y", text: "Y.", threadId: member });
        yield* service.writeMemory({
          suiteId: suite.id,
          key: "taken",
          text: "Taken.",
          threadId: member,
        });
        const after = yield* service.readMemories({ suiteId: suite.id });
        yield* seedProposal({
          proposalId: "proposal-2",
          suiteId: suite.id,
          runId: "run-1",
          op: {
            op: "merge",
            sourceKeys: ["x", "y"],
            newKey: "taken",
            text: "X and Y.",
            kind: "fact",
            reason: "same rule",
          },
          sources: sourcesOf(after, ["x", "y"]),
        });
        const stale = yield* service.approveMemoryProposal({
          suiteId: suite.id,
          proposalId: "proposal-2",
        });
        assert.equal(stale.state, "stale");
      }),
    );
  },
);

it.effect("dismiss records a fingerprint for thirty days", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Dismiss" });
      const snapshot = yield* service.readMemories({ suiteId: suite.id });
      yield* seedProposal({
        proposalId: "proposal-1",
        suiteId: suite.id,
        runId: "run-1",
        op: { op: "rewrite", key: "k", text: "New.", reason: "tighten" },
        sources: [],
        fingerprint: "fresh",
      });
      yield* seedProposal({
        proposalId: "proposal-old",
        suiteId: suite.id,
        runId: "run-0",
        op: { op: "rewrite", key: "k", text: "Old.", reason: "tighten" },
        sources: [],
        fingerprint: "old",
        state: "dismissed",
        resolvedAt: "1969-11-01T00:00:00.000Z",
      });
      assert.deepEqual(snapshot, []);

      const dismissed = yield* service.dismissMemoryProposal({
        suiteId: suite.id,
        proposalId: "proposal-1",
      });
      assert.equal(dismissed.state, "dismissed");
      assert.isNotNull(dismissed.resolvedAt);

      const recent = yield* service.dismissedFingerprints(
        suiteScopeId(suite.id),
        "1970-01-01T00:00:00.000Z",
      );
      assert.deepEqual([...recent], ["fresh"]);
      const later = yield* service.dismissedFingerprints(
        suiteScopeId(suite.id),
        "1970-02-15T00:00:00.000Z",
      );
      assert.deepEqual([...later], []);
    }),
  );
});

it.effect("a hand forget erases the archive rows and an agent forget does not", () => {
  const suites = makeLayer();
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const sql = yield* SqlClient.SqlClient;
      const suite = yield* service.create({ title: "Erase" });
      for (const key of ["mine", "theirs"]) {
        yield* service.writeMemory({
          suiteId: suite.id,
          key,
          text: `${key} fact.`,
          threadId: member,
        });
        yield* sql`
          INSERT INTO memory_archive (
            archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
            updated_by_thread_id, reason, replaced_by, archived_at
          ) VALUES (
            ${`archive-${key}`}, ${suiteScopeId(suite.id)}, ${suite.id}, 'run-1', ${key},
            ${`${key} fact.`}, 'fact', 'member', '2026-12-01T00:00:00.000Z', ${member},
            'archive: stale', NULL, '2026-12-01T04:00:00.000Z'
          )
        `;
      }

      yield* service.forgetMemory({ suiteId: suite.id, key: "mine" });
      yield* service.forgetMemory({ suiteId: suite.id, key: "theirs", threadId: member });
      assert.deepEqual(
        (yield* archiveRows(suite.id)).map((row) => row.key),
        ["theirs"],
      );
    }),
  );
});
