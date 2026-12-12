import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  SUITES_PROJECT_ID,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationV2DomainEvent,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import { vi } from "vite-plus/test";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { searchScopeForCaller, searchThreadsForCaller } from "./threadSearch.ts";

interface SemanticControlHit {
  readonly id: string;
  readonly score: number;
  readonly offset: number;
  readonly messageId?: string;
}

const control = vi.hoisted(() => ({
  hits: [] as ReadonlyArray<SemanticControlHit & { readonly query?: string }>,
  fail: false,
  raw: false,
  lastInput: undefined as
    | {
        readonly query: string;
        readonly domain: string;
        readonly limit: number;
        readonly projectId?: string;
        readonly allowedThreadIds?: ReadonlyArray<string>;
      }
    | undefined,
}));

vi.mock("./index.ts", async () => {
  const EffectModule = await import("effect/Effect");
  return {
    startIndex: EffectModule.void,
    semanticHits: (input: {
      readonly query: string;
      readonly domain: string;
      readonly limit: number;
      readonly projectId?: string;
      readonly allowedThreadIds?: ReadonlyArray<string>;
    }) =>
      EffectModule.suspend(() => {
        if (control.fail) return EffectModule.die(new Error("semantic unavailable"));
        control.lastInput = input;
        const hits = control.hits.filter(
          (hit) => hit.query === undefined || hit.query === input.query,
        );
        const allowed =
          control.raw || input.allowedThreadIds === undefined
            ? hits
            : hits.filter((hit) => input.allowedThreadIds?.includes(hit.id));
        return EffectModule.succeed(
          allowed.map((hit) => ({
            id: hit.id,
            score: hit.score,
            offset: hit.offset,
            ...(hit.messageId === undefined ? {} : { messageId: hit.messageId }),
          })),
        );
      }),
  };
});

const environmentId = EnvironmentId.make("env-local-s4");
const layerTest = Layer.mergeAll(
  ThreadSearch.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
  ProjectStore.layer,
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(environmentId),
  }),
).pipe(Layer.provideMerge(SqlitePersistence.layerMemory));

const providerInstanceId = ProviderInstanceId.make("codex");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));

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
  overrides: {
    readonly archivedAt?: DateTime.Utc;
    readonly title?: string;
  } = {},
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
    title: overrides.title ?? threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: "gpt-5" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    linkedPullRequest: null,
    branchPullRequest: null,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: at(0),
    updatedAt: at(0),
    archivedAt: overrides.archivedAt ?? null,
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

interface Seed {
  readonly projectA: ProjectId;
  readonly projectB: ProjectId;
  readonly caller: ThreadId;
  readonly unsuited: ThreadId;
  readonly ownHome: ThreadId;
  readonly ownMirror: ThreadId;
  readonly foreignHome: ThreadId;
  readonly foreignMirror: ThreadId;
  readonly archived: ThreadId;
  readonly maestro: ThreadId;
  readonly suiteAgent: ThreadId;
  readonly token: string;
}

const seed = (prefix: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const projectA = ProjectId.make(`project:${prefix}-a`);
    const projectB = ProjectId.make(`project:${prefix}-b`);
    yield* createProject(projectA);
    yield* createProject(projectB);
    yield* createProject(MAESTRO_PROJECT_ID);
    yield* createProject(SUITES_PROJECT_ID);
    const id = (name: string) => ThreadId.make(`thread:${prefix}-${name}`);
    const suiteA = `suite-${prefix}-a`;
    const suiteB = `suite-${prefix}-b`;
    const suiteC = `suite-${prefix}-c`;
    const result: Seed = {
      projectA,
      projectB,
      caller: id("caller"),
      unsuited: id("unsuited"),
      ownHome: id("own-home"),
      ownMirror: id("own-mirror"),
      foreignHome: id("foreign-home"),
      foreignMirror: id("foreign-mirror"),
      archived: id("archived"),
      maestro: id("maestro"),
      suiteAgent: id("suite-agent"),
      token: `${prefix}quokka`,
    };
    yield* Effect.forEach(
      [
        threadEvent(result.caller, projectA, { title: "Caller nest" }),
        threadEvent(result.unsuited, projectA),
        messageEvent(result.unsuited, `${prefix}-unsuited`, `a ${prefix}quokka unsuited note`),
        threadEvent(result.ownHome, projectA),
        messageEvent(result.ownHome, `${prefix}-own-home`, `a ${prefix}quokka own note`),
        threadEvent(result.ownMirror, projectB),
        messageEvent(result.ownMirror, `${prefix}-own-mirror`, `a ${prefix}quokka mirror own note`),
        threadEvent(result.foreignHome, projectB),
        messageEvent(
          result.foreignHome,
          `${prefix}-foreign-home`,
          `a ${prefix}quokka foreign note`,
        ),
        threadEvent(result.foreignMirror, projectA),
        messageEvent(
          result.foreignMirror,
          `${prefix}-foreign-mirror`,
          `a ${prefix}quokka foreign mirror note`,
        ),
        threadEvent(result.archived, projectA, { archivedAt: at(1) }),
        messageEvent(result.archived, `${prefix}-archived`, `a ${prefix}quokka archived note`),
        threadEvent(result.maestro, MAESTRO_PROJECT_ID),
        messageEvent(result.maestro, `${prefix}-maestro`, `a ${prefix}quokka maestro note`),
        threadEvent(result.suiteAgent, SUITES_PROJECT_ID),
      ],
      projections.apply,
      { discard: true },
    );
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at) VALUES
      (${suiteA}, ${environmentId}, ${result.caller}, 'Caller', 'manual', '2026-01-01T00:00:00Z'),
      (${suiteA}, ${environmentId}, ${result.ownHome}, 'Own', 'manual', '2026-01-01T00:00:00Z'),
      (${suiteB}, ${environmentId}, ${result.foreignHome}, 'Foreign', 'manual', '2026-01-01T00:00:00Z')
    `;
    yield* sql`
      INSERT INTO suite_mirror_threads
        (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at) VALUES
      (${result.ownMirror}, 'env-home-other', ${suiteA}, 'Suite A', 'link-1', '2026-01-01T00:00:00Z'),
      (${result.foreignMirror}, 'env-home-other', ${suiteC}, 'Suite C', 'link-1', '2026-01-01T00:00:00Z')
    `;
    yield* sql`
      INSERT INTO suites (suite_id, slug, title, goal, coordinator_thread_id, created_at, archived_at)
      VALUES (${suiteA}, ${suiteA}, 'Suite A', '', ${result.suiteAgent}, '2026-01-01T00:00:00Z', NULL)
    `;
    return { ...result, suiteA, suiteB };
  });

const resetControl = () =>
  Object.assign(control, { hits: [], fail: false, raw: false, lastInput: undefined });

const idsOf = (hits: ReadonlyArray<{ readonly threadId: ThreadId }>) =>
  hits.map((hit) => String(hit.threadId)).toSorted();

it("searchScopeForCaller reserves Maestro for a flagged local thread and confines linked clients", () => {
  const local = ThreadId.make("thread:scope-local");
  assert.deepEqual(searchScopeForCaller({ threadId: local, maestro: true }), {
    kind: "maestro",
    threadId: local,
  });
  assert.deepEqual(searchScopeForCaller({ threadId: local, maestro: false }), {
    kind: "thread",
    threadId: local,
  });
  assert.deepEqual(searchScopeForCaller({ threadId: local }), {
    kind: "thread",
    threadId: local,
  });
  // A linked client can never claim the local thread id by header or flag.
  assert.deepEqual(searchScopeForCaller({ linked: true, threadId: local, maestro: true }), {
    kind: "linked",
  });
  assert.deepEqual(searchScopeForCaller({ linked: true }), { kind: "linked" });
  assert.deepEqual(searchScopeForCaller({}), { kind: "external" });
});

it.layer(layerTest)("searchThreadsForCaller authorization", (it) => {
  it.effect(
    "limits a thread caller to unsuited and own Suite threads, even by project override",
    () =>
      Effect.gen(function* () {
        resetControl();
        const seeded = yield* seed("iso1");
        const hits = yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 10,
          scope: { kind: "thread", threadId: seeded.caller },
        });
        // ownMirror's Suite id matches the caller's local Suite only by bare
        // id; its foreign home makes it a different Suite.
        assert.deepEqual(idsOf(hits), [String(seeded.ownHome), String(seeded.unsuited)]);
        assert.include(control.lastInput?.allowedThreadIds ?? [], String(seeded.unsuited));
        assert.notInclude(control.lastInput?.allowedThreadIds ?? [], String(seeded.foreignHome));
        assert.notInclude(control.lastInput?.allowedThreadIds ?? [], String(seeded.ownMirror));
        const overridden = yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 10,
          projectId: seeded.projectB,
          scope: { kind: "thread", threadId: seeded.caller },
        });
        assert.deepEqual(idsOf(overridden), []);
      }),
  );

  it.effect("lets a Suite agent caller see its own Suite and unsuited threads only", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("iso2");
      const hits = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: seeded.suiteAgent },
      });
      assert.deepEqual(idsOf(hits), [String(seeded.ownHome), String(seeded.unsuited)]);
    }),
  );

  it.effect(
    "searches all eligible threads for Maestro, and only the named Suite under a filter",
    () =>
      Effect.gen(function* () {
        resetControl();
        const seeded = yield* seed("iso3");
        const all = yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 20,
          scope: { kind: "maestro", threadId: seeded.maestro },
        });
        assert.deepEqual(idsOf(all), [
          String(seeded.foreignHome),
          String(seeded.foreignMirror),
          String(seeded.ownHome),
          String(seeded.ownMirror),
          String(seeded.unsuited),
        ]);
        const filtered = yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 20,
          scope: { kind: "maestro", threadId: seeded.maestro, suiteId: seeded.suiteA },
        });
        // The foreign mirror reusing suiteA's bare id is not the home Suite.
        assert.deepEqual(idsOf(filtered), [String(seeded.ownHome)]);
        assert.isTrue(filtered.every((hit) => hit.suiteId === seeded.suiteA));
        const external = yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 20,
          scope: { kind: "external" },
        });
        assert.notInclude(idsOf(external), String(seeded.maestro));
        assert.notInclude(idsOf(external), String(seeded.archived));
        assert.include(idsOf(external), String(seeded.foreignHome));
      }),
  );

  it.effect("gives an unknown or Maestro-project thread caller unsuited threads only", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("iso4");
      const spoofed = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: ThreadId.make("thread:spoofed-linked-id") },
      });
      assert.deepEqual(idsOf(spoofed), [String(seeded.unsuited)]);
      const maestroAsThread = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: seeded.maestro },
      });
      assert.deepEqual(idsOf(maestroAsThread), [String(seeded.unsuited)]);
    }),
  );

  it.effect("excludes archived member threads before ranking a Maestro Suite filter", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("iso5");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES (${seeded.suiteA}, ${environmentId}, ${seeded.archived}, 'Archived', 'manual', '2026-01-01T00:00:00Z')
      `;
      const hits = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 20,
        scope: { kind: "maestro", threadId: seeded.maestro, suiteId: seeded.suiteA },
      });
      assert.deepEqual(idsOf(hits), [String(seeded.ownHome)]);
      assert.notInclude(control.lastInput?.allowedThreadIds ?? [], String(seeded.archived));
      assert.include(control.lastInput?.allowedThreadIds ?? [], String(seeded.ownHome));
    }),
  );

  it.effect("gives an archived Suite no members, and its members no Suite access", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("iso6");
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO suites (suite_id, slug, title, goal, coordinator_thread_id, created_at, archived_at)
        VALUES (${seeded.suiteB}, ${seeded.suiteB}, 'Suite B', '', ${seeded.foreignHome}, '2026-01-01T00:00:00Z', '2026-02-01T00:00:00Z')
      `;
      assert.deepEqual(
        yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 20,
          scope: { kind: "maestro", threadId: seeded.maestro, suiteId: seeded.suiteB },
        }),
        [],
      );
      const member = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 20,
        scope: { kind: "thread", threadId: seeded.foreignHome },
      });
      assert.deepEqual(idsOf(member), [String(seeded.unsuited)]);
      // A foreign mirror reusing the archived Suite's bare id is a different
      // Suite: unfiltered Maestro keeps it, while the archived local member
      // leaves before the limit instead of surfacing untagged.
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const collision = ThreadId.make("thread:iso6-mirror-collision");
      yield* projections.apply(
        threadEvent(collision, seeded.projectA, { title: "Collision nest" }),
      );
      yield* projections.apply(
        messageEvent(collision, "iso6-mirror-collision", `a ${seeded.token} collision note`),
      );
      yield* sql`
        INSERT INTO suite_mirror_threads
          (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at)
        VALUES (${collision}, 'env-home-other', ${seeded.suiteB}, 'Suite B', 'link-1', '2026-01-01T00:00:00Z')
      `;
      const unfiltered = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 20,
        scope: { kind: "maestro", threadId: seeded.maestro },
      });
      assert.notInclude(idsOf(unfiltered), String(seeded.foreignHome));
      assert.notInclude(control.lastInput?.allowedThreadIds ?? [], String(seeded.foreignHome));
      const kept = unfiltered.find((hit) => hit.threadId === collision);
      assert.isDefined(kept);
      assert.equal(kept?.suiteId, seeded.suiteB);
    }),
  );

  it.effect("requires both the Maestro scope and a Maestro-project thread", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("iso7");
      const downgraded = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "maestro", threadId: seeded.caller },
      });
      assert.deepEqual(idsOf(downgraded), [String(seeded.ownHome), String(seeded.unsuited)]);
      const unknown = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "maestro", threadId: ThreadId.make("thread:iso7-unknown") },
      });
      assert.deepEqual(idsOf(unknown), [String(seeded.unsuited)]);
    }),
  );

  it.effect("confines a linked client to unsuited threads, sender claimed or not", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("iso8");
      for (const scope of [
        searchScopeForCaller({ linked: true, threadId: seeded.caller, maestro: true }),
        searchScopeForCaller({ linked: true }),
        { kind: "linked" } as const,
      ]) {
        const hits = yield* searchThreadsForCaller({
          query: seeded.token,
          limit: 10,
          scope,
        });
        assert.deepEqual(idsOf(hits), [String(seeded.unsuited)]);
      }
    }),
  );

  it.effect("distinguishes mirror homes and sessions sharing one Suite id", () =>
    Effect.gen(function* () {
      resetControl();
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const seeded = yield* seed("iso9");
      const suiteC = "suite-iso9-c";
      const mirrorCaller = ThreadId.make("thread:iso9-mirror-caller");
      const otherLink = ThreadId.make("thread:iso9-other-link");
      const otherHome = ThreadId.make("thread:iso9-other-home");
      yield* Effect.forEach(
        [
          threadEvent(mirrorCaller, seeded.projectA, { title: "Mirror caller nest" }),
          threadEvent(otherLink, seeded.projectA),
          messageEvent(otherLink, "iso9-other-link", `a ${seeded.token} other link note`),
          threadEvent(otherHome, seeded.projectA),
          messageEvent(otherHome, "iso9-other-home", `a ${seeded.token} other home note`),
        ],
        projections.apply,
        { discard: true },
      );
      yield* sql`
        INSERT INTO suite_mirror_threads
          (thread_id, home_environment_id, suite_id, suite_title, link_session_id, joined_at) VALUES
        (${mirrorCaller}, 'env-home-other', ${suiteC}, 'Suite C', 'link-1', '2026-01-01T00:00:00Z'),
        (${otherLink}, 'env-home-other', ${suiteC}, 'Suite C', 'link-2', '2026-01-01T00:00:00Z'),
        (${otherHome}, 'env-home-two', ${suiteC}, 'Suite C', 'link-1', '2026-01-01T00:00:00Z')
      `;
      const sameTriple = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: mirrorCaller },
      });
      assert.deepEqual(idsOf(sameTriple), [String(seeded.foreignMirror), String(seeded.unsuited)]);
      const otherSession = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: otherLink },
      });
      assert.deepEqual(idsOf(otherSession), [String(otherLink), String(seeded.unsuited)]);
      const otherPlace = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: otherHome },
      });
      assert.deepEqual(idsOf(otherPlace), [String(otherHome), String(seeded.unsuited)]);
    }),
  );
});

it.layer(layerTest)("searchThreadsForCaller semantic fusion", (it) => {
  it.effect("rehydrates an eligible paraphrase hit with source, snippet and message time", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("sem1");
      const text = `a ${seeded.token} unsuited note`;
      control.hits = [
        {
          query: "paraphrase words",
          id: String(seeded.unsuited),
          score: 0.9,
          offset: text.indexOf("unsuited"),
          messageId: "sem1-unsuited",
        },
      ];
      const hits = yield* searchThreadsForCaller({
        query: "paraphrase words",
        limit: 10,
        scope: { kind: "thread", threadId: seeded.caller },
      });
      assert.lengthOf(hits, 1);
      assert.equal(hits[0]?.source, "user");
      assert.include(hits[0]?.snippet ?? "", "unsuited");
      assert.isNotNull(hits[0]?.messageCreatedAt ?? null);
      assert.isUndefined(hits[0]?.suiteId);
    }),
  );

  it.effect("rehydrates a title passage hit as a title hit", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("sem2");
      control.hits = [
        { query: "title paraphrase", id: String(seeded.ownHome), score: 0.8, offset: 0 },
      ];
      const hits = yield* searchThreadsForCaller({
        query: "title paraphrase",
        limit: 10,
        scope: { kind: "maestro", threadId: seeded.maestro, suiteId: seeded.suiteA },
      });
      assert.lengthOf(hits, 1);
      assert.equal(hits[0]?.source, "title");
      assert.equal(hits[0]?.suiteId, seeded.suiteA);
    }),
  );

  it.effect("drops a foreign semantic hit even when the index returns it", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("sem3");
      control.raw = true;
      control.hits = [
        {
          query: "paraphrase words",
          id: String(seeded.foreignHome),
          score: 0.9,
          offset: 7,
          messageId: "sem3-foreign-home",
        },
      ];
      const denied = yield* searchThreadsForCaller({
        query: "paraphrase words",
        limit: 10,
        scope: { kind: "thread", threadId: seeded.caller },
      });
      assert.deepEqual(denied, []);
      const maestro = yield* searchThreadsForCaller({
        query: "paraphrase words",
        limit: 10,
        scope: { kind: "maestro", threadId: seeded.maestro },
      });
      assert.lengthOf(maestro, 1);
      assert.equal(maestro[0]?.suiteId, seeded.suiteB);
    }),
  );

  it.effect("drops semantic hits for archived threads on rehydration", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("sem4");
      control.hits = [
        {
          query: "paraphrase words",
          id: String(seeded.archived),
          score: 0.9,
          offset: 7,
          messageId: "sem4-archived",
        },
        { query: "title paraphrase", id: String(seeded.archived), score: 0.9, offset: 0 },
      ];
      for (const query of ["paraphrase words", "title paraphrase"]) {
        assert.deepEqual(
          yield* searchThreadsForCaller({
            query,
            limit: 10,
            scope: { kind: "maestro", threadId: seeded.maestro },
          }),
          [],
        );
      }
    }),
  );

  it.effect("falls back to lexical hits when semantic data fails", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("sem5");
      control.fail = true;
      const hits = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: seeded.caller },
      });
      assert.deepEqual(idsOf(hits), [String(seeded.ownHome), String(seeded.unsuited)]);
    }),
  );

  it.effect("keeps the first exact lexical hit first ahead of semantic hits", () =>
    Effect.gen(function* () {
      resetControl();
      const seeded = yield* seed("sem6");
      const search = yield* ThreadSearch.ThreadSearch;
      const lexicalIds = [seeded.unsuited, seeded.ownHome];
      const lexical = yield* search.searchThreads({
        query: seeded.token,
        limit: 10,
        allowedThreadIds: lexicalIds,
      });
      control.hits = [
        {
          query: seeded.token,
          id: String(seeded.unsuited),
          score: 0.9,
          offset: 7,
          messageId: "sem6-unsuited",
        },
      ];
      const hits = yield* searchThreadsForCaller({
        query: seeded.token,
        limit: 10,
        scope: { kind: "thread", threadId: seeded.caller },
      });
      // Fusion pins the first lexical hit; the rest is the allowed set.
      assert.equal(String(hits[0]?.threadId), String(lexical.matches[0]?.threadId));
      assert.deepEqual(idsOf(hits), [String(seeded.ownHome), String(seeded.unsuited)]);
    }),
  );
});
