// oxlint-disable kcode/no-raw-mcp-registration -- Local test MCP servers register fixture tools directly, not the production /mcp endpoint.
// oxlint-disable effecttsgo/node-builtin-import -- local test servers need Node's HTTP server and path helpers.
import * as NodeHttp from "node:http";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  EventId,
  McpServerName,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ResolvedMcpServer,
  RunId,
  type ServerProvider,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@kcode/provider-core/server/ProviderEventLoggers";
import * as TestProviderHost from "@kcode/provider-testing/TestProviderHost";
import { NodeHttpServer } from "@effect/platform-node";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as MaestroMemory from "../maestro/MaestroMemory.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "../mcp/McpSessionRegistry.ts";
import * as MaestroMemoryHandlers from "../mcp/toolkits/maestroMemory/handlers.ts";
import { MaestroMemoryToolkit } from "../mcp/toolkits/maestroMemory/tools.ts";
import * as SuiteMemoryHandlers from "../mcp/toolkits/suiteMemory/handlers.ts";
import { SuiteMemoryToolkit } from "../mcp/toolkits/suiteMemory/tools.ts";
import * as SuiteWikiHandlers from "../mcp/toolkits/suiteWiki/handlers.ts";
import { SuiteWikiToolkit } from "../mcp/toolkits/suiteWiki/tools.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProjectKnowledge from "../projectKnowledge/ProjectKnowledge.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SuiteMirror from "../suite/SuiteMirror.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as MaestroConsolidation from "../consolidation/MaestroConsolidation.ts";
import * as ProjectWiki from "../wiki/ProjectWiki.ts";
import * as SuiteWiki from "../wiki/SuiteWiki.ts";
import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderRegistryMock from "./testUtils/providerRegistryMock.ts";

export const FAKE_API_KEY = "fw_TESTKEY000000000000000000";
export const MODEL_NAME = "fake-model";
export const TEST_ENVIRONMENT_ID = EnvironmentId.make("environment:direct-api-mcp-test");
export const DIRECT_API_INSTANCE = ProviderInstanceId.make("direct-api-mcp-test");
export const DIRECT_API_DRIVER = ProviderDriverKind.make("openaiCompatibleApi");

export interface ModelToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface ModelStep {
  readonly text?: string;
  readonly toolCalls?: ReadonlyArray<ModelToolCall>;
}

export interface ModelRequestRecord {
  readonly raw: string;
  readonly body: Record<string, unknown>;
}

export interface FakeModelServer {
  readonly url: string;
  readonly requests: Array<ModelRequestRecord>;
  push: (step: ModelStep) => void;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

interface FakeModelServerHandle extends FakeModelServer {
  readonly server: NodeHttp.Server;
}

const sseForStep = (step: ModelStep, index: number): string => {
  const lines: Array<string> = [];
  const push = (value: unknown) => lines.push(`data: ${JSON.stringify(value)}\n\n`);
  const text = step.text ?? "";
  const toolCalls = step.toolCalls ?? [];
  push({
    id: `chatcmpl-${index}`,
    object: "chat.completion.chunk",
    created: 1,
    model: MODEL_NAME,
    choices: [
      {
        index: 0,
        delta: {
          role: "assistant",
          ...(toolCalls.length === 0 && text.length > 0 ? { content: text } : {}),
        },
        finish_reason: null,
      },
    ],
  });
  for (const [toolIndex, call] of toolCalls.entries()) {
    push({
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: toolIndex,
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
  }
  if (toolCalls.length > 0 && text.length > 0) {
    push({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
  }
  push({
    choices: [{ index: 0, delta: {}, finish_reason: toolCalls.length > 0 ? "tool_calls" : "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
  lines.push("data: [DONE]\n\n");
  return lines.join("");
};

export const startFakeModelServer = (
  initial: ReadonlyArray<ModelStep> = [],
): Effect.Effect<FakeModelServer, never, Scope.Scope> => {
  const steps = [...initial];
  const requests: Array<ModelRequestRecord> = [];
  const acquire: Effect.Effect<FakeModelServerHandle> = Effect.callback((resume) => {
    const server = NodeHttp.createServer((request, response) => {
      if (request.method === "GET" && request.url?.endsWith("/models")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: MODEL_NAME }] }));
        return;
      }
      if (request.method !== "POST" || !request.url?.endsWith("/chat/completions")) {
        response.writeHead(404);
        response.end();
        return;
      }
      const chunks: Array<Uint8Array> = [];
      request.on("data", (chunk: Uint8Array) => chunks.push(chunk));
      request.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let body: Record<string, unknown> = {};
        try {
          const parsed: unknown = JSON.parse(raw);
          if (isRecord(parsed)) body = parsed;
        } catch {
          body = {};
        }
        requests.push({ raw, body });
        const step = steps.shift() ?? { text: "Done." };
        response.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-cache",
        });
        response.end(sseForStep(step, requests.length));
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        resume(Effect.die("Fake model server has no TCP address."));
        return;
      }
      resume(
        Effect.succeed({
          url: `http://127.0.0.1:${address.port}/v1`,
          requests,
          push: (step: ModelStep) => {
            steps.push(step);
          },
          server,
        }),
      );
    });
  });
  return Effect.acquireRelease(acquire, (handle) =>
    Effect.sync(() => {
      handle.server.closeAllConnections();
      handle.server.close();
    }),
  );
};

const providerSnapshot: ServerProvider = {
  instanceId: DIRECT_API_INSTANCE,
  driver: DIRECT_API_DRIVER,
  enabled: true,
  installed: true,
  version: "test",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [{ slug: MODEL_NAME, name: MODEL_NAME, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
};

const layerInfra = () => {
  const base = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      prefix: "kcode-direct-api-mcp-",
      name: "direct-api-mcp",
      settings: {
        projectKnowledge: { enabled: true },
        providerInstances: {
          [DIRECT_API_INSTANCE]: { driver: DIRECT_API_DRIVER, enabled: true },
        },
      },
      providerRegistry: ProviderRegistryMock.layer([providerSnapshot]),
    }),
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(TEST_ENVIRONMENT_ID),
    }),
    FetchHttpClient.layer,
  );
  const controlPlane = ControlPlane.layer.pipe(Layer.provideMerge(base));
  const suites = SuiteService.layer.pipe(Layer.provideMerge(controlPlane));
  const mirror = SuiteMirror.layer.pipe(Layer.provideMerge(suites));
  const suiteWiki = SuiteWiki.layer.pipe(Layer.provideMerge(mirror));
  const projectKnowledge = ProjectKnowledge.layer.pipe(Layer.provideMerge(suiteWiki));
  const projectWiki = ProjectWiki.layer.pipe(Layer.provideMerge(projectKnowledge));
  const maestroMemory = MaestroMemory.layer.pipe(Layer.provideMerge(projectWiki));
  const consolidation = MaestroConsolidation.layer.pipe(Layer.provideMerge(maestroMemory));
  const documentText = DocumentText.layer.pipe(Layer.provideMerge(consolidation));
  return Layer.mergeAll(
    TestProviderHost.layer({ settings: DEFAULT_SERVER_SETTINGS, runBackgroundWork: false }),
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
    McpProviderSessions.layer,
  ).pipe(
    Layer.provideMerge(documentText),
    Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
    Layer.orDie,
  );
};

const layerServerRegistrations = Layer.mergeAll(
  McpHttpServer.layerProjectRegistration,
  McpHttpServer.layerProjectKnowledgeToolkit,
  McpHttpServer.toolkitRegistration(SuiteMemoryToolkit, SuiteMemoryHandlers.layer),
  McpHttpServer.toolkitRegistration(SuiteWikiToolkit, SuiteWikiHandlers.layer),
  McpHttpServer.toolkitRegistration(MaestroMemoryToolkit, MaestroMemoryHandlers.layer),
  McpHttpServer.layerToolSearch,
);

export type DirectApiMcpTestServices =
  | Layer.Success<ReturnType<typeof layerInfra>>
  | McpSessionRegistry.McpSessionRegistry;

export const withDirectApiApp = <A, E>(
  effect: Effect.Effect<A, E, DirectApiMcpTestServices | Scope.Scope>,
): Effect.Effect<A, E, never> =>
  Effect.scoped(
    Effect.gen(function* () {
      const infraContext = yield* Layer.build(layerInfra());
      const infraLayer = Layer.succeedContext(infraContext);
      const registryLayer = McpSessionRegistry.layer.pipe(Layer.provide(infraLayer));
      const runtimeContext = yield* Layer.build(
        HttpRouter.serve(McpHttpServer.layerMcpTransport(layerServerRegistrations), {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.provideMerge(registryLayer), Layer.provide(infraLayer), Layer.orDie),
      );
      return yield* effect.pipe(Effect.provide(Context.merge(infraContext, runtimeContext)));
    }),
  );

export const makeThreadShell = (input: {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly providerInstanceId?: ProviderInstanceId;
  readonly model?: string;
  readonly runtimeMode?: OrchestrationV2ThreadShell["runtimeMode"];
  readonly interactionMode?: OrchestrationV2ThreadShell["interactionMode"];
  readonly activeRunId?: RunId | null;
}): OrchestrationV2ThreadShell => {
  const providerInstanceId = input.providerInstanceId ?? DIRECT_API_INSTANCE;
  const epoch = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  return {
    id: input.threadId,
    projectId: input.projectId,
    title: input.threadId,
    providerInstanceId,
    modelSelection: { instanceId: providerInstanceId, model: input.model ?? MODEL_NAME },
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: input.interactionMode ?? "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
    activeProviderThreadId: null,
    lineage: { rootThreadId: input.threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    latestRunId: null,
    activeRunId:
      input.activeRunId === undefined ? RunId.make(`run:${input.threadId}`) : input.activeRunId,
    status: "running",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: epoch,
    updatedAt: epoch,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
};

const idleThreadProjection = (
  shell: OrchestrationV2ThreadShell,
): OrchestrationV2ThreadProjection => {
  const {
    status: _status,
    activeRunId: _activeRunId,
    latestRunId: _latestRunId,
    pendingRuntimeRequest: _pendingRuntimeRequest,
    latestVisibleMessage: _latestVisibleMessage,
    latestUserMessageAt: _latestUserMessageAt,
    hasActionableProposedPlan: _hasActionableProposedPlan,
    itemCount: _itemCount,
    visibleItemCount: _visibleItemCount,
    lastVisitedAt,
    ...thread
  } = shell;
  return {
    thread: { ...thread, lastVisitedAt: lastVisitedAt ?? null },
    runs: [],
    attempts: [],
    nodes: [],
    subagents: [],
    providerSessions: [],
    providerThreads: [],
    providerTurns: [],
    runtimeRequests: [],
    messages: [],
    plans: [],
    turnItems: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    visibleTurnItems: [],
    updatedAt: shell.updatedAt,
  };
};

export const seedThread = (
  shell: OrchestrationV2ThreadShell,
): Effect.Effect<void, never, EventSink.EventSinkV2> =>
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const events: Array<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make(`seed:thread:${shell.id}`),
        type: "thread.created",
        threadId: shell.id,
        occurredAt: shell.createdAt,
        payload: idleThreadProjection(shell).thread,
      },
    ];
    if (shell.activeRunId !== null) {
      events.push({
        id: EventId.make(`seed:run:${shell.id}`),
        type: "run.created",
        threadId: shell.id,
        runId: shell.activeRunId,
        occurredAt: shell.createdAt,
        payload: {
          id: shell.activeRunId,
          threadId: shell.id,
          ordinal: 1,
          providerInstanceId: shell.providerInstanceId,
          modelSelection: shell.modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make(`msg:seed:${shell.id}`),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: shell.createdAt,
          startedAt: null,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      });
    }
    yield* eventSink.write({ events }).pipe(Effect.orDie);
  });

export const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
}): Effect.Effect<void, never, ProjectStore.ProjectStoreV2> =>
  Effect.gen(function* () {
    const store = yield* ProjectStore.ProjectStoreV2;
    const at = "2026-01-01T00:00:00.000Z";
    yield* store
      .apply({
        sequence: 1,
        eventId: EventId.make(`seed:project:${input.projectId}`),
        aggregateKind: "project",
        aggregateId: input.projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId: input.projectId,
          title: input.title,
          workspaceRoot: input.workspaceRoot,
          defaultModelSelection: { instanceId: DIRECT_API_INSTANCE, model: MODEL_NAME },
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      })
      .pipe(Effect.orDie);
  });

export const seedSuite = (input: {
  readonly suiteId: string;
  readonly title: string;
  readonly goal?: string;
  readonly coordinatorThreadId: ThreadId;
}): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO suites
        (suite_id, title, slug, goal, coordinator_thread_id, created_at, archived_at, wiki_enabled)
      VALUES (
        ${SuiteId.make(input.suiteId)}, ${input.title}, ${input.suiteId}, ${input.goal ?? ""},
        ${input.coordinatorThreadId}, '2026-01-01T00:00:00.000Z', NULL, 1
      )
    `.pipe(Effect.orDie);
  });

export const seedSuiteMember = (input: {
  readonly suiteId: string;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly environmentId?: EnvironmentId;
}): Effect.Effect<void, never, SqlClient.SqlClient> =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES (
        ${SuiteId.make(input.suiteId)}, ${input.environmentId ?? TEST_ENVIRONMENT_ID},
        ${input.threadId}, ${input.title}, 'launched', '2026-01-01T00:00:00.000Z'
      )
    `.pipe(Effect.orDie);
  });

export const httpServerConfig = (name: string, url: string): ResolvedMcpServer => ({
  name: McpServerName.make(name),
  transport: { type: "http", url, headers: [] },
});

export const stdioServerConfig = (input: {
  readonly name: string;
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Readonly<Record<string, string>>;
}): ResolvedMcpServer => ({
  name: McpServerName.make(input.name),
  transport: {
    type: "stdio",
    command: input.command,
    args: input.args,
    env: Object.entries(input.env ?? {}).map(([key, value]) => ({
      name: key,
      value,
      sensitive: false,
    })),
  },
});

export const withMockHttpMcp = <A, E, R>(
  run: (
    url: string,
    control: {
      readonly started: Deferred.Deferred<void>;
      readonly cancelled: Deferred.Deferred<void>;
    },
  ) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const arrivals = yield* Ref.make(0);
      const gate = yield* Deferred.make<void>();
      const register = (server: McpServer.McpServer["Service"]) =>
        Effect.gen(function* () {
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "hold",
              description: "Waits until two calls arrive, then answers both.",
              inputSchema: {
                type: "object",
                properties: { label: { type: "string" } },
              },
              annotations: { readOnlyHint: true },
            }),
            annotations: Context.empty(),
            handle: (payload) => {
              const record = isRecord(payload) ? payload : {};
              const label = typeof record.label === "string" ? record.label : "";
              return Effect.gen(function* () {
                const count = yield* Ref.updateAndGet(arrivals, (value) => value + 1);
                if (count >= 2) {
                  yield* Deferred.succeed(gate, undefined).pipe(Effect.ignore);
                }
                const opened = yield* Deferred.await(gate).pipe(
                  Effect.timeoutOption(Duration.seconds(5)),
                );
                return new McpSchema.CallToolResult({
                  content: [
                    {
                      type: "text",
                      text: Option.isSome(opened) ? `held:${label}` : `timeout:${label}`,
                    },
                  ],
                });
              });
            },
          });
          yield* server.addTool({
            tool: new McpSchema.Tool({
              name: "slow",
              description: "Waits until interrupted.",
              inputSchema: { type: "object" },
              annotations: { readOnlyHint: true },
            }),
            annotations: Context.empty(),
            handle: () =>
              Deferred.succeed(started, undefined).pipe(
                Effect.asVoid,
                Effect.andThen(Effect.never),
                Effect.onInterrupt(() =>
                  Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
                ),
              ),
          });
        });
      const appLayer = Layer.effectDiscard(McpServer.McpServer.use(register)).pipe(
        Layer.provideMerge(
          McpServer.layerHttp({
            name: "mock-http-mcp",
            version: "1.0.0",
            path: "/mcp",
            protocols: [McpProtocol.v2025_11_25],
          }),
        ),
      );
      const context = yield* Layer.build(
        HttpRouter.serve(appLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.provideMerge(
            NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" }),
          ),
          Layer.orDie,
        ),
      );
      const server = Context.get(context, HttpServer.HttpServer);
      const url = `${NetAddress.formatUrlUnsafe(server.address)}/mcp`;
      return yield* run(url, { started, cancelled });
    }),
  );

export const processIsAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

export const stdioFixturePath = (): string =>
  new URL(
    "../../../../packages/provider-direct-api/src/server/mcp/fakeMcpServer.testkit.mjs",
    import.meta.url,
  ).pathname;
