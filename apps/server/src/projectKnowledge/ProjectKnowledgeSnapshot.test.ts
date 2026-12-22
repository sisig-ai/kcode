import {
  ProjectId,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  SUITE_MEMORY_MAX_ENTRIES,
  type ProjectKnowledgeSnapshot,
  type RepositoryIdentity,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test-side SHA-256 over a fixture table object.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { canonicalJson } from "../controlPlane/SuiteSnapshot.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { SUITE_MEMORY_HISTORY_VERSIONS } from "../suite/SuiteService.ts";
import * as ProjectKnowledge from "./ProjectKnowledge.ts";
import { PROJECT_KNOWLEDGE_SNAPSHOT_TABLES } from "./ProjectKnowledgeSnapshot.ts";

const PROJECT_A = ProjectId.make("project-a");
const PROJECT_B = ProjectId.make("project-b");
const PROJECT_C = ProjectId.make("project-c");
const WORKSPACE_A = "/home/alpha/machine-a-workspace-root";
const WORKSPACE_B = "/tmp/beta-workspace-root";
const WORKSPACE_C = "/home/gamma/machine-c-workspace-root";

type SnapshotTables = Record<string, Array<Record<string, unknown>>>;

const makeTest = () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const service = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, migrations)),
    Layer.provide(database),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, ProjectKnowledge.ProjectKnowledge | SqlClient.SqlClient>,
  ) => effect.pipe(Effect.provide(Layer.merge(database, service)));
  return { run };
};

const seedProject = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  title: string,
  workspaceRoot: string,
) => sql`
  INSERT INTO projection_projects
    (project_id, title, workspace_root, scripts_json, created_at, updated_at)
  VALUES (
    ${projectId}, ${title}, ${workspaceRoot}, '[]',
    '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
  )
`;

const seedProjectA = (sql: SqlClient.SqlClient) =>
  Effect.gen(function* () {
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads
        (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
         created_at, updated_at, payload_json)
      VALUES (
        'thread-local', ${PROJECT_A}, 'Local chat', 'codex', 'full-access', 'default',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', '{}'
      )
    `;
    yield* sql`
      INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
      VALUES (${PROJECT_A}, 1, 'daily', '2026-01-05T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_memories
        (project_id, key, text, kind, origin, updated_at, updated_by_thread_id)
      VALUES
        (${PROJECT_A}, 'owner-key', 'Owner fact.', 'preference', 'owner',
         '2026-01-02T00:00:00.000Z', 'thread-local'),
        (${PROJECT_A}, 'member-key', 'Member fact.', 'fact', 'member',
         '2026-01-03T00:00:00.000Z', 'thread-local'),
        (${PROJECT_A}, 'history-key', 'Current text.', 'fact', 'owner',
         '2026-01-04T00:00:00.000Z', 'thread-local')
    `;
    yield* sql`
      INSERT INTO project_memory_history
        (project_id, key, version, text, kind, origin, updated_at, updated_by_thread_id,
         replaced_at)
      VALUES
        (${PROJECT_A}, 'history-key', 1, 'First text.', 'fact', 'owner',
         '2026-01-01T00:00:00.000Z', 'thread-local', '2026-01-02T00:00:00.000Z'),
        (${PROJECT_A}, 'history-key', 2, 'Second text.', 'fact', 'owner',
         '2026-01-02T00:00:00.000Z', 'thread-local', '2026-01-03T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_memory_tombstones (project_id, key, forgotten_at)
      VALUES (${PROJECT_A}, 'forgotten-key', '2026-01-04T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_artifacts
        (project_id, name, content, revision, updated_at, updated_by_thread_id)
      VALUES
        (${PROJECT_A}, 'notes.md', 'Notes.', 1, '2026-01-02T00:00:00.000Z', NULL),
        (${PROJECT_A}, 'plan.md', '# Plan', 2, '2026-01-03T00:00:00.000Z', 'thread-local')
    `;
    yield* sql`
      INSERT INTO project_wiki_pages
        (project_id, page_id, slug, title, category, summary, body, revision, state,
         compiled_through, updated_at, updated_by, created_at)
      VALUES
        (${PROJECT_A}, 'page-overview', 'overview', 'Overview', 'overview', 'Summary.',
         'Body.', 2, 'active', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z',
         'agent', '2026-01-03T00:00:00.000Z'),
        (${PROJECT_A}, 'page-guide', 'guide', 'Guide', 'guide', 'Guide summary.',
         'Guide body.', 1, 'active', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z',
         'agent', '2026-01-03T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_wiki_page_revisions
        (project_id, page_id, revision, run_id, title, category, summary, body, author,
         created_at)
      VALUES
        (${PROJECT_A}, 'page-overview', 1, 'run-applied', 'Overview', 'overview',
         'Summary.', 'Body.', 'agent', '2026-01-02T00:00:00.000Z'),
        (${PROJECT_A}, 'page-overview', 2, 'run-applied', 'Overview', 'overview',
         'Summary.', 'Body.', 'agent', '2026-01-03T00:00:00.000Z'),
        (${PROJECT_A}, 'page-guide', 1, 'run-applied', 'Guide', 'guide', 'Guide summary.',
         'Guide body.', 'agent', '2026-01-03T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_wiki_claims
        (project_id, claim_id, run_id, source_kind, source_ref, source_version,
         source_origin, source_at, unit_hash, quote, text, target_slug, state, page_id,
         marker, created_at)
      VALUES
        (${PROJECT_A}, 'claim-memory', 'run-applied', 'memory', 'owner-key',
         '2026-01-02T00:00:00.000Z', 'owner', '2026-01-02T00:00:00.000Z', 'hash-memory',
         'Owner fact.', 'Owner fact.', 'overview', 'applied', 'page-overview', 's1',
         '2026-01-03T00:00:00.000Z'),
        (${PROJECT_A}, 'claim-artifact', 'run-applied', 'artifact', 'plan.md', '2', 'member',
         '2026-01-03T00:00:00.000Z', 'hash-artifact', '# Plan', 'The plan.', 'guide',
         'applied', 'page-guide', 's1', '2026-01-03T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_wiki_source_state
        (project_id, source_kind, source_ref, version, units_json, extracted_run_id, extracted_at)
      VALUES
        (${PROJECT_A}, 'memory', 'owner-key', '2026-01-02T00:00:00.000Z', NULL,
         'run-applied', '2026-01-03T00:00:00.000Z'),
        (${PROJECT_A}, 'artifact', 'plan.md', '2', '[{"hash":"hash-artifact"}]',
         'run-applied', '2026-01-03T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_wiki_runs
        (project_id, run_id, kind, trigger, local_date, state, epoch, claimed_at, summary,
         created_at, applied_at)
      VALUES
        (${PROJECT_A}, 'run-applied', 'ingest', 'manual', '2026-01-01', 'applied', 1,
         '2026-01-01T00:00:00.000Z', 'Applied.', '2026-01-01T00:00:00.000Z',
         '2026-01-03T00:00:00.000Z'),
        (${PROJECT_A}, 'run-claimed', 'ingest', 'manual', '2026-01-04', 'claimed', 1,
         '2026-01-04T00:00:00.000Z', NULL, '2026-01-04T00:00:00.000Z', NULL)
    `;
  });

const digestOf = (tables: Record<string, unknown>): string =>
  NodeCrypto.createHash("sha256").update(canonicalJson(tables)).digest("hex");

const snapshotFailure = <A>(
  effect: Effect.Effect<
    A,
    | ProjectKnowledge.ProjectKnowledgeSnapshotError
    | ProjectKnowledge.ProjectKnowledgeNotFoundError
    | ProjectKnowledge.ProjectKnowledgeStoreError
  >,
  label?: string,
) =>
  Effect.gen(function* () {
    const failure = yield* effect.pipe(Effect.flip);
    assert.equal(failure._tag, "ProjectKnowledgeSnapshotError", label);
    if (failure._tag !== "ProjectKnowledgeSnapshotError") {
      return yield* Effect.die("Expected ProjectKnowledgeSnapshotError");
    }
    return failure;
  });

const cloneTables = (tables: Record<string, unknown>): SnapshotTables =>
  JSON.parse(JSON.stringify(tables)) as SnapshotTables;

const rowsOfProject = (sql: SqlClient.SqlClient, table: string, projectId: ProjectId) =>
  sql
    .unsafe<Record<string, unknown>>(`SELECT * FROM "${table}" WHERE "project_id" = ?`, [projectId])
    .pipe(Effect.map((rows) => rows.map((row) => JSON.stringify(row)).toSorted()));

const fixClaimedRun = (tables: SnapshotTables) => {
  for (const row of tables["project_wiki_runs"] ?? []) {
    if (row["state"] === "claimed") {
      row["state"] = "failed";
      row["summary"] = "Interrupted by a move.";
    }
  }
};

it.effect("teleports all project knowledge to another project id and another machine", () => {
  const db1 = makeTest();
  const db2 = makeTest();
  return Effect.gen(function* () {
    const first = yield* db1.run(
      Effect.gen(function* () {
        const service = yield* ProjectKnowledge.ProjectKnowledge;
        const sql = yield* SqlClient.SqlClient;
        yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
        yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
        yield* seedProjectA(sql);

        const before = new Map<string, ReadonlyArray<string>>();
        for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
          before.set(table, yield* rowsOfProject(sql, table, PROJECT_A));
        }

        const exportedA = yield* service.exportSnapshot(PROJECT_A);
        assert.equal(exportedA.title, "Alpha");
        assert.equal(exportedA.repository, null);
        assert.equal(exportedA.version, 1);
        assert.equal(exportedA.kind, "project-knowledge");
        const serialized = JSON.stringify(exportedA);
        assert.notInclude(serialized, PROJECT_A);
        assert.notInclude(serialized, WORKSPACE_A);
        assert.notInclude(serialized, WORKSPACE_B);

        const parsed = JSON.parse(serialized) as unknown;
        const source = parsed as ProjectKnowledgeSnapshot;
        const sourceTables = cloneTables(source.tables);
        fixClaimedRun(sourceTables);

        yield* service.importSnapshot({ snapshot: parsed, targetProjectId: PROJECT_B });
        const exportedB = yield* service.exportSnapshot(PROJECT_B);
        assert.equal(exportedB.title, "Beta");
        assert.deepStrictEqual(exportedB.tables, sourceTables);
        assert.equal(exportedB.digest, digestOf(sourceTables));

        for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
          assert.deepStrictEqual(
            yield* rowsOfProject(sql, table, PROJECT_A),
            before.get(table),
            table,
          );
        }

        const pending = yield* sql<{
          readonly domain: string;
          readonly itemId: string;
          readonly suiteId: string;
        }>`
          SELECT domain, item_id AS "itemId", suite_id AS "suiteId"
          FROM semantic_pending
          WHERE suite_id = ${PROJECT_B}
          ORDER BY domain, item_id
        `;
        assert.deepStrictEqual(
          pending.map((row) => `${row.domain}:${row.itemId}`),
          [
            "project_artifact:notes.md",
            "project_artifact:plan.md",
            "project_memory:history-key",
            "project_memory:member-key",
            "project_memory:owner-key",
            "project_wiki:guide",
            "project_wiki:overview",
          ],
        );
        assert.isTrue(pending.every((row) => row.suiteId === PROJECT_B));

        yield* service.writeMemory({
          projectId: PROJECT_B,
          key: "extra-key",
          text: "Extra.",
          origin: "owner",
        });
        yield* service.writeArtifact({
          projectId: PROJECT_B,
          name: "keep-me.md",
          content: "Keep.",
        });
        yield* service.importSnapshot({ snapshot: parsed, targetProjectId: PROJECT_B });
        const replaced = yield* service.exportSnapshot(PROJECT_B);
        assert.deepStrictEqual(replaced.tables, sourceTables);

        yield* service.writeArtifact({
          projectId: PROJECT_B,
          name: "keep-me.md",
          content: "Keep.",
        });
        const withoutArtifacts = cloneTables(source.tables);
        delete withoutArtifacts["project_artifacts"];
        yield* service.importSnapshot({
          snapshot: { ...source, tables: withoutArtifacts, digest: digestOf(withoutArtifacts) },
          targetProjectId: PROJECT_B,
        });
        const afterImportWithoutArtifacts = yield* service.exportSnapshot(PROJECT_B);
        assert.deepStrictEqual(afterImportWithoutArtifacts.tables["project_artifacts"] ?? [], []);
        assert.deepStrictEqual(
          afterImportWithoutArtifacts.tables["project_memories"],
          sourceTables["project_memories"],
        );

        const withUnknown = {
          ...cloneTables(source.tables),
          unknown_project_table: [{ id: "unknown-row" }],
        };
        const unknownTableSnapshot = {
          ...source,
          tables: withUnknown,
          digest: digestOf(withUnknown),
        };
        const unknownTableImport = yield* snapshotFailure(
          service.importSnapshot({ snapshot: unknownTableSnapshot, targetProjectId: PROJECT_B }),
        );
        assert.equal(unknownTableImport.code, "malformed-snapshot");
        const unknownTableInspect = yield* snapshotFailure(
          service.inspectSnapshot({ snapshot: unknownTableSnapshot, targetProjectId: PROJECT_B }),
        );
        assert.equal(unknownTableInspect.code, "malformed-snapshot");
        const afterUnknown = yield* service.exportSnapshot(PROJECT_B);
        assert.deepStrictEqual(afterUnknown.tables, afterImportWithoutArtifacts.tables);
        const unknownTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unknown_project_table'
        `;
        assert.lengthOf(unknownTable, 0);

        const withUnknownColumn = cloneTables(source.tables);
        const unknownColumnRow = withUnknownColumn["project_memories"]?.[0];
        assert.isDefined(unknownColumnRow);
        if (unknownColumnRow !== undefined) unknownColumnRow["unknown_column"] = "x";
        const unknownColumnSnapshot = {
          ...source,
          tables: withUnknownColumn,
          digest: digestOf(withUnknownColumn),
        };
        const unknownColumnImport = yield* snapshotFailure(
          service.importSnapshot({ snapshot: unknownColumnSnapshot, targetProjectId: PROJECT_B }),
        );
        assert.equal(unknownColumnImport.code, "malformed-snapshot");
        const unknownColumnInspect = yield* snapshotFailure(
          service.inspectSnapshot({ snapshot: unknownColumnSnapshot, targetProjectId: PROJECT_B }),
        );
        assert.equal(unknownColumnInspect.code, "malformed-snapshot");

        const withProjectId = cloneTables(source.tables);
        for (const row of withProjectId["project_memories"] ?? []) row["project_id"] = PROJECT_C;
        for (const row of withProjectId["project_artifacts"] ?? []) row["project_id"] = PROJECT_C;
        yield* service.importSnapshot({
          snapshot: { ...source, tables: withProjectId, digest: digestOf(withProjectId) },
          targetProjectId: PROJECT_B,
        });
        const afterProjectId = yield* service.exportSnapshot(PROJECT_B);
        assert.deepStrictEqual(afterProjectId.tables, sourceTables);
        const rowsInProjectC = yield* sql<{ readonly key: string }>`
          SELECT key FROM project_memories WHERE project_id = ${PROJECT_C}
        `;
        assert.lengthOf(rowsInProjectC, 0);

        const beforeTamper = yield* service.exportSnapshot(PROJECT_B);
        const tamperedTables = cloneTables(source.tables);
        const firstMemory = tamperedTables["project_memories"]?.[0];
        assert.isDefined(firstMemory);
        if (firstMemory !== undefined) firstMemory["text"] = "Tampered.";
        const tamperedSnapshot = { ...source, tables: tamperedTables };
        const tamperFailure = yield* snapshotFailure(
          service.importSnapshot({
            snapshot: tamperedSnapshot,
            targetProjectId: PROJECT_B,
          }),
        );
        assert.equal(tamperFailure.code, "digest-mismatch");
        const tamperInspectFailure = yield* snapshotFailure(
          service.inspectSnapshot({ snapshot: tamperedSnapshot, targetProjectId: PROJECT_B }),
        );
        assert.equal(tamperInspectFailure.code, "digest-mismatch");
        const wrongVersion = yield* snapshotFailure(
          service.importSnapshot({
            snapshot: { ...source, version: 2 },
            targetProjectId: PROJECT_B,
          }),
        );
        assert.equal(wrongVersion.code, "malformed-snapshot");
        const afterTamper = yield* service.exportSnapshot(PROJECT_B);
        assert.deepStrictEqual(afterTamper.tables, beforeTamper.tables);
        assert.equal(afterTamper.digest, beforeTamper.digest);

        return { serialized, sourceTables };
      }),
    );

    const expectedWithoutThreads = cloneTables(first.sourceTables);
    for (const rows of Object.values(expectedWithoutThreads)) {
      for (const row of rows) {
        if (Object.hasOwn(row, "updated_by_thread_id")) row["updated_by_thread_id"] = null;
      }
    }

    const exportedC = yield* db2.run(
      Effect.gen(function* () {
        const service = yield* ProjectKnowledge.ProjectKnowledge;
        const sql = yield* SqlClient.SqlClient;
        yield* seedProject(sql, PROJECT_C, "Gamma", WORKSPACE_C);
        const parsed = JSON.parse(first.serialized) as unknown;
        yield* service.importSnapshot({ snapshot: parsed, targetProjectId: PROJECT_C });
        return yield* service.exportSnapshot(PROJECT_C);
      }),
    );
    assert.equal(exportedC.title, "Gamma");
    assert.deepStrictEqual(exportedC.tables, expectedWithoutThreads);
    assert.equal(exportedC.digest, digestOf(expectedWithoutThreads));
    for (const rows of Object.values(exportedC.tables)) {
      for (const row of rows) {
        if (Object.hasOwn(row, "updated_by_thread_id")) {
          assert.equal(row["updated_by_thread_id"], null);
        }
      }
    }
  });
});

it.effect("refuses an import while a wiki run is claimed for the target project", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* sql`
        INSERT INTO project_memories
          (project_id, key, text, kind, origin, updated_at)
        VALUES
          (${PROJECT_B}, 'existing-key', 'Existing.', 'fact', 'owner',
           '2026-01-01T00:00:00.000Z')
      `;
      yield* service.writeMemory({
        projectId: PROJECT_A,
        key: "snapshot-key",
        text: "Snapshot memory.",
        origin: "owner",
      });
      const snapshot = yield* service.exportSnapshot(PROJECT_A);
      yield* sql`
        INSERT INTO project_wiki_runs
          (project_id, run_id, kind, trigger, local_date, state, epoch, claimed_at,
           created_at)
        VALUES
          (${PROJECT_B}, 'run-active', 'ingest', 'manual', '2026-01-01', 'claimed', 1,
           '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
      `;
      const failure = yield* service
        .importSnapshot({ snapshot, targetProjectId: PROJECT_B })
        .pipe(Effect.flip);
      assert.equal(failure._tag, "ProjectKnowledgeSnapshotError");
      assert.equal(
        failure.message,
        "A wiki run is in progress for this project. Try again when it finishes.",
      );
      const rows = yield* sql<{ readonly key: string; readonly text: string }>`
        SELECT key, text FROM project_memories
        WHERE project_id = ${PROJECT_B}
        ORDER BY key
      `;
      assert.deepEqual(rows, [{ key: "existing-key", text: "Existing." }]);
    }),
  );
});

it.effect("a concurrent write waits behind an import holding the memory and artifact permits", () =>
  Effect.gen(function* () {
    const database = NodeSqliteClient.layer({ filename: ":memory:" });
    const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
    const base = Layer.merge(database, migrations);
    const importPaused = yield* Deferred.make<void>();
    const releaseImport = yield* Deferred.make<void>();
    let armed = false;
    let targetGets = 0;
    const wrappedProjects = Layer.effect(
      ProjectStore.ProjectStoreV2,
      Effect.gen(function* () {
        const real = yield* ProjectStore.ProjectStoreV2;
        return {
          ...real,
          get: (projectId, options) => {
            if (armed && projectId === PROJECT_B) {
              targetGets += 1;
              if (targetGets === 2) {
                return Deferred.succeed(importPaused, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseImport)),
                  Effect.andThen(real.get(projectId, options)),
                );
              }
            }
            return real.get(projectId, options);
          },
        };
      }),
    ).pipe(Layer.provide(ProjectStore.layer.pipe(Layer.provide(base))));
    const service = ProjectKnowledge.layer.pipe(Layer.provide(Layer.merge(base, wrappedProjects)));
    return yield* Effect.gen(function* () {
      const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* knowledge.writeMemory({
        projectId: PROJECT_A,
        key: "snapshot-key",
        text: "Snapshot memory.",
        origin: "owner",
      });
      yield* knowledge.writeArtifact({
        projectId: PROJECT_A,
        name: "snapshot.md",
        content: "Snapshot artifact.",
      });
      const snapshot = yield* knowledge.exportSnapshot(PROJECT_A);
      armed = true;
      const importFiber = yield* knowledge
        .importSnapshot({ snapshot, targetProjectId: PROJECT_B })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(importPaused);
      const memoryWrite = yield* knowledge
        .writeMemory({
          projectId: PROJECT_B,
          key: "after-key",
          text: "After import.",
          origin: "owner",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      const artifactWrite = yield* knowledge
        .writeArtifact({
          projectId: PROJECT_B,
          name: "after.md",
          content: "After import.",
        })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(releaseImport, undefined);
      yield* Fiber.join(importFiber);
      yield* Fiber.join(memoryWrite);
      yield* Fiber.join(artifactWrite);
      const memories = yield* sql<{ readonly key: string; readonly text: string }>`
        SELECT key, text FROM project_memories
        WHERE project_id = ${PROJECT_B}
        ORDER BY key
      `;
      assert.deepEqual(memories, [
        { key: "after-key", text: "After import." },
        { key: "snapshot-key", text: "Snapshot memory." },
      ]);
      const artifacts = yield* sql<{ readonly name: string }>`
        SELECT name FROM project_artifacts
        WHERE project_id = ${PROJECT_B}
        ORDER BY name
      `;
      assert.deepEqual(artifacts, [{ name: "after.md" }, { name: "snapshot.md" }]);
    }).pipe(Effect.provide(Layer.merge(database, service)));
  }),
);

it.effect("inspects a snapshot and merges only missing memories and artifacts", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
        VALUES
          (${PROJECT_A}, 1, 'daily', '2026-01-01T00:00:00.000Z'),
          (${PROJECT_B}, 0, 'off', '2026-01-01T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO project_memories
          (project_id, key, text, kind, origin, updated_at, updated_by_thread_id)
        VALUES
          (${PROJECT_A}, 'shared', 'Shared from bundle.', 'fact', 'owner',
           '2026-01-02T00:00:00.000Z', NULL),
          (${PROJECT_A}, 'gone', 'Gone from bundle.', 'fact', 'owner',
           '2026-01-02T00:00:00.000Z', NULL),
          (${PROJECT_A}, 'new', 'New from bundle.', 'fact', 'owner',
           '2026-01-02T00:00:00.000Z', NULL),
          (${PROJECT_B}, 'x', 'B keeps x.', 'fact', 'owner',
           '2026-01-02T00:00:00.000Z', NULL),
          (${PROJECT_B}, 'shared', 'B keeps shared.', 'preference', 'owner',
           '2026-01-02T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO project_memory_tombstones (project_id, key, forgotten_at)
        VALUES (${PROJECT_B}, 'gone', '2026-01-03T00:00:00.000Z')
      `;
      yield* sql`
        INSERT INTO project_artifacts
          (project_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES
          (${PROJECT_A}, 'shared.md', 'Shared from bundle.', 1, '2026-01-02T00:00:00.000Z', NULL),
          (${PROJECT_A}, 'new.md', 'New from bundle.', 1, '2026-01-02T00:00:00.000Z', NULL),
          (${PROJECT_B}, 'shared.md', 'B keeps shared.', 2, '2026-01-02T00:00:00.000Z', NULL)
      `;
      yield* sql`
        INSERT INTO project_wiki_pages
          (project_id, page_id, slug, title, category, summary, body, revision, state,
           compiled_through, updated_at, updated_by, created_at)
        VALUES
          (${PROJECT_A}, 'page-a', 'a', 'A wiki', 'guide', 'A summary.', 'A body.', 1,
           'active', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'agent',
           '2026-01-02T00:00:00.000Z'),
          (${PROJECT_B}, 'page-b', 'b', 'B wiki', 'guide', 'B summary.', 'B body.', 1,
           'active', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'agent',
           '2026-01-02T00:00:00.000Z')
      `;

      const snapshot = yield* service.exportSnapshot(PROJECT_A);
      const inspection = yield* service.inspectSnapshot({
        snapshot,
        targetProjectId: PROJECT_B,
      });
      assert.equal(inspection.title, "Alpha");
      assert.equal(inspection.exportedAt, snapshot.exportedAt);
      assert.deepEqual(inspection.repository, null);
      assert.deepEqual(inspection.incoming, { memories: 3, artifacts: 2, wikiPages: 1 });
      assert.deepEqual(inspection.current, { memories: 2, artifacts: 1, wikiPages: 1 });
      assert.deepEqual(inspection.merge, { memories: 1, artifacts: 1 });

      const merged = yield* service.importSnapshot({
        snapshot,
        targetProjectId: PROJECT_B,
        mode: "merge",
      });
      assert.deepEqual(merged, {
        mode: "merge",
        memories: 1,
        artifacts: 1,
        wikiPages: 0,
      });

      const afterInspection = yield* service.inspectSnapshot({
        snapshot,
        targetProjectId: PROJECT_B,
      });
      assert.deepEqual(afterInspection.merge, { memories: 0, artifacts: 0 });
      assert.deepEqual(afterInspection.current, { memories: 3, artifacts: 2, wikiPages: 1 });

      const memories = yield* sql<{ readonly key: string; readonly text: string }>`
        SELECT key, text FROM project_memories
        WHERE project_id = ${PROJECT_B}
        ORDER BY key
      `;
      assert.deepEqual(memories, [
        { key: "new", text: "New from bundle." },
        { key: "shared", text: "B keeps shared." },
        { key: "x", text: "B keeps x." },
      ]);
      const tombstones = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memory_tombstones WHERE project_id = ${PROJECT_B}
      `;
      assert.deepEqual(tombstones, [{ key: "gone" }]);
      const history = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memory_history WHERE project_id = ${PROJECT_B}
      `;
      assert.lengthOf(history, 0);
      const artifacts = yield* sql<{
        readonly name: string;
        readonly content: string;
        readonly revision: number;
      }>`
        SELECT name, content, revision FROM project_artifacts
        WHERE project_id = ${PROJECT_B}
        ORDER BY name
      `;
      assert.deepEqual(artifacts, [
        { name: "new.md", content: "New from bundle.", revision: 1 },
        { name: "shared.md", content: "B keeps shared.", revision: 2 },
      ]);
      const wikiPages = yield* sql<{ readonly pageId: string }>`
        SELECT page_id AS "pageId" FROM project_wiki_pages
        WHERE project_id = ${PROJECT_B}
        ORDER BY page_id
      `;
      assert.deepEqual(wikiPages, [{ pageId: "page-b" }]);
      const settings = yield* sql<{
        readonly wikiEnabled: number;
        readonly wikiSchedule: string;
      }>`
        SELECT wiki_enabled AS "wikiEnabled", wiki_schedule AS "wikiSchedule"
        FROM project_knowledge WHERE project_id = ${PROJECT_B}
      `;
      assert.deepEqual(settings, [{ wikiEnabled: 0, wikiSchedule: "off" }]);
    }),
  );
});

it.effect("round-trips daily build-and-apply settings through a snapshot", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
        VALUES (${PROJECT_A}, 1, 'daily-apply', '2026-01-05T00:00:00.000Z')
      `;
      const snapshot = yield* service.exportSnapshot(PROJECT_A);
      yield* service.importSnapshot({
        snapshot,
        targetProjectId: PROJECT_B,
        mode: "replace",
      });
      const settings = yield* service.readSettings(PROJECT_B);
      assert.equal(settings.wikiEnabled, true);
      assert.equal(settings.wikiSchedule, "daily");
      assert.equal(settings.wikiAutoApply, true);
      const summary = yield* service.readSummary(PROJECT_B);
      assert.equal(summary.wikiSchedule, "daily");
      assert.equal(summary.wikiAutoApply, true);
    }),
  );
});

it.effect("enforces memory and artifact caps on bundles and merge results", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* service.writeMemory({
        projectId: PROJECT_A,
        key: "bundle-memory",
        text: "Bundle memory.",
        origin: "owner",
      });
      yield* service.writeArtifact({
        projectId: PROJECT_A,
        name: "bundle.md",
        content: "Bundle artifact.",
      });
      const snapshot = yield* service.exportSnapshot(PROJECT_A);

      const expectCap = (tables: SnapshotTables, label: string) =>
        Effect.gen(function* () {
          const candidate = { ...snapshot, tables, digest: digestOf(tables) };
          const inspected = yield* snapshotFailure(
            service.inspectSnapshot({ snapshot: candidate, targetProjectId: PROJECT_B }),
            label,
          );
          assert.equal(inspected.code, "cap-exceeded", label);
          const imported = yield* snapshotFailure(
            service.importSnapshot({ snapshot: candidate, targetProjectId: PROJECT_B }),
            label,
          );
          assert.equal(imported.code, "cap-exceeded", label);
        });

      const longMemory = cloneTables(snapshot.tables);
      const memoryRow = longMemory["project_memories"]?.[0];
      assert.isDefined(memoryRow);
      if (memoryRow !== undefined) memoryRow["text"] = "x".repeat(601);
      yield* expectCap(longMemory, "memory text length");

      const manyMemories = cloneTables(snapshot.tables);
      const templateMemory = manyMemories["project_memories"]?.[0];
      assert.isDefined(templateMemory);
      if (templateMemory !== undefined) {
        manyMemories["project_memories"] = Array.from(
          { length: SUITE_MEMORY_MAX_ENTRIES + 1 },
          (_, index) => ({ ...templateMemory, key: `memory-${index}` }),
        );
      }
      yield* expectCap(manyMemories, "memory count");

      const longArtifactContent = cloneTables(snapshot.tables);
      const artifactRow = longArtifactContent["project_artifacts"]?.[0];
      assert.isDefined(artifactRow);
      if (artifactRow !== undefined) {
        artifactRow["content"] = "x".repeat(SUITE_ARTIFACT_CONTENT_MAX_LENGTH + 1);
      }
      yield* expectCap(longArtifactContent, "artifact content length");

      const longArtifactName = cloneTables(snapshot.tables);
      const artifactNameRow = longArtifactName["project_artifacts"]?.[0];
      assert.isDefined(artifactNameRow);
      if (artifactNameRow !== undefined) {
        artifactNameRow["name"] = "a".repeat(SUITE_ARTIFACT_NAME_MAX_LENGTH + 1);
      }
      yield* expectCap(longArtifactName, "artifact name length");

      const manyArtifacts = cloneTables(snapshot.tables);
      const templateArtifact = manyArtifacts["project_artifacts"]?.[0];
      assert.isDefined(templateArtifact);
      if (templateArtifact !== undefined) {
        manyArtifacts["project_artifacts"] = Array.from(
          { length: SUITE_ARTIFACT_MAX_COUNT + 1 },
          (_, index) => ({ ...templateArtifact, name: `artifact-${index}.md` }),
        );
      }
      yield* expectCap(manyArtifacts, "artifact count");

      for (let index = 0; index < SUITE_MEMORY_MAX_ENTRIES - 1; index += 1) {
        yield* sql`
          INSERT INTO project_memories
            (project_id, key, text, kind, origin, updated_at)
          VALUES
            (${PROJECT_B}, ${`existing-${index}`}, 'Existing memory.', 'fact', 'owner',
             '2026-01-02T00:00:00.000Z')
        `;
      }
      for (let index = 0; index < SUITE_ARTIFACT_MAX_COUNT - 1; index += 1) {
        yield* sql`
          INSERT INTO project_artifacts
            (project_id, name, content, revision, updated_at)
          VALUES
            (${PROJECT_B}, ${`existing-${index}.md`}, 'Existing artifact.', 1,
             '2026-01-02T00:00:00.000Z')
        `;
      }

      const overflowMemories = cloneTables(snapshot.tables);
      const mergeMemoryTemplate = overflowMemories["project_memories"]?.[0];
      assert.isDefined(mergeMemoryTemplate);
      if (mergeMemoryTemplate !== undefined) {
        overflowMemories["project_memories"] = [
          { ...mergeMemoryTemplate, key: "merge-memory-1" },
          { ...mergeMemoryTemplate, key: "merge-memory-2" },
        ];
      }
      const overflowMemoriesSnapshot = {
        ...snapshot,
        tables: overflowMemories,
        digest: digestOf(overflowMemories),
      };
      const memoryInspection = yield* service.inspectSnapshot({
        snapshot: overflowMemoriesSnapshot,
        targetProjectId: PROJECT_B,
      });
      assert.deepEqual(memoryInspection.merge, { memories: 2, artifacts: 1 });
      const memoryOverflow = yield* snapshotFailure(
        service.importSnapshot({
          snapshot: overflowMemoriesSnapshot,
          targetProjectId: PROJECT_B,
          mode: "merge",
        }),
      );
      assert.equal(memoryOverflow.code, "cap-exceeded");

      const overflowArtifacts = cloneTables(snapshot.tables);
      const mergeArtifactTemplate = overflowArtifacts["project_artifacts"]?.[0];
      assert.isDefined(mergeArtifactTemplate);
      if (mergeArtifactTemplate !== undefined) {
        overflowArtifacts["project_artifacts"] = [
          { ...mergeArtifactTemplate, name: "merge-artifact-1.md" },
          { ...mergeArtifactTemplate, name: "merge-artifact-2.md" },
        ];
      }
      const overflowArtifactsSnapshot = {
        ...snapshot,
        tables: overflowArtifacts,
        digest: digestOf(overflowArtifacts),
      };
      const artifactInspection = yield* service.inspectSnapshot({
        snapshot: overflowArtifactsSnapshot,
        targetProjectId: PROJECT_B,
      });
      assert.deepEqual(artifactInspection.merge, { memories: 1, artifacts: 2 });
      const artifactOverflow = yield* snapshotFailure(
        service.importSnapshot({
          snapshot: overflowArtifactsSnapshot,
          targetProjectId: PROJECT_B,
          mode: "merge",
        }),
      );
      assert.equal(artifactOverflow.code, "cap-exceeded");

      const memoryCounts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM project_memories WHERE project_id = ${PROJECT_B}
      `;
      assert.equal(memoryCounts[0]?.count, SUITE_MEMORY_MAX_ENTRIES - 1);
      const artifactCounts = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM project_artifacts WHERE project_id = ${PROJECT_B}
      `;
      assert.equal(artifactCounts[0]?.count, SUITE_ARTIFACT_MAX_COUNT - 1);
      const newMemories = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memories
        WHERE project_id = ${PROJECT_B} AND key LIKE 'merge-memory-%'
      `;
      assert.lengthOf(newMemories, 0);
      const newArtifacts = yield* sql<{ readonly name: string }>`
        SELECT name FROM project_artifacts
        WHERE project_id = ${PROJECT_B} AND name LIKE 'merge-artifact-%'
      `;
      assert.lengthOf(newArtifacts, 0);
    }),
  );
});

it.effect("looks up each distinct imported thread id once", () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  let threadLookups = 0;
  const countedDatabase = Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const real = yield* SqlClient.SqlClient;
      return new Proxy(real, {
        apply: (target, thisArg, args) => {
          const strings = args[0];
          if (
            Array.isArray(strings) &&
            String(strings[0]).includes("orchestration_v2_projection_threads")
          ) {
            threadLookups += 1;
          }
          return Reflect.apply(target, thisArg, args);
        },
        get: (target, property, receiver) => {
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    }),
  ).pipe(Layer.provide(database));
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(countedDatabase));
  const service = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, migrations)),
    Layer.provide(countedDatabase),
  );
  return Effect.gen(function* () {
    const knowledge = yield* ProjectKnowledge.ProjectKnowledge;
    const sql = yield* SqlClient.SqlClient;
    yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
    yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
    yield* seedProjectA(sql);
    const snapshot = yield* knowledge.exportSnapshot(PROJECT_A);
    threadLookups = 0;
    yield* knowledge.importSnapshot({ snapshot, targetProjectId: PROJECT_B });
    assert.equal(threadLookups, 1);
  }).pipe(Effect.provide(Layer.merge(countedDatabase, service)));
});

it.effect("refuses non-canonical identifiers and duplicate keys in snapshots in both modes", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* service.writeMemory({
        projectId: PROJECT_A,
        key: "deploy",
        text: "Deploy on Fridays.",
        origin: "owner",
      });
      yield* service.writeMemory({
        projectId: PROJECT_A,
        key: "deploy",
        text: "Deploy on Thursdays.",
        origin: "owner",
      });
      yield* service.writeMemory({
        projectId: PROJECT_A,
        key: "old-key",
        text: "Old fact.",
        origin: "owner",
      });
      yield* service.forgetMemory({
        projectId: PROJECT_A,
        key: "old-key",
        origin: "owner",
      });
      yield* service.writeArtifact({
        projectId: PROJECT_A,
        name: "plan.md",
        content: "# Plan",
      });
      yield* service.writeMemory({
        projectId: PROJECT_B,
        key: "deploy",
        text: "Target deploy.",
        origin: "owner",
      });
      yield* service.writeMemory({
        projectId: PROJECT_B,
        key: "old-key",
        text: "Target old.",
        origin: "owner",
      });
      yield* service.forgetMemory({
        projectId: PROJECT_B,
        key: "old-key",
        origin: "owner",
      });
      yield* service.writeArtifact({
        projectId: PROJECT_B,
        name: "plan.md",
        content: "Target plan.",
      });

      const snapshot = yield* service.exportSnapshot(PROJECT_A);
      const candidateWith = (mutate: (tables: SnapshotTables) => void) => {
        const tables = cloneTables(snapshot.tables);
        mutate(tables);
        return { ...snapshot, tables, digest: digestOf(tables) };
      };
      const candidates: Array<[string, ReturnType<typeof candidateWith>]> = [
        [
          "memory key uppercase",
          candidateWith((tables) => {
            const row = tables["project_memories"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["key"] = "Deploy";
          }),
        ],
        [
          "history key uppercase",
          candidateWith((tables) => {
            const row = tables["project_memory_history"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["key"] = "Deploy";
          }),
        ],
        [
          "tombstone key uppercase",
          candidateWith((tables) => {
            const row = tables["project_memory_tombstones"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["key"] = "OLD-KEY";
          }),
        ],
        [
          "tombstone key padded",
          candidateWith((tables) => {
            const row = tables["project_memory_tombstones"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["key"] = " old-key ";
          }),
        ],
        [
          "artifact name padded",
          candidateWith((tables) => {
            const row = tables["project_artifacts"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["name"] = " plan.md ";
          }),
        ],
        [
          "duplicate memory key",
          candidateWith((tables) => {
            const row = tables["project_memories"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) tables["project_memories"]?.push({ ...row, text: "Second." });
          }),
        ],
        [
          "duplicate artifact name",
          candidateWith((tables) => {
            const row = tables["project_artifacts"]?.[0];
            assert.isDefined(row);
            if (row !== undefined)
              tables["project_artifacts"]?.push({ ...row, content: "Second." });
          }),
        ],
      ];

      for (const [label, candidate] of candidates) {
        const inspected = yield* snapshotFailure(
          service.inspectSnapshot({ snapshot: candidate, targetProjectId: PROJECT_B }),
          label,
        );
        assert.equal(inspected.code, "malformed-snapshot", label);
        for (const mode of ["replace", "merge"] as const) {
          const imported = yield* snapshotFailure(
            service.importSnapshot({
              snapshot: candidate,
              targetProjectId: PROJECT_B,
              mode,
            }),
            `${label} (${mode})`,
          );
          assert.equal(imported.code, "malformed-snapshot", `${label} (${mode})`);
        }
      }

      const afterMemories = yield* sql<{ readonly key: string; readonly text: string }>`
        SELECT key, text FROM project_memories
        WHERE project_id = ${PROJECT_B}
        ORDER BY key
      `;
      assert.deepEqual(afterMemories, [{ key: "deploy", text: "Target deploy." }]);
      const afterTombstones = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memory_tombstones WHERE project_id = ${PROJECT_B}
      `;
      assert.deepEqual(afterTombstones, [{ key: "old-key" }]);
      const afterArtifacts = yield* sql<{ readonly name: string; readonly content: string }>`
        SELECT name, content FROM project_artifacts WHERE project_id = ${PROJECT_B}
      `;
      assert.deepEqual(afterArtifacts, [{ name: "plan.md", content: "Target plan." }]);
    }),
  );
});

it.effect("validates memory history, live keys with tombstones and every column value type", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* seedProjectA(sql);
      const snapshot = yield* service.exportSnapshot(PROJECT_A);
      const candidateWith = (mutate: (tables: SnapshotTables) => void) => {
        const tables = cloneTables(snapshot.tables);
        mutate(tables);
        return { ...snapshot, tables, digest: digestOf(tables) };
      };
      const candidates: Array<
        [string, "cap-exceeded" | "malformed-snapshot", ReturnType<typeof candidateWith>]
      > = [
        [
          "history text too long",
          "cap-exceeded",
          candidateWith((tables) => {
            const row = tables["project_memory_history"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["text"] = "x".repeat(601);
          }),
        ],
        [
          "duplicate history version",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_memory_history"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) {
              tables["project_memory_history"]?.push({ ...row, text: "Duplicate." });
            }
          }),
        ],
        [
          "history kind invalid",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_memory_history"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["kind"] = "bogus";
          }),
        ],
        [
          "history origin invalid",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_memory_history"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["origin"] = "bogus";
          }),
        ],
        [
          "live key with tombstone",
          "malformed-snapshot",
          candidateWith((tables) => {
            tables["project_memory_tombstones"]?.push({
              key: "owner-key",
              forgotten_at: "2026-01-05T00:00:00.000Z",
            });
          }),
        ],
        [
          "object value in text column",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_wiki_claims"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["quote"] = { nested: true };
          }),
        ],
        [
          "array value in integer column",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_wiki_runs"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["epoch"] = [1];
          }),
        ],
        [
          "boolean value in text column",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_wiki_source_state"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["version"] = true;
          }),
        ],
        [
          "fractional value in integer column",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_wiki_pages"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["revision"] = 1.5;
          }),
        ],
        [
          "null in required column",
          "malformed-snapshot",
          candidateWith((tables) => {
            const row = tables["project_wiki_claims"]?.[0];
            assert.isDefined(row);
            if (row !== undefined) row["text"] = null;
          }),
        ],
      ];

      for (const [label, code, candidate] of candidates) {
        const inspected = yield* snapshotFailure(
          service.inspectSnapshot({ snapshot: candidate, targetProjectId: PROJECT_B }),
          label,
        );
        assert.equal(inspected.code, code, label);
        for (const mode of ["replace", "merge"] as const) {
          const imported = yield* snapshotFailure(
            service.importSnapshot({
              snapshot: candidate,
              targetProjectId: PROJECT_B,
              mode,
            }),
            `${label} (${mode})`,
          );
          assert.equal(imported.code, code, `${label} (${mode})`);
        }
      }
    }),
  );
});

it.effect("refuses a snapshot with more than five memory history versions for one key", () => {
  const test = makeTest();
  return test.run(
    Effect.gen(function* () {
      const service = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
      yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
      yield* service.writeMemory({
        projectId: PROJECT_B,
        key: "existing-key",
        text: "Existing fact.",
        origin: "owner",
      });
      yield* seedProjectA(sql);
      const snapshot = yield* service.exportSnapshot(PROJECT_A);
      const tables = cloneTables(snapshot.tables);
      const template = tables["project_memory_history"]?.[0];
      assert.isDefined(template);
      if (template !== undefined) {
        tables["project_memory_history"] = Array.from(
          { length: SUITE_MEMORY_HISTORY_VERSIONS + 1 },
          (_, index) => ({
            ...template,
            key: "history-key",
            version: index + 1,
            replaced_at: `2026-01-0${index + 2}T00:00:00.000Z`,
          }),
        );
      }
      const candidate = { ...snapshot, tables, digest: digestOf(tables) };

      const inspected = yield* snapshotFailure(
        service.inspectSnapshot({ snapshot: candidate, targetProjectId: PROJECT_B }),
        "inspect six history versions",
      );
      assert.equal(inspected.code, "cap-exceeded");
      for (const mode of ["replace", "merge"] as const) {
        const imported = yield* snapshotFailure(
          service.importSnapshot({ snapshot: candidate, targetProjectId: PROJECT_B, mode }),
          `import six history versions (${mode})`,
        );
        assert.equal(imported.code, "cap-exceeded", `import six history versions (${mode})`);
      }

      const memories = yield* sql<{ readonly key: string; readonly text: string }>`
        SELECT key, text FROM project_memories
        WHERE project_id = ${PROJECT_B}
        ORDER BY key
      `;
      assert.deepEqual(memories, [{ key: "existing-key", text: "Existing fact." }]);
      const history = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memory_history WHERE project_id = ${PROJECT_B}
      `;
      assert.lengthOf(history, 0);
    }),
  );
});

it.effect(
  "rolls back a replace import on a SQL constraint failure and reports malformed-snapshot",
  () => {
    const test = makeTest();
    return test.run(
      Effect.gen(function* () {
        const service = yield* ProjectKnowledge.ProjectKnowledge;
        const sql = yield* SqlClient.SqlClient;
        yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
        yield* seedProject(sql, PROJECT_B, "Beta", WORKSPACE_B);
        yield* seedProjectA(sql);
        const snapshot = yield* service.exportSnapshot(PROJECT_A);
        yield* service.importSnapshot({ snapshot, targetProjectId: PROJECT_B });

        const before = new Map<string, ReadonlyArray<string>>();
        for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
          before.set(table, yield* rowsOfProject(sql, table, PROJECT_B));
        }

        const tables = cloneTables(snapshot.tables);
        const pages = tables["project_wiki_pages"] ?? [];
        assert.isAtLeast(pages.length, 2);
        pages[1]!["slug"] = pages[0]!["slug"]!;
        const failing = { ...snapshot, tables, digest: digestOf(tables) };
        const failure = yield* snapshotFailure(
          service.importSnapshot({ snapshot: failing, targetProjectId: PROJECT_B }),
        );
        assert.equal(failure.code, "malformed-snapshot");

        for (const table of PROJECT_KNOWLEDGE_SNAPSHOT_TABLES) {
          assert.deepStrictEqual(
            yield* rowsOfProject(sql, table, PROJECT_B),
            before.get(table),
            table,
          );
        }
      }),
    );
  },
);

it.effect("exports the repository canonical key and never a credentialed remote URL", () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const service = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, migrations)),
    Layer.provide(database),
  );
  const credential = "secret-token-value";
  const identity = {
    canonicalKey: "github.com/acme/alpha",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: `https://bot:${credential}@github.com/acme/alpha.git`,
    },
    rootPath: WORKSPACE_A,
  } satisfies RepositoryIdentity;
  const resolver = Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () => Effect.succeed(identity),
  });
  return Effect.gen(function* () {
    const projectKnowledge = yield* ProjectKnowledge.ProjectKnowledge;
    const sql = yield* SqlClient.SqlClient;
    yield* seedProject(sql, PROJECT_A, "Alpha", WORKSPACE_A);
    const snapshot = yield* projectKnowledge.exportSnapshot(PROJECT_A);
    assert.deepEqual(snapshot.repository, { canonicalKey: "github.com/acme/alpha" });
    const serialized = JSON.stringify(snapshot);
    assert.notInclude(serialized, credential);
    assert.notInclude(serialized, "https://bot");
    assert.notInclude(serialized, "sourceProjectId");
  }).pipe(Effect.provide(Layer.mergeAll(database, service, resolver)));
});
