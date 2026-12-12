import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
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

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import { drainIndex } from "./index.ts";
import { searchThreadsForCaller } from "./threadSearch.ts";

const environmentId = EnvironmentId.make("env-local-s4-real");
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
const PARAPHRASE_QUERY = "password reset for locked account";
const DOCUMENT = "User forgot login credentials and cannot enter their profile";
const tokensOf = (text: string) => new Set(text.toLowerCase().match(/[a-z0-9]+/g) ?? []);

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

const threadEvent = (threadId: ThreadId, projectId: ProjectId): OrchestrationV2DomainEvent => ({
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
    title: threadId,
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

it.layer(layerTest)("searchThreadsForCaller with the real semantic index", (it) => {
  it.effect("ranks a paraphrase for an eligible caller and hides a foreign Suite thread", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const project = ProjectId.make("project:s4-real");
      yield* createProject(project);
      yield* createProject(MAESTRO_PROJECT_ID);
      const caller = ThreadId.make("thread:s4-real-caller");
      const eligible = ThreadId.make("thread:s4-real-eligible");
      const foreign = ThreadId.make("thread:s4-real-foreign");
      const maestro = ThreadId.make("thread:s4-real-maestro");
      yield* Effect.forEach(
        [
          threadEvent(caller, project),
          threadEvent(eligible, project),
          messageEvent(eligible, "s4-real-eligible", DOCUMENT),
          threadEvent(foreign, project),
          messageEvent(foreign, "s4-real-foreign", DOCUMENT),
          threadEvent(maestro, MAESTRO_PROJECT_ID),
        ],
        projections.apply,
        { discard: true },
      );
      yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES ('suite-s4-real', ${environmentId}, ${foreign}, 'Foreign', 'manual', '2026-01-01T00:00:00Z')
      `;
      const processed = yield* drainIndex();
      assert.isAbove(processed, 0);
      // The paraphrase shares no token with the document, so only the real
      // semantic index can rank it; lexical search alone must miss both.
      const documentTokens = tokensOf(DOCUMENT);
      assert.deepEqual(
        [...tokensOf(PARAPHRASE_QUERY)].filter((token) => documentTokens.has(token)),
        [],
      );
      const lexical = yield* (yield* ThreadSearch.ThreadSearch).searchThreads({
        query: PARAPHRASE_QUERY,
        limit: 10,
      });
      const lexicalIds = lexical.matches.map((match) => String(match.threadId));
      assert.notInclude(lexicalIds, String(eligible));
      assert.notInclude(lexicalIds, String(foreign));

      const forCaller = yield* searchThreadsForCaller({
        query: PARAPHRASE_QUERY,
        limit: 10,
        scope: { kind: "thread", threadId: caller },
      });
      assert.include(
        forCaller.map((hit) => String(hit.threadId)),
        String(eligible),
      );
      assert.notInclude(
        forCaller.map((hit) => String(hit.threadId)),
        String(foreign),
      );
      assert.equal(forCaller.find((hit) => hit.threadId === eligible)?.source, "user");

      const forMaestro = yield* searchThreadsForCaller({
        query: PARAPHRASE_QUERY,
        limit: 10,
        scope: { kind: "maestro", threadId: maestro },
      });
      assert.include(
        forMaestro.map((hit) => String(hit.threadId)),
        String(foreign),
      );

      const exact = yield* searchThreadsForCaller({
        query: "credentials",
        limit: 10,
        scope: { kind: "thread", threadId: caller },
      });
      assert.deepEqual(
        exact.map((hit) => String(hit.threadId)),
        [String(eligible)],
      );
    }),
  );
});
