import {
  EnvironmentId,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  suiteScopeId,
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
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import type { KanbanActor } from "./SuiteKanban.ts";
import * as SuiteKanban from "./SuiteKanban.ts";

const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};
const environmentId = EnvironmentId.make("environment");
const actor: KanbanActor = { role: "coordinator", threadId: ThreadId.make("thread:coordinator") };

const makeTest = () => {
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(environment),
  );
  const settings = ServerSettings.layerTest({ defaultModelSelection: modelSelection });
  const suiteServiceLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-kanban-test",
        stateDir: "/tmp/kcode-suite-kanban-test/userdata",
      } as never),
    ),
    Layer.provide(settings),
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
        dispatch: (() => Effect.succeed({ sequence: 1 } as never)) as never,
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
  const kanbanLayer = SuiteKanban.layer.pipe(
    Layer.provide(database),
    Layer.provide(suiteServiceLayer),
    Layer.provide(controlPlane),
  );
  const testLayer = Layer.mergeAll(
    database,
    controlPlane,
    settings,
    suiteServiceLayer,
    kanbanLayer,
  );
  const run = <A, E>(
    body: (context: {
      readonly suites: SuiteService.SuiteService["Service"];
      readonly kanban: SuiteKanban.SuiteKanban["Service"];
      readonly sql: SqlClient.SqlClient;
      readonly controlPlane: ControlPlane.ControlPlane["Service"];
    }) => Effect.Effect<A, E>,
  ) =>
    Effect.gen(function* () {
      const suites = yield* SuiteService.SuiteService;
      const kanban = yield* SuiteKanban.SuiteKanban;
      const sql = yield* SqlClient.SqlClient;
      const cp = yield* ControlPlane.ControlPlane;
      return yield* body({ suites, kanban, sql, controlPlane: cp });
    }).pipe(Effect.provide(testLayer));
  return { run };
};

const createSuite = (suites: SuiteService.SuiteService["Service"], title: string) =>
  suites.create({ title });

it.effect("mints PK, VCI and KCO card keys from Suite titles", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const pk = yield* createSuite(suites, "Project KCode");
      const first = yield* kanban.createCard({
        suiteId: pk.id,
        title: "One",
        actor,
      });
      const second = yield* kanban.createCard({
        suiteId: pk.id,
        title: "Two",
        actor,
      });
      assert.equal(first.cardKey, "PK-001");
      assert.equal(second.cardKey, "PK-002");

      const vci = yield* createSuite(suites, "Village Caregiving Integration");
      const vciCard = yield* kanban.createCard({ suiteId: vci.id, title: "Visit", actor });
      assert.equal(vciCard.cardKey, "VCI-001");

      const kco = yield* createSuite(suites, "KCode");
      const kcoCard = yield* kanban.createCard({ suiteId: kco.id, title: "All", actor });
      assert.equal(kcoCard.cardKey, "KCO-001");
    }),
  );
});

it.effect("gives a second same-titled Suite PK2 and a rename keeps the prefix", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const first = yield* createSuite(suites, "Project KCode");
      const second = yield* createSuite(suites, "Project KCode");
      assert.equal((yield* suites.get(first.id)).kanban?.prefix, "PK");
      assert.equal((yield* suites.get(second.id)).kanban?.prefix, "PK2");

      const card = yield* kanban.createCard({ suiteId: first.id, title: "One", actor });
      assert.equal(card.cardKey, "PK-001");
      yield* suites.update({ suiteId: first.id, title: "Renamed Suite" });
      assert.equal((yield* suites.get(first.id)).kanban?.prefix, "PK");
      const next = yield* kanban.createCard({ suiteId: first.id, title: "Two", actor });
      assert.equal(next.cardKey, "PK-002");
    }),
  );
});

it.effect("repairs an empty kanban prefix before minting a card key", () => {
  const test = makeTest();
  return test.run(({ suites, kanban, sql }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      yield* sql`
        UPDATE suites SET kanban_prefix = '' WHERE suite_id = ${suite.id}
      `;
      const card = yield* kanban.createCard({ suiteId: suite.id, title: "One", actor });
      assert.equal(card.cardKey, "PK-001");
      const rows = yield* sql<{ readonly prefix: string }>`
        SELECT kanban_prefix AS "prefix" FROM suites WHERE suite_id = ${suite.id}
      `;
      assert.equal(rows[0]?.prefix, "PK");
    }),
  );
});

it.effect("mints 25 distinct keys under concurrent creates", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      const cards = yield* Effect.all(
        Array.from({ length: 25 }, (_, index) =>
          kanban.createCard({ suiteId: suite.id, title: `Card ${index + 1}`, actor }),
        ),
        { concurrency: "unbounded" },
      );
      assert.deepEqual(
        cards.map((card) => card.seq).toSorted((a, b) => a - b),
        Array.from({ length: 25 }, (_, index) => index + 1),
      );
      assert.equal(new Set(cards.map((card) => card.cardKey)).size, 25);
    }),
  );
});

it.effect("pads past 999 once the counter reaches it", () => {
  const test = makeTest();
  return test.run(({ suites, kanban, sql }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      yield* sql`
        UPDATE suites SET kanban_next_seq = 999 WHERE suite_id = ${suite.id}
      `;
      const first = yield* kanban.createCard({ suiteId: suite.id, title: "Late", actor });
      const second = yield* kanban.createCard({ suiteId: suite.id, title: "Later", actor });
      assert.equal(first.cardKey, "PK-999");
      assert.equal(second.cardKey, "PK-1000");
    }),
  );
});

it.effect(
  "is idempotent by client id for cards and comments, and refuses another Suite's id",
  () => {
    const test = makeTest();
    return test.run(({ suites, kanban }) =>
      Effect.gen(function* () {
        const suite = yield* createSuite(suites, "Project KCode");
        const other = yield* createSuite(suites, "Village Caregiving Integration");
        const cardId = "00000000-0000-4000-8000-0000000000aa";
        const created = yield* kanban.createCard({
          suiteId: suite.id,
          id: cardId,
          title: "First title",
          actor,
        });
        const repeated = yield* kanban.createCard({
          suiteId: suite.id,
          id: cardId,
          title: "Another title",
          actor,
        });
        assert.equal(repeated.id, created.id);
        assert.equal(repeated.title, "First title");
        assert.equal((yield* kanban.listCards({ suiteId: suite.id })).total, 1);

        const refused = yield* Effect.flip(
          kanban.createCard({ suiteId: other.id, id: cardId, title: "Copy", actor }),
        );
        assert.instanceOf(refused, SuiteService.SuiteInputError);

        const badCardId = yield* Effect.flip(
          kanban.createCard({ suiteId: suite.id, id: "PK-001", title: "Bad id", actor }),
        );
        assert.instanceOf(badCardId, SuiteService.SuiteInputError);
        assert.equal(badCardId.reason, "A client id needs to be a UUID.");

        const commentId = "00000000-0000-4000-8000-0000000000bb";
        const comment = yield* kanban.addComment({
          suiteId: suite.id,
          card: created.cardKey,
          id: commentId,
          body: "First body",
          actor,
        });
        const repeatedComment = yield* kanban.addComment({
          suiteId: suite.id,
          card: created.cardKey,
          id: commentId,
          body: "Another body",
          actor,
        });
        assert.equal(repeatedComment.id, comment.id);
        assert.equal(repeatedComment.body, "First body");
        assert.equal(
          (yield* kanban.readCard({ suiteId: suite.id, card: created.cardKey })).commentCount,
          1,
        );

        const second = yield* kanban.createCard({ suiteId: suite.id, title: "Second", actor });
        const wrongCard = yield* Effect.flip(
          kanban.addComment({
            suiteId: suite.id,
            card: second.cardKey,
            id: commentId,
            body: "Wrong card",
            actor,
          }),
        );
        assert.instanceOf(wrongCard, SuiteService.SuiteInputError);

        const badCommentId = yield* Effect.flip(
          kanban.addComment({
            suiteId: suite.id,
            card: created.cardKey,
            id: "PK-001",
            body: "Bad id",
            actor,
          }),
        );
        assert.instanceOf(badCommentId, SuiteService.SuiteInputError);
        assert.equal(badCommentId.reason, "A client id needs to be a UUID.");
      }),
    );
  },
);

it.effect("edits a card and renumbers lanes through moves and reorders", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      const a = yield* kanban.createCard({ suiteId: suite.id, title: "A", actor });
      const b = yield* kanban.createCard({ suiteId: suite.id, title: "B", actor });
      const c = yield* kanban.createCard({ suiteId: suite.id, title: "C", actor });

      const edited = yield* kanban.updateCard({
        suiteId: suite.id,
        card: a.cardKey,
        title: "A renamed",
        description: "Details",
        actor,
      });
      assert.equal(edited.title, "A renamed");
      assert.equal(edited.description, "Details");

      yield* kanban.updateCard({
        suiteId: suite.id,
        card: a.cardKey,
        status: "in_progress",
        actor,
      });
      yield* kanban.updateCard({
        suiteId: suite.id,
        card: b.cardKey,
        status: "in_progress",
        position: 0,
        actor,
      });
      const inProgress = yield* kanban.listCards({ suiteId: suite.id, status: "in_progress" });
      assert.deepEqual(
        inProgress.cards.map((card) => [card.cardKey, card.position]),
        [
          [b.cardKey, 0],
          [a.cardKey, 1],
        ],
      );
      const todo = yield* kanban.listCards({ suiteId: suite.id, status: "todo" });
      assert.deepEqual(
        todo.cards.map((card) => [card.cardKey, card.position]),
        [[c.cardKey, 0]],
      );

      yield* kanban.updateCard({ suiteId: suite.id, card: a.cardKey, status: "blocked", actor });
      const done = yield* kanban.updateCard({
        suiteId: suite.id,
        card: a.cardKey,
        status: "done",
        actor,
      });
      assert.equal(done.status, "done");
      assert.equal(done.position, 0);
      const summary = yield* suites.get(suite.id);
      assert.deepEqual(summary.kanban?.counts, { todo: 1, in_progress: 1, blocked: 0, done: 1 });
      assert.deepEqual(
        (yield* kanban.listCards({ suiteId: suite.id })).cards.map((card) => card.cardKey),
        [c.cardKey, b.cardKey, a.cardKey],
      );

      const unknown = yield* Effect.flip(kanban.readCard({ suiteId: suite.id, card: "PK-999" }));
      assert.instanceOf(unknown, SuiteService.SuiteInputError);
      assert.equal(unknown.reason, 'No Kanban card "PK-999" in this Suite.');
    }),
  );
});

it.effect("archive hides a card, restore brings it back, and its key is never reused", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      const first = yield* kanban.createCard({ suiteId: suite.id, title: "One", actor });
      yield* kanban.createCard({ suiteId: suite.id, title: "Two", actor });
      yield* kanban.updateCard({ suiteId: suite.id, card: first.cardKey, archived: true, actor });

      assert.equal((yield* kanban.listCards({ suiteId: suite.id })).total, 1);
      const withArchived = yield* kanban.listCards({ suiteId: suite.id, includeArchived: true });
      assert.equal(withArchived.total, 2);
      assert.equal(
        withArchived.cards.find((card) => card.id === first.id)?.archivedAt !== null,
        true,
      );

      const third = yield* kanban.createCard({ suiteId: suite.id, title: "Three", actor });
      assert.equal(third.cardKey, "PK-003");

      const restored = yield* kanban.updateCard({
        suiteId: suite.id,
        card: first.cardKey,
        archived: false,
        actor,
      });
      assert.equal(restored.archivedAt, null);
      assert.equal(restored.cardKey, "PK-001");
      assert.equal((yield* kanban.listCards({ suiteId: suite.id })).total, 3);
    }),
  );
});

it.effect(
  "restore puts a card at the end of its lane, and naming its lane does not move it",
  () => {
    const test = makeTest();
    return test.run(({ suites, kanban }) =>
      Effect.gen(function* () {
        const suite = yield* createSuite(suites, "Project KCode");
        const a = yield* kanban.createCard({ suiteId: suite.id, title: "A", actor });
        const b = yield* kanban.createCard({ suiteId: suite.id, title: "B", actor });
        const c = yield* kanban.createCard({ suiteId: suite.id, title: "C", actor });

        yield* kanban.updateCard({ suiteId: suite.id, card: a.cardKey, status: "todo", actor });
        assert.deepEqual(
          (yield* kanban.listCards({ suiteId: suite.id })).cards.map((card) => [
            card.cardKey,
            card.position,
          ]),
          [
            [a.cardKey, 0],
            [b.cardKey, 1],
            [c.cardKey, 2],
          ],
        );

        yield* kanban.updateCard({ suiteId: suite.id, card: a.cardKey, archived: true, actor });
        const restored = yield* kanban.updateCard({
          suiteId: suite.id,
          card: a.cardKey,
          archived: false,
          actor,
        });
        assert.equal(restored.archivedAt, null);
        assert.equal(restored.position, 2);
        assert.deepEqual(
          (yield* kanban.listCards({ suiteId: suite.id })).cards.map((card) => [
            card.cardKey,
            card.position,
          ]),
          [
            [b.cardKey, 0],
            [c.cardKey, 1],
            [a.cardKey, 2],
          ],
        );
      }),
    );
  },
);

it.effect("returns 30 comments in creation order and pages them", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      const card = yield* kanban.createCard({ suiteId: suite.id, title: "Discussed", actor });
      for (let index = 0; index < 30; index += 1) {
        yield* kanban.addComment({
          suiteId: suite.id,
          card: card.cardKey,
          body: `Comment ${index}`,
          actor,
        });
        yield* TestClock.adjust("1 millis");
      }
      const read = yield* kanban.readCard({ suiteId: suite.id, card: card.cardKey });
      assert.equal(read.commentCount, 30);
      assert.deepEqual(
        read.comments.map((comment) => comment.body),
        Array.from({ length: 30 }, (_, index) => `Comment ${index}`),
      );
      const page = yield* kanban.readCard({
        suiteId: suite.id,
        card: card.cardKey,
        commentLimit: 10,
        commentOffset: 20,
      });
      assert.equal(page.commentOffset, 20);
      assert.deepEqual(
        page.comments.map((comment) => comment.body),
        Array.from({ length: 10 }, (_, index) => `Comment ${index + 20}`),
      );
    }),
  );
});

it.effect("links artifacts many-to-many and drops links with a deleted artifact", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      for (const name of ["plan.md", "notes.md", "spec.md"]) {
        yield* suites.writeArtifact({ suiteId: suite.id, name, content: `# ${name}` });
      }
      const first = yield* kanban.createCard({ suiteId: suite.id, title: "One", actor });
      const second = yield* kanban.createCard({ suiteId: suite.id, title: "Two", actor });
      const third = yield* kanban.createCard({ suiteId: suite.id, title: "Three", actor });
      for (const name of ["plan.md", "notes.md", "spec.md"]) {
        yield* kanban.setArtifactLink({
          suiteId: suite.id,
          card: first.cardKey,
          artifact: name,
          linked: true,
          actor,
        });
      }
      for (const card of [second, third]) {
        yield* kanban.setArtifactLink({
          suiteId: suite.id,
          card: card.cardKey,
          artifact: "plan.md",
          linked: true,
          actor,
        });
      }
      const linked = yield* kanban.readCard({ suiteId: suite.id, card: first.cardKey });
      assert.deepEqual(linked.artifacts, ["notes.md", "plan.md", "spec.md"]);

      const onPlan = yield* kanban.listCards({ suiteId: suite.id, artifact: "plan.md" });
      assert.deepEqual(
        onPlan.cards.map((card) => card.cardKey).toSorted(),
        [first.cardKey, second.cardKey, third.cardKey].toSorted(),
      );

      yield* kanban.setArtifactLink({
        suiteId: suite.id,
        card: first.cardKey,
        artifact: "plan.md",
        linked: false,
        actor,
      });
      assert.deepEqual(
        (yield* kanban.readCard({ suiteId: suite.id, card: first.cardKey })).artifacts,
        ["notes.md", "spec.md"],
      );

      const missing = yield* Effect.flip(
        kanban.setArtifactLink({
          suiteId: suite.id,
          card: first.cardKey,
          artifact: "missing.md",
          linked: true,
          actor,
        }),
      );
      assert.instanceOf(missing, SuiteService.SuiteInputError);
      assert.equal(missing.reason, 'No artifact named "missing.md".');

      yield* suites.deleteArtifact({ suiteId: suite.id, name: "plan.md" });
      assert.equal((yield* kanban.listCards({ suiteId: suite.id, artifact: "plan.md" })).total, 0);
      assert.deepEqual(
        (yield* kanban.readCard({ suiteId: suite.id, card: second.cardKey })).artifacts,
        [],
      );
      assert.equal((yield* kanban.listCards({ suiteId: suite.id })).total, 3);
    }),
  );
});

it.effect("reports lane counts and a stamp that moves on every write", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      yield* suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
      const before = (yield* suites.get(suite.id)).kanban;
      assert.equal(before?.prefix, "PK");
      assert.deepEqual(before?.counts, { todo: 0, in_progress: 0, blocked: 0, done: 0 });

      const card = yield* kanban.createCard({ suiteId: suite.id, title: "One", actor });
      const afterCreate = (yield* suites.get(suite.id)).kanban;
      assert.deepEqual(afterCreate?.counts, { todo: 1, in_progress: 0, blocked: 0, done: 0 });
      assert.notEqual(afterCreate?.stamp, before?.stamp);

      yield* kanban.updateCard({
        suiteId: suite.id,
        card: card.cardKey,
        title: "One renamed",
        actor,
      });
      const afterEdit = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterEdit?.stamp, afterCreate?.stamp);

      yield* kanban.addComment({
        suiteId: suite.id,
        card: card.cardKey,
        body: "Noted",
        actor,
      });
      const afterComment = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterComment?.stamp, afterEdit?.stamp);

      yield* kanban.setArtifactLink({
        suiteId: suite.id,
        card: card.cardKey,
        artifact: "plan.md",
        linked: true,
        actor,
      });
      const afterLink = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterLink?.stamp, afterComment?.stamp);

      yield* kanban.setArtifactLink({
        suiteId: suite.id,
        card: card.cardKey,
        artifact: "plan.md",
        linked: false,
        actor,
      });
      const afterUnlink = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterUnlink?.stamp, afterLink?.stamp);

      yield* kanban.setArtifactLink({
        suiteId: suite.id,
        card: card.cardKey,
        artifact: "plan.md",
        linked: true,
        actor,
      });
      const afterRelink = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterRelink?.stamp, afterUnlink?.stamp);

      yield* kanban.updateCard({
        suiteId: suite.id,
        card: card.cardKey,
        status: "in_progress",
        actor,
      });
      const afterMove = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterMove?.stamp, afterRelink?.stamp);

      yield* kanban.updateCard({
        suiteId: suite.id,
        card: card.cardKey,
        archived: true,
        actor,
      });
      const afterArchive = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterArchive?.stamp, afterMove?.stamp);

      yield* suites.deleteArtifact({ suiteId: suite.id, name: "plan.md" });
      const afterDelete = (yield* suites.get(suite.id)).kanban;
      assert.notEqual(afterDelete?.stamp, afterArchive?.stamp);
      assert.deepEqual(
        (yield* kanban.readCard({ suiteId: suite.id, card: card.cardKey })).artifacts,
        [],
      );

      const listed = yield* suites.list;
      assert.equal(listed.find((entry) => entry.id === suite.id)?.kanban?.prefix, "PK");
    }),
  );
});

it.effect("refuses a card create on a read-only Suite", () => {
  const test = makeTest();
  return test.run(({ suites, kanban, controlPlane }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      yield* controlPlane.installStandby({
        scopeId: suiteScopeId(suite.id),
        epoch: 2,
        ownerEnvironmentId: EnvironmentId.make("env-other"),
      });
      const refused = yield* Effect.flip(
        kanban.createCard({ suiteId: suite.id, title: "Nope", actor }),
      );
      assert.instanceOf(refused, SuiteService.SuiteReadOnlyError);
      assert.equal((yield* kanban.listCards({ suiteId: suite.id })).total, 0);
    }),
  );
});

it.effect("finds cards by query and key case-insensitively", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      const card = yield* kanban.createCard({
        suiteId: suite.id,
        title: "Parser work",
        description: "Land the parser first",
        actor,
      });
      yield* kanban.createCard({ suiteId: suite.id, title: "Docs", actor });
      assert.deepEqual(
        (yield* kanban.listCards({ suiteId: suite.id, query: "parser" })).cards.map(
          (entry) => entry.cardKey,
        ),
        [card.cardKey],
      );
      assert.equal(
        (yield* kanban.readCard({ suiteId: suite.id, card: card.cardKey.toLowerCase() })).id,
        card.id,
      );
      const found = yield* kanban.listCards({ suiteId: suite.id, query: "PARSER" });
      assert.equal(found.total, 1);
      assert.deepEqual(
        found.cards.map((entry) => [entry.id, entry.suiteId, entry.cardKey, entry.title]),
        [[card.id, suite.id, card.cardKey, "Parser work"]],
      );
      assert.equal(
        (yield* kanban.readCard({ suiteId: suite.id, card: card.cardKey })).suiteId,
        suite.id,
      );
    }),
  );
});

it.effect("escapes LIKE wildcards in a search query", () => {
  const test = makeTest();
  return test.run(({ suites, kanban }) =>
    Effect.gen(function* () {
      const suite = yield* createSuite(suites, "Project KCode");
      yield* kanban.createCard({ suiteId: suite.id, title: "100% done", actor });
      yield* kanban.createCard({ suiteId: suite.id, title: "snake_case", actor });
      assert.deepEqual(
        (yield* kanban.listCards({ suiteId: suite.id, query: "%" })).cards.map(
          (entry) => entry.title,
        ),
        ["100% done"],
      );
      assert.deepEqual(
        (yield* kanban.listCards({ suiteId: suite.id, query: "_" })).cards.map(
          (entry) => entry.title,
        ),
        ["snake_case"],
      );
    }),
  );
});
