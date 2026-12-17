import {
  ProjectId,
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
        yield* service.importSnapshot({
          snapshot: { ...source, tables: withUnknown, digest: digestOf(withUnknown) },
          targetProjectId: PROJECT_B,
        });
        const afterUnknown = yield* service.exportSnapshot(PROJECT_B);
        assert.deepStrictEqual(afterUnknown.tables, sourceTables);
        const unknownTable = yield* sql<{ readonly name: string }>`
          SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'unknown_project_table'
        `;
        assert.lengthOf(unknownTable, 0);

        const beforeTamper = yield* service.exportSnapshot(PROJECT_B);
        const tamperedTables = cloneTables(source.tables);
        const firstMemory = tamperedTables["project_memories"]?.[0];
        assert.isDefined(firstMemory);
        if (firstMemory !== undefined) firstMemory["text"] = "Tampered.";
        const tamperFailure = yield* service
          .importSnapshot({
            snapshot: { ...source, tables: tamperedTables },
            targetProjectId: PROJECT_B,
          })
          .pipe(Effect.flip);
        assert.equal(tamperFailure._tag, "ProjectKnowledgeSnapshotError");
        const wrongVersion = yield* service
          .importSnapshot({
            snapshot: { ...source, version: 2 },
            targetProjectId: PROJECT_B,
          })
          .pipe(Effect.flip);
        assert.equal(wrongVersion._tag, "ProjectKnowledgeSnapshotError");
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
