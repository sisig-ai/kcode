import {
  ProjectId,
  SUITE_ARTIFACT_CONTENT_MAX_LENGTH,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_ARTIFACT_NAME_MAX_LENGTH,
  SUITE_MEMORY_MAX_ENTRIES,
  ThreadId,
} from "@kcode/contracts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectKnowledge from "./ProjectKnowledge.ts";

const PROJECT = ProjectId.make("project-one");
const OTHER = ProjectId.make("project-two");
const SECOND = ProjectId.make("project-three");
const THREAD = ThreadId.make("thread-one");

const makeTest = () => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const service = ProjectKnowledge.layer.pipe(
    Layer.provide(Layer.mergeAll(ProjectStore.layer, migrations)),
    Layer.provide(database),
  );
  const run = <A, E>(
    body: (context: {
      readonly service: ProjectKnowledge.ProjectKnowledge["Service"];
      readonly sql: SqlClient.SqlClient;
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const projectKnowledge = yield* ProjectKnowledge.ProjectKnowledge;
      const sql = yield* SqlClient.SqlClient;
      return yield* body({ service: projectKnowledge, sql });
    }).pipe(Effect.provide(Layer.merge(database, service)));
  return { run };
};

const inputReason = (
  error:
    | ProjectKnowledge.ProjectKnowledgeInputError
    | ProjectKnowledge.ProjectKnowledgeNotFoundError
    | ProjectKnowledge.ProjectKnowledgeStoreError,
): string => {
  assert.equal(error._tag, "ProjectKnowledgeInputError");
  if (error._tag !== "ProjectKnowledgeInputError") throw new Error("Expected input error");
  return error.reason;
};

const seedProject = (
  sql: SqlClient.SqlClient,
  projectId: ProjectId,
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly deletedAt?: string | null;
  } = {},
) =>
  sql`
    INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at, deleted_at)
    VALUES (
      ${projectId}, ${options.title ?? projectId}, ${options.workspaceRoot ?? `/tmp/${projectId}`},
      '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', ${options.deletedAt ?? null}
    )
  `;

it.effect("keeps memory per project with proposals, history, undo and tombstones", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT);
      yield* seedProject(sql, OTHER);

      const owner = yield* service.writeMemory({
        projectId: PROJECT,
        key: "Merge-Policy",
        text: "  Never merge on Fridays.  ",
        kind: "preference",
        origin: "owner",
      });
      assert.equal(owner.entry.key, "merge-policy");
      assert.equal(owner.entry.text, "Never merge on Fridays.");
      assert.equal(owner.entry.origin, "owner");
      assert.equal(owner.entry.updatedByThreadId, null);
      assert.equal(owner.total, 1);

      const proposal = yield* service.writeMemory({
        projectId: PROJECT,
        key: "merge-policy",
        text: "Propose merging on Fridays.",
        origin: "member",
        threadId: THREAD,
      });
      assert.equal(proposal.proposalFor, "merge-policy");
      assert.equal(proposal.entry.key, "merge-policy-proposal");
      assert.equal(proposal.entry.origin, "member");
      assert.equal(proposal.entry.updatedByThreadId, THREAD);
      assert.equal(proposal.total, 2);

      const entries = yield* service.readMemories({ projectId: PROJECT });
      assert.equal(
        entries.find((entry) => entry.key === "merge-policy")?.text,
        "Never merge on Fridays.",
      );
      assert.equal(
        entries.find((entry) => entry.key === "merge-policy-proposal")?.text,
        "Propose merging on Fridays.",
      );
      assert.deepEqual(yield* service.readMemories({ projectId: OTHER }), []);
      assert.deepEqual(
        (yield* service.readMemories({ projectId: PROJECT, query: "PROPOSE" })).map(
          (entry) => entry.key,
        ),
        ["merge-policy-proposal"],
      );

      const refusedForget = yield* service
        .forgetMemory({ projectId: PROJECT, key: "merge-policy", origin: "member" })
        .pipe(Effect.flip);
      assert.include(inputReason(refusedForget), "is the user's decision");

      const ownerFact = yield* service.writeMemory({
        projectId: PROJECT,
        key: "owner-fact",
        text: "Owner fact.",
        origin: "owner",
      });
      const forgotten = yield* service.forgetMemory({
        projectId: PROJECT,
        key: "owner-fact",
        origin: "owner",
      });
      assert.deepEqual(forgotten, { removed: true, total: 2 });
      assert.equal(ownerFact.entry.key, "owner-fact");
      const tombstones = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memory_tombstones WHERE project_id = ${PROJECT}
      `;
      assert.deepEqual(
        tombstones.map((row) => row.key),
        ["owner-fact"],
      );
      yield* service.writeMemory({
        projectId: PROJECT,
        key: "owner-fact",
        text: "Owner fact again.",
        origin: "owner",
      });
      const remaining = yield* sql<{ readonly key: string }>`
        SELECT key FROM project_memory_tombstones WHERE project_id = ${PROJECT}
      `;
      assert.lengthOf(remaining, 0);

      yield* service.writeMemory({
        projectId: PROJECT,
        key: "history-key",
        text: "v0",
        origin: "owner",
      });
      for (let index = 1; index <= 6; index += 1) {
        yield* service.writeMemory({
          projectId: PROJECT,
          key: "history-key",
          text: `v${index}`,
          origin: "owner",
        });
      }
      const historyCount = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS "count" FROM project_memory_history
        WHERE project_id = ${PROJECT} AND key = 'history-key'
      `;
      assert.equal(historyCount[0]?.count, 5);
      const listed = yield* service.listMemories({
        projectId: PROJECT,
        query: "history-key",
        limit: 10,
      });
      assert.equal(listed.entries[0]?.versions, 5);
      assert.equal(listed.total, 1);
      assert.equal(listed.hasMore, false);
      for (const expected of ["v5", "v4", "v3", "v2", "v1"]) {
        const undone = yield* service.undoMemory({ projectId: PROJECT, key: "history-key" });
        assert.equal(undone.entry?.text, expected);
      }
      const exhausted = yield* service.undoMemory({ projectId: PROJECT, key: "history-key" });
      assert.equal(exhausted.entry, null);
    }),
  );
});

it.effect("enforces the memory entry cap without blocking existing keys", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT);
      for (let index = 0; index < SUITE_MEMORY_MAX_ENTRIES; index += 1) {
        yield* sql`
          INSERT INTO project_memories
            (project_id, key, text, kind, origin, updated_at, updated_by_thread_id)
          VALUES (${PROJECT}, ${`fact-${index}`}, ${`Fact ${index}.`}, 'fact', 'owner',
                  '2026-01-01T00:00:00.000Z', NULL)
        `;
      }
      const full = yield* service
        .writeMemory({ projectId: PROJECT, key: "new-key", text: "New.", origin: "owner" })
        .pipe(Effect.flip);
      assert.include(inputReason(full), `${SUITE_MEMORY_MAX_ENTRIES} entries`);

      const updated = yield* service.writeMemory({
        projectId: PROJECT,
        key: "fact-0",
        text: "Updated fact.",
        origin: "owner",
      });
      assert.equal(updated.total, SUITE_MEMORY_MAX_ENTRIES);
      assert.equal(updated.entry.text, "Updated fact.");
    }),
  );
});

it.effect("keeps Artifacts per project with revisions, conflicts and limits", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT);
      yield* seedProject(sql, OTHER);

      const first = yield* service.writeArtifact({
        projectId: PROJECT,
        name: "plan.md",
        content: "# Plan",
      });
      assert.equal(first.revision, 1);
      assert.equal(first.size, 6);
      assert.equal(first.updatedByThreadId, null);

      const second = yield* service.writeArtifact({
        projectId: PROJECT,
        name: "plan.md",
        content: "# Plan v2",
        expectedRevision: 1,
        threadId: THREAD,
      });
      assert.equal(second.revision, 2);
      assert.equal(second.content, "# Plan v2");
      assert.equal(second.updatedByThreadId, THREAD);

      const conflict = yield* service
        .writeArtifact({
          projectId: PROJECT,
          name: "plan.md",
          content: "# Stale",
          expectedRevision: 1,
        })
        .pipe(Effect.flip);
      assert.include(inputReason(conflict), "The artifact changed (now revision 2)");
      assert.equal(
        (yield* service.readArtifact({ projectId: PROJECT, name: "plan.md" })).content,
        "# Plan v2",
      );

      const missingWithExpectation = yield* service
        .writeArtifact({
          projectId: PROJECT,
          name: "notes.md",
          content: "notes",
          expectedRevision: 1,
        })
        .pipe(Effect.flip);
      assert.include(inputReason(missingWithExpectation), "now revision 0");

      const created = yield* service.writeArtifact({
        projectId: PROJECT,
        name: "notes.md",
        content: "notes",
        expectedRevision: 0,
      });
      assert.equal(created.revision, 1);

      assert.deepEqual(
        (yield* service.listArtifacts(PROJECT)).map((summary) => summary.name),
        ["notes.md", "plan.md"],
      );
      assert.deepEqual(yield* service.listArtifacts(OTHER), []);
      const missingRead = yield* service
        .readArtifact({ projectId: PROJECT, name: "missing.md" })
        .pipe(Effect.flip);
      assert.equal(inputReason(missingRead), "No artifact named 'missing.md'.");

      const longName = yield* service
        .writeArtifact({
          projectId: PROJECT,
          name: "a".repeat(SUITE_ARTIFACT_NAME_MAX_LENGTH + 1),
          content: "x",
        })
        .pipe(Effect.flip);
      assert.include(inputReason(longName), `${SUITE_ARTIFACT_NAME_MAX_LENGTH}`);

      const longContent = yield* service
        .writeArtifact({
          projectId: PROJECT,
          name: "long.txt",
          content: "x".repeat(SUITE_ARTIFACT_CONTENT_MAX_LENGTH + 1),
        })
        .pipe(Effect.flip);
      assert.include(inputReason(longContent), `${SUITE_ARTIFACT_CONTENT_MAX_LENGTH}`);

      const removed = yield* service.deleteArtifact({ projectId: PROJECT, name: "plan.md" });
      assert.deepEqual(removed, { removed: true });
      assert.deepEqual(
        (yield* service.listArtifacts(PROJECT)).map((summary) => summary.name),
        ["notes.md"],
      );
      assert.deepEqual(yield* service.deleteArtifact({ projectId: PROJECT, name: "plan.md" }), {
        removed: false,
      });
    }),
  );
});

it.effect("refuses a new Artifact once a project is full", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT);
      for (let index = 0; index < SUITE_ARTIFACT_MAX_COUNT; index += 1) {
        yield* sql`
          INSERT INTO project_artifacts
            (project_id, name, content, revision, updated_at, updated_by_thread_id)
          VALUES (${PROJECT}, ${`artifact-${index}.md`}, 'Body.', 1,
                  '2026-01-01T00:00:00.000Z', NULL)
        `;
      }
      const full = yield* service
        .writeArtifact({ projectId: PROJECT, name: "new.md", content: "New." })
        .pipe(Effect.flip);
      assert.include(inputReason(full), `${SUITE_ARTIFACT_MAX_COUNT} artifacts`);

      const updated = yield* service.writeArtifact({
        projectId: PROJECT,
        name: "artifact-0.md",
        content: "Updated.",
      });
      assert.equal(updated.revision, 2);
    }),
  );
});

it.effect("reads default wiki settings and summary", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT);
      assert.deepEqual(yield* service.readSettings(PROJECT), {
        wikiEnabled: false,
        wikiSchedule: "off",
        wikiAutoApply: false,
      });
      const before = yield* service.readSummary(PROJECT);
      assert.deepEqual(before, {
        projectId: PROJECT,
        memoryCount: 0,
        artifacts: [],
        wikiEnabled: false,
        wikiSchedule: "off",
        wikiAutoApply: false,
        revision: 0,
      });
      yield* service.writeMemory({
        projectId: PROJECT,
        key: "summary-key",
        text: "Summary fact.",
        origin: "owner",
      });
      const afterWrite = yield* service.readSummary(PROJECT);
      assert.equal(afterWrite.memoryCount, 1);
      assert.equal(afterWrite.revision, 1);
      yield* service.writeArtifact({
        projectId: PROJECT,
        name: "summary.md",
        content: "# Summary",
      });
      const afterArtifact = yield* service.readSummary(PROJECT);
      assert.equal(afterArtifact.artifacts[0]?.name, "summary.md");
      assert.equal(afterArtifact.revision, 2);
    }),
  );
});

it.effect("reads an independent wiki auto-apply setting", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT);
      yield* sql`
        INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, wiki_auto_apply, updated_at)
        VALUES (${PROJECT}, 1, 'off', 1, '2026-01-01T00:00:00.000Z')
      `;
      assert.deepEqual(yield* service.readSettings(PROJECT), {
        wikiEnabled: true,
        wikiSchedule: "off",
        wikiAutoApply: true,
      });
      assert.equal((yield* service.readSummary(PROJECT)).wikiAutoApply, true);
      yield* sql`
        UPDATE project_knowledge SET wiki_schedule = 'daily-apply', wiki_auto_apply = 0
        WHERE project_id = ${PROJECT}
      `;
      assert.deepEqual(yield* service.readSettings(PROJECT), {
        wikiEnabled: true,
        wikiSchedule: "daily",
        wikiAutoApply: true,
      });
    }),
  );
});

it.effect("refuses unknown and deleted projects on every operation", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, PROJECT, { deletedAt: "2026-01-02T00:00:00.000Z" });
      for (const projectId of [ProjectId.make("missing"), PROJECT]) {
        const expectNotFound = <A, E extends { readonly _tag: string }>(
          effect: Effect.Effect<A, E>,
        ) =>
          Effect.gen(function* () {
            const notFound = yield* effect.pipe(Effect.flip);
            assert.equal(notFound._tag, "ProjectKnowledgeNotFoundError");
            const domain = notFound as unknown as { readonly message: string };
            assert.equal(domain.message, "That project no longer exists.");
          });
        yield* expectNotFound(service.readMemories({ projectId }));
        yield* expectNotFound(service.listMemories({ projectId, limit: 10, query: "k" }));
        yield* expectNotFound(
          service.writeMemory({ projectId, key: "k", text: "v", origin: "owner" }),
        );
        yield* expectNotFound(service.forgetMemory({ projectId, key: "k", origin: "owner" }));
        yield* expectNotFound(service.undoMemory({ projectId, key: "k" }));
        yield* expectNotFound(service.listArtifacts(projectId));
        yield* expectNotFound(service.readArtifact({ projectId, name: "a.md" }));
        yield* expectNotFound(service.writeArtifact({ projectId, name: "a.md", content: "Body." }));
        yield* expectNotFound(service.deleteArtifact({ projectId, name: "a.md" }));
        yield* expectNotFound(service.readSettings(projectId));
        yield* expectNotFound(service.readSummary(projectId));
        yield* expectNotFound(service.exportSnapshot(projectId));
        yield* expectNotFound(
          service.inspectSnapshot({ snapshot: {}, targetProjectId: projectId }),
        );
        yield* expectNotFound(service.importSnapshot({ snapshot: {}, targetProjectId: projectId }));
      }
    }),
  );
});

it.effect("publishes the project id on changes after a write", () => {
  const test = makeTest();
  return test.run(
    Effect.fnUntraced(function* ({ service, sql }) {
      yield* seedProject(sql, SECOND);
      const collector = yield* service.changes.pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* service.writeMemory({
        projectId: SECOND,
        key: "watched-key",
        text: "Watched.",
        origin: "owner",
      });
      const events = yield* Fiber.join(collector);
      assert.deepEqual([...events], [{ projectId: SECOND }]);
    }),
  );
});
