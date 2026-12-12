import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MessageId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  SuiteId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { drainIndex } from "./index.ts";
import { searchMaestro, type MaestroSearchDeps } from "./maestroSearch.ts";
import { searchSuite } from "./suiteSearch.ts";
import { searchThreadsForCaller } from "./threadSearch.ts";

const QUERY = "locked cannot forgot credentials";
const TARGET =
  "The user misplaced the secret passphrase for their account and needs a reset link to regain access and sign in";
const EXACT_TOKEN = "zebrakey42";

const environmentId = EnvironmentId.make("env-combined");
const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));
const stamp = "2026-01-01T00:00:00.000Z";

const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const createProject = (projectId: ProjectId) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`created:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt: DateTime.formatIso(at(0)),
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: projectId,
        workspaceRoot: `/work/${projectId}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: DateTime.formatIso(at(0)),
        updatedAt: DateTime.formatIso(at(0)),
      },
    }),
  );

const threadEvent = (
  threadId: ThreadId,
  projectId: ProjectId,
  title: string,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`created:${threadId}`),
  type: "thread.created",
  threadId,
  providerInstanceId,
  occurredAt: at(0),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  },
});

const messageEvent = (
  threadId: ThreadId,
  id: string,
  text: string,
): OrchestrationV2DomainEvent => ({
  id: EventId.make(`message:${id}`),
  type: "message.updated",
  threadId,
  providerInstanceId,
  occurredAt: at(1),
  payload: {
    createdBy: "user",
    creationSource: "web",
    id: MessageId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    role: "user",
    text,
    attachments: [],
    streaming: false,
    createdAt: at(1),
    updatedAt: at(1),
  },
});

const seed = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projectId = ProjectId.make(`project:${prefix}`);
    yield* createProject(projectId);

    const suiteA = `suite-${prefix}-alpha`;
    const suiteB = `suite-${prefix}-beta`;
    const slugA = `${prefix}-alpha`;
    const slugB = `${prefix}-beta`;
    const memoryKey = "passphrase-help";
    const artifactName = "access-help.md";
    const wikiSlug = "regain-access";
    const kanbanId = `card-${prefix}-access`;
    const eligible = ThreadId.make(`thread:${prefix}-eligible`);
    const foreign = ThreadId.make(`thread:${prefix}-foreign`);
    const unsuited = ThreadId.make(`thread:${prefix}-unsuited`);
    const distractorThread = ThreadId.make(`thread:${prefix}-distractor`);

    yield* sql`
      INSERT INTO suites (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
      VALUES (${suiteA}, 'Alpha', ${slugA}, '', ${`coord-${prefix}-a`}, ${stamp}, NULL, 1),
             (${suiteB}, 'Beta', ${slugB}, '', ${`coord-${prefix}-b`}, ${stamp}, NULL, 1)
    `;
    yield* sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, origin, updated_at) VALUES
        (${suiteA}, ${memoryKey}, ${TARGET}, 'fact', 'coordinator', ${stamp}),
        (${suiteA}, 'shipping-note', 'Standard shipping takes three to five business days for delivery', 'fact', 'coordinator', ${stamp}),
        (${suiteA}, 'keyword-control', ${`Release checklist ${EXACT_TOKEN} attached.`}, 'fact', 'coordinator', ${stamp}),
        (${suiteB}, 'invoice-note', 'Billing invoice for last month subscription payment is available in settings', 'fact', 'coordinator', ${stamp})
    `;
    yield* sql`
      INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id) VALUES
        (${suiteB}, ${artifactName}, ${`# Account access help\nA member who misplaced the secret passphrase for their account needs a reset link to regain access and sign in.`}, 1, ${stamp}, NULL),
        (${suiteA}, 'cake.md', 'Chocolate cake recipe needs flour sugar cocoa butter and eggs to bake', 1, ${stamp}, NULL)
    `;
    yield* sql`
      INSERT INTO wiki_pages (page_id, suite_id, slug, title, category, summary, body, revision, state, compiled_through, updated_at, updated_by, created_at) VALUES
        (${`page-${prefix}-wiki`}, ${suiteA}, ${wikiSlug}, 'Regaining account access', 'guide',
         'What to do when a member misplaced the secret passphrase and needs a reset link to sign in',
         'When a member has misplaced the secret passphrase for their account, send a reset link so they can regain access and sign in.',
         1, 'active', ${stamp}, ${stamp}, 'seed', ${stamp}),
        (${`page-${prefix}-cake`}, ${suiteA}, 'baking-basics', 'Baking basics', 'guide', 'How to bake.',
         'Chocolate cake recipe needs flour sugar cocoa butter and eggs to bake.',
         1, 'active', ${stamp}, ${stamp}, 'seed', ${stamp}),
        (${`page-${prefix}-ship`}, ${suiteB}, 'shipping-info', 'Shipping times', 'guide', 'How long delivery takes.',
         'Standard shipping takes three to five business days for delivery.',
         1, 'active', ${stamp}, ${stamp}, 'seed', ${stamp})
    `;
    yield* sql`
      INSERT INTO suite_kanban_cards (id, suite_id, card_key, seq, title, description, status, position, archived_at, created_by_thread_id, updated_by_thread_id, created_at, updated_at) VALUES
        (${kanbanId}, ${suiteB}, 'BE-001', 1, 'Regain sign-in access for members', ${TARGET}, 'todo', 0, NULL, 'coord-b', 'coord-b', ${stamp}, ${stamp}),
        (${`card-${prefix}-cake`}, ${suiteA}, 'AL-009', 9, 'Bake the release cake', 'Chocolate cake recipe needs flour sugar cocoa butter and eggs to bake', 'todo', 0, NULL, 'coord-a', 'coord-a', ${stamp}, ${stamp}),
        (${`card-${prefix}-ship`}, ${suiteB}, 'BE-002', 2, 'Print the shipping labels', 'Standard shipping takes three to five business days for delivery', 'todo', 0, NULL, 'coord-b', 'coord-b', ${stamp}, ${stamp})
    `;
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at) VALUES
        (${suiteA}, ${environmentId}, ${eligible}, 'Thread one', 'manual', ${stamp}),
        (${suiteB}, ${environmentId}, ${foreign}, 'Thread two', 'manual', ${stamp})
    `;
    yield* Effect.forEach(
      [
        threadEvent(eligible, projectId, "Thread one"),
        messageEvent(eligible, `${prefix}-eligible-msg`, TARGET),
        messageEvent(
          eligible,
          `${prefix}-eligible-exact`,
          `Release checklist ${EXACT_TOKEN} attached.`,
        ),
        threadEvent(foreign, projectId, "Thread two"),
        messageEvent(
          foreign,
          `${prefix}-foreign-msg`,
          "Somebody misplaced a secret passphrase somewhere and wants a reset link to regain access to an account",
        ),
        threadEvent(unsuited, projectId, "Thread three"),
        messageEvent(
          unsuited,
          `${prefix}-unsuited-msg`,
          "A person misplaced the secret passphrase of an account and would like a reset link to regain access",
        ),
        threadEvent(distractorThread, projectId, "Thread four"),
        messageEvent(
          distractorThread,
          `${prefix}-distractor-msg`,
          "Standard shipping takes three to five business days for delivery",
        ),
      ],
      projections.apply,
      { discard: true },
    );
    return {
      suiteA,
      suiteB,
      slugA,
      slugB,
      memoryKey,
      artifactName,
      wikiSlug,
      kanbanId,
      eligible,
      foreign,
      unsuited,
      distractorThread,
    };
  });

const maestroDeps = (
  sql: SqlClient.SqlClient,
): MaestroSearchDeps<
  SqlClient.SqlClient | ThreadSearch.ThreadSearch | ServerEnvironment.ServerEnvironmentIdentity
> => ({
  listSuites: () =>
    sql<{
      readonly id: string;
      readonly slug: string;
      readonly title: string;
      readonly archivedAt: string | null;
    }>`
      SELECT suite_id AS id, slug, title, archived_at AS "archivedAt" FROM suites
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({
          id: SuiteId.make(row.id),
          slug: row.slug,
          title: row.title,
          archivedAt: row.archivedAt,
        })),
      ),
    ) as never,
  resolveSuite: (ref) =>
    sql<{
      readonly id: string;
      readonly slug: string;
      readonly title: string;
      readonly archivedAt: string | null;
    }>`
      SELECT suite_id AS id, slug, title, archived_at AS "archivedAt" FROM suites
      WHERE slug = ${ref} OR suite_id = ${ref}
    `.pipe(
      Effect.flatMap((rows) => {
        const row = rows[0];
        return row === undefined
          ? Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `No Suite matches "${ref}".`,
              }),
            )
          : Effect.succeed({
              id: SuiteId.make(row.id),
              slug: row.slug,
              title: row.title,
              archivedAt: row.archivedAt,
            });
      }),
    ) as never,
  searchSuite: (input) => searchSuite(input),
  searchThreads: (input) => searchThreadsForCaller(input),
});

it.layer(layerTest)("combined semantic search", (it) => {
  it.effect("matches one paraphrase across all five domains in two Suites, ranked per domain", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const seeded = yield* seed("combo1");
      const drained = yield* drainIndex();
      assert.isTrue(drained > 0);

      const counts = yield* sql<{ readonly domain: string; readonly n: number }>`
        SELECT domain, count(*) AS n FROM semantic_passages
        WHERE (domain = 'memory' AND suite_id = ${seeded.suiteA} AND item_id = ${seeded.memoryKey})
           OR (domain = 'artifact' AND suite_id = ${seeded.suiteB} AND item_id = ${seeded.artifactName})
           OR (domain = 'wiki' AND suite_id = ${seeded.suiteA} AND item_id = ${seeded.wikiSlug})
           OR (domain = 'kanban' AND suite_id = ${seeded.suiteB} AND item_id = ${seeded.kanbanId})
           OR (domain = 'thread' AND item_id = ${seeded.eligible})
        GROUP BY domain
      `;
      assert.deepStrictEqual(counts.map((row) => row.domain).toSorted(), [
        "artifact",
        "kanban",
        "memory",
        "thread",
        "wiki",
      ]);

      const deps = maestroDeps(sql);
      const bySuiteDomain = [
        yield* deps.searchSuite({
          suiteId: seeded.suiteA,
          domain: "memory",
          query: QUERY,
          limit: 20,
        }),
        yield* deps.searchSuite({
          suiteId: seeded.suiteB,
          domain: "artifact",
          query: QUERY,
          limit: 20,
        }),
        yield* deps.searchSuite({
          suiteId: seeded.suiteA,
          domain: "wiki",
          query: QUERY,
          limit: 20,
        }),
        yield* deps.searchSuite({
          suiteId: seeded.suiteB,
          domain: "kanban",
          query: QUERY,
          limit: 20,
        }),
      ];
      assert.equal(bySuiteDomain[0]?.[0]?.id, seeded.memoryKey);
      assert.equal(bySuiteDomain[1]?.[0]?.id, seeded.artifactName);
      assert.equal(bySuiteDomain[2]?.[0]?.id, seeded.wikiSlug);
      assert.equal(bySuiteDomain[3]?.[0]?.id, seeded.kanbanId);
      assert.notInclude(
        bySuiteDomain[0]!.map((hit) => hit.id),
        "shipping-note",
      );
      assert.notInclude(
        bySuiteDomain[1]!.map((hit) => hit.id),
        "cake.md",
      );

      const threadHits = yield* searchThreadsForCaller({
        query: QUERY,
        limit: 20,
        scope: { kind: "maestro" },
      });
      assert.equal(threadHits[0]?.threadId, seeded.eligible);
      assert.include(
        threadHits.map((hit) => String(hit.threadId)),
        String(seeded.foreign),
      );
      assert.notInclude(
        threadHits.map((hit) => String(hit.threadId)),
        String(seeded.distractorThread),
      );

      const hits = yield* searchMaestro({ query: QUERY, limit: 20 }, deps);
      assert.deepStrictEqual(
        hits.slice(0, 5).map((hit) => hit.sourceType),
        ["memory", "artifact", "wiki", "kanban", "thread"],
      );
      const firstByDomain = (sourceType: string) =>
        hits.find((hit) => hit.sourceType === sourceType);
      assert.equal(firstByDomain("memory")?.id, seeded.memoryKey);
      assert.equal(firstByDomain("memory")?.suite?.slug, seeded.slugA);
      assert.equal(firstByDomain("artifact")?.id, seeded.artifactName);
      assert.equal(firstByDomain("artifact")?.suite?.slug, seeded.slugB);
      assert.equal(firstByDomain("wiki")?.id, seeded.wikiSlug);
      assert.equal(firstByDomain("kanban")?.id, seeded.kanbanId);
      assert.equal(firstByDomain("thread")?.id, String(seeded.eligible));
      assert.equal(firstByDomain("thread")?.suite?.slug, seeded.slugA);
      const allIds = hits.map((hit) => hit.id);
      assert.notInclude(allIds, "shipping-note");
      assert.notInclude(allIds, "cake.md");
      assert.notInclude(allIds, "baking-basics");
      assert.notInclude(allIds, String(seeded.distractorThread));
    }),
  );

  it.effect("suite filter keeps only that Suite, excluding foreign and unsuited threads", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const seeded = yield* seed("combo2");
      yield* drainIndex();

      const hits = yield* searchMaestro(
        { query: QUERY, suite: seeded.slugA, limit: 20 },
        maestroDeps(sql),
      );
      assert.isTrue(hits.length > 0);
      assert.isTrue(hits.every((hit) => hit.suite?.slug === seeded.slugA));
      const ids = hits.map((hit) => hit.id);
      assert.include(ids, seeded.memoryKey);
      assert.include(ids, seeded.wikiSlug);
      assert.include(ids, String(seeded.eligible));
      assert.notInclude(ids, seeded.artifactName);
      assert.notInclude(ids, seeded.kanbanId);
      assert.notInclude(ids, String(seeded.foreign));
      assert.notInclude(ids, String(seeded.unsuited));

      const threadHits = yield* searchThreadsForCaller({
        query: QUERY,
        limit: 20,
        scope: { kind: "maestro", suiteId: seeded.suiteA },
      });
      assert.deepStrictEqual(
        threadHits.map((hit) => String(hit.threadId)),
        [String(seeded.eligible)],
      );
    }),
  );

  it.effect("exact keyword control, then lexical fallback after corrupt vectors", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const seeded = yield* seed("combo3");
      yield* drainIndex();
      assert.equal(yield* drainIndex(null), 0);

      const exactMemory = yield* searchSuite({
        suiteId: seeded.suiteA,
        domain: "memory",
        query: EXACT_TOKEN,
        limit: 20,
      });
      assert.equal(exactMemory[0]?.id, "keyword-control");
      const exactThreads = yield* searchThreadsForCaller({
        query: EXACT_TOKEN,
        limit: 20,
        scope: { kind: "maestro" },
      });
      assert.include(
        exactThreads.map((hit) => String(hit.threadId)),
        String(seeded.eligible),
      );

      yield* sql`UPDATE semantic_passages SET vector = zeroblob(256)`;

      const paraphraseMemory = yield* searchSuite({
        suiteId: seeded.suiteA,
        domain: "memory",
        query: QUERY,
        limit: 20,
      });
      assert.deepStrictEqual(paraphraseMemory, []);
      const paraphraseThreads = yield* searchThreadsForCaller({
        query: QUERY,
        limit: 20,
        scope: { kind: "maestro" },
      });
      assert.deepStrictEqual(paraphraseThreads, []);

      const fallbackMemory = yield* searchSuite({
        suiteId: seeded.suiteA,
        domain: "memory",
        query: EXACT_TOKEN,
        limit: 20,
      });
      assert.equal(fallbackMemory[0]?.id, "keyword-control");
      const fallbackThreads = yield* searchThreadsForCaller({
        query: EXACT_TOKEN,
        limit: 20,
        scope: { kind: "maestro" },
      });
      assert.include(
        fallbackThreads.map((hit) => String(hit.threadId)),
        String(seeded.eligible),
      );
    }),
  );
});
