import { EnvironmentId, suiteScopeId } from "@kcode/contracts";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ControlPlane from "../../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import { runMigrations } from "../Migrations.ts";

interface TableRow {
  readonly name: string;
}

interface PendingThreadRow {
  readonly suiteId: string;
  readonly itemId: string;
  readonly threadEnvironmentId: string | null;
}

// Leases only add tables: every row any table held before them is still there afterwards with the
// same values, and the suites this machine already had become active leases owned here.
it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("147 Control Plane Leases", (it) => {
  it.effect("adds its tables, keeps every row, and adopts this machine's Suites", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 145 });
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at)
        VALUES ('suite-1', 'Old suite', 'Ship it', 'thread-agent', '2026-01-01T00:00:00.000Z', NULL),
               ('suite-2', 'Archived suite', '', 'thread-old', '2026-01-01T00:00:00.000Z',
                '2026-01-02T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES ('suite-1', 'environment', 'thread-member', 'Fix it', 'launched',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, updated_at)
        VALUES ('suite-1', 'merge-policy', 'Never merge on Fridays.', 'preference',
                '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES ('suite-1', 'plan.md', '# Plan', 3, '2026-01-01T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO suite_commitments
          (commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id,
           state, relies_on, source, created_at, updated_at)
        VALUES ('commitment-1', 'suite-1', 'Fix the login bug', 'The tests pass', 'thread',
                NULL, 'thread-member', 'open', '[]', 'launch',
                '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO suite_needs_you
          (suite_id, item_id, kind, title, thread_environment_id, thread_id, since)
        VALUES ('suite-1', 'item-1', 'approval', 'Run the migration?', NULL, 'thread-member',
                '2026-01-01T00:00:00.000Z')
      `;
      const tables = (yield* sql<TableRow>`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'
          AND name != 'effect_sql_migrations' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%'
        ORDER BY name
      `).map((row) => row.name);
      const before = new Map<string, ReadonlyArray<Record<string, unknown>>>();
      for (const table of tables) {
        before.set(table, yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`));
      }

      yield* runMigrations();

      for (const table of tables) {
        const old = before.get(table) ?? [];
        const columns = Object.keys(old[0] ?? {});
        // New columns are allowed; every old column of every row keeps its value.
        const project = (rows: ReadonlyArray<Record<string, unknown>>) =>
          rows.map((row) => String(columns.map((column) => row[column]))).toSorted();
        const after = yield* sql.unsafe<Record<string, unknown>>(`SELECT * FROM "${table}"`);
        assert.deepStrictEqual(project(after), project(old), table);
      }
      for (const table of [
        "control_plane_leases",
        "control_plane_epochs",
        "control_plane_transfers",
        "coordinator_report_cursors",
      ]) {
        assert.deepStrictEqual(yield* sql.unsafe(`SELECT * FROM "${table}"`), [], table);
      }

      const context = yield* Layer.build(
        ControlPlane.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SqlClient.SqlClient, sql),
              Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
                getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-a")),
              }),
            ),
          ),
        ),
      );
      const controlPlane = Context.get(context, ControlPlane.ControlPlane);

      const leases = yield* controlPlane.list;
      assert.deepStrictEqual(
        leases.map((lease) => [
          lease.scopeId,
          lease.epoch,
          lease.ownerEnvironmentId,
          lease.state,
          lease.transferId,
        ]),
        [
          ["suite:suite-1", 1, "environment-a", "active", null],
          ["suite:suite-2", 1, "environment-a", "active", null],
        ],
      );
      for (const suiteId of ["suite-1", "suite-2"]) {
        const epochs = yield* controlPlane.epochs(suiteScopeId(suiteId));
        assert.deepStrictEqual(
          epochs.map((epoch) => [epoch.epoch, epoch.ownerEnvironmentId, epoch.forced]),
          [[1, "environment-a", false]],
          suiteId,
        );
      }
      assert.isTrue(Option.isSome(yield* controlPlane.get(suiteScopeId("suite-1"))));

      const commitments = yield* sql<PendingThreadRow>`
        SELECT suite_id AS "suiteId", commitment_id AS "itemId",
               thread_environment_id AS "threadEnvironmentId"
        FROM suite_commitments
      `;
      assert.deepStrictEqual(commitments, [
        { suiteId: "suite-1", itemId: "commitment-1", threadEnvironmentId: "environment-a" },
      ]);
      const needsYou = yield* sql<PendingThreadRow>`
        SELECT suite_id AS "suiteId", item_id AS "itemId",
               thread_environment_id AS "threadEnvironmentId"
        FROM suite_needs_you
      `;
      assert.deepStrictEqual(needsYou, [
        { suiteId: "suite-1", itemId: "item-1", threadEnvironmentId: "environment-a" },
      ]);

      assert.strictEqual(yield* controlPlane.adoptLocalSuites, 0);
      assert.strictEqual((yield* controlPlane.list).length, 2);
    }),
  );
});
