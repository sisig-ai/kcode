import {
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  MAESTRO_THREAD_TITLE,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Schema from "effect/Schema";

import * as MaestroConsolidation from "../../../consolidation/MaestroConsolidation.ts";
import * as ServerConfig from "../../../config.ts";
import * as ControlPlane from "../../../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as MaestroMemory from "../../../maestro/MaestroMemory.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadSearch from "../../../orchestration-v2/ThreadSearch.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as MaestroMemoryHandlers from "./handlers.ts";
import { MaestroMemoryToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };
const callerThreadId = ThreadId.make("thread:maestro-search-caller");
const ordinaryProjectId = ProjectId.make("project:ordinary");
const unsuitedThreadId = ThreadId.make("thread:quokka-unsuited");
const alphaThreadId = ThreadId.make("thread:quokka-alpha");
const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 8, 27, 0, minute));
const stamp = "2026-09-27T00:00:00.000Z";

interface ThreadFacts {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
}

const maestroScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: `thread:${callerThreadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  maestro: true,
  thread: {
    threadId: callerThreadId,
    providerSessionId: "provider-session-maestro-search",
    providerInstanceId,
  },
  client: undefined,
};

const externalScope: McpInvocationContext.McpInvocationScope = {
  environmentId,
  requestNamespace: "client:outside",
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: undefined,
  client: {
    sessionId: "client:outside",
    label: "Outside",
    access: "full-access",
    authority: "delegated",
  },
};

const linkedScope: McpInvocationContext.McpInvocationScope = {
  ...externalScope,
  requestNamespace: "client:linked",
  client: {
    sessionId: "client:linked",
    label: "Linked environment",
    access: "full-access",
    linked: true,
  },
};

const makeHarness = (
  scope: McpInvocationContext.McpInvocationScope,
  callerProjectId: ProjectId,
) => {
  const facts: Array<ThreadFacts> = [
    { id: unsuitedThreadId, projectId: ordinaryProjectId, title: "Quokka unsuited" },
    { id: alphaThreadId, projectId: ordinaryProjectId, title: "Quokka alpha thread" },
  ];
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];
  const shellOf = (threadIdValue: ThreadId, projectIdValue: ProjectId, title: string) =>
    ({
      id: threadIdValue,
      projectId: projectIdValue,
      title,
      runtimeMode: "approval-required",
      interactionMode: "default",
      archivedAt: null,
      deletedAt: null,
      providerInstanceId,
      activeRunId: RunId.make("run:maestro-search"),
      createdAt: stamp,
      updatedAt: stamp,
    }) as never;
  const threadService = Layer.mock(ThreadManagement.ThreadManagementService)({
    dispatch: (command) =>
      Effect.sync(() => {
        if (command.type === "thread.create") {
          facts.push({
            id: command.threadId,
            projectId: command.projectId,
            title: command.title,
          });
        }
        return {} as never;
      }),
    getThreadShell: (threadIdValue: ThreadId) =>
      Effect.sync(() => {
        if (threadIdValue === callerThreadId) {
          return shellOf(threadIdValue, callerProjectId, MAESTRO_THREAD_TITLE);
        }
        const found = facts.find((fact) => fact.id === threadIdValue);
        return found === undefined ? null : shellOf(found.id, found.projectId, found.title);
      }),
    getShellSnapshot: (options?: { readonly threadIds?: ReadonlyArray<ThreadId> }) =>
      Effect.sync(() => ({
        threads: (options?.threadIds ?? []).flatMap((threadIdValue) => {
          if (threadIdValue === callerThreadId) {
            return [shellOf(threadIdValue, callerProjectId, MAESTRO_THREAD_TITLE)];
          }
          const found = facts.find((fact) => fact.id === threadIdValue);
          return found === undefined ? [] : [shellOf(found.id, found.projectId, found.title)];
        }),
        archivedThreads: [],
      })) as never,
  });
  const projectService = Layer.mock(ProjectService.ProjectService)({
    getById: (projectIdValue: ProjectId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(projects.find((entry) => entry.projectId === projectIdValue)),
      ) as never,
    create: (createInput: { readonly projectId: ProjectId }) =>
      Effect.sync(() => {
        projects.push({ projectId: createInput.projectId, deletedAt: null });
        return { id: createInput.projectId } as never;
      }),
  });
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const controlPlaneLayer = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(environment),
  );
  const suitesLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-maestro-search-test",
        stateDir: "/tmp/kcode-maestro-search-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest({ defaultModelSelection: modelSelection })),
    Layer.provide(projectService),
    Layer.provide(threadService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(environment),
    Layer.provide(controlPlaneLayer),
    Layer.provide(NodeServices.layer),
  );
  const maestroMemoryLayer = MaestroMemory.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "kcode-maestro-search-mcp-test-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
      ),
    ),
  );
  const services = Layer.mergeAll(
    database,
    migrations,
    suitesLayer,
    controlPlaneLayer,
    threadService,
    projectService,
    environment,
    ThreadSearch.layer.pipe(Layer.provide(database)),
    ProjectionStore.layer.pipe(Layer.provideMerge(database), Layer.provide(NodeCrypto.layerDigest)),
    ProjectStore.layer.pipe(Layer.provide(database)),
    maestroMemoryLayer,
    MaestroConsolidation.layer.pipe(
      Layer.provide(Layer.mergeAll(database, migrations, maestroMemoryLayer)),
    ),
    Layer.mock(SuiteMirror.SuiteMirror)({ kanban: {} as never }),
    Layer.mock(SuiteWiki.SuiteWiki)({}),
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    NodeServices.layer,
  );
  const toolkit = MaestroMemoryToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(MaestroMemoryHandlers.layer).pipe(Layer.provide(services)),
    ),
  );
  return {
    facts,
    services,
    call: <Name extends keyof typeof MaestroMemoryToolkit.tools>(name: Name, params: Schema.Json) =>
      toolkit.pipe(
        Effect.flatMap((built) =>
          built.handle(name, params).pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((chunks) => chunks.at(-1)?.result),
            Effect.provide(services),
          ),
        ),
      ),
  };
};

const threadCreated = (
  threadIdValue: ThreadId,
  projectIdValue: ProjectId,
  title: string,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`created:${threadIdValue}`),
    type: "thread.created",
    threadId: threadIdValue,
    providerInstanceId,
    occurredAt: at(0),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: threadIdValue,
      projectId: projectIdValue,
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
      lineage: {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: threadIdValue,
      },
      forkedFrom: null,
      createdAt: at(0),
      updatedAt: at(0),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  }) as OrchestrationV2DomainEvent;

const userMessage = (
  threadIdValue: ThreadId,
  id: string,
  text: string,
): OrchestrationV2DomainEvent =>
  ({
    id: EventId.make(`message:${id}`),
    type: "message.updated",
    threadId: threadIdValue,
    providerInstanceId,
    occurredAt: at(1),
    payload: {
      createdBy: "user",
      creationSource: "web",
      id: MessageId.make(id),
      threadId: threadIdValue,
      runId: null,
      nodeId: null,
      role: "user",
      text,
      attachments: [],
      streaming: false,
      createdAt: at(1),
      updatedAt: at(1),
    },
  }) as unknown as OrchestrationV2DomainEvent;

const seed = Effect.gen(function* () {
  const suites = yield* SuiteService.SuiteService;
  const sql = yield* SqlClient.SqlClient;
  const alpha = yield* suites.create({ title: "Alpha" });
  yield* suites.writeMemory({
    suiteId: alpha.id,
    key: "quokka-plan",
    text: "The quokka launch gate is Friday.",
  });
  yield* sql`
    INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
    VALUES (${alpha.id}, 'quokka-plan.md', 'Quokka launch plan body.', 1, ${stamp}, ${alpha.coordinatorThreadId})
  `;
  yield* sql`UPDATE suites SET wiki_enabled = 1 WHERE suite_id = ${alpha.id}`;
  yield* sql`
    INSERT INTO wiki_pages (page_id, suite_id, slug, title, category, summary, body, revision,
                            state, compiled_through, updated_at, updated_by, created_at)
    VALUES ('page-quokka', ${alpha.id}, 'quokka-policy', 'Quokka policy', 'decisions',
            'The quokka policy.', 'Quokka handling rules.', 1, 'active', ${stamp}, ${stamp}, 'seed', ${stamp})
  `;
  yield* sql`
    INSERT INTO suite_kanban_cards (
      id, suite_id, card_key, seq, title, description, status, position, archived_at,
      created_by_thread_id, updated_by_thread_id, created_at, updated_at
    ) VALUES (
      'card-quokka', ${alpha.id}, 'AL-001', 1, 'Quokka launch card', 'Ship the quokka gate.',
      'todo', 0, NULL, ${alpha.coordinatorThreadId}, ${alpha.coordinatorThreadId}, ${stamp}, ${stamp}
    )
  `;
  yield* suites.addThread({
    suiteId: alpha.id,
    threadId: alphaThreadId,
    title: "Quokka alpha thread",
    source: "adopted",
  });
  const projects = yield* ProjectStore.ProjectStoreV2;
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make(`created:${ordinaryProjectId}`),
    aggregateKind: "project",
    aggregateId: ordinaryProjectId,
    occurredAt: stamp,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: {
      projectId: ordinaryProjectId,
      title: "Ordinary",
      workspaceRoot: "/work/ordinary",
      defaultModelSelection: null,
      scripts: [],
      createdAt: stamp,
      updatedAt: stamp,
    },
  } as never);
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  yield* projections.apply(threadCreated(unsuitedThreadId, ordinaryProjectId, "Quokka unsuited"));
  yield* projections.apply(
    userMessage(unsuitedThreadId, "quokka-unsuited-msg", "quokka unsuited message"),
  );
  yield* projections.apply(threadCreated(alphaThreadId, ordinaryProjectId, "Quokka alpha thread"));
  yield* projections.apply(userMessage(alphaThreadId, "quokka-alpha-msg", "quokka alpha message"));
  return alpha;
});

type SearchResult = {
  readonly hits?: ReadonlyArray<{
    readonly id: string;
    readonly sourceType: string;
    readonly ref: string;
    readonly suite?: { readonly slug: string };
  }>;
};

it.effect("searches all five domains for Maestro", () => {
  const harness = makeHarness(maestroScope, MAESTRO_PROJECT_ID);
  return Effect.gen(function* () {
    yield* seed;
    const result = (yield* harness.call("maestro_search", { query: "quokka" })) as SearchResult;
    const hits = result.hits ?? [];
    expect(new Set(hits.map((hit) => hit.sourceType))).toEqual(
      new Set(["memory", "artifact", "wiki", "kanban", "thread"]),
    );
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "memory", id: "quokka-plan" }),
    );
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "artifact", id: "quokka-plan.md" }),
    );
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "wiki", id: "quokka-policy" }),
    );
    expect(hits).toContainEqual(expect.objectContaining({ sourceType: "kanban" }));
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "thread", id: String(unsuitedThreadId) }),
    );
  }).pipe(Effect.provide(harness.services));
});

it.effect("searches the four Suite domains when thread is excluded", () => {
  const harness = makeHarness(maestroScope, MAESTRO_PROJECT_ID);
  return Effect.gen(function* () {
    yield* seed;
    const result = (yield* harness.call("maestro_search", {
      query: "quokka",
      domains: ["memory", "artifact", "wiki", "kanban"],
    })) as SearchResult;
    const hits = result.hits ?? [];
    expect(new Set(hits.map((hit) => hit.sourceType))).toEqual(
      new Set(["memory", "artifact", "wiki", "kanban"]),
    );
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "memory", id: "quokka-plan" }),
    );
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "artifact", id: "quokka-plan.md" }),
    );
    expect(hits).toContainEqual(
      expect.objectContaining({ sourceType: "wiki", id: "quokka-policy" }),
    );
    expect(hits).toContainEqual(expect.objectContaining({ sourceType: "kanban", ref: "AL-001" }));
  }).pipe(Effect.provide(harness.services));
});

it.effect("filters to the named Suite, threads included", () => {
  const harness = makeHarness(maestroScope, MAESTRO_PROJECT_ID);
  return Effect.gen(function* () {
    const alpha = yield* seed;
    const result = (yield* harness.call("maestro_search", {
      query: "quokka",
      suite: alpha.slug,
    })) as SearchResult;
    const hits = result.hits ?? [];
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.every((hit) => hit.suite?.slug === alpha.slug)).toBe(true);
    expect(hits.map((hit) => hit.id)).toContain(String(alphaThreadId));
    expect(hits.map((hit) => hit.id)).not.toContain(String(unsuitedThreadId));
  }).pipe(Effect.provide(harness.services));
});

it.effect(
  "refuses an ordinary thread, a spoofed flag, an outside client, and a linked caller",
  () =>
    Effect.gen(function* () {
      const ordinaryScope: McpInvocationContext.McpInvocationScope = {
        environmentId: maestroScope.environmentId,
        requestNamespace: maestroScope.requestNamespace,
        capabilities: maestroScope.capabilities,
        issuedAt: maestroScope.issuedAt,
        thread: maestroScope.thread,
        client: maestroScope.client,
      };
      const ordinary = makeHarness(ordinaryScope, ordinaryProjectId);
      const ordinaryResult = yield* ordinary
        .call("maestro_search", { query: "quokka" })
        .pipe(Effect.provide(ordinary.services));
      expect(ordinaryResult).toMatchObject({ code: "capability_denied" });

      const spoofed = makeHarness(maestroScope, ordinaryProjectId);
      const spoofedResult = yield* spoofed
        .call("maestro_search", { query: "quokka" })
        .pipe(Effect.provide(spoofed.services));
      expect(spoofedResult).toMatchObject({ code: "capability_denied" });

      const external = makeHarness(externalScope, MAESTRO_PROJECT_ID);
      const externalResult = yield* external
        .call("maestro_search", { query: "quokka" })
        .pipe(Effect.provide(external.services));
      expect(externalResult).toMatchObject({ code: "thread_credential_required" });

      const linked = makeHarness(linkedScope, MAESTRO_PROJECT_ID);
      const linkedResult = yield* linked
        .call("maestro_search", { query: "quokka" })
        .pipe(Effect.provide(linked.services));
      expect(linkedResult).toMatchObject({ code: "thread_credential_required" });
    }),
);
