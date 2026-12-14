import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  MAESTRO_THREAD_TITLE,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SUITES_PROJECT_ID,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Schema from "effect/Schema";
import { McpSchema, type Tool, type Toolkit } from "effect/ai";

import * as ServerConfig from "../../../config.ts";
import * as MaestroConsolidation from "../../../consolidation/MaestroConsolidation.ts";
import * as ControlPlane from "../../../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as MaestroMemory from "../../../maestro/MaestroMemory.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as TextGeneration from "../../../textGeneration/TextGeneration.ts";
import * as SuiteKanban from "../../../kanban/SuiteKanban.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import { categoryCounts } from "../../../wiki/agentView.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { runToolBatch } from "../../McpToolBatch.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as MaestroMemoryHandlers from "../maestroMemory/handlers.ts";
import { MaestroMemoryToolkit } from "../maestroMemory/tools.ts";
import * as MaestroSuitesHandlers from "../maestroSuites/handlers.ts";
import { MaestroSuitesToolkit } from "../maestroSuites/tools.ts";
import * as SuiteSyncHandlers from "../suiteSync/handlers.ts";
import { SuiteSyncToolkit } from "../suiteSync/tools.ts";
import * as SuiteArtifactsHandlers from "../suiteArtifacts/handlers.ts";
import { SuiteArtifactsToolkit, type SuiteArtifactSearchResult } from "../suiteArtifacts/tools.ts";
import * as SuiteKanbanHandlers from "../suiteKanban/handlers.ts";
import { KANBAN_NOT_SHARED } from "../suiteKanban/store.ts";
import {
  SuiteKanbanToolkit,
  type SuiteKanbanListResult,
  type SuiteKanbanReadResult,
} from "../suiteKanban/tools.ts";
import * as SuiteWikiHandlers from "../suiteWiki/handlers.ts";
import { WIKI_NOT_SHARED } from "../suiteWiki/store.ts";
import {
  SuiteWikiToolkit,
  type SuiteWikiIndexResult,
  type SuiteWikiReadResult,
  type SuiteWikiSearchResult,
} from "../suiteWiki/tools.ts";
import * as SuiteMemoryHandlers from "../suiteMemory/handlers.ts";
import { SuiteMemoryToolkit, type SuiteMemorySearchResult } from "../suiteMemory/tools.ts";
import * as SuiteCommitmentsHandlers from "../suiteCommitments/handlers.ts";
import { SuiteCommitmentsToolkit } from "../suiteCommitments/tools.ts";
import * as SuiteThreadsHandlers from "../suiteThreads/handlers.ts";
import { SuiteThreadsToolkit } from "../suiteThreads/tools.ts";

const environmentId = EnvironmentId.make("environment");
const linkSessionId = "link:session";
const linkedEnvironmentId = EnvironmentId.make("environment-linked");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

interface ThreadFacts {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly title: string;
  readonly deletedAt?: string | null;
  /** What the chat is blocked on right now, as its shell reports it. */
  readonly pendingRuntimeRequest?: {
    readonly id: string;
    readonly kind: "command" | "user_input";
    readonly createdAt: string;
  } | null;
}

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: `thread:${threadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: {
    threadId,
    providerSessionId: `provider-session:${threadId}`,
    providerInstanceId,
  },
  client: undefined,
});

const linkedScopeFor = (sessionId: string): McpInvocationContext.McpInvocationScope => ({
  environmentId: linkedEnvironmentId,
  requestNamespace: `client:${sessionId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: undefined,
  client: {
    sessionId,
    label: "The Suite's environment",
    access: "full-access",
    linked: true,
  },
});

const externalScope = (
  authority: "delegated" | "unattended" = "delegated",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "client:outside",
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: undefined,
  client: {
    sessionId: "client:outside",
    label: "Grok Bot",
    access: "full-access",
    apiTokenId: "token-1",
    authority,
  },
});

const maestroThreadId = ThreadId.make("thread:maestro");

const maestroScopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  ...scopeFor(threadId),
  maestro: true,
});

const invoke = <Tools extends Record<string, Tool.Any>, Name extends keyof Tools & string>(
  built: Toolkit.WithHandler<Tools>,
  threadId: ThreadId,
  name: Name,
  params: Schema.Json,
) => invokeAs(built, scopeFor(threadId), name, params);

const invokeMaestro = <Tools extends Record<string, Tool.Any>, Name extends keyof Tools & string>(
  built: Toolkit.WithHandler<Tools>,
  threadId: ThreadId,
  name: Name,
  params: Schema.Json,
) => invokeAs(built, maestroScopeFor(threadId), name, params);

const invokeAs = <Tools extends Record<string, Tool.Any>, Name extends keyof Tools & string>(
  built: Toolkit.WithHandler<Tools>,
  scope: McpInvocationContext.McpInvocationScope,
  name: Name,
  params: Schema.Json,
) =>
  built.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((chunks) => chunks.at(-1)?.result),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );

/** What the built toolkits' handlers need at call time; `run` provides it. */
type HandlerServices =
  | SuiteService.SuiteService
  | SuiteMirror.SuiteMirror
  | ThreadManagementService.ThreadManagementService
  | PeerLinks.PeerLinks
  | SuiteWiki.SuiteWiki
  | SuiteKanban.SuiteKanban
  | MaestroMemory.MaestroMemory
  | MaestroConsolidation.MaestroConsolidation
  | ServerEnvironment.ServerEnvironmentIdentity
  | SqlClient.SqlClient
  | McpInvocationContext.McpInvocationContext;

const makeHarness = (input: { readonly threads?: ReadonlyArray<ThreadFacts> } = {}) => {
  const threads: Array<ThreadFacts> = [...(input.threads ?? [])];
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];

  const shellOf = (facts: ThreadFacts) =>
    ({
      id: facts.id,
      projectId: facts.projectId,
      title: facts.title,
      providerInstanceId,
      archivedAt: null,
      deletedAt: facts.deletedAt ?? null,
      activeRunId: RunId.make(`run:${facts.id}`),
      pendingRuntimeRequest: facts.pendingRuntimeRequest ?? null,
    }) as never;

  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const projectService = Layer.mock(ProjectService.ProjectService)({
    getById: (projectId: ProjectId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(projects.find((entry) => entry.projectId === projectId)),
      ) as never,
    create: (createInput: { readonly projectId: ProjectId }) =>
      Effect.sync(() => {
        projects.push({ projectId: createInput.projectId, deletedAt: null });
        return { id: createInput.projectId } as never;
      }),
  });
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: (command) =>
      Effect.sync(() => {
        if (command.type === "thread.create") {
          threads.push({
            id: command.threadId,
            projectId: command.projectId,
            title: command.title,
          });
        }
        return {} as never;
      }),
    getThreadShell: (threadId: ThreadId) =>
      Effect.sync(() => {
        const facts = threads.find((thread) => thread.id === threadId);
        return facts === undefined ? null : shellOf(facts);
      }),
    getShellSnapshot: (options) =>
      Effect.sync(
        () =>
          ({
            threads: (options?.threadIds ?? []).flatMap((threadId) => {
              const facts = threads.find((thread) => thread.id === threadId);
              return facts === undefined ? [] : [shellOf(facts)];
            }),
            archivedThreads: [],
          }) as never,
      ),
  });
  const workspacePaths = Layer.mock(WorkspacePaths.WorkspacePaths)({
    normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
  });
  const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([]),
  });
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  // One linked environment, enough for `suite_thread_adopt` to accept or refuse a reference.
  const peerLinks = Layer.mock(PeerLinks.PeerLinks)({
    get: (linked: EnvironmentId) =>
      Effect.succeed(
        linked === linkedEnvironmentId
          ? Option.some({ environmentId: linkedEnvironmentId } as never)
          : Option.none(),
      ),
  });
  // A lease is adopted when the layer is built, so the schema is there before it.
  const controlPlaneLayer = ControlPlane.layer.pipe(
    Layer.provide(
      Layer.merge(database, Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database))),
    ),
    Layer.provide(environment),
  );
  const suitesLayer = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-mcp-test",
        stateDir: "/tmp/kcode-suite-mcp-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest({ defaultModelSelection: modelSelection })),
    Layer.provide(projectService),
    Layer.provide(threadService),
    Layer.provide(workspacePaths),
    Layer.provide(providerRegistry),
    Layer.provide(environment),
    Layer.provide(controlPlaneLayer),
    Layer.provide(NodeServices.layer),
  );
  const mirrorLayer = SuiteMirror.layer.pipe(Layer.provide(database), Layer.provide(threadService));
  const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
    getThreadProjection: (() => Effect.succeed(null)) as never,
  });
  const projectStore = Layer.mock(ProjectStore.ProjectStoreV2)({
    get: (() => Effect.succeedNone) as never,
  });
  const textGeneration = Layer.mock(TextGeneration.TextGeneration)({
    generateAdvice: (() => Effect.succeed({ advice: "" })) as never,
  });
  const settings = ServerSettings.layerTest({ defaultModelSelection: modelSelection });
  const wikiLayer = SuiteWiki.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        settings,
        suitesLayer,
        projections,
        projectStore,
        providerRegistry,
        textGeneration,
        controlPlaneLayer,
      ),
    ),
  );
  const kanbanLayer = SuiteKanban.layer.pipe(
    Layer.provide(database),
    Layer.provide(suitesLayer),
    Layer.provide(controlPlaneLayer),
  );
  const maestroMemoryLayer = MaestroMemory.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ServerConfig.layerTest(process.cwd(), { prefix: "kcode-suite-maestro-memory-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
        NodeServices.layer,
      ),
    ),
  );
  const maestroConsolidationLayer = MaestroConsolidation.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        database,
        Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database)),
        maestroMemoryLayer,
      ),
    ),
  );
  const services = Layer.mergeAll(
    database,
    suitesLayer,
    mirrorLayer,
    controlPlaneLayer,
    projectService,
    threadService,
    workspacePaths,
    providerRegistry,
    environment,
    peerLinks,
    settings,
    wikiLayer,
    kanbanLayer,
    maestroMemoryLayer,
    maestroConsolidationLayer,
    // Built once so the toolkits' layers can resolve it; every call overrides it with its caller.
    Layer.succeed(
      McpInvocationContext.McpInvocationContext,
      scopeFor(ThreadId.make("thread:harness")),
    ),
    NodeServices.layer,
  );

  return {
    run: <A, E>(
      body: (tools: {
        readonly suites: SuiteService.SuiteService["Service"];
        readonly memory: Toolkit.WithHandler<typeof SuiteMemoryToolkit.tools>;
        readonly threads: Toolkit.WithHandler<typeof SuiteThreadsToolkit.tools>;
        readonly commitments: Toolkit.WithHandler<typeof SuiteCommitmentsToolkit.tools>;
        readonly artifacts: Toolkit.WithHandler<typeof SuiteArtifactsToolkit.tools>;
        readonly wiki: Toolkit.WithHandler<typeof SuiteWikiToolkit.tools>;
        readonly kanban: Toolkit.WithHandler<typeof SuiteKanbanToolkit.tools>;
        readonly maestroSuites: Toolkit.WithHandler<typeof MaestroSuitesToolkit.tools>;
        readonly maestroMemory: Toolkit.WithHandler<typeof MaestroMemoryToolkit.tools>;
        readonly sync: Toolkit.WithHandler<typeof SuiteSyncToolkit.tools>;
        readonly mirror: SuiteMirror.SuiteMirror["Service"];
      }) => Effect.Effect<A, E, HandlerServices>,
    ) =>
      Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        const memory = yield* SuiteMemoryToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteMemoryHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const threads = yield* SuiteThreadsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteThreadsHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const commitments = yield* SuiteCommitmentsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteCommitmentsHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const artifacts = yield* SuiteArtifactsToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteArtifactsHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const wiki = yield* SuiteWikiToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteWikiHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const kanban = yield* SuiteKanbanToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteKanbanHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const maestroSuites = yield* MaestroSuitesToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(MaestroSuitesHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const maestroMemory = yield* MaestroMemoryToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(MaestroMemoryHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const sync = yield* SuiteSyncToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(SuiteSyncHandlers.layer).pipe(
              Layer.provide(services),
            ),
          ),
        );
        const mirror = yield* SuiteMirror.SuiteMirror;
        return yield* body({
          suites,
          memory,
          threads,
          commitments,
          artifacts,
          wiki,
          kanban,
          maestroSuites,
          maestroMemory,
          sync,
          mirror,
        });
      }).pipe(Effect.provide(services)),
  };
};

it.effect("a Suite agent keeps its memory to its own Suite", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, memory }) {
      const alpha = yield* suites.create({ title: "Alpha", goal: "Ship 1.0" });
      const beta = yield* suites.create({ title: "Beta" });

      expect(
        yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_write", {
          key: "goal-gate",
          text: "The changelog is the gate.",
          kind: "project",
        }),
      ).toMatchObject({ entry: { key: "goal-gate", kind: "project" }, total: 1 });

      // Returning the title and goal lets the agent re-anchor after compaction.
      expect(yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_read", {})).toEqual({
        suite: { title: "Alpha", goal: "Ship 1.0" },
        entries: [
          {
            key: "goal-gate",
            text: "The changelog is the gate.",
            kind: "project",
            origin: "coordinator",
            updatedAt: expect.any(String),
            updatedByThreadId: alpha.coordinatorThreadId,
          },
        ],
      });

      expect(yield* invoke(memory, beta.coordinatorThreadId, "suite_memory_read", {})).toEqual({
        suite: { title: "Beta", goal: "" },
        entries: [],
      });

      expect(
        yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_forget", {
          key: "goal-gate",
        }),
      ).toEqual({ removed: true, total: 0 });
    }),
  );
});

it.effect("every thread in a Suite shares its memory, and no other Suite's thread sees it", () => {
  const alphaMember = ThreadId.make("thread:alpha-member");
  const betaMember = ThreadId.make("thread:beta-member");
  const outside = ThreadId.make("thread:outside");
  const harness = makeHarness({
    threads: [
      { id: alphaMember, projectId: ProjectId.make("project:one"), title: "Alpha member" },
      { id: betaMember, projectId: ProjectId.make("project:two"), title: "Beta member" },
      { id: outside, projectId: ProjectId.make("project:three"), title: "Outside" },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, memory }) {
      const alpha = yield* suites.create({ title: "Alpha", goal: "Ship 1.0" });
      const beta = yield* suites.create({ title: "Beta" });
      yield* suites.addThread({
        suiteId: alpha.id,
        threadId: alphaMember,
        title: "Alpha member",
        source: "adopted",
      });
      yield* suites.addThread({
        suiteId: beta.id,
        threadId: betaMember,
        title: "Beta member",
        source: "adopted",
      });

      // A member thread writes, and the agent reads it back with its author.
      expect(
        yield* invoke(memory, alphaMember, "suite_memory_write", {
          key: "goal-gate",
          text: "The changelog is the gate.",
          kind: "project",
        }),
      ).toMatchObject({ entry: { key: "goal-gate", updatedByThreadId: alphaMember }, total: 1 });

      expect(yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_read", {})).toEqual({
        suite: { title: "Alpha", goal: "Ship 1.0" },
        entries: [
          {
            key: "goal-gate",
            text: "The changelog is the gate.",
            kind: "project",
            origin: "member",
            updatedAt: expect.any(String),
            updatedByThreadId: alphaMember,
          },
        ],
      });

      // The agent writes a key, then the member overwrites it: the last write wins with its author.
      yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_write", {
        key: "goal-release-date",
        text: "1.0 ships on the 14th.",
        kind: "project",
      });
      expect(
        yield* invoke(memory, alphaMember, "suite_memory_write", {
          key: "goal-release-date",
          text: "1.0 ships on the 21st.",
          kind: "project",
        }),
      ).toMatchObject({
        entry: {
          key: "goal-release-date",
          text: "1.0 ships on the 21st.",
          updatedByThreadId: alphaMember,
        },
      });
      expect(
        yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_read", { query: "21st" }),
      ).toMatchObject({
        entries: [
          {
            key: "goal-release-date",
            text: "1.0 ships on the 21st.",
            updatedByThreadId: alphaMember,
          },
        ],
      });

      // A member thread forgets one of its Suite's facts.
      expect(
        yield* invoke(memory, alphaMember, "suite_memory_forget", { key: "goal-release-date" }),
      ).toMatchObject({ removed: true, total: 1 });

      // The same key in two Suites stays two different facts.
      yield* invoke(memory, betaMember, "suite_memory_write", {
        key: "goal-gate",
        text: "Beta's own gate.",
        kind: "project",
      });
      expect(
        yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_read", { query: "gate" }),
      ).toMatchObject({ entries: [{ text: "The changelog is the gate." }] });
      expect(
        yield* invoke(memory, betaMember, "suite_memory_read", { query: "gate" }),
      ).toMatchObject({
        entries: [{ key: "goal-gate", text: "Beta's own gate.", updatedByThreadId: betaMember }],
      });

      expect(
        yield* invoke(memory, betaMember, "suite_memory_forget", { key: "goal-gate" }),
      ).toMatchObject({ removed: true });
      expect(
        yield* invoke(memory, alphaMember, "suite_memory_read", { query: "gate" }),
      ).toMatchObject({ entries: [{ text: "The changelog is the gate." }] });

      for (const [name, params] of [
        ["suite_memory_read", {}],
        ["suite_memory_write", { key: "fact-one", text: "One." }],
        ["suite_memory_forget", { key: "fact-one" }],
      ] as const) {
        expect(yield* invoke(memory, outside, name, params)).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }
    }),
  );
});

it.effect("an artifact a Suite agent writes is shared with its member threads", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:member"),
        projectId: ProjectId.make("project:one"),
        title: "One",
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, artifacts }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* suites.addThread({
        suiteId: alpha.id,
        threadId: ThreadId.make("thread:member"),
        title: "One",
        source: "adopted",
      });

      expect(
        yield* invoke(artifacts, alpha.coordinatorThreadId, "suite_artifact_write", {
          name: "plan.md",
          content: "# Plan",
        }),
      ).toMatchObject({ name: "plan.md", revision: 1, size: 6 });

      const read = yield* invoke(artifacts, ThreadId.make("thread:member"), "suite_artifact_read", {
        name: "plan.md",
      });
      expect(read).toMatchObject({ name: "plan.md", content: "# Plan", revision: 1 });

      expect(
        yield* invoke(artifacts, ThreadId.make("thread:member"), "suite_artifact_write", {
          name: "plan.md",
          content: "# Plan\n\n1. Ship",
          expectedRevision: 1,
        }),
      ).toMatchObject({
        revision: 2,
        updatedByThreadId: ThreadId.make("thread:member"),
      });

      expect(
        yield* invoke(artifacts, ThreadId.make("thread:member"), "suite_artifact_write", {
          name: "plan.md",
          content: "# Plan, rewritten",
          expectedRevision: 1,
        }),
      ).toMatchObject({
        code: "invalid_request",
        message:
          "The artifact changed (now revision 2). Read it again, merge, then write with expectedRevision 2.",
      });

      expect(
        yield* invoke(artifacts, alpha.coordinatorThreadId, "suite_artifact_delete", {
          name: "plan.md",
        }),
      ).toEqual({ removed: true });
    }),
  );
});

it.effect("another Suite's thread and an outside thread cannot read an artifact", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:outside"),
        projectId: ProjectId.make("project:one"),
        title: "One",
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, artifacts }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const beta = yield* suites.create({ title: "Beta" });
      yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });

      expect(yield* invoke(artifacts, beta.coordinatorThreadId, "suite_artifact_list", {})).toEqual(
        {
          artifacts: [],
        },
      );
      expect(
        yield* invoke(artifacts, beta.coordinatorThreadId, "suite_artifact_read", {
          name: "plan.md",
        }),
      ).toMatchObject({ code: "invalid_request", message: "No artifact named 'plan.md'." });

      for (const [name, params] of [
        ["suite_artifact_list", {}],
        ["suite_artifact_read", { name: "plan.md" }],
        ["suite_artifact_write", { name: "plan.md", content: "# Mine" }],
        ["suite_artifact_delete", { name: "plan.md" }],
      ] as const) {
        expect(
          yield* invoke(artifacts, ThreadId.make("thread:outside"), name, params),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }
    }),
  );
});

it.effect("adopting a local thread remembers it by its own title", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:worker"),
        projectId: ProjectId.make("project:one"),
        title: "Worker",
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, threads }) {
      const alpha = yield* suites.create({ title: "Alpha" });

      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", {
          threadId: ThreadId.make("thread:worker"),
        }),
      ).toMatchObject({
        threads: [
          {
            threadId: ThreadId.make("thread:worker"),
            environmentId,
            title: "Worker",
            source: "adopted",
            local: true,
          },
        ],
      });

      // A link lives on another machine, so the caller's name for it is what a Suite remembers.
      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", {
          threadId: ThreadId.make("thread:remote"),
          environmentId: linkedEnvironmentId,
          title: "Release notes",
        }),
      ).toMatchObject({
        threads: [
          { threadId: ThreadId.make("thread:worker"), local: true },
          {
            threadId: ThreadId.make("thread:remote"),
            environmentId: linkedEnvironmentId,
            title: "Release notes",
            local: false,
          },
        ],
      });

      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_list", {}),
      ).toMatchObject({
        threads: [{ local: true }, { local: false }],
      });

      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_remove", {
          threadId: ThreadId.make("thread:worker"),
        }),
      ).toEqual({ removed: true });
      expect(yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_list", {})).toEqual({
        threads: [
          {
            threadId: ThreadId.make("thread:remote"),
            environmentId: linkedEnvironmentId,
            title: "Release notes",
            source: "adopted",
            addedAt: expect.any(String),
            local: false,
          },
        ],
      });

      // A removal names the member's own environment, so another one cannot take it away.
      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_remove", {
          threadId: ThreadId.make("thread:remote"),
          environmentId,
        }),
      ).toEqual({ removed: false });
      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_list", {}),
      ).toMatchObject({
        threads: [{ threadId: ThreadId.make("thread:remote") }],
      });
      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_remove", {
          threadId: ThreadId.make("thread:remote"),
          environmentId: linkedEnvironmentId,
        }),
      ).toEqual({ removed: true });
    }),
  );
});

it.effect(
  "adopting refuses a missing thread, a coordinator chat, and an unlinked environment",
  () => {
    const harness = makeHarness({
      threads: [
        {
          id: ThreadId.make("thread:maestro"),
          projectId: MAESTRO_PROJECT_ID,
          title: MAESTRO_THREAD_TITLE,
        },
        { id: ThreadId.make("thread:suite-agent"), projectId: SUITES_PROJECT_ID, title: "Beta" },
        {
          id: ThreadId.make("thread:deleted"),
          projectId: ProjectId.make("project:one"),
          title: "Gone",
          deletedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, threads }) {
        const alpha = yield* suites.create({ title: "Alpha" });

        expect(
          yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", {
            threadId: ThreadId.make("thread:missing"),
          }),
        ).toMatchObject({ code: "thread_not_found" });

        expect(
          yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", {
            threadId: ThreadId.make("thread:deleted"),
          }),
        ).toMatchObject({ code: "thread_not_found" });

        for (const threadId of [
          ThreadId.make("thread:maestro"),
          ThreadId.make("thread:suite-agent"),
        ]) {
          expect(
            yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", { threadId }),
          ).toMatchObject({
            code: "capability_denied",
            message: "That thread is a coordinator chat, so it cannot join a Suite.",
          });
        }

        expect(
          yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", {
            threadId: ThreadId.make("thread:remote"),
            environmentId: EnvironmentId.make("environment-unknown"),
          }),
        ).toMatchObject({ code: "invalid_request", message: "That environment is not linked." });
      }),
    );
  },
);

it.effect("a thread already in another Suite is refused, and an outside caller is denied", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:worker"),
        projectId: ProjectId.make("project:one"),
        title: "Worker",
      },
      {
        id: ThreadId.make("thread:outside"),
        projectId: ProjectId.make("project:one"),
        title: "One",
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, threads }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const beta = yield* suites.create({ title: "Beta" });
      yield* suites.addThread({
        suiteId: alpha.id,
        threadId: ThreadId.make("thread:worker"),
        title: "Worker",
        source: "adopted",
      });

      expect(
        yield* invoke(threads, beta.coordinatorThreadId, "suite_thread_adopt", {
          threadId: ThreadId.make("thread:worker"),
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: "That thread is already in the Suite 'Alpha'.",
      });

      for (const [name, params] of [
        ["suite_thread_list", {}],
        ["suite_thread_adopt", { threadId: ThreadId.make("thread:worker") }],
        ["suite_thread_remove", { threadId: ThreadId.make("thread:worker") }],
        ["suite_goal_update", { goal: "Take over" }],
      ] as const) {
        expect(yield* invoke(threads, ThreadId.make("thread:outside"), name, params)).toMatchObject(
          {
            code: "capability_denied",
            message: "This tool is only available to a Suite agent.",
          },
        );
      }
    }),
  );
});

it.effect("a Suite agent replaces its own Suite's goal, and a member cannot", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:worker"),
        projectId: ProjectId.make("project:one"),
        title: "Worker",
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, threads }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const beta = yield* suites.create({ title: "Beta", goal: "Stay" });
      yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", {
        threadId: ThreadId.make("thread:worker"),
      });

      expect(
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_goal_update", {
          goal: "Ship 1.0 by the 14th",
        }),
      ).toEqual({ goal: "Ship 1.0 by the 14th" });
      expect((yield* suites.get(alpha.id)).goal).toBe("Ship 1.0 by the 14th");
      expect((yield* suites.get(beta.id)).goal).toBe("Stay");

      expect(
        yield* invoke(threads, ThreadId.make("thread:worker"), "suite_goal_update", {
          goal: "Something else",
        }),
      ).toMatchObject({ code: "capability_denied" });
      expect((yield* suites.get(alpha.id)).goal).toBe("Ship 1.0 by the 14th");
    }),
  );
});

it.effect("Maestro lists, creates and reads Suites", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:maestro"),
        projectId: MAESTRO_PROJECT_ID,
        title: MAESTRO_THREAD_TITLE,
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, maestroSuites }) {
      const maestro = ThreadId.make("thread:maestro");
      const gamma = yield* suites.create({ title: "Gamma", goal: "Ship it" });
      const old = yield* suites.create({ title: "Old" });
      yield* suites.update({ suiteId: old.id, archived: true });

      // Creating one through the tool answers with the same summary a listing shows.
      expect(
        yield* invoke(maestroSuites, maestro, "kcode_suite_create", {
          title: "Delta",
          goal: "Follow up",
          modelSelection,
        }),
      ).toMatchObject({
        title: "Delta",
        goal: "Follow up",
        archived: false,
        threadCount: 0,
        artifactNames: [],
        openApprovals: 0,
        openQuestions: 0,
        waitingOnUser: 0,
        openCommitments: 0,
        nextDue: null,
        unknownMembers: 0,
      });

      expect(yield* invoke(maestroSuites, maestro, "kcode_suite_list", {})).toMatchObject({
        suites: [{ title: "Delta" }, { title: "Gamma", goal: "Ship it" }],
      });
      expect(
        yield* invoke(maestroSuites, maestro, "kcode_suite_list", { includeArchived: true }),
      ).toMatchObject({
        suites: [{ title: "Delta" }, { title: "Old", archived: true }, { title: "Gamma" }],
      });

      yield* suites.writeArtifact({ suiteId: gamma.id, name: "plan.md", content: "# Plan" });

      expect(
        yield* invoke(maestroSuites, maestro, "kcode_suite_read", { suiteId: gamma.id }),
      ).toMatchObject({
        suite: {
          suiteId: gamma.id,
          title: "Gamma",
          coordinatorThreadId: gamma.coordinatorThreadId,
          artifactNames: ["plan.md"],
        },
        members: [],
        artifacts: [{ name: "plan.md", revision: 1 }],
        memoryCount: 0,
      });
      expect(
        yield* invoke(maestroSuites, maestro, "kcode_suite_read", {
          suiteId: gamma.id,
          artifact: "plan.md",
        }),
      ).toMatchObject({ artifact: { name: "plan.md", content: "# Plan" } });
    }),
  );
});

it.effect("Maestro's Suite list carries each Suite's live status", () => {
  const maestro = ThreadId.make("thread:maestro");
  const worker = ThreadId.make("thread:worker");
  const asker = ThreadId.make("thread:asker");
  const harness = makeHarness({
    threads: [
      { id: maestro, projectId: MAESTRO_PROJECT_ID, title: MAESTRO_THREAD_TITLE },
      {
        id: worker,
        projectId: ProjectId.make("project:one"),
        title: "Worker",
        pendingRuntimeRequest: {
          id: "request:approval",
          kind: "command",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
      {
        id: asker,
        projectId: ProjectId.make("project:one"),
        title: "Asker",
        pendingRuntimeRequest: {
          id: "request:question",
          kind: "user_input",
          createdAt: "2026-01-01T00:00:00.000Z",
        },
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, threads, maestroSuites }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      for (const input of [
        { threadId: worker },
        { threadId: asker },
        // A member on a linked machine: this machine cannot read its chat.
        { threadId: ThreadId.make("thread:remote"), environmentId: linkedEnvironmentId },
      ]) {
        yield* invoke(threads, alpha.coordinatorThreadId, "suite_thread_adopt", input);
      }

      const onTheUser = yield* suites.openCommitment({
        suiteId: alpha.id,
        outcome: "The user picks the release channel",
        doneWhen: "The user answers",
        owner: "user",
        source: "user_intent",
      });
      yield* suites.updateCommitment({
        suiteId: alpha.id,
        commitmentId: onTheUser.id,
        state: "waiting_user",
      });
      const due = yield* suites.openCommitment({
        suiteId: alpha.id,
        outcome: "Ship 1.0",
        doneWhen: "1.0 is released",
        owner: "coordinator",
        source: "agent",
        dueAt: "2026-03-01T00:00:00.000Z",
      });
      // Due later, so the earlier one is the next due.
      yield* suites.openCommitment({
        suiteId: alpha.id,
        outcome: "Ship 1.1",
        doneWhen: "1.1 is released",
        owner: "coordinator",
        source: "agent",
        dueAt: "2026-05-01T00:00:00.000Z",
      });
      const dropped = yield* suites.openCommitment({
        suiteId: alpha.id,
        outcome: "Ship 2.0",
        doneWhen: "2.0 is released",
        owner: "coordinator",
        source: "agent",
      });
      yield* suites.closeCommitment({
        suiteId: alpha.id,
        commitmentId: dropped.id,
        state: "dropped",
        resolution: "Not needed",
      });

      expect(yield* invoke(maestroSuites, maestro, "kcode_suite_list", {})).toMatchObject({
        suites: [
          {
            title: "Alpha",
            openApprovals: 1,
            openQuestions: 1,
            waitingOnUser: 3,
            openCommitments: 3,
            nextDue: { id: due.id, outcome: "Ship 1.0", dueAt: "2026-03-01T00:00:00.000Z" },
            unknownMembers: 1,
          },
        ],
      });
    }),
  );
});

it.effect("a Suite agent and an ordinary thread cannot use Maestro's Suite tools", () => {
  const harness = makeHarness({
    threads: [
      {
        id: ThreadId.make("thread:outside"),
        projectId: ProjectId.make("project:one"),
        title: "One",
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, maestroSuites }) {
      const alpha = yield* suites.create({ title: "Alpha" });

      for (const threadId of [alpha.coordinatorThreadId, ThreadId.make("thread:outside")]) {
        for (const [name, params] of [
          ["kcode_suite_list", {}],
          ["kcode_suite_create", { title: "Mine" }],
          ["kcode_suite_read", { suiteId: alpha.id }],
        ] as const) {
          expect(yield* invoke(maestroSuites, threadId, name, params)).toMatchObject({
            code: "capability_denied",
            message: "This tool is only available to Maestro, in the Maestro project.",
          });
        }
      }
    }),
  );
});

it.effect(
  "a member thread whose Suite lives on a linked machine uses the mirrored artifacts",
  () => {
    const mirrorThread = ThreadId.make("thread:mirror");
    const otherEnvironment = EnvironmentId.make("environment-other");
    const suiteId = "suite:remote";
    const harness = makeHarness({
      threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ artifacts, mirror }) {
        yield* mirror.sync(
          {
            homeEnvironmentId: linkedEnvironmentId,
            suiteId: suiteId as never,
            suiteTitle: "Remote work",
            threadIds: [mirrorThread],
            artifacts: [{ name: "plan.md", revision: 3 }],
            contents: [
              {
                name: "plan.md",
                revision: 3,
                content: "# Plan",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            waitMs: 0,
          },
          linkSessionId,
        );
        // Another Suite's mirror on the same machine stays invisible to this thread.
        yield* mirror.sync(
          {
            homeEnvironmentId: otherEnvironment,
            suiteId: "suite:other" as never,
            suiteTitle: "Other",
            threadIds: [ThreadId.make("thread:other")],
            artifacts: [{ name: "theirs.md", revision: 1 }],
            contents: [
              {
                name: "theirs.md",
                revision: 1,
                content: "# Theirs",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            waitMs: 0,
          },
          linkSessionId,
        );

        expect(yield* invoke(artifacts, mirrorThread, "suite_artifact_list", {})).toEqual({
          artifacts: [
            {
              name: "plan.md",
              revision: 3,
              updatedAt: "2026-01-01T00:00:00.000Z",
              updatedByThreadId: null,
              size: 6,
            },
          ],
        });
        expect(
          yield* invoke(artifacts, mirrorThread, "suite_artifact_read", { name: "theirs.md" }),
        ).toMatchObject({ code: "invalid_request", message: "No artifact named 'theirs.md'." });
        expect(
          yield* invoke(artifacts, mirrorThread, "suite_artifact_write", {
            name: "plan.md",
            content: "# Plan\n\n1. Ship",
            expectedRevision: 3,
          }),
        ).toMatchObject({ name: "plan.md", revision: 3, updatedByThreadId: mirrorThread });

        // The change is the mirror's to hand over on the next sync call.
        const synced = yield* mirror.sync(
          {
            homeEnvironmentId: linkedEnvironmentId,
            suiteId: suiteId as never,
            suiteTitle: "Remote work",
            threadIds: [mirrorThread],
            artifacts: [{ name: "plan.md", revision: 3 }],
            waitMs: 0,
          },
          linkSessionId,
        );
        expect(synced.changed).toMatchObject([
          { name: "plan.md", baseRevision: 3, content: "# Plan\n\n1. Ship", deleted: false },
        ]);

        expect(
          yield* invoke(artifacts, mirrorThread, "suite_artifact_delete", { name: "plan.md" }),
        ).toEqual({ removed: true });
      }),
    );
  },
);

it.effect("a mirrored Suite belongs to the link that synced it, not to one naming its ids", () => {
  const harness = makeHarness();
  const homeEnvironmentId = EnvironmentId.make("environment-home");
  const input = {
    homeEnvironmentId,
    suiteId: SuiteId.make("suite:shared"),
    suiteTitle: "Shared",
    threadIds: [],
    artifacts: [{ name: "plan.md", revision: 1 }],
    waitMs: 0,
  };
  const pushed = {
    ...input,
    contents: [
      {
        name: "plan.md",
        revision: 1,
        content: "# Plan",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ],
  };
  return harness.run(
    Effect.fnUntraced(function* ({ sync, mirror }) {
      const first = linkedScopeFor("session-first");
      const second = linkedScopeFor("session-second");

      expect(yield* invokeAs(sync, first, "kcode_suite_sync", pushed)).toEqual({
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        settledThreadIds: [],
        kanbanRevision: null,
      });

      // Another link naming the same home and Suite works in its own empty copy.
      expect(yield* invokeAs(sync, second, "kcode_suite_sync", input)).toEqual({
        need: ["plan.md"],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        settledThreadIds: [],
        kanbanRevision: null,
      });
      // Its acknowledgement deletes nothing of the first link's copy.
      expect(
        yield* invokeAs(sync, second, "kcode_suite_sync", {
          ...input,
          artifacts: [],
          acks: [{ name: "plan.md", revision: null, localSeq: 0 }],
        }),
      ).toEqual({
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        settledThreadIds: [],
        kanbanRevision: null,
      });
      // And what it pushes lands in its own copy too.
      expect(
        yield* invokeAs(sync, second, "kcode_suite_sync", {
          ...pushed,
          contents: [{ ...pushed.contents[0]!, content: "# Theirs" }],
        }),
      ).toEqual({
        need: [],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        settledThreadIds: [],
        kanbanRevision: null,
      });

      const read = (link: string) =>
        mirror.read({ home: { ...input, linkSessionId: link }, name: "plan.md" });
      expect((yield* read("session-first")).content).toBe("# Plan");
      expect((yield* read("session-second")).content).toBe("# Theirs");
    }),
  );
});

it.effect("a member thread whose Suite lives on a linked machine uses the mirrored memory", () => {
  const mirrorThread = ThreadId.make("thread:mirror-memory");
  const suiteId = SuiteId.make("suite:remote-memory");
  const harness = makeHarness({
    threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ memory, mirror }) {
      const input = {
        homeEnvironmentId: linkedEnvironmentId,
        suiteId,
        suiteTitle: "Remote work",
        threadIds: [mirrorThread],
        artifacts: [],
        waitMs: 0,
      };
      yield* mirror.sync(
        {
          ...input,
          suiteGoal: "Ship it there",
          memory: {
            stamp: "stamp:one",
            entries: [
              {
                key: "goal-gate",
                text: "The changelog is the gate.",
                kind: "project",
                updatedAt: "2026-01-01T00:00:00.000Z",
                updatedByThreadId: null,
              },
            ],
          },
        },
        linkSessionId,
      );

      expect(yield* invoke(memory, mirrorThread, "suite_memory_read", {})).toEqual({
        suite: { title: "Remote work", goal: "Ship it there" },
        entries: [
          {
            key: "goal-gate",
            text: "The changelog is the gate.",
            kind: "project",
            origin: "coordinator",
            updatedAt: "2026-01-01T00:00:00.000Z",
            updatedByThreadId: null,
          },
        ],
      });
      expect(
        yield* invoke(memory, mirrorThread, "suite_memory_read", { query: "gate" }),
      ).toMatchObject({ entries: [{ key: "goal-gate" }] });

      expect(
        yield* invoke(memory, mirrorThread, "suite_memory_write", {
          key: "release",
          text: "1.0 ships on the 14th.",
        }),
      ).toMatchObject({
        entry: { key: "release", text: "1.0 ships on the 14th.", updatedByThreadId: mirrorThread },
        total: 2,
      });
      expect(
        yield* invoke(memory, mirrorThread, "suite_memory_forget", { key: "goal-gate" }),
      ).toEqual({ removed: true, total: 1 });

      // The changes are the mirror's to hand over on the next sync call.
      const changed = yield* mirror.sync(
        { ...input, memory: { stamp: "stamp:one" } },
        linkSessionId,
      );
      expect(
        changed.memoryChanged
          ?.map(({ key, deleted }) => ({ key, deleted }))
          .sort((left, right) => left.key.localeCompare(right.key)),
      ).toEqual([
        { key: "goal-gate", deleted: true },
        { key: "release", deleted: false },
      ]);
    }),
  );
});

it.effect("a mirrored Suite whose memory was never shared refuses the memory tools", () => {
  const mirrorThread = ThreadId.make("thread:mirror-legacy");
  const harness = makeHarness({
    threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ memory, mirror }) {
      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: SuiteId.make("suite:remote-legacy"),
          suiteTitle: "Remote work",
          threadIds: [mirrorThread],
          artifacts: [],
          waitMs: 0,
        },
        linkSessionId,
      );

      for (const [name, params] of [
        ["suite_memory_read", {}],
        ["suite_memory_write", { key: "goal-gate", text: "Ship" }],
        ["suite_memory_forget", { key: "goal-gate" }],
      ] as const) {
        expect(yield* invoke(memory, mirrorThread, name, params)).toMatchObject({
          code: "invalid_request",
          message: SuiteMirror.MEMORY_NOT_SHARED,
        });
      }
    }),
  );
});

it.effect("a thread in no Suite, here or mirrored, is denied the artifact tools", () => {
  const harness = makeHarness({
    threads: [
      { id: ThreadId.make("thread:outside"), projectId: ProjectId.make("p"), title: "Out" },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ artifacts }) {
      for (const [name, params] of [
        ["suite_artifact_list", {}],
        ["suite_artifact_read", { name: "plan.md" }],
        ["suite_artifact_write", { name: "plan.md", content: "# Mine" }],
        ["suite_artifact_delete", { name: "plan.md" }],
      ] as const) {
        expect(
          yield* invoke(artifacts, ThreadId.make("thread:outside"), name, params),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }
    }),
  );
});

it.effect("kcode_suite_sync is only for a linked environment", () => {
  const harness = makeHarness({
    threads: [{ id: ThreadId.make("thread:any"), projectId: ProjectId.make("p"), title: "Any" }],
  });
  const input = {
    homeEnvironmentId: linkedEnvironmentId,
    suiteId: "suite:remote",
    suiteTitle: "Remote work",
    threadIds: [],
    artifacts: [{ name: "plan.md", revision: 1 }],
    waitMs: 0,
  };
  return harness.run(
    Effect.fnUntraced(function* ({ sync }) {
      expect(
        yield* invokeAs(sync, scopeFor(ThreadId.make("thread:any")), "kcode_suite_sync", input),
      ).toMatchObject({
        code: "capability_denied",
        message: "Only a linked environment syncing its own Suites can call this.",
      });

      expect(yield* invokeAs(sync, linkedScopeFor("session"), "kcode_suite_sync", input)).toEqual({
        need: ["plan.md"],
        changed: [],
        memoryStamp: null,
        memoryRefusals: true,
        memoryOrigins: true,
        wikiStamp: null,
        settledThreadIds: [],
        kanbanRevision: null,
      });
    }),
  );
});

it.effect("a Suite agent opens, lists, updates and closes a commitment", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, commitments }) {
      const alpha = yield* suites.create({ title: "Alpha", goal: "Ship 1.0" });

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_open", {
          outcome: "The 1.0 changelog is written",
          doneWhen: "tests pass",
          dueAt: "2026-04-14",
        }),
      ).toMatchObject({
        outcome: "The 1.0 changelog is written",
        doneWhen: "tests pass",
        owner: "coordinator",
        state: "open",
        source: "agent",
        dueAt: "2026-04-14",
        resolution: null,
      });
      const [opened] = yield* suites.listCommitments({ suiteId: alpha.id });
      const id = opened!.id;

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_list", {}),
      ).toMatchObject({ commitments: [{ id, state: "open" }] });

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_update", {
          id,
          state: "ready_for_review",
          evidence: "The draft is up for review.",
        }),
      ).toMatchObject({ id, state: "ready_for_review", evidence: "The draft is up for review." });

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_close", {
          id,
          state: "done",
          resolution: "Changelog shipped",
          evidence: "All 35 tests pass",
        }),
      ).toMatchObject({
        id,
        state: "done",
        resolution: "Changelog shipped",
        evidence: "All 35 tests pass",
        closedAt: expect.any(String),
      });

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_list", {}),
      ).toEqual({ commitments: [] });
      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_list", {
          includeClosed: true,
        }),
      ).toMatchObject({ commitments: [{ id, state: "done" }] });
    }),
  );
});

it.effect("a commitment closes as done only on evidence that answers its done rule", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, commitments }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_open", {
        outcome: "The changelog is written",
        doneWhen: "tests pass",
      });
      const [opened] = yield* suites.listCommitments({ suiteId: alpha.id });
      const id = opened!.id;

      const refused = yield* invoke(
        commitments,
        alpha.coordinatorThreadId,
        "suite_commitment_close",
        { id, state: "done", resolution: "Shipped", evidence: "Tests still fail on CI" },
      );
      expect(refused).toMatchObject({ code: "invalid_request" });
      expect((refused as { readonly message: string }).message).toContain(
        'The evidence reports a problem ("still")',
      );
      expect((yield* suites.listCommitments({ suiteId: alpha.id }))[0]?.state).toBe("open");

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_close", {
          id,
          state: "done",
          resolution: "Shipped",
          evidence: "All 35 tests pass",
        }),
      ).toMatchObject({ state: "done" });
    }),
  );
});

it.effect(
  "only a Suite agent opens commitments, a member thread and Maestro cannot, but a member can recall",
  () => {
    const worker = ThreadId.make("thread:worker");
    const maestro = ThreadId.make("thread:maestro");
    const harness = makeHarness({
      threads: [
        { id: worker, projectId: ProjectId.make("project:one"), title: "Worker" },
        { id: maestro, projectId: MAESTRO_PROJECT_ID, title: MAESTRO_THREAD_TITLE },
      ],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, commitments }) {
        const alpha = yield* suites.create({ title: "Alpha" });
        yield* suites.addThread({
          suiteId: alpha.id,
          threadId: worker,
          title: "Worker",
          source: "adopted",
        });
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_commitment_open", {
          outcome: "The changelog is written",
          doneWhen: "tests pass",
        });
        const [opened] = yield* suites.listCommitments({ suiteId: alpha.id });
        const id = opened!.id;

        for (const caller of [worker, maestro]) {
          for (const [name, params] of [
            ["suite_commitment_open", { outcome: "Something else", doneWhen: "it is done" }],
            ["suite_commitment_update", { id, state: "waiting_user" }],
            ["suite_commitment_close", { id, state: "dropped", resolution: "Never mind" }],
            ["suite_commitment_list", {}],
          ] as const) {
            expect(yield* invoke(commitments, caller, name, params)).toMatchObject({
              code: "capability_denied",
              message: "This tool is only available to a Suite agent.",
            });
          }
        }
        expect((yield* suites.listCommitments({ suiteId: alpha.id }))[0]?.state).toBe("open");

        // A local member thread recalls the same Suite, commitments included; Maestro is in no Suite.
        expect(
          yield* invoke(commitments, worker, "suite_recall", { query: "changelog" }),
        ).toMatchObject({ results: [{ source: "commitment", ref: id }] });
        expect(
          yield* invoke(commitments, maestro, "suite_recall", { query: "changelog" }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }),
    );
  },
);

it.effect("suite_recall puts the owner's decision first and stays inside its budget", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, commitments }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      // The user's own decision, older than the status line that repeats its words.
      yield* suites.writeMemory({
        suiteId: alpha.id,
        key: "no-friday",
        text: "Never merge on a Friday.",
        kind: "preference",
        updatedAt: "2026-01-01T00:00:00.000Z",
      });
      yield* suites.writeMemory({
        suiteId: alpha.id,
        key: "status-thread-a",
        text: "Thread A merged on a Friday.",
        kind: "thread",
        threadId: alpha.coordinatorThreadId,
        updatedAt: "2026-01-05T00:00:00.000Z",
      });

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_recall", { query: "friday" }),
      ).toMatchObject({
        results: [
          { source: "memory", ref: "no-friday", origin: "owner", date: "2026-01-01" },
          { source: "memory", ref: "status-thread-a", origin: "coordinator" },
        ],
      });

      for (let index = 0; index < 8; index += 1) {
        yield* suites.writeMemory({
          suiteId: alpha.id,
          key: `budget-${index}`,
          text: `Budget line ${index}. ${"y".repeat(560)}`,
        });
      }
      const recalled = (yield* invoke(commitments, alpha.coordinatorThreadId, "suite_recall", {
        query: "budget",
      })) as {
        readonly results: ReadonlyArray<{ readonly snippet: string }>;
        readonly note?: string;
      };
      expect(recalled.results.length).toBeLessThan(8);
      expect(recalled.note).toContain("left out");
      expect(
        recalled.results.reduce((total, hit) => total + hit.snippet.length, 0),
      ).toBeLessThanOrEqual(4000);
    }),
  );
});

it.effect("an outside client names a Suite by slug, an old slug, or its id", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, memory }) {
      const alpha = yield* suites.create({ title: "Alpha", goal: "Ship 1.0" });
      yield* suites.update({ suiteId: alpha.id, slug: "alpha-renamed" });

      expect(
        yield* invokeAs(memory, externalScope(), "suite_memory_read", {
          suite: "alpha-renamed",
        }),
      ).toEqual({ suite: { title: "Alpha", goal: "Ship 1.0" }, entries: [] });
      // The slug it left behind still resolves.
      expect(
        yield* invokeAs(memory, externalScope(), "suite_memory_read", { suite: alpha.slug }),
      ).toMatchObject({ suite: { title: "Alpha" } });
      // So does its id.
      expect(
        yield* invokeAs(memory, externalScope(), "suite_memory_read", { suite: alpha.id }),
      ).toMatchObject({ suite: { title: "Alpha" } });

      expect(yield* invokeAs(memory, externalScope(), "suite_memory_read", {})).toMatchObject({
        code: "invalid_request",
        message: "Pass suite: the Suite's slug, e.g. project-kcode.",
      });
      expect(
        yield* invokeAs(memory, externalScope(), "suite_memory_read", { suite: "no-such-suite" }),
      ).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("no-such-suite"),
      });
    }),
  );
});

it.effect("an outside client writes a Suite's memory, artifacts, commitments, and threads", () => {
  const member = ThreadId.make("thread:member");
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, memory, artifacts, commitments, threads }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const suite = alpha.slug;

      expect(
        yield* invokeAs(memory, externalScope("delegated"), "suite_memory_write", {
          suite,
          key: "decision",
          text: "Ship on the 14th.",
          kind: "project",
        }),
      ).toMatchObject({ entry: { key: "decision", origin: "owner" } });

      // Unattended authority cannot overwrite the user's decision, so it becomes a proposal.
      expect(
        yield* invokeAs(memory, externalScope("unattended"), "suite_memory_write", {
          suite,
          key: "decision",
          text: "Ship on the 21st.",
        }),
      ).toMatchObject({
        entry: { origin: "member" },
        note: expect.stringContaining("saved as the proposal"),
      });

      yield* suites.openCommitment({
        suiteId: alpha.id,
        outcome: "The changelog is written",
        doneWhen: "tests pass",
        owner: "coordinator",
        source: "agent",
      });
      // An outside client's brief carries the open commitments, as a Suite agent's does.
      expect(
        yield* invokeAs(memory, externalScope(), "suite_memory_read", { suite }),
      ).toMatchObject({ openCommitments: [expect.stringContaining("The changelog is written")] });
      expect(
        yield* invokeAs(commitments, externalScope(), "suite_commitment_list", { suite }),
      ).toMatchObject({ commitments: [{ outcome: "The changelog is written" }] });

      yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });
      expect(
        yield* invokeAs(artifacts, externalScope(), "suite_artifact_write", {
          suite,
          name: "plan.md",
          content: "# Plan\n\n1. Ship",
          expectedRevision: 1,
        }),
      ).toMatchObject({ revision: 2 });
      expect(
        yield* invokeAs(artifacts, externalScope(), "suite_artifact_write", {
          suite,
          name: "plan.md",
          content: "# Plan, again",
          expectedRevision: 1,
        }),
      ).toMatchObject({ code: "invalid_request" });

      yield* suites.addThread({
        suiteId: alpha.id,
        threadId: member,
        title: "Member",
        source: "adopted",
      });
      expect(
        yield* invokeAs(threads, externalScope(), "suite_thread_list", { suite }),
      ).toMatchObject({ threads: [{ threadId: member }] });
    }),
  );
});

it.effect("a Suite thread may repeat its own Suite but never name another", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, memory }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const beta = yield* suites.create({ title: "Beta" });
      yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_write", {
        key: "gate",
        text: "The changelog is the gate.",
      });

      expect(
        yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_read", {
          suite: alpha.slug,
        }),
      ).toMatchObject({ suite: { title: "Alpha" }, entries: [{ key: "gate" }] });
      expect(
        yield* invoke(memory, beta.coordinatorThreadId, "suite_memory_read", { suite: alpha.slug }),
      ).toMatchObject({
        code: "invalid_request",
        message: "A Suite thread can only use its own Suite; omit suite.",
      });
    }),
  );
});

const enableWiki = (sql: SqlClient.SqlClient, suiteId: string) =>
  sql`UPDATE suites SET wiki_enabled = 1 WHERE suite_id = ${suiteId}`;

const seedWikiPage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly suiteId: string;
    readonly pageId: string;
    readonly slug: string;
    readonly title: string;
    readonly category: string;
    readonly summary: string;
    readonly body: string;
    readonly revision?: number;
    readonly updatedAt: string;
    readonly compiledThrough: string;
  },
) =>
  sql`
    INSERT INTO wiki_pages (page_id, suite_id, slug, title, category, summary, body, revision,
                            state, compiled_through, updated_at, updated_by, created_at)
    VALUES (${input.pageId}, ${input.suiteId}, ${input.slug}, ${input.title}, ${input.category},
            ${input.summary}, ${input.body}, ${input.revision ?? 1}, 'active',
            ${input.compiledThrough}, ${input.updatedAt}, 'seed', ${input.updatedAt})
  `;

const seedWikiClaim = (
  sql: SqlClient.SqlClient,
  input: {
    readonly claimId: string;
    readonly suiteId: string;
    readonly slug: string;
    readonly sourceKind: string;
    readonly sourceRef: string;
    readonly sourceOrigin?: string;
    readonly sourceAt: string;
    readonly quote: string;
    readonly text: string;
    readonly state?: string;
    readonly pageId?: string | null;
    readonly marker?: string | null;
  },
) =>
  sql`
    INSERT INTO wiki_claims (claim_id, suite_id, run_id, source_kind, source_ref, source_version,
                             source_origin, source_at, unit, unit_hash, quote, text, target_slug,
                             target_title, target_category, state, page_id, marker, drop_reason,
                             quote_state, created_at)
    VALUES (${input.claimId}, ${input.suiteId}, 'run-seed', ${input.sourceKind}, ${input.sourceRef},
            'v1', ${input.sourceOrigin ?? "owner"}, ${input.sourceAt}, NULL, ${`hash-${input.claimId}`},
            ${input.quote}, ${input.text}, ${input.slug}, NULL, NULL, ${input.state ?? "applied"},
            ${input.pageId ?? null}, ${input.marker ?? null}, NULL, 'valid', ${input.sourceAt})
  `;

const seedAlphaWiki = (sql: SqlClient.SqlClient, suiteId: string) =>
  Effect.gen(function* () {
    yield* enableWiki(sql, suiteId);
    yield* seedWikiPage(sql, {
      suiteId,
      pageId: "page-merge",
      slug: "merge-policy",
      title: "Merge policy",
      category: "decisions",
      summary: "When merging is allowed.",
      body: [
        "Never merge on Fridays. [^s1]",
        "",
        "> [!conflict] Sources disagree",
        '> "Never merge on Fridays." [^s1]',
        '> "Merging on Tuesdays is fine." [^s2]',
        "",
        "See [[release-date]].",
      ].join("\n"),
      revision: 2,
      updatedAt: "2026-02-01T00:00:00.000Z",
      compiledThrough: "2026-02-01T00:00:00.000Z",
    });
    yield* seedWikiClaim(sql, {
      claimId: "claim-merge-1",
      suiteId,
      slug: "merge-policy",
      sourceKind: "memory",
      sourceRef: "merge-day",
      sourceAt: "2026-01-15T00:00:00.000Z",
      quote: "Never merge on Fridays.",
      text: "Never merge on Fridays.",
      pageId: "page-merge",
      marker: "s1",
    });
    yield* seedWikiClaim(sql, {
      claimId: "claim-merge-2",
      suiteId,
      slug: "merge-policy",
      sourceKind: "artifact",
      sourceRef: "plan.md",
      sourceOrigin: "member",
      sourceAt: "2026-01-20T00:00:00.000Z",
      quote: "Merging on Tuesdays is fine.",
      text: "Merging on Tuesdays is fine.",
      pageId: "page-merge",
      marker: "s2",
    });
    yield* seedWikiClaim(sql, {
      claimId: "claim-merge-pending",
      suiteId,
      slug: "merge-policy",
      sourceKind: "memory",
      sourceRef: "merge-day",
      sourceAt: "2026-01-21T00:00:00.000Z",
      quote: "Wait for CI before merging.",
      text: "Wait for CI before merging.",
      state: "pending",
    });
    yield* seedWikiPage(sql, {
      suiteId,
      pageId: "page-parser",
      slug: "parser-plan",
      title: "Parser plan",
      category: "architecture",
      summary: "Build order.",
      body: "The parser ships before the renderer.",
      updatedAt: "2026-01-10T00:00:00.000Z",
      compiledThrough: "2026-01-10T00:00:00.000Z",
    });
    yield* seedWikiPage(sql, {
      suiteId,
      pageId: "page-shipping",
      slug: "shipping-notes",
      title: "Shipping notes",
      category: "runbooks",
      summary: "Odds and ends.",
      body: "A parser note sits here.",
      updatedAt: "2026-03-01T00:00:00.000Z",
      compiledThrough: "2026-01-10T00:00:00.000Z",
    });
    yield* seedWikiPage(sql, {
      suiteId,
      pageId: "page-release",
      slug: "release-date",
      title: "Release",
      category: "decisions",
      summary: "Release notes.",
      body: "See the checklist.",
      updatedAt: "2026-01-05T00:00:00.000Z",
      compiledThrough: "2026-01-05T00:00:00.000Z",
    });
    yield* seedWikiClaim(sql, {
      claimId: "claim-release-1",
      suiteId,
      slug: "release-date",
      sourceKind: "report",
      sourceRef: "message-1",
      sourceOrigin: "member",
      sourceAt: "2026-01-06T00:00:00.000Z",
      quote: "Ships on the fourteenth of June.",
      text: "The release ships in June.",
      pageId: "page-release",
      marker: "s1",
    });
  });

it.effect("a Suite coordinator lists, reads and searches its compiled wiki", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* seedAlphaWiki(sql, alpha.id);

      const index = (yield* invoke(
        wiki,
        alpha.coordinatorThreadId,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.enabled).toBe(true);
      expect(index.compiledThrough).toBe("2026-02-01T00:00:00.000Z");
      expect(index.pendingClaims).toBe(1);
      expect(index.openConflicts).toBe(1);
      expect(index.categories).toContainEqual({ category: "decisions", count: 2 });
      expect(index.pages).toContainEqual(
        expect.objectContaining({
          slug: "merge-policy",
          title: "Merge policy",
          category: "decisions",
          revision: 2,
          generated: false,
        }),
      );

      const decisions = (yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_index", {
        category: "decisions",
      })) as unknown as SuiteWikiIndexResult;
      expect(decisions.pages.map((page) => page.slug).sort()).toEqual([
        "merge-policy",
        "release-date",
      ]);

      const page = (yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_read", {
        slug: "merge-policy",
      })) as unknown as SuiteWikiReadResult;
      expect(page).toMatchObject({
        slug: "merge-policy",
        title: "Merge policy",
        category: "decisions",
        revision: 2,
        compiledThrough: "2026-02-01T00:00:00.000Z",
      });
      expect(page.body).toContain("Never merge on Fridays.");
      expect(page.citations).toContainEqual(
        expect.objectContaining({
          marker: "s1",
          quote: "Never merge on Fridays.",
          text: "Never merge on Fridays.",
          sourceKind: "memory",
          sourceRef: "merge-day",
          sourceOrigin: "owner",
          sourceAt: "2026-01-15T00:00:00.000Z",
          quoteState: "valid",
        }),
      );
      expect(page.conflicts).toHaveLength(1);
      expect(page.conflicts[0]).toContain("[^s2]");
      expect(page.linksTo).toContain("release-date");

      const release = (yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_read", {
        slug: "release-date",
      })) as unknown as SuiteWikiReadResult;
      expect(release.linkedFrom).toContain("merge-policy");

      // A hit found only through a claim's quote, ahead of body-only matches for a title word.
      const byQuote = (yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_search", {
        query: "fourteenth",
      })) as unknown as SuiteWikiSearchResult;
      expect(byQuote.results.map((hit) => hit.slug)).toEqual(["release-date"]);
      expect(byQuote.results[0]!.citations).toContainEqual(
        expect.objectContaining({ marker: "s1", quote: "Ships on the fourteenth of June." }),
      );

      const byTitle = (yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_search", {
        query: "parser",
      })) as unknown as SuiteWikiSearchResult;
      expect(byTitle.results[0]?.slug).toBe("parser-plan");
      expect(byTitle.results[0]?.category).toBe("architecture");

      expect(
        yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_read", { slug: "no-such-page" }),
      ).toMatchObject({ code: "invalid_request", message: "No wiki page with that name." });
    }),
  );
});

it.effect("a Suite member thread gets the same wiki reads as its coordinator", () => {
  const member = ThreadId.make("thread:alpha-member");
  const harness = makeHarness({
    threads: [{ id: member, projectId: ProjectId.make("project:one"), title: "Member" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* suites.addThread({
        suiteId: alpha.id,
        threadId: member,
        title: "Member",
        source: "adopted",
      });
      yield* seedAlphaWiki(sql, alpha.id);

      const index = (yield* invoke(
        wiki,
        member,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.pages.map((page) => page.slug)).toContain("merge-policy");
      const page = (yield* invoke(wiki, member, "suite_wiki_read", {
        slug: "merge-policy",
      })) as unknown as SuiteWikiReadResult;
      expect(page.citations[0]).toMatchObject({ quote: "Never merge on Fridays." });
      const search = (yield* invoke(wiki, member, "suite_wiki_search", {
        query: "fourteenth",
      })) as unknown as SuiteWikiSearchResult;
      expect(search.results.map((hit) => hit.slug)).toEqual(["release-date"]);
    }),
  );
});

it.effect("a Suite thread never sees another Suite's wiki and cannot name another Suite", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      const beta = yield* suites.create({ title: "Beta" });
      yield* seedAlphaWiki(sql, alpha.id);
      yield* enableWiki(sql, beta.id);
      yield* seedWikiPage(sql, {
        suiteId: beta.id,
        pageId: "page-beta",
        slug: "beta-secret",
        title: "Beta secret",
        category: "decisions",
        summary: "Beta only.",
        body: "Beta body.",
        updatedAt: "2026-02-01T00:00:00.000Z",
        compiledThrough: "2026-02-01T00:00:00.000Z",
      });

      const betaIndex = (yield* invoke(
        wiki,
        beta.coordinatorThreadId,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(betaIndex.pages.map((page) => page.slug)).toEqual(["standing-orders", "beta-secret"]);
      expect(
        yield* invoke(wiki, beta.coordinatorThreadId, "suite_wiki_read", { slug: "merge-policy" }),
      ).toMatchObject({ code: "invalid_request", message: "No wiki page with that name." });
      expect(
        yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_index", { suite: beta.slug }),
      ).toMatchObject({
        code: "invalid_request",
        message: "A Suite thread can only use its own Suite; omit suite.",
      });
    }),
  );
});

it.effect("a batched Suite search naming another Suite is refused by the Suite store", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const alpha = yield* suites.create({ title: "Alpha" });
      const beta = yield* suites.create({ title: "Beta" });
      const invokeItem = (
        name: string,
        args: Record<string, unknown>,
      ): Effect.Effect<
        McpSchema.CallToolResult,
        McpSchema.InvalidParams | McpSchema.InternalError
      > =>
        (name === "suite_wiki_search"
          ? invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_search", args as never).pipe(
              Effect.map((result) => {
                const failure = result as { readonly code?: unknown; readonly message?: unknown };
                const failed =
                  typeof failure?.code === "string" && typeof failure?.message === "string";
                return new McpSchema.CallToolResult({
                  isError: failed,
                  content: [
                    {
                      type: "text",
                      text: failed ? (failure.message as string) : JSON.stringify(result),
                    },
                  ],
                });
              }),
              Effect.mapError(
                (error) =>
                  new McpSchema.InternalError({
                    message: error instanceof Error ? error.message : String(error),
                  }),
              ),
            )
          : Effect.die(`unexpected batched tool ${name}`)) as never;
      const batch = yield* runToolBatch(
        {
          calls: [
            { name: "suite_wiki_search", arguments: { query: "x", suite: beta.slug } },
            { name: "suite_wiki_search", arguments: { query: "x" } },
          ],
        },
        {
          normalize: (name) => name,
          isKnown: (name) => name === "suite_wiki_search",
          isEnabled: () => true,
          isReadOnly: () => true,
        },
        invokeItem,
      );
      const block = batch.content[0]!;
      if (block.type !== "text") throw new Error("expected a text batch result");
      const items = (
        JSON.parse(block.text) as {
          results: Array<{ status: string; error?: string }>;
        }
      ).results;
      expect(items[0]).toMatchObject({
        status: "error",
        error: "A Suite thread can only use its own Suite; omit suite.",
      });
      expect(items[1]!.status).toBe("ok");
    }),
  );
});

it.effect("wiki off and wiki on with nothing compiled do not error for index and search", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const off = yield* suites.create({ title: "Off" });
      yield* seedWikiPage(sql, {
        suiteId: off.id,
        pageId: "page-off",
        slug: "old-page",
        title: "Old page",
        category: "overview",
        summary: "Compiled before the wiki was turned off.",
        body: "Old body.",
        updatedAt: "2026-01-01T00:00:00.000Z",
        compiledThrough: "2026-01-01T00:00:00.000Z",
      });

      const offIndex = (yield* invoke(
        wiki,
        off.coordinatorThreadId,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(offIndex.enabled).toBe(false);
      expect(offIndex.pages).toEqual([]);
      expect(offIndex.note).toContain("The wiki is off for this Suite.");
      expect(offIndex.note).toContain("suite_recall");

      const offSearch = (yield* invoke(wiki, off.coordinatorThreadId, "suite_wiki_search", {
        query: "old",
      })) as unknown as SuiteWikiSearchResult;
      expect(offSearch).toMatchObject({ enabled: false, results: [] });
      expect(offSearch.note).toContain("suite_memory_read");

      expect(
        yield* invoke(wiki, off.coordinatorThreadId, "suite_wiki_read", { slug: "old-page" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "The wiki is off for this Suite.",
      });

      const empty = yield* suites.create({ title: "Empty" });
      yield* enableWiki(sql, empty.id);
      const emptyIndex = (yield* invoke(
        wiki,
        empty.coordinatorThreadId,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(emptyIndex.enabled).toBe(true);
      expect(emptyIndex.pages.map((page) => page.slug)).toEqual(["standing-orders"]);
      expect(emptyIndex.note).toContain("No pages are compiled yet");
      expect(
        yield* invoke(wiki, empty.coordinatorThreadId, "suite_wiki_search", { query: "anything" }),
      ).toMatchObject({ enabled: true, results: [] });
    }),
  );
});

it.effect("an outside client reads a named Suite's wiki and must name one", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* seedAlphaWiki(sql, alpha.id);

      const index = (yield* invokeAs(wiki, externalScope(), "suite_wiki_index", {
        suite: alpha.slug,
      })) as unknown as SuiteWikiIndexResult;
      expect(index.pages.map((page) => page.slug)).toContain("merge-policy");
      const page = (yield* invokeAs(wiki, externalScope(), "suite_wiki_read", {
        suite: alpha.slug,
        slug: "merge-policy",
      })) as unknown as SuiteWikiReadResult;
      expect(page.citations[0]).toMatchObject({ quote: "Never merge on Fridays." });

      expect(yield* invokeAs(wiki, externalScope(), "suite_wiki_index", {})).toMatchObject({
        code: "invalid_request",
        message: "Pass suite: the Suite's slug, e.g. project-kcode.",
      });
      expect(
        yield* invokeAs(wiki, externalScope(), "suite_wiki_search", { query: "parser" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "Pass suite: the Suite's slug, e.g. project-kcode.",
      });
    }),
  );
});

const seedBetaParserWiki = (sql: SqlClient.SqlClient, suiteId: string) =>
  Effect.gen(function* () {
    yield* enableWiki(sql, suiteId);
    yield* seedWikiPage(sql, {
      suiteId,
      pageId: "page-beta-parser",
      slug: "parser-guide",
      title: "Parser guide",
      category: "runbooks",
      summary: "The parser handbook.",
      body: "The parser guide ships first.",
      revision: 1,
      updatedAt: "2026-02-02T00:00:00.000Z",
      compiledThrough: "2026-02-02T00:00:00.000Z",
    });
    yield* seedWikiClaim(sql, {
      claimId: "claim-beta-parser",
      suiteId,
      slug: "parser-guide",
      sourceKind: "memory",
      sourceRef: "parser-order",
      sourceAt: "2026-01-18T00:00:00.000Z",
      quote: "The parser guide ships first.",
      text: "The parser guide ships first.",
      pageId: "page-beta-parser",
      marker: "s1",
    });
  });

it.effect("Maestro searches every Suite's wiki together, tagged and ranked across Suites", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* seedAlphaWiki(sql, alpha.id);
      const beta = yield* suites.create({ title: "Beta" });
      yield* seedBetaParserWiki(sql, beta.id);
      const off = yield* suites.create({ title: "Off" });
      yield* seedWikiPage(sql, {
        suiteId: off.id,
        pageId: "page-off-parser",
        slug: "parser-off",
        title: "Parser off",
        category: "runbooks",
        summary: "The parser handbook.",
        body: "The parser guide ships first.",
        updatedAt: "2026-02-02T00:00:00.000Z",
        compiledThrough: "2026-02-02T00:00:00.000Z",
      });
      const archived = yield* suites.create({ title: "Archived" });
      yield* enableWiki(sql, archived.id);
      yield* seedWikiPage(sql, {
        suiteId: archived.id,
        pageId: "page-archived-parser",
        slug: "parser-archived",
        title: "Parser archived",
        category: "runbooks",
        summary: "The parser handbook.",
        body: "The parser guide ships first.",
        updatedAt: "2026-02-02T00:00:00.000Z",
        compiledThrough: "2026-02-02T00:00:00.000Z",
      });
      yield* suites.update({ suiteId: archived.id, archived: true });

      const searched = (yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_search", {
        query: "parser",
      })) as unknown as SuiteWikiSearchResult;
      expect(searched.enabled).toBe(true);
      expect(searched.results[0]).toMatchObject({
        slug: "parser-guide",
        suite: { slug: beta.slug, title: "Beta" },
      });
      expect(searched.results[1]).toMatchObject({
        slug: "parser-plan",
        suite: { slug: alpha.slug, title: "Alpha" },
      });
      expect(searched.results.map((hit) => hit.slug)).not.toContain("parser-off");
      expect(searched.results.map((hit) => hit.slug)).not.toContain("parser-archived");

      const bySlug = (yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_search", {
        suite: alpha.slug,
        query: "parser",
      })) as unknown as SuiteWikiSearchResult;
      expect(bySlug.results.length).toBeGreaterThan(0);
      expect(bySlug.results.every((hit) => hit.suite?.slug === alpha.slug)).toBe(true);
      expect(bySlug.results.map((hit) => hit.slug)).not.toContain("parser-guide");

      const byId = (yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_index", {
        suite: alpha.id,
      })) as unknown as SuiteWikiIndexResult;
      expect(byId.enabled).toBe(true);
      expect(byId.pages.map((page) => page.slug)).toContain("merge-policy");
      expect(byId.pages.map((page) => page.slug)).not.toContain("parser-guide");
      expect(byId.pages.every((page) => page.suite?.slug === alpha.slug)).toBe(true);
    }),
  );
});

it.effect("Maestro's all-Suites index keeps every Suite row inside the page bound", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* seedAlphaWiki(sql, alpha.id);
      const beta = yield* suites.create({ title: "Beta" });
      yield* seedBetaParserWiki(sql, beta.id);
      for (let index = 0; index < 28; index += 1) {
        yield* seedWikiPage(sql, {
          suiteId: beta.id,
          pageId: `page-beta-long-${index}`,
          slug: `beta-long-${index}`,
          title: `Beta long ${index}`,
          category: "runbooks",
          summary: "Long beta summary. ".repeat(14),
          body: "Long beta body.",
          updatedAt: "2026-02-02T00:00:00.000Z",
          compiledThrough: "2026-02-02T00:00:00.000Z",
        });
      }

      const index = (yield* invokeMaestro(
        wiki,
        maestroThreadId,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.enabled).toBe(true);
      expect(index.suites).toContainEqual(
        expect.objectContaining({
          slug: alpha.slug,
          title: "Alpha",
          pageCount: 4,
          pendingClaims: 1,
          openConflicts: 1,
        }),
      );
      expect(index.suites).toContainEqual(
        expect.objectContaining({ slug: beta.slug, title: "Beta", pageCount: 29 }),
      );
      expect(index.pages.length).toBeGreaterThan(0);
      expect(index.pages.every((page) => page.suite !== undefined)).toBe(true);
      expect(index.pages.map((page) => page.slug)).not.toContain("standing-orders");
      expect(index.omittedPages).toBeGreaterThan(0);
      expect(index.note).toContain("left out");
      expect(index.note).toContain("pass suite");
    }),
  );
});

it.effect("Maestro reads one Suite's page by suite and slug, and is refused without suite", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const beta = yield* suites.create({ title: "Beta" });
      yield* seedBetaParserWiki(sql, beta.id);
      const off = yield* suites.create({ title: "Off" });
      yield* seedWikiPage(sql, {
        suiteId: off.id,
        pageId: "page-off-read",
        slug: "parser-off",
        title: "Parser off",
        category: "runbooks",
        summary: "Off.",
        body: "The parser guide ships first.",
        updatedAt: "2026-02-02T00:00:00.000Z",
        compiledThrough: "2026-02-02T00:00:00.000Z",
      });

      const page = (yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_read", {
        suite: beta.slug,
        slug: "parser-guide",
      })) as unknown as SuiteWikiReadResult;
      expect(page.slug).toBe("parser-guide");
      expect(page.body).toContain("The parser guide ships first.");
      expect(page.citations).toContainEqual(
        expect.objectContaining({ marker: "s1", quote: "The parser guide ships first." }),
      );

      expect(
        yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_read", { slug: "parser-guide" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "Pass suite: the Suite's slug, e.g. project-kcode.",
      });
      expect(
        yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_read", {
          suite: "no-such-suite",
          slug: "parser-guide",
        }),
      ).toMatchObject({ code: "invalid_request", message: 'No Suite matches "no-such-suite".' });
      expect(
        yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_read", {
          suite: off.slug,
          slug: "parser-off",
        }),
      ).toMatchObject({ code: "invalid_request", message: "The wiki is off for this Suite." });
    }),
  );
});

it.effect("Maestro search and index succeed with enabled false when no Suite has a wiki on", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, wiki }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* suites.create({ title: "Alpha" });
      yield* seedWikiPage(sql, {
        suiteId: alpha.id,
        pageId: "page-alpha-off",
        slug: "parser-plan",
        title: "Parser plan",
        category: "architecture",
        summary: "Build order.",
        body: "The parser ships before the renderer.",
        updatedAt: "2026-02-02T00:00:00.000Z",
        compiledThrough: "2026-02-02T00:00:00.000Z",
      });

      const searched = (yield* invokeMaestro(wiki, maestroThreadId, "suite_wiki_search", {
        query: "parser",
      })) as unknown as SuiteWikiSearchResult;
      expect(searched.enabled).toBe(false);
      expect(searched.results).toEqual([]);
      expect(searched.note).toContain(
        "No Suite has a wiki turned on. Use maestro_recall for what Maestro itself remembers.",
      );

      const index = (yield* invokeMaestro(
        wiki,
        maestroThreadId,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.enabled).toBe(false);
      expect(index.pages).toEqual([]);
      expect(index.suites).toEqual([]);
      expect(index.note).toContain(
        "No Suite has a wiki turned on. Use maestro_recall for what Maestro itself remembers.",
      );
    }),
  );
});

it.effect(
  "Suite threads stay limited to their own wiki and Maestro reaches no private Suite store",
  () => {
    const member = ThreadId.make("thread:alpha-member");
    const outside = ThreadId.make("thread:outside-wiki");
    const harness = makeHarness({
      threads: [
        { id: member, projectId: ProjectId.make("project:one"), title: "Member" },
        { id: outside, projectId: ProjectId.make("project:three"), title: "Outside" },
      ],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, wiki, memory, artifacts, commitments }) {
        const sql = yield* SqlClient.SqlClient;
        const alpha = yield* suites.create({ title: "Alpha" });
        yield* seedAlphaWiki(sql, alpha.id);
        const beta = yield* suites.create({ title: "Beta" });
        yield* seedBetaParserWiki(sql, beta.id);
        yield* suites.addThread({
          suiteId: alpha.id,
          threadId: member,
          title: "Member",
          source: "adopted",
        });

        expect(
          yield* invoke(wiki, alpha.coordinatorThreadId, "suite_wiki_index", { suite: beta.slug }),
        ).toMatchObject({
          code: "invalid_request",
          message: "A Suite thread can only use its own Suite; omit suite.",
        });
        expect(
          yield* invoke(wiki, member, "suite_wiki_search", { suite: beta.slug, query: "parser" }),
        ).toMatchObject({
          code: "invalid_request",
          message: "A Suite thread can only use its own Suite; omit suite.",
        });
        const memberSearch = (yield* invoke(wiki, member, "suite_wiki_search", {
          query: "parser",
        })) as unknown as SuiteWikiSearchResult;
        expect(memberSearch.results.map((hit) => hit.slug)).toContain("parser-plan");
        expect(memberSearch.results.map((hit) => hit.slug)).not.toContain("parser-guide");

        for (const [name, params] of [
          ["suite_wiki_index", {}],
          ["suite_wiki_read", { slug: "merge-policy" }],
          ["suite_wiki_search", { query: "parser" }],
        ] as const) {
          expect(yield* invoke(wiki, outside, name, params)).toMatchObject({
            code: "capability_denied",
            message: "This tool is only available to threads in a Suite.",
          });
        }
        expect(
          yield* invokeAs(wiki, linkedScopeFor(linkSessionId), "suite_wiki_index", {}),
        ).toMatchObject({ code: "thread_credential_required" });

        expect(
          yield* invokeMaestro(memory, maestroThreadId, "suite_memory_search", { query: "parser" }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
        expect(
          yield* invokeMaestro(artifacts, maestroThreadId, "suite_artifact_search", {
            query: "parser",
          }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
        expect(
          yield* invokeMaestro(commitments, maestroThreadId, "suite_recall", { query: "parser" }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }),
    );
  },
);

const mirroredWikiPages: SuiteMirror.SuiteSyncWikiSnapshot["pages"] = [
  {
    pageId: "standing-orders",
    slug: "standing-orders",
    title: "Standing orders",
    category: "overview",
    summary: "Every owner decision, verbatim.",
    revision: 0,
    updatedAt: "2026-01-15T00:00:00.000Z",
    sourceCount: 1,
    generated: true,
    body: "# Standing orders\n\n- Never merge on Fridays.",
    compiledThrough: "",
    updatedBy: "server",
    citations: [],
    linksTo: [],
    linkedFrom: [],
  },
  {
    pageId: "page-merge",
    slug: "merge-policy",
    title: "Merge policy",
    category: "decisions",
    summary: "When merging is allowed.",
    revision: 2,
    updatedAt: "2026-02-01T00:00:00.000Z",
    sourceCount: 2,
    generated: false,
    body: [
      "Never merge on Fridays. [^s1]",
      "",
      "> [!conflict] Sources disagree",
      '> "Never merge on Fridays." [^s1]',
      '> "Merging on Tuesdays is fine." [^s2]',
      "",
      "See [[release-date]].",
    ].join("\n"),
    compiledThrough: "2026-02-01T00:00:00.000Z",
    updatedBy: "seed",
    citations: [
      {
        marker: "s1",
        claimId: "claim-merge-1",
        sourceKind: "memory",
        sourceRef: "merge-day",
        sourceVersion: "v1",
        sourceOrigin: "owner",
        sourceAt: "2026-01-15T00:00:00.000Z",
        unit: null,
        quote: "Never merge on Fridays.",
        text: "Never merge on Fridays.",
        quoteState: "valid",
      },
      {
        marker: "s2",
        claimId: "claim-merge-2",
        sourceKind: "artifact",
        sourceRef: "plan.md",
        sourceVersion: "v1",
        sourceOrigin: "member",
        sourceAt: "2026-01-20T00:00:00.000Z",
        unit: null,
        quote: "Merging on Tuesdays is fine.",
        text: "Merging on Tuesdays is fine.",
        quoteState: "valid",
      },
    ],
    linksTo: ["release-date"],
    linkedFrom: [],
  },
  {
    pageId: "page-release",
    slug: "release-date",
    title: "Release",
    category: "decisions",
    summary: "Release notes.",
    revision: 1,
    updatedAt: "2026-01-05T00:00:00.000Z",
    sourceCount: 1,
    generated: false,
    body: "See the checklist.",
    compiledThrough: "2026-01-05T00:00:00.000Z",
    updatedBy: "seed",
    citations: [
      {
        marker: "s1",
        claimId: "claim-release-1",
        sourceKind: "report",
        sourceRef: "message-1",
        sourceVersion: "v1",
        sourceOrigin: "member",
        sourceAt: "2026-01-06T00:00:00.000Z",
        unit: null,
        quote: "Ships on the fourteenth of June.",
        text: "The release ships in June.",
        quoteState: "valid",
      },
    ],
    linksTo: [],
    linkedFrom: ["merge-policy"],
  },
  {
    pageId: "page-parser",
    slug: "parser-plan",
    title: "Parser plan",
    category: "architecture",
    summary: "Build order.",
    revision: 1,
    updatedAt: "2026-01-10T00:00:00.000Z",
    sourceCount: 0,
    generated: false,
    body: "The parser ships before the renderer.",
    compiledThrough: "2026-01-10T00:00:00.000Z",
    updatedBy: "seed",
    citations: [],
    linksTo: [],
    linkedFrom: [],
  },
];

const mirroredWikiSnapshot: SuiteMirror.SuiteSyncWikiSnapshot = {
  enabled: true,
  compiledThrough: "2026-02-01T00:00:00.000Z",
  pendingClaims: 1,
  openConflicts: 1,
  categories: categoryCounts(mirroredWikiPages),
  pages: mirroredWikiPages,
  omittedPages: 0,
};

it.effect("a mirror member reads the wiki copy its home machine sent, once it arrives", () => {
  const mirrorThread = ThreadId.make("thread:mirror-wiki");
  const harness = makeHarness({
    threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ wiki, mirror }) {
      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: SuiteId.make("suite:remote-wiki"),
          suiteTitle: "Remote work",
          threadIds: [mirrorThread],
          artifacts: [],
          waitMs: 0,
        },
        linkSessionId,
      );

      for (const [name, params] of [
        ["suite_wiki_index", {}],
        ["suite_wiki_read", { slug: "merge-policy" }],
        ["suite_wiki_search", { query: "parser" }],
      ] as const) {
        expect(yield* invoke(wiki, mirrorThread, name, params)).toMatchObject({
          code: "invalid_request",
          message: WIKI_NOT_SHARED,
        });
      }

      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: SuiteId.make("suite:remote-wiki"),
          suiteTitle: "Remote work",
          threadIds: [mirrorThread],
          artifacts: [],
          wiki: { stamp: "wiki:one", snapshot: mirroredWikiSnapshot },
          waitMs: 0,
        },
        linkSessionId,
      );

      const index = (yield* invoke(
        wiki,
        mirrorThread,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.enabled).toBe(true);
      expect(index.compiledThrough).toBe("2026-02-01T00:00:00.000Z");
      expect(index.pendingClaims).toBe(1);
      expect(index.openConflicts).toBe(1);
      expect(index.categories).toContainEqual({ category: "decisions", count: 2 });
      expect(index.pages.map((page) => page.slug)).toContain("merge-policy");

      const page = (yield* invoke(wiki, mirrorThread, "suite_wiki_read", {
        slug: "merge-policy",
      })) as unknown as SuiteWikiReadResult;
      expect(page).toMatchObject({
        slug: "merge-policy",
        title: "Merge policy",
        category: "decisions",
        revision: 2,
        compiledThrough: "2026-02-01T00:00:00.000Z",
      });
      expect(page.body).toContain("Never merge on Fridays.");
      expect(page.citations).toContainEqual(
        expect.objectContaining({
          marker: "s1",
          quote: "Never merge on Fridays.",
          sourceKind: "memory",
          sourceRef: "merge-day",
          sourceOrigin: "owner",
        }),
      );
      expect(page.conflicts).toHaveLength(1);
      expect(page.linksTo).toContain("release-date");

      const byQuote = (yield* invoke(wiki, mirrorThread, "suite_wiki_search", {
        query: "fourteenth",
      })) as unknown as SuiteWikiSearchResult;
      expect(byQuote.results.map((hit) => hit.slug)).toEqual(["release-date"]);
      expect(byQuote.results[0]!.citations).toContainEqual(
        expect.objectContaining({ marker: "s1", quote: "Ships on the fourteenth of June." }),
      );

      const byFriday = (yield* invoke(wiki, mirrorThread, "suite_wiki_search", {
        query: "friday",
      })) as unknown as SuiteWikiSearchResult;
      expect(byFriday.results.map((hit) => hit.slug)).toContain("standing-orders");

      expect(
        yield* invoke(wiki, mirrorThread, "suite_wiki_read", { slug: "no-such-page" }),
      ).toMatchObject({ code: "invalid_request", message: "No wiki page with that name." });
      expect(
        yield* invoke(wiki, mirrorThread, "suite_wiki_index", { suite: "some-other-suite" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "A Suite thread can only use its own Suite; omit suite.",
      });
    }),
  );
});

it.effect("a mirror member of one Suite cannot read another Suite's mirrored wiki", () => {
  const betaThread = ThreadId.make("thread:mirror-wiki-beta");
  const harness = makeHarness({
    threads: [{ id: betaThread, projectId: ProjectId.make("project:one"), title: "Remote beta" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ wiki, mirror }) {
      const betaPages = mirroredWikiPages.slice(0, 1);
      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: SuiteId.make("suite:remote-beta"),
          suiteTitle: "Beta remote",
          threadIds: [betaThread],
          artifacts: [],
          wiki: {
            stamp: "wiki:beta",
            snapshot: {
              enabled: true,
              compiledThrough: null,
              pendingClaims: 0,
              openConflicts: 0,
              categories: categoryCounts(betaPages),
              pages: betaPages,
              omittedPages: 0,
            },
          },
          waitMs: 0,
        },
        linkSessionId,
      );

      expect(
        yield* invoke(wiki, betaThread, "suite_wiki_read", { slug: "merge-policy" }),
      ).toMatchObject({ code: "invalid_request", message: "No wiki page with that name." });
      const index = (yield* invoke(
        wiki,
        betaThread,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.pages.map((page) => page.slug)).toEqual(["standing-orders"]);
    }),
  );
});

it.effect("a mirrored wiki that is off answers like the local off case", () => {
  const mirrorThread = ThreadId.make("thread:mirror-wiki-off");
  const harness = makeHarness({
    threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote off" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ wiki, mirror }) {
      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: SuiteId.make("suite:remote-off"),
          suiteTitle: "Remote off",
          threadIds: [mirrorThread],
          artifacts: [],
          wiki: {
            stamp: "wiki:off",
            snapshot: {
              enabled: false,
              compiledThrough: null,
              pendingClaims: 0,
              openConflicts: 0,
              categories: [],
              pages: [],
              omittedPages: 0,
            },
          },
          waitMs: 0,
        },
        linkSessionId,
      );

      const index = (yield* invoke(
        wiki,
        mirrorThread,
        "suite_wiki_index",
        {},
      )) as unknown as SuiteWikiIndexResult;
      expect(index.enabled).toBe(false);
      expect(index.pages).toEqual([]);
      expect(index.note).toContain("The wiki is off for this Suite.");

      const search = (yield* invoke(wiki, mirrorThread, "suite_wiki_search", {
        query: "anything",
      })) as unknown as SuiteWikiSearchResult;
      expect(search).toMatchObject({ enabled: false, results: [] });

      expect(
        yield* invoke(wiki, mirrorThread, "suite_wiki_read", { slug: "merge-policy" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "The wiki is off for this Suite.",
      });
    }),
  );
});

interface Recalled {
  readonly results: ReadonlyArray<{
    readonly source: string;
    readonly ref: string;
    readonly snippet: string;
    readonly origin?: string;
  }>;
  readonly note?: string;
}

const seedFridayRecall = (suites: SuiteService.SuiteService["Service"]) =>
  Effect.gen(function* () {
    const alpha = yield* suites.create({ title: "Alpha" });
    yield* suites.writeMemory({
      suiteId: alpha.id,
      key: "no-friday",
      text: "Never merge on a Friday.",
      kind: "preference",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    yield* suites.writeMemory({
      suiteId: alpha.id,
      key: "status-friday",
      text: "Thread A merged on a Friday.",
      kind: "thread",
      threadId: alpha.coordinatorThreadId,
      updatedAt: "2026-01-05T00:00:00.000Z",
    });
    yield* suites.writeArtifact({
      suiteId: alpha.id,
      name: "plan.md",
      content: "# Plan\n\nNever deploy on a Friday.",
    });
    return alpha;
  });

it.effect(
  "coordinator recall puts a wiki hit after the owner's decision and before other memory and an Artifact, and a local member gets the same",
  () => {
    const member = ThreadId.make("thread:alpha-member");
    const harness = makeHarness({
      threads: [{ id: member, projectId: ProjectId.make("project:one"), title: "Member" }],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, commitments }) {
        const sql = yield* SqlClient.SqlClient;
        const alpha = yield* seedFridayRecall(suites);
        yield* seedAlphaWiki(sql, alpha.id);

        const recalled = (yield* invoke(commitments, alpha.coordinatorThreadId, "suite_recall", {
          query: "friday",
        })) as unknown as Recalled;
        expect(recalled.results[0]).toMatchObject({
          source: "memory",
          ref: "no-friday",
          origin: "owner",
        });
        expect(recalled.results[1]).toMatchObject({ source: "wiki", ref: "merge-policy" });
        const refs = recalled.results.map((hit) => hit.ref);
        expect(refs).not.toContain("standing-orders");
        expect(refs.indexOf("status-friday")).toBeGreaterThan(1);
        expect(refs.indexOf("plan.md")).toBeGreaterThan(1);
        expect(recalled.note).toContain("compiled record");
        expect(recalled.note).toContain("suite_wiki_read");

        yield* suites.addThread({
          suiteId: alpha.id,
          threadId: member,
          title: "Member",
          source: "adopted",
        });
        const memberRecalled = (yield* invoke(commitments, member, "suite_recall", {
          query: "friday",
        })) as unknown as Recalled;
        expect(memberRecalled.results[0]).toMatchObject({
          source: "memory",
          ref: "no-friday",
          origin: "owner",
        });
        expect(memberRecalled.results[1]).toMatchObject({ source: "wiki", ref: "merge-policy" });
        expect(memberRecalled.results.map((hit) => hit.ref)).toContain("status-friday");
        expect(memberRecalled.results.map((hit) => hit.ref)).toContain("plan.md");
        expect(memberRecalled.note).toContain("suite_wiki_read");
      }),
    );
  },
);

const mirrorRecallSync = (
  mirrorThread: ThreadId,
  withWiki: boolean,
): SuiteMirror.SuiteSyncInput => ({
  homeEnvironmentId: linkedEnvironmentId,
  suiteId: SuiteId.make("suite:remote-recall"),
  suiteTitle: "Remote work",
  threadIds: [mirrorThread],
  artifacts: [{ name: "plan.md", revision: 1 }],
  contents: [
    {
      name: "plan.md",
      revision: 1,
      content: "# Plan\n\nNever deploy on a Friday.",
      updatedAt: "2026-01-02T00:00:00.000Z",
    },
  ],
  memory: {
    stamp: "stamp:one",
    entries: [
      {
        key: "no-friday",
        text: "Never merge on a Friday.",
        kind: "preference",
        origin: "owner",
        updatedAt: "2026-01-01T00:00:00.000Z",
        updatedByThreadId: null,
      },
      {
        key: "status-friday",
        text: "Thread A merged on a Friday.",
        kind: "fact",
        origin: "coordinator",
        updatedAt: "2026-01-05T00:00:00.000Z",
        updatedByThreadId: null,
      },
    ],
  },
  ...(withWiki ? { wiki: { stamp: "wiki:one", snapshot: mirroredWikiSnapshot } } : {}),
  waitMs: 0,
});

it.effect(
  "a mirror member recalls owner memory, wiki, memory and an Artifact, with no commitments",
  () => {
    const mirrorThread = ThreadId.make("thread:mirror-recall");
    const harness = makeHarness({
      threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ commitments, mirror }) {
        yield* mirror.sync(mirrorRecallSync(mirrorThread, true), linkSessionId);

        const recalled = (yield* invoke(commitments, mirrorThread, "suite_recall", {
          query: "friday",
        })) as unknown as Recalled;
        expect(recalled.results[0]).toMatchObject({
          source: "memory",
          ref: "no-friday",
          origin: "owner",
        });
        expect(recalled.results[1]).toMatchObject({ source: "wiki", ref: "merge-policy" });
        const refs = recalled.results.map((hit) => hit.ref);
        expect(refs).not.toContain("standing-orders");
        expect(refs.indexOf("status-friday")).toBeGreaterThan(1);
        expect(refs.indexOf("plan.md")).toBeGreaterThan(1);
        expect(recalled.results.every((hit) => hit.source !== "commitment")).toBe(true);
        expect(recalled.results.every((hit) => hit.source !== "archive")).toBe(true);
        expect(recalled.note).toContain("stay on the Suite's own machine");
        expect(recalled.note).toContain("suite_wiki_read");
      }),
    );
  },
);

it.effect(
  "a mirror member with no wiki copy yet still recalls memory and Artifacts, with the not-arrived note",
  () => {
    const mirrorThread = ThreadId.make("thread:mirror-recall-no-wiki");
    const harness = makeHarness({
      threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ commitments, mirror }) {
        yield* mirror.sync(mirrorRecallSync(mirrorThread, false), linkSessionId);

        const recalled = (yield* invoke(commitments, mirrorThread, "suite_recall", {
          query: "friday",
        })) as unknown as Recalled;
        const refs = recalled.results.map((hit) => hit.ref);
        expect(refs).toContain("no-friday");
        expect(refs).toContain("status-friday");
        expect(refs).toContain("plan.md");
        expect(recalled.results.every((hit) => hit.source !== "wiki")).toBe(true);
        expect(recalled.note).toContain("wiki copy has not arrived");
      }),
    );
  },
);

it.effect("recall fails when the wiki search fails for a reason other than no copy yet", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, commitments }) {
      const sql = yield* SqlClient.SqlClient;
      const alpha = yield* seedFridayRecall(suites);
      yield* seedAlphaWiki(sql, alpha.id);
      yield* sql`ALTER TABLE wiki_claims RENAME COLUMN marker TO marker_old`;

      expect(
        yield* invoke(commitments, alpha.coordinatorThreadId, "suite_recall", {
          query: "friday",
        }),
      ).toMatchObject({
        code: "orchestration_error",
        message: "Could not read the wiki pages.",
      });
    }),
  );
});

it.effect(
  "a mirror member with no memory copy yet still recalls wiki and Artifacts, with the memory note",
  () => {
    const mirrorThread = ThreadId.make("thread:mirror-recall-no-memory");
    const harness = makeHarness({
      threads: [{ id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" }],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ commitments, mirror }) {
        yield* mirror.sync(
          {
            homeEnvironmentId: linkedEnvironmentId,
            suiteId: SuiteId.make("suite:remote-recall-no-memory"),
            suiteTitle: "Remote work",
            threadIds: [mirrorThread],
            artifacts: [{ name: "plan.md", revision: 1 }],
            contents: [
              {
                name: "plan.md",
                revision: 1,
                content: "# Plan\n\nNever deploy on a Friday.",
                updatedAt: "2026-01-02T00:00:00.000Z",
              },
            ],
            wiki: { stamp: "wiki:one", snapshot: mirroredWikiSnapshot },
            waitMs: 0,
          },
          linkSessionId,
        );

        const recalled = (yield* invoke(commitments, mirrorThread, "suite_recall", {
          query: "friday",
        })) as unknown as Recalled;
        const refs = recalled.results.map((hit) => hit.ref);
        expect(refs).toContain("merge-policy");
        expect(refs).toContain("plan.md");
        expect(recalled.results.every((hit) => hit.source !== "memory")).toBe(true);
        expect(recalled.note).toContain("no copy of the Suite's memory yet");
      }),
    );
  },
);

it.effect(
  "maestro_recall ranks Maestro memory first, then tagged wiki hits, then archive and checkpoints",
  () => {
    const harness = makeHarness({
      threads: [
        {
          id: maestroThreadId,
          projectId: MAESTRO_PROJECT_ID,
          title: MAESTRO_THREAD_TITLE,
        },
      ],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, maestroMemory }) {
        const sql = yield* SqlClient.SqlClient;
        const alpha = yield* seedFridayRecall(suites);
        yield* seedAlphaWiki(sql, alpha.id);
        yield* suites.writeMemory({
          suiteId: alpha.id,
          key: "friday-owner",
          text: "Friday owner decision.",
          kind: "preference",
          origin: "owner",
          threadId: alpha.coordinatorThreadId,
          updatedAt: "2026-01-02T00:00:00.000Z",
        });
        const beta = yield* suites.create({ title: "Beta" });
        yield* enableWiki(sql, beta.id);
        for (let index = 0; index < 4; index += 1) {
          yield* seedWikiPage(sql, {
            suiteId: beta.id,
            pageId: `page-beta-friday-${index}`,
            slug: `friday-beta-${index}`,
            title: `Friday beta ${index}`,
            category: "decisions",
            summary: "Friday beta summary.",
            body: "Friday beta body.",
            updatedAt: "2026-02-02T00:00:00.000Z",
            compiledThrough: "2026-02-02T00:00:00.000Z",
          });
        }
        yield* invokeMaestro(maestroMemory, maestroThreadId, "maestro_memory_write", {
          key: "pref-friday",
          text: "Never merge on a Friday.",
          kind: "preference",
        });
        yield* sql`
        INSERT INTO memory_archive (
          archive_id, scope_id, suite_id, run_id, key, text, kind, origin, updated_at,
          updated_by_thread_id, reason, replaced_by, archived_at
        ) VALUES (
          'archive-maestro-1', 'maestro', NULL, 'run-1', 'old-release', 'The Friday release slipped.',
          'fact', NULL, '2026-11-01T00:00:00.000Z', NULL, 'archive: stale', NULL,
          '2026-12-01T04:00:00.000Z'
        )
      `;
        yield* sql`
        INSERT INTO coordinator_rollovers (
          thread_id, local_date, scope_id, state, epoch, claimed_at, checkpoint_json
        ) VALUES (
          'thread:maestro', '2026-11-30', 'maestro', 'ready', 0, '2026-11-30T23:00:00.000Z',
          ${JSON.stringify({
            ledger: [{ quote: "We ship on Friday again.", gloss: "Owner plan." }],
            direction: "Friday release.",
          })}
        )
      `;

        const recalled = (yield* invokeMaestro(maestroMemory, maestroThreadId, "maestro_recall", {
          query: "friday",
        })) as unknown as { readonly text: string };
        const lines = recalled.text.split("\n");
        expect(lines[0]).toContain("[preference] pref-friday");
        expect(lines[1]).toContain("[wiki] beta:friday-beta-0:");
        expect(lines[1]).toContain("Beta / Friday beta 0:");
        expect(recalled.text).toContain("[wiki] alpha:merge-policy:");
        expect(recalled.text).toContain("Alpha / Merge policy:");
        const wikiLines = lines.filter((line) => line.startsWith("[wiki]"));
        expect(wikiLines.length).toBe(5);
        expect(recalled.text).not.toContain("standing-orders");
        expect(recalled.text.indexOf("[archived fact] old-release")).toBeGreaterThan(
          recalled.text.indexOf("[wiki]"),
        );
        expect(recalled.text.indexOf('"We ship on Friday again."')).toBeGreaterThan(
          recalled.text.indexOf("[wiki]"),
        );
        expect(recalled.text).toContain("Read a wiki page with suite_wiki_read {suite, slug}.");

        yield* sql`ALTER TABLE wiki_claims RENAME COLUMN marker TO marker_old`;
        expect(
          yield* invokeMaestro(maestroMemory, maestroThreadId, "maestro_recall", {
            query: "friday",
          }),
        ).toMatchObject({
          code: "orchestration_error",
          message: "Could not read the wiki pages.",
        });
      }),
    );
  },
);

it.effect("wiki off recall works with no wiki hits and no wiki note", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, commitments }) {
      const alpha = yield* seedFridayRecall(suites);

      const recalled = (yield* invoke(commitments, alpha.coordinatorThreadId, "suite_recall", {
        query: "friday",
      })) as unknown as Recalled;
      expect(recalled.results.map((hit) => hit.ref)).toContain("no-friday");
      expect(recalled.results.map((hit) => hit.ref)).toContain("plan.md");
      expect(recalled.results.every((hit) => hit.source !== "wiki")).toBe(true);
      expect(recalled.note ?? "").not.toContain("suite_wiki_read");
      expect(recalled.note ?? "").not.toContain("compiled record");
    }),
  );
});

it.effect(
  "recall never returns another Suite's wiki, memory or Artifact, and a thread in no Suite is refused",
  () => {
    const outside = ThreadId.make("thread:outside");
    const harness = makeHarness({
      threads: [{ id: outside, projectId: ProjectId.make("project:one"), title: "Outside" }],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, commitments }) {
        const sql = yield* SqlClient.SqlClient;
        const alpha = yield* seedFridayRecall(suites);
        yield* seedAlphaWiki(sql, alpha.id);

        const beta = yield* suites.create({ title: "Beta" });
        yield* enableWiki(sql, beta.id);
        yield* seedWikiPage(sql, {
          suiteId: beta.id,
          pageId: "page-beta-friday",
          slug: "beta-secret",
          title: "Beta secret",
          category: "decisions",
          summary: "Beta only.",
          body: "Beta merges on Friday.",
          updatedAt: "2026-02-01T00:00:00.000Z",
          compiledThrough: "2026-02-01T00:00:00.000Z",
        });
        yield* suites.writeMemory({
          suiteId: beta.id,
          key: "beta-friday",
          text: "Beta merges on a Friday.",
          threadId: beta.coordinatorThreadId,
          updatedAt: "2026-01-03T00:00:00.000Z",
        });
        yield* suites.writeArtifact({
          suiteId: beta.id,
          name: "beta-plan.md",
          content: "Beta Friday plan.",
        });

        const alphaRecalled = (yield* invoke(
          commitments,
          alpha.coordinatorThreadId,
          "suite_recall",
          {
            query: "friday",
          },
        )) as unknown as Recalled;
        const alphaRefs = alphaRecalled.results.map((hit) => hit.ref);
        expect(alphaRefs).toContain("merge-policy");
        expect(alphaRefs).not.toContain("beta-secret");
        expect(alphaRefs).not.toContain("beta-friday");
        expect(alphaRefs).not.toContain("beta-plan.md");

        const betaRecalled = (yield* invoke(commitments, beta.coordinatorThreadId, "suite_recall", {
          query: "friday",
        })) as unknown as Recalled;
        const betaRefs = betaRecalled.results.map((hit) => hit.ref);
        expect(betaRefs).toContain("beta-secret");
        expect(betaRefs).toContain("beta-friday");
        expect(betaRefs).toContain("beta-plan.md");
        expect(betaRefs).not.toContain("merge-policy");
        expect(betaRefs).not.toContain("no-friday");
        expect(betaRefs).not.toContain("plan.md");

        expect(
          yield* invoke(commitments, outside, "suite_recall", { query: "friday" }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }),
    );
  },
);

it.effect(
  "a Suite searches its artifacts by name and content, for its coordinator, a member, a mirror and an outside client",
  () => {
    const member = ThreadId.make("thread:search-member");
    const mirrorThread = ThreadId.make("thread:search-mirror");
    const outside = ThreadId.make("thread:search-outside");
    const harness = makeHarness({
      threads: [
        { id: member, projectId: ProjectId.make("project:one"), title: "Member" },
        { id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" },
        { id: outside, projectId: ProjectId.make("project:one"), title: "Outside" },
      ],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, artifacts, mirror }) {
        const alpha = yield* suites.create({ title: "Alpha" });
        const beta = yield* suites.create({ title: "Beta" });
        yield* suites.addThread({
          suiteId: alpha.id,
          threadId: member,
          title: "Member",
          source: "adopted",
        });
        yield* suites.writeArtifact({
          suiteId: alpha.id,
          name: "release-plan.md",
          content: "# Plan\n\nShip steps.",
        });
        yield* suites.writeArtifact({
          suiteId: alpha.id,
          name: "plan.md",
          content: "# Plan\n\n## Release\n\nThe release ships on Friday.\nA second release line.",
        });
        yield* suites.writeArtifact({
          suiteId: alpha.id,
          name: "notes.md",
          content: "A release note.",
        });
        yield* suites.writeArtifact({
          suiteId: beta.id,
          name: "beta-release.md",
          content: "Beta release secret.",
        });

        const searched = (yield* invoke(
          artifacts,
          alpha.coordinatorThreadId,
          "suite_artifact_search",
          {
            query: "release",
          },
        )) as unknown as SuiteArtifactSearchResult;
        expect(searched.artifacts.map((hit) => hit.name)).toEqual([
          "release-plan.md",
          "plan.md",
          "notes.md",
        ]);
        expect(searched.artifacts[0]).toMatchObject({
          name: "release-plan.md",
          revision: 1,
          matches: [],
        });
        expect(searched.artifacts[1]?.matches[0]).toMatchObject({ line: 3, heading: "Release" });
        expect(searched.artifacts[1]?.matches[1]).toMatchObject({ line: 5, heading: "Release" });
        expect(searched.artifacts[1]?.matches[1]?.excerpt).toContain(
          "The release ships on Friday.",
        );
        expect(searched.artifacts[1]?.matches[2]).toMatchObject({ line: 6, heading: "Release" });

        const memberSearched = (yield* invoke(artifacts, member, "suite_artifact_search", {
          query: "release",
        })) as unknown as SuiteArtifactSearchResult;
        expect(memberSearched.artifacts.map((hit) => hit.name)).toEqual([
          "release-plan.md",
          "plan.md",
          "notes.md",
        ]);

        const betaSearched = (yield* invoke(
          artifacts,
          beta.coordinatorThreadId,
          "suite_artifact_search",
          {
            query: "release",
          },
        )) as unknown as SuiteArtifactSearchResult;
        expect(betaSearched.artifacts.map((hit) => hit.name)).toEqual(["beta-release.md"]);

        expect(
          yield* invoke(artifacts, alpha.coordinatorThreadId, "suite_artifact_search", {
            query: "release",
            suite: beta.slug,
          }),
        ).toMatchObject({
          code: "invalid_request",
          message: "A Suite thread can only use its own Suite; omit suite.",
        });
        expect(
          yield* invoke(artifacts, outside, "suite_artifact_search", { query: "release" }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });

        const externalSearched = (yield* invokeAs(
          artifacts,
          externalScope(),
          "suite_artifact_search",
          { query: "release", suite: alpha.slug },
        )) as unknown as SuiteArtifactSearchResult;
        expect(externalSearched.artifacts.map((hit) => hit.name)).toEqual([
          "release-plan.md",
          "plan.md",
          "notes.md",
        ]);
        expect(
          yield* invokeAs(artifacts, externalScope(), "suite_artifact_search", {
            query: "release",
          }),
        ).toMatchObject({
          code: "invalid_request",
          message: "Pass suite: the Suite's slug, e.g. project-kcode.",
        });

        yield* mirror.sync(
          {
            homeEnvironmentId: linkedEnvironmentId,
            suiteId: SuiteId.make("suite:remote-artifact-search"),
            suiteTitle: "Remote work",
            threadIds: [mirrorThread],
            artifacts: [{ name: "plan.md", revision: 3 }],
            contents: [
              {
                name: "plan.md",
                revision: 3,
                content: "# Plan\n\n## Release\n\nMirror release ships.",
                updatedAt: "2026-01-01T00:00:00.000Z",
              },
            ],
            waitMs: 0,
          },
          linkSessionId,
        );
        const mirrorSearched = (yield* invoke(artifacts, mirrorThread, "suite_artifact_search", {
          query: "release",
        })) as unknown as SuiteArtifactSearchResult;
        expect(mirrorSearched.artifacts.map((hit) => hit.name)).toEqual(["plan.md"]);
        expect(mirrorSearched.artifacts[0]).toMatchObject({ revision: 3 });
        expect(mirrorSearched.artifacts[0]?.matches[0]).toMatchObject({
          line: 3,
          heading: "Release",
        });
        expect(mirrorSearched.artifacts[0]?.matches[1]).toMatchObject({
          line: 5,
          heading: "Release",
        });
        expect(mirrorSearched.artifacts[0]?.matches[1]?.excerpt).toContain("Mirror release ships.");

        expect(
          yield* invoke(artifacts, alpha.coordinatorThreadId, "suite_artifact_search", {
            query: "kubernetes",
          }),
        ).toEqual({ artifacts: [] });
      }),
    );
  },
);

it.effect(
  "a Suite searches its memory with the user's decisions first, for its coordinator, a member, a mirror and an outside client",
  () => {
    const member = ThreadId.make("thread:memory-search-member");
    const mirrorThread = ThreadId.make("thread:memory-search-mirror");
    const legacyThread = ThreadId.make("thread:memory-search-legacy");
    const outside = ThreadId.make("thread:memory-search-outside");
    const harness = makeHarness({
      threads: [
        { id: member, projectId: ProjectId.make("project:one"), title: "Member" },
        { id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" },
        { id: legacyThread, projectId: ProjectId.make("project:one"), title: "Legacy remote" },
        { id: outside, projectId: ProjectId.make("project:one"), title: "Outside" },
      ],
    });
    return harness.run(
      Effect.fnUntraced(function* ({ suites, memory, mirror }) {
        const alpha = yield* suites.create({ title: "Alpha" });
        const beta = yield* suites.create({ title: "Beta" });
        yield* suites.addThread({
          suiteId: alpha.id,
          threadId: member,
          title: "Member",
          source: "adopted",
        });
        yield* suites.writeMemory({
          suiteId: alpha.id,
          key: "no-friday",
          text: "Never merge on a Friday.",
          kind: "preference",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        yield* suites.writeMemory({
          suiteId: alpha.id,
          key: "status-friday",
          text: "Thread A merged on a Friday.",
          kind: "thread",
          threadId: alpha.coordinatorThreadId,
          updatedAt: "2026-01-05T00:00:00.000Z",
        });
        yield* suites.writeMemory({
          suiteId: alpha.id,
          key: "ship-window",
          text: "The date of the release is set.",
        });
        yield* suites.writeMemory({
          suiteId: beta.id,
          key: "beta-friday",
          text: "Beta merges on a Friday.",
          threadId: beta.coordinatorThreadId,
        });

        const searched = (yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_search", {
          query: "friday",
        })) as unknown as SuiteMemorySearchResult;
        expect(searched.entries.map((entry) => entry.key)).toEqual(["no-friday", "status-friday"]);
        expect(searched.entries[0]).toMatchObject({ key: "no-friday", origin: "owner" });
        expect(searched.entries[1]).toMatchObject({
          key: "status-friday",
          updatedByThreadId: alpha.coordinatorThreadId,
        });
        expect(searched.note).toContain("Archived entries and daily checkpoints");
        expect(searched.note).toContain("suite_recall");

        const memberSearched = (yield* invoke(memory, member, "suite_memory_search", {
          query: "friday",
        })) as unknown as SuiteMemorySearchResult;
        expect(memberSearched.entries.map((entry) => entry.key)).toEqual([
          "no-friday",
          "status-friday",
        ]);

        const scatteredWords = (yield* invoke(
          memory,
          alpha.coordinatorThreadId,
          "suite_memory_search",
          {
            query: "release date",
          },
        )) as unknown as SuiteMemorySearchResult;
        expect(scatteredWords.entries.map((entry) => entry.key)).toEqual(["ship-window"]);

        const reversedWords = (yield* invoke(
          memory,
          alpha.coordinatorThreadId,
          "suite_memory_search",
          {
            query: "merge never",
          },
        )) as unknown as SuiteMemorySearchResult;
        expect(reversedWords.entries.map((entry) => entry.key)).toEqual([
          "no-friday",
          "status-friday",
        ]);

        const betaSearched = (yield* invoke(
          memory,
          beta.coordinatorThreadId,
          "suite_memory_search",
          {
            query: "friday",
          },
        )) as unknown as SuiteMemorySearchResult;
        expect(betaSearched.entries.map((entry) => entry.key)).toEqual(["beta-friday"]);

        expect(
          yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_search", {
            query: "friday",
            suite: beta.slug,
          }),
        ).toMatchObject({
          code: "invalid_request",
          message: "A Suite thread can only use its own Suite; omit suite.",
        });
        expect(
          yield* invoke(memory, outside, "suite_memory_search", { query: "friday" }),
        ).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });

        const externalSearched = (yield* invokeAs(memory, externalScope(), "suite_memory_search", {
          query: "friday",
          suite: alpha.slug,
        })) as unknown as SuiteMemorySearchResult;
        expect(externalSearched.entries.map((entry) => entry.key)).toEqual([
          "no-friday",
          "status-friday",
        ]);
        expect(
          yield* invokeAs(memory, externalScope(), "suite_memory_search", { query: "friday" }),
        ).toMatchObject({
          code: "invalid_request",
          message: "Pass suite: the Suite's slug, e.g. project-kcode.",
        });

        yield* mirror.sync(
          {
            homeEnvironmentId: linkedEnvironmentId,
            suiteId: SuiteId.make("suite:remote-memory-search"),
            suiteTitle: "Remote work",
            threadIds: [mirrorThread],
            artifacts: [],
            memory: {
              stamp: "stamp:one",
              entries: [
                {
                  key: "status-friday",
                  text: "Thread A merged on a Friday.",
                  kind: "fact",
                  origin: "coordinator",
                  updatedAt: "2026-01-05T00:00:00.000Z",
                  updatedByThreadId: null,
                },
                {
                  key: "no-friday",
                  text: "Never merge on a Friday.",
                  kind: "preference",
                  origin: "owner",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: null,
                },
              ],
            },
            waitMs: 0,
          },
          linkSessionId,
        );
        const mirrorSearched = (yield* invoke(memory, mirrorThread, "suite_memory_search", {
          query: "friday",
        })) as unknown as SuiteMemorySearchResult;
        expect(mirrorSearched.entries.map((entry) => entry.key)).toEqual([
          "no-friday",
          "status-friday",
        ]);
        expect(mirrorSearched.entries[0]).toMatchObject({ key: "no-friday", origin: "owner" });

        yield* mirror.sync(
          {
            homeEnvironmentId: linkedEnvironmentId,
            suiteId: SuiteId.make("suite:remote-memory-legacy-search"),
            suiteTitle: "Legacy remote work",
            threadIds: [legacyThread],
            artifacts: [],
            waitMs: 0,
          },
          linkSessionId,
        );
        expect(
          yield* invoke(memory, legacyThread, "suite_memory_search", { query: "friday" }),
        ).toMatchObject({
          code: "invalid_request",
          message: SuiteMirror.MEMORY_NOT_SHARED,
        });

        const noMatch = (yield* invoke(memory, alpha.coordinatorThreadId, "suite_memory_search", {
          query: "kubernetes",
        })) as unknown as SuiteMemorySearchResult;
        expect(noMatch.entries).toEqual([]);
        expect(noMatch.note).toContain("suite_recall");
      }),
    );
  },
);

it.effect("a Suite coordinator creates, reads, updates, comments on and links Kanban cards", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });

      const first = yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "First card",
      });
      expect(first).toMatchObject({
        cardKey: "PK-001",
        created: true,
        title: "First card",
        status: "todo",
        archived: false,
      });
      const second = yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Second card",
      });
      expect(second).toMatchObject({ cardKey: "PK-002", created: true });

      const listed = (yield* invoke(
        kanban,
        alpha.coordinatorThreadId,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(listed.total).toBe(2);
      expect(listed.cards.map((card) => card.cardKey).sort()).toEqual(["PK-001", "PK-002"]);
      expect(listed.cards.every((card) => card.suiteSlug === undefined)).toBe(true);

      const read = (yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_read", {
        card: "PK-001",
      })) as unknown as SuiteKanbanReadResult;
      expect(read).toMatchObject({
        cardKey: "PK-001",
        title: "First card",
        status: "todo",
        archived: false,
      });
      const byId = (yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_read", {
        card: (first as unknown as { readonly id: string }).id,
      })) as unknown as SuiteKanbanReadResult;
      expect(byId.cardKey).toBe("PK-001");

      expect(
        yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
          card: "PK-001",
          status: "in_progress",
        }),
      ).toMatchObject({ cardKey: "PK-001", created: false, status: "in_progress" });

      expect(
        yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_comment", {
          card: "PK-001",
          body: "Started",
        }),
      ).toMatchObject({ cardKey: "PK-001", authorRole: "coordinator" });

      const reread = (yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_read", {
        card: "PK-001",
      })) as unknown as SuiteKanbanReadResult;
      expect(reread.comments).toContainEqual(
        expect.objectContaining({
          body: "Started",
          authorRole: "coordinator",
          authorThreadId: alpha.coordinatorThreadId,
        }),
      );

      expect(
        yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_link", {
          card: "PK-001",
          artifact: "plan.md",
          action: "link",
        }),
      ).toEqual({ cardKey: "PK-001", artifacts: ["plan.md"] });
      expect(
        yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_link", {
          card: "PK-001",
          artifact: "plan.md",
          action: "unlink",
        }),
      ).toEqual({ cardKey: "PK-001", artifacts: [] });
    }),
  );
});

it.effect("a Suite member thread reads and writes the same Kanban cards", () => {
  const member = ThreadId.make("thread:alpha-member");
  const harness = makeHarness({
    threads: [{ id: member, projectId: ProjectId.make("project:one"), title: "Member" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      yield* suites.addThread({
        suiteId: alpha.id,
        threadId: member,
        title: "Member",
        source: "adopted",
      });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Shared card",
      });

      const listed = (yield* invoke(
        kanban,
        member,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(listed.total).toBe(1);
      expect(listed.cards.map((card) => card.cardKey)).toEqual(["PK-001"]);

      expect(
        yield* invoke(kanban, member, "suite_kanban_upsert", {
          card: "PK-001",
          status: "blocked",
        }),
      ).toMatchObject({ cardKey: "PK-001", created: false, status: "blocked" });
      expect(
        yield* invoke(kanban, member, "suite_kanban_comment", {
          card: "PK-001",
          body: "Member note",
        }),
      ).toMatchObject({ cardKey: "PK-001", authorRole: "member" });

      const read = (yield* invoke(kanban, member, "suite_kanban_read", {
        card: "PK-001",
      })) as unknown as SuiteKanbanReadResult;
      expect(read.comments).toContainEqual(
        expect.objectContaining({
          body: "Member note",
          authorRole: "member",
          authorThreadId: member,
        }),
      );
    }),
  );
});

it.effect(
  "a Suite thread cannot name another Suite on any Kanban tool, and may repeat its own",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, kanban }) {
        const alpha = yield* suites.create({ title: "Project KCode" });
        const beta = yield* suites.create({ title: "Beta" });
        yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });
        yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
          title: "Alpha card",
        });

        for (const [name, params] of [
          ["suite_kanban_list", { suite: beta.slug }],
          ["suite_kanban_read", { suite: beta.slug, card: "PK-001" }],
          ["suite_kanban_upsert", { suite: beta.slug, card: "PK-001", status: "done" }],
          ["suite_kanban_comment", { suite: beta.slug, card: "PK-001", body: "Nope" }],
          [
            "suite_kanban_link",
            { suite: beta.slug, card: "PK-001", artifact: "plan.md", action: "link" },
          ],
        ] as const) {
          expect(yield* invoke(kanban, alpha.coordinatorThreadId, name, params)).toMatchObject({
            code: "invalid_request",
            message: "A Suite thread can only use its own Suite; omit suite.",
          });
        }

        const listed = (yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_list", {
          suite: alpha.slug,
        })) as unknown as SuiteKanbanListResult;
        expect(listed.total).toBe(1);
        expect(
          yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_read", {
            suite: alpha.slug,
            card: "PK-001",
          }),
        ).toMatchObject({ cardKey: "PK-001" });
      }),
    );
  },
);

it.effect("a second Suite's thread never sees the first Suite's Kanban cards", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      const beta = yield* suites.create({ title: "Beta" });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Alpha card",
      });
      const betaCard = (yield* invoke(kanban, beta.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Beta card",
      })) as unknown as { readonly cardKey: string };

      const alphaListed = (yield* invoke(
        kanban,
        alpha.coordinatorThreadId,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(alphaListed.cards.map((card) => card.cardKey)).toEqual(["PK-001"]);
      expect(
        yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_read", {
          card: betaCard.cardKey,
        }),
      ).toMatchObject({ code: "invalid_request" });

      const betaListed = (yield* invoke(
        kanban,
        beta.coordinatorThreadId,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(betaListed.cards.map((card) => card.cardKey)).toEqual([betaCard.cardKey]);
    }),
  );
});

it.effect("a thread in no Suite is refused on every Kanban tool", () => {
  const outside = ThreadId.make("thread:outside-kanban");
  const harness = makeHarness({
    threads: [{ id: outside, projectId: ProjectId.make("project:three"), title: "Outside" }],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Alpha card",
      });

      for (const [name, params] of [
        ["suite_kanban_list", {}],
        ["suite_kanban_read", { card: "PK-001" }],
        ["suite_kanban_upsert", { title: "Nope" }],
        ["suite_kanban_comment", { card: "PK-001", body: "Nope" }],
        ["suite_kanban_link", { card: "PK-001", artifact: "plan.md", action: "link" }],
      ] as const) {
        expect(yield* invoke(kanban, outside, name, params)).toMatchObject({
          code: "capability_denied",
          message: "This tool is only available to threads in a Suite.",
        });
      }
    }),
  );
});

it.effect("Maestro lists every Suite's Kanban cards tagged, and works on one Suite by ref", () => {
  const harness = makeHarness({
    threads: [
      {
        id: maestroThreadId,
        projectId: MAESTRO_PROJECT_ID,
        title: MAESTRO_THREAD_TITLE,
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Invoice parser",
      });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Invoice renderer",
        status: "in_progress",
      });
      const beta = yield* suites.create({ title: "Beta" });
      const betaCard = (yield* invoke(kanban, beta.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Invoice beta",
      })) as unknown as { readonly cardKey: string };
      const archived = yield* suites.create({ title: "Archived" });
      const archivedCard = (yield* invoke(
        kanban,
        archived.coordinatorThreadId,
        "suite_kanban_upsert",
        { title: "Invoice archived" },
      )) as unknown as { readonly cardKey: string };
      yield* suites.update({ suiteId: archived.id, archived: true });

      const all = (yield* invokeMaestro(
        kanban,
        maestroThreadId,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(all.total).toBe(3);
      expect(all.cards.every((card) => card.suiteId !== undefined)).toBe(true);
      expect(all.cards).toContainEqual(
        expect.objectContaining({
          cardKey: "PK-001",
          suiteId: alpha.id,
          suiteSlug: alpha.slug,
          suiteTitle: "Project KCode",
        }),
      );
      expect(all.cards).toContainEqual(
        expect.objectContaining({ cardKey: betaCard.cardKey, suiteSlug: beta.slug }),
      );
      expect(all.cards.map((card) => card.cardKey)).not.toContain(archivedCard.cardKey);

      const queried = (yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_list", {
        query: "renderer",
      })) as unknown as SuiteKanbanListResult;
      expect(queried.total).toBe(1);
      expect(queried.cards[0]).toMatchObject({ cardKey: "PK-002" });
      const inProgress = (yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_list", {
        status: "in_progress",
      })) as unknown as SuiteKanbanListResult;
      expect(inProgress.cards.map((card) => card.cardKey)).toEqual(["PK-002"]);

      const oneSuite = (yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_list", {
        suite: alpha.slug,
      })) as unknown as SuiteKanbanListResult;
      expect(oneSuite.total).toBe(2);
      expect(oneSuite.cards.every((card) => card.suiteSlug === alpha.slug)).toBe(true);

      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_read", {
          suite: alpha.slug,
          card: "PK-001",
        }),
      ).toMatchObject({ cardKey: "PK-001", title: "Invoice parser" });
      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_upsert", {
          suite: alpha.slug,
          title: "Maestro card",
        }),
      ).toMatchObject({ cardKey: "PK-003", created: true });
      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_upsert", {
          suite: alpha.slug,
          card: "PK-001",
          status: "done",
        }),
      ).toMatchObject({ cardKey: "PK-001", created: false, status: "done" });
      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_comment", {
          suite: alpha.slug,
          card: "PK-001",
          body: "Maestro note",
        }),
      ).toMatchObject({ cardKey: "PK-001", authorRole: "maestro" });
      const read = (yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_read", {
        suite: alpha.slug,
        card: "PK-001",
      })) as unknown as SuiteKanbanReadResult;
      expect(read.comments).toContainEqual(
        expect.objectContaining({
          body: "Maestro note",
          authorRole: "maestro",
          authorThreadId: maestroThreadId,
        }),
      );
      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_link", {
          suite: alpha.slug,
          card: "PK-001",
          artifact: "plan.md",
          action: "link",
        }),
      ).toEqual({ cardKey: "PK-001", artifacts: ["plan.md"] });

      for (const [name, params] of [
        ["suite_kanban_read", { card: "PK-001" }],
        ["suite_kanban_upsert", { title: "Nope" }],
        ["suite_kanban_comment", { card: "PK-001", body: "Nope" }],
        ["suite_kanban_link", { card: "PK-001", artifact: "plan.md", action: "link" }],
      ] as const) {
        expect(yield* invokeMaestro(kanban, maestroThreadId, name, params)).toMatchObject({
          code: "invalid_request",
          message: "Pass suite: the Suite's slug, e.g. project-kcode.",
        });
      }
      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_list", {
          suite: "no-such-suite",
        }),
      ).toMatchObject({ code: "invalid_request", message: 'No Suite matches "no-such-suite".' });
      expect(
        yield* invokeMaestro(kanban, maestroThreadId, "suite_kanban_read", {
          suite: archived.slug,
          card: archivedCard.cardKey,
        }),
      ).toMatchObject({
        code: "invalid_request",
        message: `No Suite matches "${archived.slug}".`,
      });
    }),
  );
});

it.effect("an outside client works on a named Suite's Kanban, by slug, old slug or id", () => {
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      const oldSlug = alpha.slug;
      yield* suites.update({ suiteId: alpha.id, slug: "project-renamed" });
      yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Alpha card",
      });

      for (const ref of ["project-renamed", oldSlug, alpha.id]) {
        const listed = (yield* invokeAs(kanban, externalScope(), "suite_kanban_list", {
          suite: ref,
        })) as unknown as SuiteKanbanListResult;
        expect(listed.total).toBe(1);
        expect(listed.cards[0]).toMatchObject({
          cardKey: "PK-001",
          suiteId: alpha.id,
          suiteSlug: "project-renamed",
          suiteTitle: "Project KCode",
        });
      }

      expect(
        yield* invokeAs(kanban, externalScope(), "suite_kanban_read", {
          suite: oldSlug,
          card: "PK-001",
        }),
      ).toMatchObject({ cardKey: "PK-001" });
      expect(
        yield* invokeAs(kanban, externalScope(), "suite_kanban_upsert", {
          suite: alpha.id,
          title: "Outside card",
        }),
      ).toMatchObject({ cardKey: "PK-002", created: true });
      expect(
        yield* invokeAs(kanban, externalScope(), "suite_kanban_comment", {
          suite: "project-renamed",
          card: "PK-002",
          body: "Outside note",
        }),
      ).toMatchObject({ cardKey: "PK-002", authorRole: "external" });
      const read = (yield* invokeAs(kanban, externalScope(), "suite_kanban_read", {
        suite: alpha.id,
        card: "PK-002",
      })) as unknown as SuiteKanbanReadResult;
      expect(read.comments).toContainEqual(
        expect.objectContaining({
          body: "Outside note",
          authorRole: "external",
          authorThreadId: null,
        }),
      );
      expect(
        yield* invokeAs(kanban, externalScope(), "suite_kanban_link", {
          suite: alpha.id,
          card: "PK-002",
          artifact: "plan.md",
          action: "link",
        }),
      ).toEqual({ cardKey: "PK-002", artifacts: ["plan.md"] });

      expect(yield* invokeAs(kanban, externalScope(), "suite_kanban_list", {})).toMatchObject({
        code: "invalid_request",
        message: "Pass suite: the Suite's slug, e.g. project-kcode.",
      });
      expect(
        yield* invokeAs(kanban, externalScope(), "suite_kanban_read", { card: "PK-001" }),
      ).toMatchObject({
        code: "invalid_request",
        message: "Pass suite: the Suite's slug, e.g. project-kcode.",
      });
    }),
  );
});

it.effect("a read-only outside client is refused Kanban writes and allowed reads", () => {
  const readOnlyScope: McpInvocationContext.McpInvocationScope = {
    ...externalScope(),
    client: {
      sessionId: "client:outside-ro",
      label: "Grok Bot",
      access: "read-only",
      apiTokenId: "token-ro",
      authority: "delegated",
    },
  };
  const harness = makeHarness();
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban }) {
      const alpha = yield* suites.create({ title: "Project KCode" });
      yield* suites.writeArtifact({ suiteId: alpha.id, name: "plan.md", content: "# Plan" });
      yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Alpha card",
      });

      const listed = (yield* invokeAs(kanban, readOnlyScope, "suite_kanban_list", {
        suite: alpha.slug,
      })) as unknown as SuiteKanbanListResult;
      expect(listed.total).toBe(1);
      expect(
        yield* invokeAs(kanban, readOnlyScope, "suite_kanban_read", {
          suite: alpha.slug,
          card: "PK-001",
        }),
      ).toMatchObject({ cardKey: "PK-001" });

      for (const [name, params] of [
        ["suite_kanban_upsert", { suite: alpha.slug, title: "Nope" }],
        ["suite_kanban_comment", { suite: alpha.slug, card: "PK-001", body: "Nope" }],
        [
          "suite_kanban_link",
          { suite: alpha.slug, card: "PK-001", artifact: "plan.md", action: "link" },
        ],
      ] as const) {
        expect(yield* invokeAs(kanban, readOnlyScope, name, params)).toMatchObject({
          code: "capability_denied",
          message:
            "This tool changes the environment, and this MCP client was approved for read-only access.",
        });
      }
    }),
  );
});

it.effect("a mirror member is refused an unshared board, then reads its shared copy", () => {
  const mirrorThread = ThreadId.make("thread:mirror-kanban");
  const outsideThread = ThreadId.make("thread:mirror-kanban-outside");
  const harness = makeHarness({
    threads: [
      { id: mirrorThread, projectId: ProjectId.make("project:one"), title: "Remote" },
      { id: outsideThread, projectId: ProjectId.make("project:three"), title: "Outside" },
      {
        id: maestroThreadId,
        projectId: MAESTRO_PROJECT_ID,
        title: MAESTRO_THREAD_TITLE,
      },
    ],
  });
  return harness.run(
    Effect.fnUntraced(function* ({ suites, kanban, mirror }) {
      const local = yield* suites.create({ title: "Project KCode" });
      yield* invoke(kanban, local.coordinatorThreadId, "suite_kanban_upsert", {
        title: "Local card",
      });
      const remoteSuiteId = SuiteId.make("suite:remote-kanban");
      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: remoteSuiteId,
          suiteTitle: "Remote work",
          threadIds: [mirrorThread],
          artifacts: [],
          waitMs: 0,
        },
        linkSessionId,
      );

      for (const [name, params] of [
        ["suite_kanban_list", {}],
        ["suite_kanban_read", { card: "PK-001" }],
        ["suite_kanban_upsert", { title: "Nope" }],
        ["suite_kanban_comment", { card: "PK-001", body: "Nope" }],
        ["suite_kanban_link", { card: "PK-001", artifact: "plan.md", action: "link" }],
      ] as const) {
        const refused = yield* invoke(kanban, mirrorThread, name, params);
        expect(refused).toMatchObject({
          code: "capability_denied",
          message: KANBAN_NOT_SHARED,
        });
        expect((refused as unknown as { readonly message: string }).message).toContain(
          "not supported by home build",
        );
      }

      yield* mirror.sync(
        {
          homeEnvironmentId: linkedEnvironmentId,
          suiteId: remoteSuiteId,
          suiteTitle: "Remote work",
          threadIds: [mirrorThread],
          artifacts: [],
          kanban: {
            revision: 1,
            prefix: "PK",
            snapshot: {
              cards: [
                {
                  id: "card-remote-1",
                  cardKey: "PK-001",
                  seq: 1,
                  title: "Remote card",
                  description: "From home",
                  status: "todo",
                  position: 0,
                  archivedAt: null,
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  artifacts: [],
                  commentCount: 1,
                  comments: [
                    {
                      id: "comment-remote-1",
                      body: "Hello from home",
                      authorRole: "member",
                      authorThreadId: mirrorThread,
                      createdAt: "2026-01-01T00:01:00.000Z",
                    },
                  ],
                },
              ],
              omittedCards: 0,
            },
          },
          waitMs: 0,
        },
        linkSessionId,
      );

      const listed = (yield* invoke(
        kanban,
        mirrorThread,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(listed.total).toBe(1);
      expect(listed.cards[0]).toMatchObject({ cardKey: "PK-001", title: "Remote card" });

      const read = (yield* invoke(kanban, mirrorThread, "suite_kanban_read", {
        card: "PK-001",
      })) as unknown as SuiteKanbanReadResult;
      expect(read).toMatchObject({ cardKey: "PK-001", title: "Remote card" });
      expect(read.comments).toContainEqual(
        expect.objectContaining({ body: "Hello from home", authorRole: "member" }),
      );

      expect(
        yield* invoke(kanban, mirrorThread, "suite_kanban_list", { suite: local.slug }),
      ).toMatchObject({
        code: "invalid_request",
        message: "A Suite thread can only use its own Suite; omit suite.",
      });

      expect(yield* invoke(kanban, outsideThread, "suite_kanban_list", {})).toMatchObject({
        code: "capability_denied",
        message: "This tool is only available to threads in a Suite.",
      });

      const maestroListed = (yield* invokeMaestro(
        kanban,
        maestroThreadId,
        "suite_kanban_list",
        {},
      )) as unknown as SuiteKanbanListResult;
      expect(maestroListed.total).toBe(1);
      expect(maestroListed.cards[0]).toMatchObject({
        cardKey: "PK-001",
        suiteId: local.id,
        suiteSlug: local.slug,
      });
    }),
  );
});

it.effect(
  "Kanban upsert needs a title to create, and a retried create returns the same card",
  () => {
    const harness = makeHarness();
    return harness.run(
      Effect.fnUntraced(function* ({ suites, kanban }) {
        const alpha = yield* suites.create({ title: "Project KCode" });

        expect(
          yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {}),
        ).toMatchObject({
          code: "invalid_request",
          message: "Pass title to create a card, or card to update one.",
        });
        expect(
          yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
            status: "done",
          }),
        ).toMatchObject({
          code: "invalid_request",
          message: "Pass title to create a card, or card to update one.",
        });

        const id = "22222222-3333-4444-8555-666666666666";
        const first = (yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
          id,
          title: "Once only",
        })) as unknown as {
          readonly id: string;
          readonly cardKey: string;
          readonly created: boolean;
        };
        expect(first).toMatchObject({ cardKey: "PK-001", created: true });
        const retry = yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
          id,
          title: "Once only",
        });
        expect(retry).toMatchObject({ id: first.id, cardKey: "PK-001", created: false });

        const listed = (yield* invoke(
          kanban,
          alpha.coordinatorThreadId,
          "suite_kanban_list",
          {},
        )) as unknown as SuiteKanbanListResult;
        expect(listed.total).toBe(1);

        const badId = yield* invoke(kanban, alpha.coordinatorThreadId, "suite_kanban_upsert", {
          title: "Bad id card",
          id: "PK-001",
        });
        expect(badId).toMatchObject({
          _tag: "AiError",
          reason: { _tag: "ToolParameterValidationError", toolName: "suite_kanban_upsert" },
          message: expect.stringContaining('at ["id"]'),
        });
        expect(
          (yield* invoke(
            kanban,
            alpha.coordinatorThreadId,
            "suite_kanban_list",
            {},
          )) as unknown as SuiteKanbanListResult,
        ).toMatchObject({ total: 1 });
      }),
    );
  },
);
