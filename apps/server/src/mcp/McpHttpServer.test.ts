import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as PullRequestSyncReactor from "../orchestration-v2/PullRequestSyncReactor.ts";
import * as ThreadSearch from "../orchestration-v2/ThreadSearch.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DeviceId,
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  MessageId,
  OrchestratorMcpFailure,
  PreviewTabId,
  ProjectId,
  ProviderInstanceId,
  ProviderInteractionMode,
  RuntimeMode,
  SUITES_PROJECT_ID,
  SuiteId,
  ThreadId,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { TestClock } from "effect/testing";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpClient, HttpClientRequest, HttpRouter, HttpServer } from "effect/http";
import * as NetAddress from "effect/net/NetAddress";

import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectKnowledge from "../projectKnowledge/ProjectKnowledge.ts";
import * as ProjectWiki from "../wiki/ProjectWiki.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as AssetSigner from "../assets/AssetSigner.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as McpApiTokenStore from "../auth/McpApiTokenStore.ts";
import * as McpOAuth from "../auth/McpOAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as PreviewManager from "../preview/Manager.ts";

import * as DeviceService from "../device/DeviceService.ts";
import * as GitManager from "../git/GitManager.ts";
import * as PullRequestReviewGuideService from "../pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ServerConfig from "../config.ts";
import * as ControlPlaneSource from "../controlPlane/ControlPlaneSource.ts";
import * as GlobalSkillService from "../globalSkills/GlobalSkillService.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as MaestroMemory from "../maestro/MaestroMemory.ts";
import * as MaestroConsolidation from "../consolidation/MaestroConsolidation.ts";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import * as MaestroService from "../maestro/MaestroService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SuiteMirror from "../suite/SuiteMirror.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as SuiteKanban from "../kanban/SuiteKanban.ts";
import * as SuiteWiki from "../wiki/SuiteWiki.ts";
import { MaestroThreadReports } from "../maestro/MaestroThreadReports.ts";
import { RemoteCoordinatorOutbox } from "../maestro/RemoteCoordinatorOutbox.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import { FEEDBACK_CLI_CLIENT_LABEL } from "../feedback/FeedbackReport.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import { PreviewToolkit } from "./toolkits/preview/tools.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import * as ControlPlaneHandlers from "./toolkits/controlPlane/handlers.ts";
import { ControlPlaneToolkit } from "./toolkits/controlPlane/tools.ts";
import * as SuiteMemoryHandlers from "./toolkits/suiteMemory/handlers.ts";
import { SuiteMemoryToolkit } from "./toolkits/suiteMemory/tools.ts";

const environmentId = EnvironmentId.make("environment-mcp-test");
const suiteId = SuiteId.make("suite:mcp-test");
const threadId = ThreadId.make("thread-mcp-test");
const alternateTabId = PreviewTabId.make("tab-mcp-alternate");
const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeToolStructuredContent = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({ result: Schema.Struct({ structuredContent: Schema.Unknown }) }),
  ),
);
const invocation = {
  environmentId,
  requestNamespace: "provider-session-mcp-test",
  thread: {
    threadId,
    providerSessionId: "provider-session-mcp-test",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["preview"] as const),
  issuedAt: 1,
};
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  clientCapabilities: {},
  clientInfo: { name: "mcp-test", version: "1.0.0" },
  protocolVersion: "2025-06-18",
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "mcp-test", version: "1.0.0" },
  },
  getClient: Effect.die("unused"),
});
const layerTest = McpHttpServer.layerPreviewToolkit.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provideMerge(McpToolAccessTestkit.liveThreadsLayer),
  Layer.provideMerge(PreviewAutomationBroker.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-http-server-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const snapshotResult = {
  url: "http://example.test/",
  title: "Example",
  loading: false,
  visibleText: "Example",
  accessibilityTree: {},
  consoleEntries: [],
  networkEntries: [],
  actionTimeline: [],
  screenshot: {
    mimeType: "image/png",
    data: Buffer.from("png").toString("base64"),
    width: 10,
    height: 5,
  },
};

const serveSnapshots = (clientId: string, result: unknown) =>
  Effect.gen(function* () {
    const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
    const connected = yield* Deferred.make<void>();
    const inputs: Array<unknown> = [];
    const events = yield* broker.connect({ clientId, environmentId });
    yield* Stream.runForEach(events, (event) => {
      if (event.type === "connected") return Deferred.succeed(connected, undefined);
      inputs.push(event.request.input);
      return broker.respond({
        clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result,
      });
    }).pipe(Effect.forkScoped);
    yield* Deferred.await(connected);
    return inputs;
  });

/** Records every span and the order spans start and end in, by span ID. */
const recordSpans = () => {
  const spans: Array<Tracer.NativeSpan> = [];
  const order: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      spans.push(span);
      order.push(`start ${span.spanId}`);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        end(endTime, exit);
        order.push(`end ${span.spanId}`);
      };
      return span;
    },
  });
  return { tracer, spans, order };
};

const callTool = (name: string, args: Record<string, unknown>) =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return yield* server
      .callTool({ name, arguments: args })
      .pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
  });

const callSnapshot = (args: Record<string, unknown>) => callTool("preview_snapshot", args);

const layerRecordingTools = (calls: Array<unknown>) => {
  const RecordingToolkit = Toolkit.make(
    OrchestratorToolkit.tools.delegate_task,
    OrchestratorToolkit.tools.kcode_thread_list,
    OrchestratorToolkit.tools.kcode_thread_read,
    OrchestratorToolkit.tools.kcode_thread_wait,
    ProjectToolkit.tools.kcode_project_list,
    ProjectToolkit.tools.kcode_project_update,
    ThreadToolkit.tools.kcode_queue,
    PreviewControlsToolkit.tools.kcode_preview_list,
    ProjectToolkit.tools.kcode_thread_launch,
  );
  const record = McpToolAccess.reads((params: unknown) =>
    Effect.sync(() => calls.push(params)).pipe(
      Effect.andThen(
        Effect.fail(new OrchestratorMcpFailure({ code: "thread_not_found", message: "Recorded." })),
      ),
    ),
  );
  return McpHttpServer.toolkitRegistration(
    RecordingToolkit,
    McpToolAccess.toLayer(RecordingToolkit, {
      delegate_task: record,
      kcode_thread_list: record,
      kcode_thread_read: record,
      kcode_thread_wait: record,
      kcode_project_list: record,
      kcode_project_update: record,
      kcode_queue: record,
      kcode_preview_list: record,
      kcode_thread_launch: record,
    }),
  ).pipe(
    Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
    Layer.provide(
      Layer.mergeAll(
        McpToolAccessTestkit.liveThreadsLayer,
        Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
        Layer.mock(ProjectService.ProjectService)({}),
        Layer.mock(PreviewManager.PreviewManager)({}),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: process.cwd(),
        }),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(DocumentText.DocumentText)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-http-server-test-" }),
        NodeCrypto.layer,
      ),
    ),
    Layer.provideMerge(NodeServices.layer),
  );
};

it.effect.each([
  { mode: "default", input: {}, images: false },
  { mode: "explicit image", input: { includeImage: true }, images: true },
])("returns fresh $mode snapshots on repeated MCP calls", ({ input, images }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const page = {
        url: "http://example.test/",
        loading: false,
        visibleText: "Save your changes",
        accessibilityTree: { role: "document", name: "Example" },
        consoleEntries: [],
        networkEntries: [],
        actionTimeline: [],
      };
      const screenshot = { mimeType: "image/png", width: 1, height: 1 };
      let requests = 0;
      const events = yield* broker.connect({ clientId: "mcp-image-option-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        requests += 1;
        expect(event.request).toMatchObject({
          operation: "snapshot",
          tabId: alternateTabId,
          threadId,
        });
        expect(event.request.input).toEqual(
          images && requests !== 7 ? {} : { pixelsRequired: false },
        );
        return broker.respond({
          clientId: "mcp-image-option-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...page,
            title: `Snapshot ${requests}`,
            screenshot:
              images || requests === 7 ? { ...screenshot, data: png } : { width: 1, height: 1 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      for (const call of [1, 2, 3, 4, 5, 6]) {
        const snapshot = yield* server
          .callTool({
            name: "preview_snapshot",
            arguments: { ...input, tabId: alternateTabId },
          })
          .pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
            Effect.provideService(McpSchema.McpServerClient, client),
          );
        const metadata = { ...page, title: `Snapshot ${call}`, screenshot };
        const { accessibilityTree: _tree, ...boundedMetadata } = metadata;
        expect(snapshot.isError).toBe(false);
        expect(snapshot.structuredContent).toEqual({
          ...boundedMetadata,
          omitted: ["accessibilityTree (use preview_evaluate)"],
        });
        const [identity, text, ...rest] = snapshot.content;
        expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
          url: page.url,
        });
        expect(text?.type === "text" ? decodeJsonText(text.text) : null).toEqual(boundedMetadata);
        expect(rest).toEqual([
          {
            type: "text",
            text: "Snapshot text was bounded. Omitted: accessibilityTree (use preview_evaluate).",
          },
          ...(images
            ? [
                {
                  type: "image",
                  mimeType: "image/png",
                  data: new Uint8Array(Buffer.from(png, "base64")),
                },
              ]
            : []),
        ]);
      }

      const nextDefault = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      expect(nextDefault.content.map((content) => content.type)).toEqual(["text", "text", "text"]);
      expect(nextDefault.structuredContent).toMatchObject({ title: "Snapshot 7", screenshot });
      expect(nextDefault.structuredContent).not.toHaveProperty("accessibilityTree");
      expect(requests).toBe(7);
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("saves the uncapped screenshot while the agent sees the capped one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer;
      const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
      const connected = yield* Deferred.make<void>();
      const capped =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      const full =
        "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAAAAABX3VL4AAAADklEQVR4nGNgYGBgYAAAAAYAAXKCmeoAAAAASUVORK5CYII=";
      const events = yield* broker.connect({ clientId: "mcp-save-client", environmentId });
      yield* Stream.runForEach(events, (event) => {
        if (event.type === "connected") return Deferred.succeed(connected, undefined);
        expect(event.request.input).toEqual({ fullScreenshot: true });
        return broker.respond({
          clientId: "mcp-save-client",
          connectionId: event.connectionId,
          requestId: event.request.requestId,
          ok: true,
          result: {
            ...snapshotResult,
            screenshot: { mimeType: "image/png", data: capped, width: 1, height: 1 },
            fullScreenshot: { data: full, width: 2, height: 2 },
          },
        });
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(connected);

      const snapshot = yield* server
        .callTool({
          name: "preview_snapshot",
          arguments: { tabId: alternateTabId, save: true, includeImage: true },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.provideService(McpSchema.McpServerClient, client),
        );
      const { screenshotPath } = snapshot.structuredContent as { readonly screenshotPath: string };
      const saved = yield* (yield* FileSystem.FileSystem).readFile(screenshotPath);

      expect(Buffer.from(saved).toString("base64")).toBe(full);
      expect(snapshot.structuredContent).not.toHaveProperty("fullScreenshot");
      expect(snapshot.content.at(-1)).toEqual({
        type: "image",
        mimeType: "image/png",
        data: new Uint8Array(Buffer.from(capped, "base64")),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps screenshot results only for provider instances that recover them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessions = yield* McpProviderSessions.McpProviderSessions;
      const png =
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
      yield* serveSnapshots("mcp-capture-client", {
        ...snapshotResult,
        screenshot: { mimeType: "image/png", data: png, width: 1, height: 1 },
      });
      const args = { tabId: alternateTabId, includeImage: true };

      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toBeUndefined();

      yield* sessions.recoversToolResultImages(invocation.thread.providerInstanceId);
      yield* callSnapshot(args);
      expect(yield* sessions.takeToolResult(threadId, "preview_snapshot", args)).toMatchObject({
        content: [{ type: "image", mimeType: "image/png", data: png }],
        structuredContent: {
          url: snapshotResult.url,
          screenshot: { mimeType: "image/png", width: 1, height: 1 },
        },
      });
    }),
  ).pipe(Effect.provide(layerTest.pipe(Layer.provideMerge(McpProviderSessions.layer)))),
);

it.effect("refuses preview tools to a client outside a thread before they run", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const readOnly = {
      ...invocation,
      thread: undefined,
      requestNamespace: "client:session-1",
      client: { sessionId: "session-1", label: "Claude Code", access: "read-only" as const },
    };
    const click = yield* server
      .callTool({ name: "preview_act", arguments: { action: "click", locator: "text=Send" } })
      .pipe(
        Effect.flip,
        Effect.provideService(McpInvocationContext.McpInvocationContext, readOnly),
        Effect.provideService(McpSchema.McpServerClient, client),
      );
    expect(click.message).toContain("Tool 'preview_act' not found");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("advertises the compact input schema for every registered tool", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const tools: Record<string, Tool.Any> = PreviewToolkit.tools;

    expect(server.tools.length).toBe(Object.keys(tools).length);
    for (const { tool } of server.tools) {
      expect(tool.inputSchema, tool.name).toEqual(advertisedJsonSchema(tools[tool.name]!));
    }
  }).pipe(Effect.provide(layerTest)),
);

it.effect("checks each preview_act action against that action's own input", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const inputs = yield* serveSnapshots("mcp-act-client", {});

      const missingKey = yield* callTool("preview_act", { action: "press" });
      expect(missingKey.isError).toBe(true);
      expect(inputs).toEqual([]);

      const click = yield* callTool("preview_act", {
        action: "click",
        locator: "text=Send",
        key: "Enter",
      });
      expect(click.isError).toBe(false);
      expect(inputs[0]).toEqual({ locator: "text=Send" });

      yield* callTool("preview_act", { action: "type", selector: "#name", text: "Ada" });
      expect(inputs.at(-2)).toEqual({ selector: "#name", text: "Ada" });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("decodes null optional arguments the way it decodes omitted ones", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const thread = { threadId: "thread-null-arguments" };
    yield* callTool("kcode_thread_read", thread);
    yield* callTool("kcode_thread_read", { ...thread, afterPosition: null, view: null });
    yield* callTool("delegate_task", { task: "Inspect", target: {} });
    yield* callTool("delegate_task", { task: "Inspect", title: null, target: { model: null } });
    yield* callTool("kcode_project_update", { projectId: "project-1", projectIcon: null });

    expect(calls).toHaveLength(5);
    expect(calls[1]).toEqual(calls[0]);
    expect(calls[3]).toEqual(calls[2]);
    expect(calls[4]).toStrictEqual({ projectId: "project-1", projectIcon: null });
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("decodes a JSON-stringified delegate target as the same object", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const task = "Inspect";
    const target = {
      providerInstanceId: "codex",
      model: "gpt-6.2-sol",
      options: { reasoningEffort: "medium" },
    };
    yield* callTool("delegate_task", { task, target });
    yield* callTool("delegate_task", { task, target: JSON.stringify(target) });

    for (const invalidTarget of ["{model:", '{"model":42}']) {
      const error = yield* Effect.flip(callTool("delegate_task", { task, target: invalidTarget }));
      expect(error).toBeInstanceOf(McpSchema.InvalidParams);
    }
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual({
      task,
      target: {
        ...target,
        options: [{ id: "reasoningEffort", value: "medium" }],
      },
    });
    expect(calls[1]).toEqual(calls[0]);
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect("rejects arguments a tool does not declare instead of dropping them", () => {
  const calls: Array<unknown> = [];
  return Effect.gen(function* () {
    const launch = yield* Effect.flip(
      callTool("kcode_thread_launch", { title: "Repro", scratch: true, prompt: "say hi" }),
    );
    const wait = yield* Effect.flip(
      callTool("kcode_thread_wait", { threadId: "thread-excess-arguments", timeout: 5_000 }),
    );

    expect(calls).toEqual([]);
    expect(launch.message).toContain('Unknown argument "prompt"');
    expect(wait.message).toContain('Unknown argument "timeout"');
  }).pipe(Effect.provide(layerRecordingTools(calls)));
});

it.effect(
  "clamps kcode_thread_read page sizes above their maximum instead of rejecting the call",
  () => {
    const calls: Array<unknown> = [];
    return Effect.gen(function* () {
      const thread = { threadId: "thread-clamped-arguments" };
      // Codex never shows the model these bounds, so an over-large page must still read.
      yield* callTool("kcode_thread_read", {
        ...thread,
        limit: 150,
        runLimit: 80,
        maxCharsPerItem: 60_000,
      });
      yield* callTool("kcode_thread_read", {
        ...thread,
        limit: 100,
        runLimit: 50,
        maxCharsPerItem: 20_000,
      });
      yield* callTool("kcode_thread_read", {
        ...thread,
        limit: 7,
        runLimit: 1,
        maxCharsPerItem: 1,
      });

      expect(calls).toEqual([
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 100, runLimit: 50, maxCharsPerItem: 20_000 },
        { ...thread, limit: 7, runLimit: 1, maxCharsPerItem: 1 },
      ]);
    }).pipe(Effect.provide(layerRecordingTools(calls)));
  },
);

it.effect("bounds large ARIA trees without dropping every server locator", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const accessibilityTree = Array.from(
        { length: 2_000 },
        (_, index) => `- button "删除 ${index}" [ref=kcode-snapshot-e${index}]`,
      ).join("\n");
      const visibleText = Array.from({ length: 700 }, (_, index) => `Row ${index} value`).join(
        "\n",
      );
      yield* serveSnapshots("mcp-large-server-refs", {
        ...snapshotResult,
        visibleText,
        accessibilityTree,
      });
      const result = yield* callSnapshot({ includeImage: false });
      expect(result.isError).toBe(false);
      const metadata = result.structuredContent as {
        accessibilityTree: string;
        visibleText: string;
      };
      expect(metadata.visibleText.slice(0, 1_000)).toBe(visibleText.slice(0, 1_000));
      expect(metadata.accessibilityTree).toContain("[ref=kcode-snapshot-e0]");
      expect(metadata.accessibilityTree.length).toBeLessThan(accessibilityTree.length);
      const body = result.content[1];
      expect(Buffer.byteLength(body?.type === "text" ? body.text : "", "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the snapshot text under the agent's output ceiling", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const pageText = "/Users/theo/Code/project\nClaude, Codex · 79 threads\n".repeat(600);
      const oversized = {
        ...snapshotResult,
        visibleText: pageText,
        accessibilityTree: { nodes: Array.from({ length: 2_000 }, (_, i) => ({ nodeId: `${i}` })) },
        consoleEntries: Array.from({ length: 100 }, (_, i) => ({
          level: "log",
          text: `entry ${i}`,
          timestamp: "t",
        })),
      };
      yield* serveSnapshots("mcp-bounded-client", oversized);

      const snapshot = yield* callSnapshot({ includeImage: false });

      expect(snapshot.isError).toBe(false);
      const [identity, text, notice] = snapshot.content;
      expect(identity?.type === "text" ? decodeJsonText(identity.text) : null).toEqual({
        url: oversized.url,
      });
      expect(text?.type).toBe("text");
      const body = text?.type === "text" ? text.text : "";
      expect(Buffer.byteLength(body, "utf8")).toBeLessThanOrEqual(
        McpHttpServer.MAX_SNAPSHOT_TEXT_BYTES,
      );
      const parsed = decodeJsonText(body) as {
        readonly accessibilityTree?: unknown;
        readonly visibleText: string;
        readonly consoleEntries: ReadonlyArray<{ readonly text: string }>;
      };
      expect(parsed.accessibilityTree).toBeUndefined();
      expect(parsed.visibleText.length).toBeLessThanOrEqual(8_001);
      expect(parsed.consoleEntries).toHaveLength(40);
      expect(parsed.consoleEntries[0]?.text).toBe("entry 60");
      expect(notice?.type === "text" ? notice.text : "").toContain("accessibilityTree");
      expect(notice?.type === "text" ? notice.text : "").toContain("60 older console entries");
      expect(snapshot.structuredContent).toEqual({
        ...parsed,
        omitted: expect.arrayContaining(["60 older console entries"]),
      });
    }),
  ).pipe(Effect.provide(layerTest)),
);

it.effect(
  "a tool asks a sessionless client for approval and reads the answer on the next call",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const token = "providerTokenWithoutDots";
        const scope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "provider-session",
          thread: {
            threadId: ThreadId.make("thread-provider"),
            providerSessionId: "provider-session",
            providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        const AskToolkit = Toolkit.make(
          Tool.make("ask", {
            description: "Asks for approval.",
            success: Schema.Struct({ answer: Schema.String }),
          }),
        );
        let runs = 0;
        const layerServer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            AskToolkit,
            McpToolAccess.toLayer(AskToolkit, {
              ask: McpToolAccess.reads(() =>
                Effect.sync(() => runs++).pipe(
                  Effect.andThen(
                    McpClientInput.askApproval({
                      key: "go",
                      state: "state-1",
                      message: "Run it?",
                    }),
                  ),
                  Effect.map((answer) => ({ answer })),
                ),
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  presented === token
                    ? (scope as McpInvocationContext.McpThreadInvocationScope)
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(layerServer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
        );
        const call = (clientCapabilities: object, continuation: object = {}) =>
          httpClient
            .post("/mcp", {
              headers: {
                accept: "application/json, text/event-stream",
                "mcp-method": "tools/call",
                "mcp-name": "ask",
                "mcp-protocol-version": "2026-07-28",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "ask",
                    arguments: {},
                    ...continuation,
                    _meta: {
                      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                      "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
                      "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
                    },
                  },
                }),
                "application/json",
              ),
            })
            .pipe(
              Effect.flatMap((response) => response.json),
              Effect.map((body) => (body as { readonly result: Record<string, unknown> }).result),
            );
        const canAsk = { elicitation: { form: {} } };

        const asked = yield* call(canAsk);
        expect(asked).toMatchObject({
          resultType: "input_required",
          requestState: "state-1",
          inputRequests: {
            go: {
              method: "elicitation/create",
              params: {
                mode: "form",
                message: "Run it?",
                requestedSchema: { type: "object", properties: {} },
              },
            },
          },
        });
        const answer = (action: string, requestState: string) =>
          call(canAsk, { inputResponses: { go: { action } }, requestState });
        expect(yield* answer("accept", "state-1")).toMatchObject({
          structuredContent: { answer: "accepted" },
        });
        expect(yield* answer("decline", "state-1")).toMatchObject({
          structuredContent: { answer: "declined" },
        });
        // An answer given for another state is not an answer to this question.
        expect(yield* answer("accept", "state-0")).toMatchObject({ resultType: "input_required" });
        expect(yield* call({})).toMatchObject({ structuredContent: { answer: "unavailable" } });
        // A client that takes only URL requests cannot show this one.
        expect(yield* call({ elicitation: { url: {} } })).toMatchObject({
          structuredContent: { answer: "unavailable" },
        });
        expect(runs).toBe(6);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("answers 2026-07-28 discovery and keeps 2025-06-18 as the initialize fallback", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "providerTokenWithoutDots";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports success.",
          success: Schema.Struct({ ok: Schema.Boolean }),
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() => Effect.succeed({ ok: true })),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(
                presented === token
                  ? (scope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = (yield* HttpClient.HttpClient).pipe(
        HttpClient.mapRequest(HttpClientRequest.bearerToken(token)),
      );

      const discoverResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "server/discover",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"server/discover","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientCapabilities":{},"io.modelcontextprotocol/clientInfo":{"name":"mcp-test","version":"1.0.0"}}}}`,
          "application/json",
        ),
      });
      expect(discoverResponse.status).toBe(200);
      const discovered = (yield* discoverResponse.json) as {
        result: { supportedVersions: ReadonlyArray<string> };
      };
      expect(discovered.result.supportedVersions).toEqual(
        expect.arrayContaining(["2026-07-28", "2025-06-18"]),
      );

      const toolsResponse = yield* httpClient.post("/mcp", {
        headers: {
          accept: "application/json, text/event-stream",
          "mcp-method": "tools/list",
          "mcp-protocol-version": "2026-07-28",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/list",
            params: {
              _meta: {
                "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                "io.modelcontextprotocol/clientCapabilities": {},
                "io.modelcontextprotocol/clientInfo": { name: "mcp-test", version: "1.0.0" },
              },
            },
          }),
          "application/json",
        ),
      });
      expect(toolsResponse.status).toBe(200);
      const tools = (yield* toolsResponse.json) as {
        error?: unknown;
        result: { tools: ReadonlyArray<{ name: string }> };
      };
      expect(tools.error).toBeUndefined();
      expect(tools.result.tools).toEqual(
        expect.arrayContaining([expect.objectContaining({ name: "probe" })]),
      );

      // The Go MCP SDK sends this without request metadata, though 2026-07-28 does not define it.
      const rootsChanged = (
        client: HttpClient.HttpClient,
        message: object = {},
        headers: Record<string, string> = {},
      ) =>
        client.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            "mcp-method": "notifications/roots/list_changed",
            "mcp-protocol-version": "2026-07-28",
            ...headers,
          },
          body: HttpBody.text(
            JSON.stringify({
              jsonrpc: "2.0",
              method: "notifications/roots/list_changed",
              params: {},
              ...message,
            }),
            "application/json",
          ),
        });
      const acknowledged = yield* rootsChanged(httpClient);
      expect(acknowledged.status).toBe(202);
      expect(yield* acknowledged.text).toBe("");
      expect((yield* rootsChanged(yield* HttpClient.HttpClient)).status).toBe(401);
      expect((yield* rootsChanged(httpClient, { id: 7 })).status).toBe(400);
      expect((yield* rootsChanged(httpClient, {}, { origin: "https://example.com" })).status).toBe(
        403,
      );

      const initializeResponse = yield* httpClient.post("/mcp", {
        headers: { accept: "application/json, text/event-stream" },
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"initialize","params":{"protocolVersion":"2099-01-01","capabilities":{},"clientInfo":{"name":"mcp-test","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initializeResponse.status).toBe(200);
      const initialized = (yield* initializeResponse.json) as {
        result: { protocolVersion: string };
      };
      expect(initialized.result.protocolVersion).toBe("2025-06-18");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits provider and OAuth client credentials and points only clients at OAuth", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const providerToken = "providerTokenWithoutDots";
      const clientToken = "client-payload.client-signature";
      const providerScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "provider-session",
        thread: {
          threadId: ThreadId.make("thread-provider"),
          providerSessionId: "provider-session",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const clientScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "client:session-1",
        thread: undefined,
        client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const seen: Array<McpInvocationContext.McpInvocationScope> = [];
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports the caller.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() =>
              McpInvocationContext.McpInvocationContext.pipe(
                Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                Effect.as({ ok: true }),
              ),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                token === providerToken
                  ? (providerScope as McpInvocationContext.McpThreadInvocationScope)
                  : undefined,
              ),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${clientToken}` ? clientScope : undefined,
              ),
          }),
        ),
        Layer.provide(ServerHttp.layerBrowserApiCors),
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-origin-test-" }).pipe(
            Layer.provide(NodeServices.layer),
          ),
        ),
      );
      const traced = recordSpans();
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
        Effect.withTracer(traced.tracer),
      );
      const httpClient = yield* HttpClient.HttpClient;
      const call = (token: string | undefined) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          if (initialize.status !== 200) return initialize;
          return yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"probe","arguments":{}}}`,
              "application/json",
            ),
          });
        });

      expect((yield* call(providerToken)).status).toBe(200);
      // The tool gets its own span, without its arguments, which starts once authentication has ended.
      const toolSpan = traced.spans.find((span) => span.name === "mcp.tool.probe");
      expect(Object.fromEntries(toolSpan?.attributes ?? [])).toEqual({
        "rpc.system": "mcp",
        "rpc.method": "tools/call",
        "mcp.tool.name": "probe",
      });
      const authSpan = traced.spans.find(
        (span) =>
          span.name === "McpHttpServer.authenticateRequest" && span.traceId === toolSpan?.traceId,
      );
      expect(authSpan).toBeDefined();
      expect(traced.order.slice(0, traced.order.indexOf(`start ${toolSpan?.spanId}`))).toContain(
        `end ${authSpan?.spanId}`,
      );
      expect((yield* call(clientToken)).status).toBe(200);
      expect(seen.map((scope) => scope.requestNamespace)).toEqual([
        "provider-session",
        "client:session-1",
      ]);

      const missing = yield* call(undefined);
      expect(missing.status).toBe(401);
      expect(missing.headers["www-authenticate"]).toMatch(
        /^Bearer resource_metadata="http:\/\/[^"]+\/\.well-known\/oauth-protected-resource\/mcp"$/,
      );

      const expiredClient = yield* call("stale-payload.stale-signature");
      expect(expiredClient.headers["www-authenticate"]).toContain("resource_metadata=");
      expect(expiredClient.headers["www-authenticate"]).toContain('error="invalid_token"');

      const spansBeforeRejection = traced.spans.length;
      const deadProvider = yield* call("deadProviderToken");
      expect(deadProvider.status).toBe(401);
      expect(deadProvider.headers["www-authenticate"]).toBe('Bearer error="invalid_token"');
      // A rejected credential is recorded on the auth span, and nothing is handled.
      const rejectedSpans = traced.spans.slice(spansBeforeRejection);
      expect(
        rejectedSpans
          .filter((span) => span.name === "McpHttpServer.authenticateRequest")
          .map((span) => span.events.map(([name]) => name)),
      ).toEqual([[expect.stringContaining("unknown_or_expired_token")]]);
      expect(
        rejectedSpans.filter(
          (span) => span.name.startsWith("mcp.tool.") || span.name.startsWith("McpServer."),
        ),
      ).toEqual([]);

      // A present, disallowed Origin is refused with 403 before credentials or CORS answer.
      const foreignOrigin = (method: "POST" | "OPTIONS", token: string | undefined) =>
        httpClient.execute(
          HttpClientRequest.make(method)("/mcp", {
            headers: {
              origin: "https://untrusted.invalid",
              accept: "application/json, text/event-stream",
              "access-control-request-method": "POST",
              ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
            },
            ...(method === "POST"
              ? {
                  body: HttpBody.text(
                    `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                    "application/json",
                  ),
                }
              : {}),
          }),
        );
      expect((yield* foreignOrigin("POST", providerToken)).status).toBe(403);
      expect((yield* foreignOrigin("POST", undefined)).status).toBe(403);
      expect((yield* foreignOrigin("OPTIONS", undefined)).status).toBe(403);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("admits a static API token over plain HTTP until it is revoked", () => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerApiTokens = McpApiTokenStore.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(layerPlatform),
  );
  const layerTest = Layer.mergeAll(
    layerPlatform,
    layerApiTokens,
    ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-api-token-test-" }).pipe(
      Layer.provide(layerPlatform),
    ),
    NodeHttpServer.layerTest,
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({
        label: "Grok Bot",
        authority: "unattended",
        expiresInDays: null,
      });
      const seen: Array<McpInvocationContext.McpInvocationScope> = [];
      const ProbeToolkit = Toolkit.make(
        Tool.make("probe", {
          description: "Reports the caller.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const layerServer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          ProbeToolkit,
          McpToolAccess.toLayer(ProbeToolkit, {
            probe: McpToolAccess.reads(() =>
              McpInvocationContext.McpInvocationContext.pipe(
                Effect.tap((scope) => Effect.sync(() => seen.push(scope))),
                Effect.as({ ok: true }),
              ),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.die("unused"),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${created.secret}`,
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"grok-bot","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(initialize.status).toBe(200);
      const sessionHeaders = {
        ...headers,
        "mcp-session-id": initialize.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      };
      const toolsList = yield* httpClient.post("/mcp", {
        headers: sessionHeaders,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
          "application/json",
        ),
      });
      expect(toolsList.status).toBe(200);
      const called = yield* httpClient.post("/mcp", {
        headers: sessionHeaders,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"probe","arguments":{}}}`,
          "application/json",
        ),
      });
      expect(called.status).toBe(200);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({
        requestNamespace: `api-token:${created.token.id}`,
        thread: undefined,
        client: {
          sessionId: `api-token:${created.token.id}`,
          label: "Grok Bot",
          access: "full-access",
          apiTokenId: created.token.id,
          authority: "unattended",
        },
      });

      yield* store.revoke(created.token.id);
      const revoked = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":4,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"grok-bot","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      expect(revoked.status).toBe(401);
    }),
  ).pipe(Effect.provide(layerTest));
});

it.effect("accepts case-insensitive MCP bearer schemes and diagnoses rejected credentials", () => {
  const messages: Array<unknown> = [];
  const logger = Logger.make(({ message }) => messages.push(message));
  const layerAuth = Layer.mergeAll(EnvironmentAuth.layer, McpSessionRegistry.layer).pipe(
    Layer.provideMerge(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-auth-header-test-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const registry = yield* McpSessionRegistry.McpSessionRegistry;
      const issued = yield* registry.issue({
        threadId,
        providerInstanceId: ProviderInstanceId.make("codex"),
      });
      const providerToken = issued.config.authorizationHeader.slice("Bearer ".length);
      const oauth = yield* auth.issueMcpClientSession({
        label: "MCP header test",
        access: "read-only",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      yield* HttpRouter.serve(
        McpHttpServer.layerMcpTransport(Layer.empty).pipe(
          Layer.provide(McpOAuth.layerMcpClientAuthenticator),
          Layer.provide(ServerSettings.layerTest()),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const initialize = (authorization?: string) =>
        httpClient.post("/mcp", {
          headers: {
            accept: "application/json, text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"mcp-header-test","version":"1.0.0"}}}`,
            "application/json",
          ),
        });

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        for (const [kind, token] of [
          ["provider", providerToken],
          ["OAuth", oauth.token],
        ]) {
          const response = yield* initialize(`${scheme} ${token}`);
          expect.soft(response.status, `${kind} ${scheme}`).toBe(200);
        }
      }
      messages.length = 0;
      for (const [authorization, reason] of [
        [undefined, "missing_authorization_header"],
        [`Basic ${providerToken}`, "unsupported_scheme"],
        ["Bearer", "missing_bearer_token"],
        ["bEaReR ", "missing_bearer_token"],
        [`bearer ${providerToken.toUpperCase()}`, "unknown_or_expired_token"],
        [`bEaReR ${oauth.token.toUpperCase()}`, "unknown_or_expired_token"],
      ] as const) {
        const response = yield* initialize(authorization);
        expect(response.status).toBe(401);
        expect
          .soft(messages.at(-1))
          .toEqual(["rejected MCP request with an unusable credential", { reason }]);
        const body = yield* response.text;
        expect(body).not.toContain(providerToken);
        expect(body).not.toContain(oauth.token);
        expect(JSON.stringify(response.headers)).not.toContain(providerToken);
        expect(JSON.stringify(response.headers)).not.toContain(oauth.token);
      }
      yield* registry.revokeThread(threadId);
      yield* auth.revokeSession(oauth.sessionId);
      for (const token of [providerToken, oauth.token]) {
        expect((yield* initialize(`bearer ${token}`)).status).toBe(401);
      }
      expect(JSON.stringify(messages)).not.toContain(providerToken);
      expect(JSON.stringify(messages)).not.toContain(oauth.token);
      expect(JSON.stringify(messages)).not.toContain(providerToken.toUpperCase());
      expect(JSON.stringify(messages)).not.toContain(oauth.token.toUpperCase());
    }),
  ).pipe(
    Effect.provide(
      layerAuth.pipe(
        Layer.provideMerge(NodeHttpServer.layerTest),
        Layer.provideMerge(Logger.layer([logger], { mergeWithExisting: false })),
      ),
    ),
  );
});

it.effect("gives outside clients an upload URL on the origin their request reached", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const token = "outsideClientToken";
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: `client:${token}`,
        thread: undefined,
        client: { sessionId: token, label: "Hosted agent", access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerAttachmentToolkit,
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        // Signs in the way an OAuth client such as a hosted ChatGPT app does.
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${token}` ? scope : undefined,
              ),
          }),
        ),
        Layer.provide(
          AssetSigner.layer.pipe(
            Layer.provideMerge(ServerSecretStore.layer),
            Layer.provideMerge(
              ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-upload-" }),
            ),
            Layer.provideMerge(DocumentText.layer),
            Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const prepareUpload = (proxyHeaders: Record<string, string>) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...proxyHeaders,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "kcode_attachment_prepare_upload",
                  arguments: {
                    upload: {
                      type: "image",
                      name: "shot.png",
                      mimeType: "image/png",
                      sizeBytes: 6,
                    },
                  },
                },
              }),
              "application/json",
            ),
          });
          const body = (yield* response.json) as {
            result: { structuredContent: { uploadUrl: string } };
          };
          return body.result.structuredContent;
        });

      const direct = yield* prepareUpload({});
      const { address } = yield* HttpServer.HttpServer;
      if (!NetAddress.isInetAddress(address)) throw new Error("Expected a TCP test server");
      expect(new URL(direct.uploadUrl).origin).toBe(`http://127.0.0.1:${address.port}`);

      const proxied = yield* prepareUpload({ "x-forwarded-proto": "https" });
      expect(new URL(proxied.uploadUrl).protocol).toBe("https:");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("offers agent feedback tools only while the setting is on, to every client", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const agentScope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "agentToken",
        thread: {
          threadId: ThreadId.make("thread-feedback"),
          providerSessionId: "agentToken",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      // Any OAuth client can register under the label `kcode feedback` signs in with.
      const cliScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "cliToken",
        thread: undefined,
        client: { sessionId: "cli", label: FEEDBACK_CLI_CLIENT_LABEL, access: "full-access" },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const settingsContext = yield* Layer.build(ServerSettings.layerTest());
      const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(FeedbackToolkit, FeedbackHandlers.layer),
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(Layer.succeedContext(settingsContext)),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.mock(Feedback.FeedbackService)({})),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "agentToken" ? agentScope : undefined),
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator)({
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === "Bearer cliToken" ? cliScope : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const rpc = (token: string, method: string, params: object) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const response = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
              "application/json",
            ),
          });
          // tool_search answers as a stream, its result after the list_changed notice.
          const text = yield* response.text;
          const messages = text.startsWith("data:")
            ? text
                .split("\n")
                .filter((line) => line.startsWith("data:"))
                .map((line) => JSON.parse(line.slice(5)) as { readonly id?: number })
            : [JSON.parse(text) as { readonly id?: number }];
          return messages.find((message) => message.id === 2) as {
            readonly result?: {
              readonly tools?: ReadonlyArray<{ readonly name: string }>;
              readonly structuredContent?: { readonly tools?: ReadonlyArray<{ name: string }> };
              readonly content?: ReadonlyArray<{ readonly text: string }>;
            };
            readonly error?: unknown;
          };
        });
      const listed = (token: string) =>
        rpc(token, "tools/list", {}).pipe(
          Effect.map((body) => body.result?.tools?.map((tool) => tool.name)),
        );
      // Only provider sessions can search.
      const found = rpc("agentToken", "tools/call", {
        name: "tool_search",
        arguments: { query: "kcode_feedback feedback report" },
      }).pipe(
        Effect.map((body) => body.result?.structuredContent?.tools?.map((tool) => tool.name)),
      );
      const report = (token: string) =>
        rpc(token, "tools/call", {
          name: "kcode_feedback",
          arguments: { kind: "bug", subject: "", expected: "a", actual: "b", workaround: "" },
        });

      expect(yield* found).toEqual([]);
      expect(yield* listed("agentToken")).toEqual(["tool_batch"]);
      expect(yield* listed("cliToken")).toEqual([]);
      for (const token of ["agentToken", "cliToken"]) {
        // `kcode feedback` turns exactly this answer into the Labs message.
        expect(yield* report(token)).toMatchObject({
          error: { code: -32602, message: "Tool 'kcode_feedback' not found" },
        });
      }

      yield* settings.updateSettings({ agentFeedback: { mode: "on-request" } });
      expect(yield* found).toEqual(expect.arrayContaining(["kcode_feedback"]));
      expect(yield* listed("agentToken")).toEqual(["kcode_feedback", "tool_batch"]);
      expect(yield* listed("cliToken")).toEqual(["kcode_feedback"]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "lists watch tools only to threads that are not delegated children, forge tools only where the project has a forge, and Maestro tools only in its project",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const scopeFor = (
          token: string,
          subagent: boolean,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("codex"),
            subagent,
          },
          client: undefined,
          capabilities: new Set(["pull-requests"]),
          issuedAt: 1,
        });
        const apiTokenScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "apiToken",
          thread: undefined,
          client: {
            sessionId: "api-token:token-1",
            label: "API token",
            access: "full-access",
            apiTokenId: "token-1",
            authority: "unattended",
          },
          capabilities: new Set(["pull-requests"]),
          issuedAt: 1,
        };
        const outsideClientScope = (
          sessionId: string,
          linked: boolean,
        ): McpInvocationContext.McpInvocationScope => ({
          environmentId,
          requestNamespace: sessionId,
          thread: undefined,
          client: {
            sessionId,
            label: "Outside client",
            access: "full-access",
            ...(linked ? { linked: true } : {}),
          },
          capabilities: new Set(["pull-requests"]),
          issuedAt: 1,
        });
        const scopes = new Map<string, McpInvocationContext.McpInvocationScope>([
          ["parentToken", scopeFor("parentToken", false)],
          ["childToken", scopeFor("childToken", true)],
          ["noForgeToken", scopeFor("noForgeToken", false)],
          ["maestroToken", scopeFor("maestroToken", false)],
          ["ownedToken", scopeFor("ownedToken", false)],
          ["suiteOwnedToken", scopeFor("suiteOwnedToken", false)],
          ["suiteAgentToken", scopeFor("suiteAgentToken", false)],
          ["suiteMemberToken", scopeFor("suiteMemberToken", false)],
          ["projectToken", scopeFor("projectToken", false)],
          ["scratchToken", scopeFor("scratchToken", false)],
          ["deletedProjectToken", scopeFor("deletedProjectToken", false)],
          ["offProjectToken", scopeFor("offProjectToken", false)],
          ["offSuiteMemberToken", scopeFor("offSuiteMemberToken", false)],
          ["apiToken", apiTokenScope],
          ["outsideToken", outsideClientScope("outsideToken", false)],
          ["linkedToken", outsideClientScope("linkedToken", true)],
        ]);
        const settingsContext = yield* Layer.build(ServerSettings.layerTest());
        const settings = Context.get(settingsContext, ServerSettings.ServerSettingsService);
        const serverLayer = McpHttpServer.layerMcpTransport(
          Layer.mergeAll(
            McpHttpServer.layerPullRequestsToolkit,
            McpHttpServer.layerMaestroToolkits,
            McpHttpServer.layerSuiteToolkits,
            McpHttpServer.layerProjectKnowledgeToolkit,
          ),
        ).pipe(
          Layer.provide(Layer.succeedContext(settingsContext)),
          Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-maestro-" })),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (token) =>
                Effect.succeed(
                  scopes.get(token) as McpInvocationContext.McpThreadInvocationScope | undefined,
                ),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ProjectStore.ProjectStoreV2)({}),
              Layer.mock(ProjectService.ProjectService)({
                getById: (projectId) =>
                  Effect.succeed(
                    projectId === ProjectId.make("project-deletedProjectToken")
                      ? Option.none()
                      : Option.some({ id: projectId, title: "Project", deletedAt: null } as never),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "",
                isScratchProject: (projectId) =>
                  Effect.succeed(projectId === ProjectId.make("project-scratch")),
                scratchProjectState: (projectId) =>
                  Effect.succeed(
                    projectId === ProjectId.make("project-scratch")
                      ? ("scratch" as const)
                      : ("not-scratch" as const),
                  ),
              }),
              Layer.mock(ProjectKnowledge.ProjectKnowledge)({}),
              Layer.mock(ProjectWiki.ProjectWiki)({}),
              Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
              Layer.mock(PullRequestService.PullRequestService)({
                servesProject: (projectId) => Effect.succeed(projectId !== "project-noForgeToken"),
                pollsChecks: () => false,
              }),
              Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
              Layer.mock(GitManager.GitManager)({}),
              Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
              Layer.mock(Orchestrator.OrchestratorV2)({}),
              Layer.mock(MaestroThreadReports)({
                ownerKindOf: (threadId) =>
                  Effect.succeed(
                    threadId === ThreadId.make("thread-ownedToken")
                      ? ("maestro" as const)
                      : threadId === ThreadId.make("thread-suiteOwnedToken")
                        ? ("suite" as const)
                        : null,
                  ),
              }),
              Layer.mock(ProjectionStore.ProjectionStoreV2)({
                getThreadShell: (threadId) =>
                  Effect.succeed({
                    ...McpToolAccessTestkit.liveThreadShell(threadId),
                    projectId:
                      threadId === ThreadId.make("thread-maestroToken")
                        ? MAESTRO_PROJECT_ID
                        : threadId === ThreadId.make("thread-suiteAgentToken")
                          ? SUITES_PROJECT_ID
                          : threadId === ThreadId.make("thread-scratchToken")
                            ? ProjectId.make("project-scratch")
                            : ProjectId.make(threadId.replace("thread-", "project-")),
                  }),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
              ProviderRegistry.layerEmpty,
              Layer.mock(ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator)({}),
              Layer.mock(SecretRequests.SecretRequests)({}),
              Layer.mock(MaestroMemory.MaestroMemory)({}),
              Layer.mock(MaestroConsolidation.MaestroConsolidation)({}),
              NodeSqliteClient.layer({ filename: ":memory:" }),
              Layer.mock(SuiteMirror.SuiteMirror)({
                suiteOfThread: () => Effect.succeedNone,
                kanban: {} as never,
              }),
              Layer.mock(GlobalSkillService.GlobalSkillService)({}),
              Layer.mock(ControlPlaneSource.ControlPlaneSource)({}),
              Layer.mock(PeerLinks.PeerLinks)({}),
              Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({}),
              Layer.mock(ThreadSearch.ThreadSearch)({}),
              Layer.mock(SuiteWiki.SuiteWiki)({}),
              Layer.mock(SuiteKanban.SuiteKanban)({}),
              Layer.mock(SuiteService.SuiteService)({
                suiteOfThread: ({ threadId }) =>
                  Effect.succeed(
                    threadId === ThreadId.make("thread-suiteAgentToken")
                      ? Option.some({ suite: { id: suiteId }, agent: true } as never)
                      : threadId === ThreadId.make("thread-suiteMemberToken") ||
                          threadId === ThreadId.make("thread-offSuiteMemberToken")
                        ? Option.some({ suite: { id: suiteId }, agent: false } as never)
                        : Option.none(),
                  ),
              }),
              Layer.mock(RemoteCoordinatorOutbox)({}),
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const listedTools = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const listed = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                "application/json",
              ),
            });
            const body = (yield* listed.json) as {
              readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
            };
            return body.result.tools.map((tool) => tool.name);
          });

        const parentTools = yield* listedTools("parentToken");
        const childTools = yield* listedTools("childToken");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "link_pull_request",
            "watch_pull_request",
            "unwatch_pull_request",
          ]),
        );
        expect(childTools).toContain("link_pull_request");
        expect(childTools).not.toContain("watch_pull_request");
        expect(childTools).not.toContain("unwatch_pull_request");
        expect(parentTools).toEqual(
          expect.arrayContaining([
            "pull_request_read",
            "pull_request_review",
            "pull_request_merge",
            "ci_logs",
            "ci_rerun",
          ]),
        );
        const noForgeTools = yield* listedTools("noForgeToken");
        expect(noForgeTools).toEqual(
          expect.arrayContaining(["link_pull_request", "watch_pull_request"]),
        );
        expect(
          noForgeTools.filter((name) => name.startsWith("pull_request_") || name.startsWith("ci_")),
        ).toEqual([]);

        const maestroTools = yield* listedTools("maestroToken");
        expect(maestroTools).toEqual(
          expect.arrayContaining([
            "maestro_read_file",
            "maestro_memory_read",
            "maestro_memory_write",
            "maestro_memory_forget",
            "maestro_search",
          ]),
        );
        expect(parentTools.filter((name) => name.startsWith("maestro_"))).toEqual([]);

        // Every thread but Maestro's own can message Maestro.
        expect(yield* listedTools("ownedToken")).toContain("kcode_maestro_send");
        expect(parentTools).toContain("kcode_maestro_send");
        expect(maestroTools).not.toContain("kcode_maestro_send");

        // Only a thread whose turn a Suite agent started can message that Suite agent.
        expect(yield* listedTools("suiteOwnedToken")).toContain("kcode_suite_send");
        expect(yield* listedTools("suiteOwnedToken")).toContain("kcode_maestro_send");

        // A Suite agent gets its own tools; a member thread reads the Suite's memory and shares its artifacts.
        const suiteAgentTools = yield* listedTools("suiteAgentToken");
        expect(suiteAgentTools).toEqual(
          expect.arrayContaining([
            "suite_memory_read",
            "suite_memory_search",
            "suite_memory_write",
            "suite_memory_forget",
            "suite_thread_list",
            "suite_thread_adopt",
            "suite_thread_remove",
            "suite_goal_update",
            "suite_commitment_open",
            "suite_commitment_update",
            "suite_commitment_close",
            "suite_commitment_list",
            "suite_recall",
            "suite_artifact_list",
            "suite_artifact_read",
            "suite_artifact_search",
            "suite_artifact_write",
            "suite_artifact_delete",
            "suite_wiki_index",
            "suite_wiki_read",
            "suite_wiki_search",
            "suite_kanban_list",
            "suite_kanban_search",
            "suite_kanban_read",
            "suite_kanban_upsert",
            "suite_kanban_comment",
            "suite_kanban_link",
            // A Suite agent can always message Maestro, whoever started its turn.
            "kcode_maestro_send",
          ]),
        );
        expect(suiteAgentTools).not.toContain("kcode_suite_send");
        const suiteMemberTools = yield* listedTools("suiteMemberToken");
        expect(suiteMemberTools.filter((name) => name.startsWith("suite_"))).toEqual([
          "suite_memory_read",
          "suite_memory_search",
          "suite_memory_write",
          "suite_memory_forget",
          "suite_recall",
          "suite_artifact_list",
          "suite_artifact_read",
          "suite_artifact_search",
          "suite_artifact_write",
          "suite_artifact_delete",
          "suite_wiki_index",
          "suite_wiki_read",
          "suite_wiki_search",
          "suite_kanban_list",
          "suite_kanban_search",
          "suite_kanban_read",
          "suite_kanban_upsert",
          "suite_kanban_comment",
          "suite_kanban_link",
        ]);
        expect(parentTools.filter((name) => name.startsWith("suite_"))).toEqual([]);
        expect(parentTools.filter((name) => name.startsWith("kcode_suite_"))).toEqual([]);

        const projectToolNames = (names: ReadonlyArray<string>) =>
          names.filter((name) => name.startsWith("project_")).sort();
        const allProjectTools = [
          "project_recall",
          "project_memory_read",
          "project_memory_search",
          "project_memory_write",
          "project_memory_forget",
          "project_artifact_list",
          "project_artifact_read",
          "project_artifact_search",
          "project_artifact_write",
          "project_artifact_delete",
          "project_wiki_index",
          "project_wiki_read",
          "project_wiki_search",
        ].sort();
        // An ordinary project thread gets project tools and no Suite tools.
        const projectTools = yield* listedTools("projectToken");
        expect(projectToolNames(projectTools)).toEqual(allProjectTools);
        expect(projectTools.filter((name) => name.startsWith("suite_"))).toEqual([]);
        // A Suite member in an eligible project gets both sets.
        expect(projectToolNames(suiteMemberTools)).toEqual(allProjectTools);
        expect(suiteMemberTools.filter((name) => name.startsWith("suite_")).length).toBeGreaterThan(
          0,
        );
        // Scratch or deleted projects, coordinators and outside clients get no project tools.
        expect(projectToolNames(yield* listedTools("scratchToken"))).toEqual([]);
        expect(projectToolNames(yield* listedTools("deletedProjectToken"))).toEqual([]);
        expect(projectToolNames(suiteAgentTools)).toEqual([]);
        expect(projectToolNames(yield* listedTools("apiToken"))).toEqual([]);
        expect(projectToolNames(yield* listedTools("outsideToken"))).toEqual([]);
        expect(projectToolNames(yield* listedTools("linkedToken"))).toEqual([]);
        // Maestro gets all project tools while the setting is on, after its Suite tools.
        expect(projectToolNames(maestroTools)).toEqual(allProjectTools);
        const lastSuiteTool = Math.max(
          ...maestroTools.flatMap((name, index) => (name.startsWith("suite_") ? [index] : [])),
        );
        const firstProjectTool = maestroTools.findIndex((name) => name.startsWith("project_"));
        expect(lastSuiteTool).toBeGreaterThanOrEqual(0);
        expect(firstProjectTool).toBeGreaterThan(lastSuiteTool);

        // Maestro starts and reads Suites; nobody else lists those tools.
        expect(maestroTools).toEqual(
          expect.arrayContaining([
            "kcode_suite_list",
            "kcode_suite_create",
            "kcode_suite_read",
            "suite_kanban_list",
            "suite_kanban_search",
            "suite_kanban_read",
            "suite_kanban_upsert",
            "suite_kanban_comment",
            "suite_kanban_link",
          ]),
        );
        expect(suiteAgentTools.filter((name) => name.startsWith("kcode_suite_"))).toEqual([]);

        // Turning project knowledge off hides the project tools from every thread, Maestro included.
        yield* settings.updateSettings({ projectKnowledge: { enabled: false } });
        expect(projectToolNames(yield* listedTools("offProjectToken"))).toEqual([]);
        expect(projectToolNames(yield* listedTools("offSuiteMemberToken"))).toEqual([]);
        expect(projectToolNames(yield* listedTools("maestroToken"))).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

// Claude retries an MCP request after 5 seconds and gives up on the server after 30.
it.effect("waits on a thread's unanswered forge lookup once, not once per MCP request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const lookupStarted = yield* Deferred.make<void>();
      const firstAnswer = yield* Deferred.make<boolean>();
      let lookups = 0;
      const scope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "hungForgeToken",
        thread: {
          threadId: ThreadId.make("thread-hungForge"),
          providerSessionId: "hungForgeToken",
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          subagent: false,
        },
        client: undefined,
        capabilities: new Set(["pull-requests"]),
        issuedAt: 1,
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.layerPullRequestsToolkit,
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) => Effect.succeed(token === "hungForgeToken" ? scope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mergeAll(
            McpToolAccessTestkit.liveThreadsLayer,
            Layer.mock(ProjectService.ProjectService)({}),
            Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
            // A `gh auth token` stuck on the secret service never hands back an answer in time.
            Layer.mock(PullRequestService.PullRequestService)({
              servesProject: () =>
                Effect.suspend(() => {
                  lookups += 1;
                  return lookups === 1
                    ? Deferred.succeed(lookupStarted, undefined).pipe(
                        Effect.andThen(Deferred.await(firstAnswer)),
                      )
                    : Effect.succeed(false);
                }),
              pollsChecks: () => false,
            }),
            Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
            Layer.mock(GitManager.GitManager)({}),
            Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
            Layer.mock(Orchestrator.OrchestratorV2)({}),
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (threadId) =>
                Effect.succeed({
                  ...McpToolAccessTestkit.liveThreadShell(threadId),
                  projectId: ProjectId.make("project-1"),
                }),
            }),
            NodeServices.layer,
            NodeCrypto.layer,
          ),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: "Bearer hungForgeToken",
      };
      const initialize = yield* httpClient
        .post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(lookupStarted);
      yield* TestClock.adjust("1 second");
      const initialized = yield* Fiber.join(initialize);
      expect(initialized.status).toBe(200);
      const listTools = httpClient
        .post("/mcp", {
          headers: {
            ...headers,
            "mcp-session-id": initialized.headers["mcp-session-id"]!,
            "mcp-protocol-version": "2025-06-18",
          },
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
            "application/json",
          ),
        })
        .pipe(
          Effect.flatMap((response) => response.json),
          Effect.map((body) =>
            (
              body as {
                readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
              }
            ).result.tools.map((tool) => tool.name),
          ),
        );

      // The handshake's next request answers at once, with forge tools listed, while the
      // lookup is still out.
      expect(yield* listTools).toContain("pull_request_read");
      expect(lookups).toBe(1);

      // Once the cached answer expires, a new lookup gets its own wait.
      yield* Deferred.succeed(firstAnswer, true);
      yield* TestClock.adjust("1 millis");
      yield* TestClock.adjust("61 seconds");
      expect(yield* listTools).not.toContain("pull_request_read");
      expect(lookups).toBe(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "narrows an OAuth client's modes to the KCode-Mode-Limit it sends, and never widens them",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clientToken = "client-payload.client-signature";
        const clientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:linked",
          thread: undefined,
          client: { sessionId: "linked", label: "KCode · laptop", access: "auto" },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        // Starts a thread at the modes the gate hands it, so the outcome is those modes.
        const StartsToolkit = Toolkit.make(
          Tool.make("starts", {
            description: "Reports the modes a started thread would run with.",
            parameters: Schema.Struct({
              runtimeMode: Schema.optional(RuntimeMode),
              interactionMode: Schema.optional(ProviderInteractionMode),
            }),
            success: Schema.Struct({ modes: Schema.String }),
            failure: OrchestratorMcpFailure,
            failureMode: "return",
            dependencies: [
              McpInvocationContext.McpInvocationContext,
              ThreadManagementService.ThreadManagementService,
            ],
          }),
        );
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            StartsToolkit,
            McpToolAccess.toLayer(StartsToolkit, {
              starts: McpToolAccess.startsThreads(
                (input) => input,
                (_, modes) =>
                  Effect.succeed({ modes: `${modes.runtimeMode}/${modes.interactionMode}` }),
                "stamped",
              ),
            }),
          ),
        ).pipe(
          Layer.provide(ServerSettings.layerTest()),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: () => Effect.undefined,
            }),
          ),
          Layer.provide(
            Layer.succeed(McpHttpServer.McpClientAuthenticator, {
              authenticate: (request) =>
                Effect.succeed(
                  request.headers.authorization === `Bearer ${clientToken}`
                    ? clientScope
                    : undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const decodeOutcome = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              result: Schema.Struct({
                content: Schema.Array(Schema.Struct({ text: Schema.String })),
              }),
            }),
          ),
        );
        const decodeText = Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Union([
              Schema.Struct({ modes: Schema.String }),
              Schema.Struct({ code: Schema.String }),
            ]),
          ),
        );
        /** Starts a thread as the client, with `limit` as KCode-Mode-Limit; the HTTP status or the outcome. */
        const start = (limit: string | undefined, args: Record<string, string> = {}) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${clientToken}`,
              ...(limit === undefined ? {} : { "kcode-mode-limit": limit }),
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            if (initialize.status !== 200) return initialize.status;
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 2,
                  method: "tools/call",
                  params: { name: "starts", arguments: args },
                }),
                "application/json",
              ),
            });
            const body = yield* decodeOutcome(yield* response.text);
            const outcome = yield* decodeText(
              body.result.content.map((part) => part.text).join(""),
            );
            return "code" in outcome ? outcome.code : outcome.modes;
          });

        // Approved for auto: without the header the client keeps its ceiling.
        expect(yield* start(undefined)).toBe("auto/default");
        // The header narrows both modes, and asking above it is refused.
        expect(yield* start("approval-required/plan")).toBe("approval-required/plan");
        expect(yield* start("approval-required/plan", { runtimeMode: "auto" })).toBe(
          "runtime_mode_escalation_denied",
        );
        expect(yield* start("auto-accept-edits/plan", { interactionMode: "default" })).toBe(
          "interaction_mode_escalation_denied",
        );
        // A broader header changes nothing: the approved ceiling still holds.
        expect(yield* start("full-access/default")).toBe("auto/default");
        expect(yield* start("full-access/default", { runtimeMode: "full-access" })).toBe(
          "runtime_mode_escalation_denied",
        );
        // A malformed header is refused before anything runs.
        expect(yield* start("auto")).toBe(400);
        expect(yield* start("auto/default/extra")).toBe(400);
        expect(yield* start("root/default")).toBe(400);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lists optional tools to a deferring client only after tool_search loads them", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const scopeFor = (token: string): McpInvocationContext.McpThreadInvocationScope => ({
        environmentId,
        requestNamespace: token,
        thread: {
          threadId: ThreadId.make(`thread-${token}`),
          providerSessionId: token,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration", "device"]),
        issuedAt: 1,
      });
      const scopes = new Map<string, McpInvocationContext.McpInvocationScope>([
        ["deferringToken", scopeFor("deferringToken")],
        ["proxyToken", scopeFor("proxyToken")],
        ["otherToken", scopeFor("otherToken")],
        ["maestroToken", { ...scopeFor("maestroToken"), maestro: true }],
        ["planToken", scopeFor("planToken")],
        ["flipToken", scopeFor("flipToken")],
        ["approvalToken", scopeFor("approvalToken")],
        [
          "suiteToken",
          {
            ...scopeFor("suiteToken"),
            suite: { suiteId: SuiteId.make("suite:batch-test"), agent: true, title: "Batch" },
          },
        ],
        [
          "subagentToken",
          {
            ...scopeFor("subagentToken"),
            thread: { ...scopeFor("subagentToken").thread, subagent: true },
          },
        ],
        [
          "outsideToken",
          {
            environmentId,
            requestNamespace: "outsideToken",
            thread: undefined,
            client: { sessionId: "outsideToken", label: "Outside client", access: "auto" },
            capabilities: new Set(["orchestration", "device"]),
            issuedAt: 1,
          },
        ],
        [
          "projectSuiteMemberToken",
          {
            ...scopeFor("projectSuiteMemberToken"),
            suite: { suiteId, agent: false, title: "Batch" },
            project: { projectId: ProjectId.make("project-batch"), title: "Batch project" },
          },
        ],
      ]);
      const tool = (name: string, description: string) =>
        Tool.make(name, {
          description,
          parameters: Schema.Struct({ url: Schema.optional(Schema.String) }),
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
        });
      const disabledTool = Tool.make("disabled_secret", {
        description: "Hidden browser tool.",
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      }).annotate(McpSchema.EnabledWhen, () => false);
      const wikiSearchTool = tool("suite_wiki_search", "Searches Suite wikis.").annotate(
        Tool.Readonly,
        true,
      );
      const suiteMemorySearchTool = tool("suite_memory_search", "Searches Suite memory.")
        .annotate(Tool.Readonly, true)
        .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToSuiteThreadsOrExternal);
      const suiteArtifactSearchTool = tool(
        "suite_artifact_search",
        "Searches Suite artifacts.",
      ).annotate(Tool.Readonly, true);
      const suiteKanbanSearchTool = tool("suite_kanban_search", "Searches Suite boards.").annotate(
        Tool.Readonly,
        true,
      );
      const projectMemoryReadTool = tool("project_memory_read", "Reads project memory.")
        .annotate(Tool.Readonly, true)
        .annotate(McpSchema.EnabledWhen, McpInvocationContext.visibleToProjectThreadsOrMaestro);
      const maestroSearchTool = tool("maestro_search", "Searches Maestro memory.").annotate(
        Tool.Readonly,
        true,
      );
      const threadLaunchTool = Tool.make("kcode_thread_launch", {
        description: "Launches a thread.",
        parameters: Schema.Struct({
          url: Schema.optional(Schema.String),
          clientRequestId: Schema.optional(Schema.String),
        }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const environmentLinksTool = tool(
        "kcode_environment_links",
        "Lists machines the user linked.",
      ).annotate(Tool.Readonly, true);
      const delegateTool = Tool.make("delegate_task", {
        description: "Delegates a task.",
        parameters: Schema.Struct({
          url: Schema.optional(Schema.String),
          clientRequestId: Schema.optional(Schema.String),
          mode: Schema.optional(Schema.String),
        }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const oversizedTool = Tool.make("oversized_budget_tool", {
        description: "Budget boundary test tool with a giant schema.",
        parameters: Schema.Struct({
          payload: Schema.String.annotate({ description: "x".repeat(8_500) }),
        }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const smallBudgetTool = Tool.make("small_budget_tool", {
        description: "Budget boundary test tool with a small schema.",
        parameters: Schema.Struct({ flag: Schema.optional(Schema.Boolean) }),
        success: Schema.Struct({ ok: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
      const OptionalToolkit = Toolkit.make(
        delegateTool,
        tool("preview_open", "Opens a browser preview."),
        tool("schedule_task", "Schedules a task."),
        tool("maestro_memory_read", "Reads what Maestro saved."),
        environmentLinksTool,
        oversizedTool,
        smallBudgetTool,
        disabledTool,
        wikiSearchTool,
        suiteMemorySearchTool,
        suiteArtifactSearchTool,
        suiteKanbanSearchTool,
        projectMemoryReadTool,
        maestroSearchTool,
        threadLaunchTool,
      );
      const invocations: Array<string> = [];
      const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
      const recordedReads = (name: string) =>
        McpToolAccess.reads(() =>
          Effect.sync(() => {
            invocations.push(name);
            return { ok: true };
          }),
        );
      const pngBytes = new Uint8Array([
        137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 0, 1, 0, 0, 0, 1,
      ]);
      let flipShellCalls = 0;
      let planNowFullAccess = false;
      const shellFor = (threadId: ThreadId) => {
        if (threadId === ThreadId.make("thread-planToken")) {
          return McpToolAccessTestkit.liveThreadShell(threadId, {
            interactionMode: planNowFullAccess ? "default" : "plan",
          });
        }
        if (threadId === ThreadId.make("thread-approvalToken")) {
          return McpToolAccessTestkit.liveThreadShell(threadId, {
            runtimeMode: "approval-required",
          });
        }
        if (threadId === ThreadId.make("thread-flipToken")) {
          flipShellCalls += 1;
          return McpToolAccessTestkit.liveThreadShell(
            threadId,
            flipShellCalls > 2 ? { interactionMode: "plan" } : {},
          );
        }
        return McpToolAccessTestkit.liveThreadShell(threadId);
      };
      const serverLayer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(
            OptionalToolkit,
            McpToolAccess.toLayer(OptionalToolkit, {
              delegate_task: recordedReads("delegate_task"),
              preview_open: reads,
              schedule_task: reads,
              maestro_memory_read: reads,
              kcode_environment_links: recordedReads("kcode_environment_links"),
              oversized_budget_tool: reads,
              small_budget_tool: reads,
              disabled_secret: reads,
              suite_wiki_search: recordedReads("suite_wiki_search"),
              suite_memory_search: recordedReads("suite_memory_search"),
              suite_artifact_search: recordedReads("suite_artifact_search"),
              suite_kanban_search: recordedReads("suite_kanban_search"),
              project_memory_read: recordedReads("project_memory_read"),
              maestro_search: recordedReads("maestro_search"),
              kcode_thread_launch: recordedReads("kcode_thread_launch"),
            }),
          ),
          McpHttpServer.layerDeviceToolkit,
          McpHttpServer.layerToolSearch,
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(ThreadManagementService.ThreadManagementService)({
            getThreadShell: (threadId) => Effect.succeed(shellFor(threadId)),
          }),
        ),
        Layer.provide(
          Layer.mock(DeviceService.DeviceService)({
            locateSession: () => Effect.succeedNone,
            sessionsForThread: (tid) =>
              Effect.succeed([
                {
                  threadId: tid,
                  hostId: "local",
                  deviceId: DeviceId.make("phone"),
                  platform: "ios",
                  openedAt: "2026-10-23T00:00:00Z",
                },
              ]),
            screenshot: () =>
              Effect.succeed({
                device: {
                  hostId: "local",
                  id: DeviceId.make("phone"),
                  platform: "ios" as const,
                  name: "iPhone",
                  version: "18.0",
                  booted: true,
                  physical: false,
                },
                png: pngBytes,
              }),
          }),
        ),
        Layer.provide(Layer.mock(ProjectService.ProjectService)({})),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "kcode-mcp-proxy-test-" })),
        Layer.provide(
          Layer.mock(ProjectionStore.ProjectionStoreV2)({
            getThreadShell: (threadId) =>
              Effect.succeed({
                ...McpToolAccessTestkit.liveThreadShell(threadId, {
                  runtimeMode:
                    threadId === ThreadId.make("thread-approvalToken")
                      ? "approval-required"
                      : "full-access",
                  interactionMode:
                    threadId === ThreadId.make("thread-planToken") && !planNowFullAccess
                      ? "plan"
                      : "default",
                }),
                projectId:
                  threadId === ThreadId.make("thread-maestroToken")
                    ? MAESTRO_PROJECT_ID
                    : ProjectId.make("project"),
              }),
          }),
        ),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (token) =>
              Effect.succeed(
                scopes.get(token) as McpInvocationContext.McpThreadInvocationScope | undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const session = (token: string, exposure?: "deferred" | "deferred-proxy") =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
            ...(exposure === undefined ? {} : { "kcode-tool-exposure": exposure }),
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          const rpcRaw = (method: string, params: object) =>
            httpClient
              .post("/mcp", {
                headers: {
                  ...headers,
                  "mcp-session-id": initialize.headers["mcp-session-id"]!,
                  "mcp-protocol-version": "2025-06-18",
                },
                body: HttpBody.text(
                  JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                  "application/json",
                ),
              })
              .pipe(Effect.flatMap((response) => response.text));
          const rpc = (method: string, params: object) =>
            rpcRaw(method, params).pipe(
              // tool_search answers over SSE, after its list_changed notification.
              Effect.map((text): unknown =>
                text
                  .split("\n")
                  .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
                  .map((line) => JSON.parse(line.replace(/^data: /u, "")) as { id?: number })
                  .find((message) => message.id === 2),
              ),
            );
          let httpToolCallCount = 0;
          return {
            httpToolCallCount: () => httpToolCallCount,
            listed: rpc("tools/list", {}).pipe(
              Effect.map((body) =>
                (body as { result: { tools: ReadonlyArray<{ name: string }> } }).result.tools
                  .map((listed) => listed.name)
                  .sort(),
              ),
            ),
            callRaw: (name: string, args: object) =>
              rpcRaw("tools/call", { name, arguments: args }),
            call: (name: string, args: object) =>
              rpc("tools/call", { name, arguments: args }).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    httpToolCallCount += 1;
                  }),
                ),
                Effect.map(
                  (body) =>
                    body as {
                      readonly result?: {
                        readonly isError?: boolean;
                        readonly structuredContent?: unknown;
                        readonly content?: ReadonlyArray<{
                          readonly type: string;
                          readonly text?: string;
                          readonly mimeType?: string;
                        }>;
                      };
                      readonly error?: { readonly message: string };
                    },
                ),
              ),
          };
        });

      const deferring = yield* session("deferringToken", "deferred");
      const proxying = yield* session("proxyToken", "deferred-proxy");
      const other = yield* session("otherToken");
      const maestro = yield* session("maestroToken", "deferred");
      expect(yield* deferring.listed).toEqual(["delegate_task", "tool_batch", "tool_search"]);
      expect(yield* proxying.listed).toEqual([
        "delegate_task",
        "tool_batch",
        "tool_call",
        "tool_search",
      ]);
      // A Suite member thread in a project lists neither Suite nor project tools up front;
      // tool_search finds both sets.
      const projectSuiteMember = yield* session("projectSuiteMemberToken", "deferred");
      const projectSuiteMemberTools = yield* projectSuiteMember.listed;
      expect(
        projectSuiteMemberTools.filter(
          (name) => name.startsWith("suite_") || name.startsWith("project_"),
        ),
      ).toEqual([]);
      const foundForProjectSuiteMember = yield* projectSuiteMember.call("tool_search", {
        query: "suite project",
      });
      expect(foundForProjectSuiteMember.result?.structuredContent).toEqual({
        tools: expect.arrayContaining([
          expect.objectContaining({ name: "suite_wiki_search" }),
          expect.objectContaining({ name: "project_memory_read" }),
        ]),
      });
      // A Maestro chat gets its persona's everyday tools up front; project tools stay behind tool search.
      expect(yield* maestro.listed).toEqual([
        "delegate_task",
        "kcode_environment_links",
        "kcode_thread_launch",
        "maestro_memory_read",
        "maestro_search",
        "suite_kanban_search",
        "suite_wiki_search",
        "tool_batch",
        "tool_search",
      ]);
      const foundForMaestro = yield* maestro.call("tool_search", {
        query: "project memory",
      });
      expect(foundForMaestro.result?.structuredContent).toEqual({
        tools: expect.arrayContaining([expect.objectContaining({ name: "project_memory_read" })]),
      });
      expect(yield* other.listed).toEqual([
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "kcode_environment_links",
        "kcode_thread_launch",
        "maestro_memory_read",
        "maestro_search",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
        "suite_artifact_search",
        "suite_kanban_search",
        "suite_wiki_search",
        "tool_batch",
      ]);
      // Unlisted tools stay callable.
      expect((yield* deferring.call("schedule_task", {})).result?.structuredContent).toEqual({
        ok: true,
      });

      // Dynamic deferred mode (Copilot): omits inputSchema and adds matches to tools/list.
      expect(
        (yield* deferring.call("tool_search", { query: "browser" })).result?.structuredContent,
      ).toEqual({ tools: [{ name: "preview_open", description: "Opens a browser preview." }] });
      expect(yield* deferring.listed).toEqual([
        "delegate_task",
        "preview_open",
        "tool_batch",
        "tool_search",
      ]);

      // Proxy deferred mode (Antigravity): returns inputSchema, skips disabled tools and list_changed, keeps fixed list.
      const proxySearchRaw = yield* proxying.callRaw("tool_search", { query: "browser" });
      expect(proxySearchRaw).not.toContain("notifications/tools/list_changed");
      const proxySearch = yield* proxying.call("tool_search", { query: "browser" });
      expect(proxySearch.result?.structuredContent).toEqual({
        tools: [
          {
            name: "preview_open",
            description: "Opens a browser preview.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });
      expect(yield* proxying.listed).toEqual([
        "delegate_task",
        "tool_batch",
        "tool_call",
        "tool_search",
      ]);

      expect(
        (yield* proxying.call("tool_search", { query: "reminder tomorrow" })).result
          ?.structuredContent,
      ).toEqual({
        tools: [
          {
            name: "schedule_task",
            description: "Schedules a task.",
            inputSchema: expect.objectContaining({ type: "object" }),
          },
        ],
      });

      // An oversized schema falls back to name + description so the whole response stays <= 8 KB, while small matches keep schemas.
      const budgetSearch = yield* proxying.call("tool_search", { query: "budget" });
      const budgetPayload = budgetSearch.result?.structuredContent as {
        readonly tools: ReadonlyArray<{
          readonly name: string;
          readonly description: string;
          readonly inputSchema?: unknown;
        }>;
      };
      expect(Buffer.byteLength(JSON.stringify(budgetPayload), "utf8")).toBeLessThanOrEqual(8_000);
      expect(budgetPayload.tools).toEqual([
        {
          name: "oversized_budget_tool",
          description: "Budget boundary test tool with a giant schema.",
        },
        {
          name: "small_budget_tool",
          description: "Budget boundary test tool with a small schema.",
          inputSchema: expect.objectContaining({ type: "object" }),
        },
      ]);

      // tool_call invokes optional tools, preserves image content, blocks disabled/meta tools, and returns schema on bad args.
      expect(
        (yield* proxying.call("tool_call", { name: "schedule_task", arguments: {} })).result
          ?.structuredContent,
      ).toEqual({ ok: true });
      // Antigravity models copy agy's display-only toolSummary into the proxied arguments.
      expect(
        (yield* proxying.call("tool_call", {
          name: "schedule_task",
          arguments: { toolSummary: "Schedule a task" },
        })).result?.structuredContent,
      ).toEqual({ ok: true });
      // Core tools such as delegate_task also work through tool_call if the agent evicts them.
      expect(
        (yield* proxying.call("tool_call", { name: "delegate_task", arguments: {} })).result
          ?.structuredContent,
      ).toEqual({ ok: true });
      const imageCall = yield* proxying.call("tool_call", {
        name: "device_screenshot",
        arguments: {},
      });
      expect(imageCall.result?.content).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: "image", mimeType: "image/png" })]),
      );
      const blockedMeta = yield* proxying.call("tool_call", { name: "tool_call", arguments: {} });
      expect(blockedMeta.error?.message).toBe(
        "'tool_call' is a wrapper and cannot be nested inside tool_call.",
      );
      const blockedDisabled = yield* proxying.call("tool_call", {
        name: "disabled_secret",
        arguments: {},
      });
      expect(blockedDisabled.error?.message).toContain("Tool 'disabled_secret' not found");
      const badArgs = yield* proxying.call("tool_call", {
        name: "preview_open",
        arguments: { url: 123 },
      });
      expect(badArgs.result?.isError).toBe(true);
      expect(badArgs.result?.content?.[0]?.text).toContain("Expected inputSchema:");

      // tool_batch runs supported calls in one request and denies nesting, disabled targets and restricted callers per item.
      const batchResultsOf = (body: {
        readonly result?: { readonly content?: ReadonlyArray<{ readonly text?: string }> };
      }) =>
        (
          JSON.parse(body.result?.content?.[0]?.text ?? "{}") as {
            readonly results?: ReadonlyArray<{
              readonly index: number;
              readonly status: string;
              readonly result?: unknown;
              readonly error?: string;
            }>;
          }
        ).results ?? [];
      const wikiCall = { name: "suite_wiki_search", arguments: {} };
      const batch = yield* proxying.call("tool_batch", { calls: [wikiCall, wikiCall] });
      expect(batchResultsOf(batch).map((entry) => entry.status)).toEqual(["ok", "ok"]);
      expect(batchResultsOf(batch).map((entry) => entry.index)).toEqual([0, 1]);
      const blockedBatchViaCall = yield* proxying.call("tool_call", {
        name: "tool_batch",
        arguments: { calls: [wikiCall] },
      });
      expect(blockedBatchViaCall.error?.message).toBe(
        "'tool_batch' is a wrapper and cannot be nested inside tool_call.",
      );
      const nestedBatch = yield* proxying.call("tool_batch", {
        calls: [{ name: "tool_batch", arguments: { calls: [wikiCall] } }],
      });
      expect(batchResultsOf(nestedBatch)[0]?.status).toBe("error");
      expect(batchResultsOf(nestedBatch)[0]?.error).toContain("tool_batch");
      const disabledBatch = yield* proxying.call("tool_batch", {
        calls: [{ name: "disabled_secret", arguments: {} }],
      });
      expect(batchResultsOf(disabledBatch)[0]?.status).toBe("error");
      expect(batchResultsOf(disabledBatch)[0]?.error).toBe(
        "'disabled_secret' is not available to this caller.",
      );

      // Harness-prefixed names normalize in both wrappers; bare kcode_ names dispatch unmangled.
      for (const name of [
        "suite_wiki_search",
        "mcp__kcode__suite_wiki_search",
        "mcp__kcode-direct__suite_wiki_search",
        "kcode:suite_wiki_search",
        "kcode/suite_wiki_search",
        "kcode.suite_wiki_search",
      ]) {
        expect(
          (yield* proxying.call("tool_call", { name, arguments: {} })).result?.structuredContent,
          name,
        ).toEqual({ ok: true });
        const prefixed = yield* proxying.call("tool_batch", { calls: [{ name, arguments: {} }] });
        expect(batchResultsOf(prefixed)[0]?.status, name).toBe("ok");
      }
      expect(
        (yield* proxying.call("tool_call", { name: "kcode_environment_links", arguments: {} }))
          .result?.structuredContent,
      ).toEqual({ ok: true });
      const unknownMessage =
        "Unknown KCode tool 'mcp__github__create_issue'. Use a bare KCode tool name such as suite_wiki_search; find names with tool_search.";
      expect(
        (yield* proxying.call("tool_call", { name: "mcp__github__create_issue", arguments: {} }))
          .error?.message,
      ).toBe(unknownMessage);
      const unknownBatch = yield* proxying.call("tool_batch", {
        calls: [{ name: "mcp__github__create_issue", arguments: {} }],
      });
      expect(batchResultsOf(unknownBatch)[0]?.error).toBe(unknownMessage);
      for (const [bare, given] of [
        ["tool_batch", "tool_batch"],
        ["tool_call", "tool_call"],
        ["tool_search", "tool_search"],
        ["tool_batch", "mcp__kcode__tool_batch"],
        ["tool_call", "mcp__kcode__tool_call"],
        ["tool_search", "mcp__kcode__tool_search"],
      ] as const) {
        const viaCall = yield* proxying.call("tool_call", { name: given, arguments: {} });
        expect(viaCall.error?.message, given).toBe(
          `'${bare}' is a wrapper and cannot be nested inside tool_call.`,
        );
        const viaBatch = yield* proxying.call("tool_batch", {
          calls: [{ name: given, arguments: {} }],
        });
        expect(batchResultsOf(viaBatch)[0]?.error, given).toBe(
          `'${bare}' is a wrapper and cannot be nested inside tool_batch.`,
        );
      }

      // suite_memory_search is allowlisted and readonly, so only its EnabledWhen (Suite threads
      // only) can deny it here; its handler must never run, direct or batched.
      const targetCount = (name: string) =>
        invocations.filter((invoked) => invoked === name).length;
      const memoryBefore = targetCount("suite_memory_search");
      const deniedDirect = yield* proxying.call("suite_memory_search", {});
      expect(
        deniedDirect.error?.message ?? deniedDirect.result?.content?.[0]?.text ?? "",
      ).toContain("suite_memory_search");
      expect(targetCount("suite_memory_search")).toBe(memoryBefore);
      const deniedMemoryBatch = yield* proxying.call("tool_batch", {
        calls: [{ name: "suite_memory_search", arguments: {} }],
      });
      expect(batchResultsOf(deniedMemoryBatch)[0]?.status).toBe("error");
      expect(batchResultsOf(deniedMemoryBatch)[0]?.error).toContain("suite_memory_search");
      expect(targetCount("suite_memory_search")).toBe(memoryBefore);

      // An approval-required caller does not see tool_batch, and the framework refuses the call
      // before the handler runs; its target handlers must never run.
      const approval = yield* session("approvalToken", "deferred-proxy");
      expect(yield* approval.listed).not.toContain("tool_batch");
      const delegateBefore = targetCount("delegate_task");
      const approvalBatch = yield* approval.call("tool_batch", {
        calls: [{ name: "delegate_task", arguments: { clientRequestId: "approval-1" } }],
      });
      expect(approvalBatch.error?.message).toBe("Tool 'tool_batch' not found");
      expect(targetCount("delegate_task")).toBe(delegateBefore);

      // Same 3 eligible reads: 3 HTTP tools/call individually, 1 as tool_batch; 3 target
      // invocations and matching results in both arms.
      const eligibleReads = [
        "suite_wiki_search",
        "suite_artifact_search",
        "kcode_environment_links",
      ] as const;
      const httpBeforeIndividual = proxying.httpToolCallCount();
      const targetsBeforeIndividual = eligibleReads.map(targetCount);
      const individual: Array<unknown> = [];
      for (const name of eligibleReads) {
        individual.push((yield* proxying.call(name, {})).result?.structuredContent);
      }
      expect(proxying.httpToolCallCount() - httpBeforeIndividual).toBe(3);
      expect(
        eligibleReads.map((name, index) => targetCount(name) - targetsBeforeIndividual[index]!),
      ).toEqual([1, 1, 1]);

      const httpBeforeBatch = proxying.httpToolCallCount();
      const targetsBeforeBatch = eligibleReads.map(targetCount);
      const batchArm = yield* proxying.call("tool_batch", {
        calls: eligibleReads.map((name) => ({ name, arguments: {} })),
      });
      expect(proxying.httpToolCallCount() - httpBeforeBatch).toBe(1);
      expect(
        eligibleReads.map((name, index) => targetCount(name) - targetsBeforeBatch[index]!),
      ).toEqual([1, 1, 1]);
      expect(batchResultsOf(batchArm).map((entry) => entry.status)).toEqual(["ok", "ok", "ok"]);
      expect(batchResultsOf(batchArm).map((entry) => entry.result)).toEqual(individual);

      const outside = yield* session("outsideToken");
      expect(yield* outside.listed).not.toContain("tool_batch");
      const outsideBatch = yield* outside.call("tool_batch", { calls: [wikiCall] });
      expect(outsideBatch.error?.message).toContain("tool_batch");

      const plan = yield* session("planToken", "deferred-proxy");
      expect(yield* plan.listed).not.toContain("tool_batch");
      const wikiBeforePlan = targetCount("suite_wiki_search");
      const planBatch = yield* plan.call("tool_batch", { calls: [wikiCall] });
      expect(planBatch.error?.message).toBe("Tool 'tool_batch' not found");
      expect(targetCount("suite_wiki_search")).toBe(wikiBeforePlan);

      // The same session, token and mcp-session-id, lists tool_batch on the very next
      // tools/list after the shell becomes full-access/default, and hides it again on
      // the next list after a downgrade back to plan.
      planNowFullAccess = true;
      expect(yield* plan.listed).toContain("tool_batch");
      planNowFullAccess = false;
      expect(yield* plan.listed).not.toContain("tool_batch");

      const subagent = yield* session("subagentToken", "deferred-proxy");
      expect(yield* subagent.listed).not.toContain("tool_batch");
      const wikiBeforeSubagent = targetCount("suite_wiki_search");
      const subagentBatch = yield* subagent.call("tool_batch", { calls: [wikiCall] });
      expect(subagentBatch.error?.message).toBe("Tool 'tool_batch' not found");
      expect(targetCount("suite_wiki_search")).toBe(wikiBeforeSubagent);

      // Maestro and a Suite coordinator may batch; each item still runs in their scope.
      expect(yield* maestro.listed).toContain("tool_batch");
      const maestroBatch = yield* maestro.call("tool_batch", {
        calls: [
          { name: "maestro_search", arguments: {} },
          { name: "kcode_environment_links", arguments: {} },
          { name: "project_memory_read", arguments: {} },
        ],
      });
      expect(batchResultsOf(maestroBatch).map((entry) => entry.status)).toEqual(["ok", "ok", "ok"]);
      const maestroLaunch = yield* maestro.call("tool_batch", {
        calls: [
          { name: "kcode_thread_launch", arguments: { clientRequestId: "maestro-launch-1" } },
        ],
      });
      expect(batchResultsOf(maestroLaunch)[0]?.status).toBe("ok");

      const suiteAgent = yield* session("suiteToken", "deferred-proxy");
      expect(yield* suiteAgent.listed).toContain("tool_batch");
      const suiteBatch = yield* suiteAgent.call("tool_batch", {
        calls: [
          { name: "suite_wiki_search", arguments: {} },
          { name: "suite_kanban_search", arguments: {} },
        ],
      });
      expect(batchResultsOf(suiteBatch).map((entry) => entry.status)).toEqual(["ok", "ok"]);
      const suiteLaunch = yield* suiteAgent.call("tool_batch", {
        calls: [{ name: "kcode_thread_launch", arguments: { clientRequestId: "suite-launch-1" } }],
      });
      expect(batchResultsOf(suiteLaunch)[0]?.status).toBe("ok");

      // A live mode change mid-batch denies later items without dispatching them.
      const flip = yield* session("flipToken", "deferred-proxy");
      const flipBatch = yield* flip.call("tool_batch", {
        calls: [
          wikiCall,
          { name: "delegate_task", arguments: { url: "x", clientRequestId: "flip-1" } },
          wikiCall,
        ],
      });
      expect(batchResultsOf(flipBatch).map((entry) => entry.status)).toEqual(["ok", "ok", "error"]);
      expect(batchResultsOf(flipBatch)[2]?.error).toContain("full-access");

      expect(yield* other.listed).toEqual([
        "delegate_task",
        "device_close",
        "device_list",
        "device_open",
        "device_screenshot",
        "kcode_environment_links",
        "kcode_thread_launch",
        "maestro_memory_read",
        "maestro_search",
        "oversized_budget_tool",
        "preview_open",
        "schedule_task",
        "small_budget_tool",
        "suite_artifact_search",
        "suite_kanban_search",
        "suite_wiki_search",
        "tool_batch",
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("reads a linked environment's role from KCode-Sender-Role", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const clientToken = "role-payload.role-signature";
      const clientScope: McpInvocationContext.McpInvocationScope = {
        environmentId,
        requestNamespace: "client:linked-role",
        thread: undefined,
        client: {
          sessionId: "linked-role",
          label: "KCode · laptop",
          access: "auto",
          linked: true,
        },
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const SenderToolkit = Toolkit.make(
        Tool.make("sender", {
          description: "Reports the linked sender this request carried.",
          success: Schema.Struct({ sender: Schema.Unknown }),
          failure: OrchestratorMcpFailure,
          failureMode: "return",
          dependencies: [McpInvocationContext.McpInvocationContext],
        }),
      );
      const serverLayer = McpHttpServer.layerMcpTransport(
        McpHttpServer.toolkitRegistration(
          SenderToolkit,
          McpToolAccess.toLayer(SenderToolkit, {
            sender: McpToolAccess.reads(() =>
              Effect.map(McpInvocationContext.McpInvocationContext, (scope) => ({
                sender: scope.client?.senderThread ?? null,
              })),
            ),
          }),
        ),
      ).pipe(
        Layer.provide(ServerSettings.layerTest({})),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: () => Effect.undefined,
          }),
        ),
        Layer.provide(
          Layer.succeed(McpHttpServer.McpClientAuthenticator, {
            authenticate: (request) =>
              Effect.succeed(
                request.headers.authorization === `Bearer ${clientToken}` ? clientScope : undefined,
              ),
          }),
        ),
      );
      yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.build,
      );
      const httpClient = yield* HttpClient.HttpClient;
      const headers = {
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${clientToken}`,
      };
      const initialize = yield* httpClient.post("/mcp", {
        headers,
        body: HttpBody.text(
          `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
          "application/json",
        ),
      });
      const response = yield* httpClient.post("/mcp", {
        headers: {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
          "kcode-sender-thread": [
            environmentId,
            encodeURIComponent("thread:maestro-a"),
            encodeURIComponent("Maestro"),
          ].join("/"),
          "kcode-sender-role": "maestro",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "sender", arguments: {} },
          }),
          "application/json",
        ),
      });
      const text = yield* response.text;
      const body = yield* decodeToolStructuredContent(text);
      expect(body.result.structuredContent).toEqual({
        sender: {
          environmentId,
          threadId: "thread:maestro-a",
          title: "Maestro",
          agentRole: "maestro",
        },
      });
      const directResponse = yield* httpClient.post("/mcp", {
        headers: {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
          "kcode-sender-thread": [
            environmentId,
            encodeURIComponent("thread:maestro-a"),
            encodeURIComponent("Maestro"),
          ].join("/"),
          "kcode-sender-role": "maestro",
          "kcode-sender-turn": "user",
        },
        body: HttpBody.text(
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "sender", arguments: {} },
          }),
          "application/json",
        ),
      });
      const directBody = yield* decodeToolStructuredContent(yield* directResponse.text);
      expect(directBody.result.structuredContent).toEqual({
        sender: {
          environmentId,
          threadId: "thread:maestro-a",
          title: "Maestro",
          agentRole: "maestro",
          directTurn: true,
        },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "offers Suite and Maestro tools to outside control clients but not to plain threads or links",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const clientCaller = (
          token: string,
          linked: boolean,
        ): McpInvocationContext.McpInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: undefined,
          client: {
            sessionId: token,
            label: "Grok Bot",
            access: "full-access",
            ...(linked ? { linked: true } : { apiTokenId: token, authority: "delegated" }),
          },
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        });
        const threadCaller = (
          token: string,
          suiteAgent: boolean,
        ): McpInvocationContext.McpThreadInvocationScope => ({
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: ThreadId.make(`thread-${token}`),
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          ...(suiteAgent
            ? { suite: { suiteId: SuiteId.make("suite:listed"), agent: true, title: "Listed" } }
            : {}),
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        });
        const scopes = new Map([
          ["externalToken", clientCaller("externalToken", false)],
          ["plainToken", threadCaller("plainToken", false)],
          ["suiteToken", threadCaller("suiteToken", true)],
          ["maestroToken", { ...threadCaller("maestroToken", false), maestro: true }],
          ["linkedToken", clientCaller("linkedToken", true)],
        ]);
        const probe = {
          description: "Probe.",
          success: Schema.Struct({ ok: Schema.Boolean }),
          failure: OrchestratorMcpFailure,
          failureMode: "return" as const,
          dependencies: [McpInvocationContext.McpInvocationContext],
        };
        const ListedToolkit = Toolkit.make(
          Tool.make("suite_threads_probe", probe).annotate(
            McpSchema.EnabledWhen,
            McpInvocationContext.visibleToSuiteThreadsOrExternal,
          ),
          Tool.make("suite_agent_probe", probe).annotate(
            McpSchema.EnabledWhen,
            McpInvocationContext.visibleToSuiteAgentOrExternal,
          ),
          Tool.make("maestro_probe", probe).annotate(
            McpSchema.EnabledWhen,
            McpInvocationContext.visibleToMaestroOrExternal,
          ),
          Tool.make("suite_wiki_probe", probe).annotate(
            McpSchema.EnabledWhen,
            McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro,
          ),
          Tool.make("suite_kanban_probe", probe).annotate(
            McpSchema.EnabledWhen,
            McpInvocationContext.visibleToSuiteThreadsExternalOrMaestro,
          ),
        );
        const reads = McpToolAccess.reads(() => Effect.succeed({ ok: true }));
        const settingsContext = yield* Layer.build(ServerSettings.layerTest({}));
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.toolkitRegistration(
            ListedToolkit,
            McpToolAccess.toLayer(ListedToolkit, {
              suite_threads_probe: reads,
              suite_agent_probe: reads,
              maestro_probe: reads,
              suite_wiki_probe: reads,
              suite_kanban_probe: reads,
            }),
          ),
        ).pipe(
          Layer.provide(Layer.succeedContext(settingsContext)),
          Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
          Layer.provide(
            Layer.mock(ProjectionStore.ProjectionStoreV2)({
              getThreadShell: (id) =>
                Effect.succeed(
                  id === ThreadId.make("thread-maestroToken")
                    ? {
                        ...McpToolAccessTestkit.liveThreadShell(id),
                        projectId: MAESTRO_PROJECT_ID,
                      }
                    : McpToolAccessTestkit.liveThreadShell(id),
                ),
            }),
          ),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  scopes.get(presented) as
                    | McpInvocationContext.McpThreadInvocationScope
                    | undefined,
                ),
            }),
          ),
        );
        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const httpClient = yield* HttpClient.HttpClient;
        const listedFor = (token: string) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization: `Bearer ${token}`,
            };
            const initialized = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialized.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
                "application/json",
              ),
            });
            const body = yield* response.json;
            const result = (body as { result?: { tools: ReadonlyArray<{ name: string }> } }).result;
            if (result === undefined) {
              throw new Error(`tools/list failed: ${JSON.stringify(body)}`);
            }
            return result.tools.map((tool) => tool.name).toSorted();
          });

        expect(yield* listedFor("externalToken")).toEqual([
          "maestro_probe",
          "suite_agent_probe",
          "suite_kanban_probe",
          "suite_threads_probe",
          "suite_wiki_probe",
        ]);
        expect(yield* listedFor("suiteToken")).toEqual([
          "suite_agent_probe",
          "suite_kanban_probe",
          "suite_threads_probe",
          "suite_wiki_probe",
        ]);
        expect(yield* listedFor("maestroToken")).toEqual([
          "maestro_probe",
          "suite_kanban_probe",
          "suite_wiki_probe",
        ]);
        expect(yield* listedFor("plainToken")).toEqual([]);
        expect(yield* listedFor("linkedToken")).toEqual([]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "hides the control plane from every thread and lists it only to an outside client",
  () => {
    const thread = (token: string): McpInvocationContext.McpInvocationScope => ({
      environmentId,
      requestNamespace: token,
      thread: {
        threadId: ThreadId.make(`thread-${token}`),
        providerSessionId: token,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    });
    const apiToken: McpInvocationContext.McpInvocationScope = {
      environmentId,
      requestNamespace: "api-token:control-plane",
      thread: undefined,
      client: {
        sessionId: "api-token:control-plane",
        label: "Grok Bot",
        access: "full-access",
        apiTokenId: "control-plane",
        authority: "delegated",
      },
      capabilities: new Set(["orchestration"]),
      issuedAt: 1,
    };
    const enabled = (scope: McpInvocationContext.McpInvocationScope) =>
      Effect.provideService(
        Effect.sync(McpInvocationContext.visibleToExternalControlOnly),
        McpInvocationContext.McpInvocationContext,
        scope,
      );
    return Effect.gen(function* () {
      expect(yield* enabled(apiToken)).toBe(true);
      expect(yield* enabled(thread("plainToken"))).toBe(false);
      expect(yield* enabled({ ...thread("maestroToken"), maestro: true })).toBe(false);
      expect(
        yield* enabled({
          ...thread("suiteAgentToken"),
          suite: { suiteId, agent: true, title: "Ops" },
        }),
      ).toBe(false);
      expect(
        yield* enabled({
          ...apiToken,
          client: { ...apiToken.client!, linked: true },
        }),
      ).toBe(false);

      for (const tool of Object.values(ControlPlaneToolkit.tools)) {
        expect(Context.getOrUndefined(tool.annotations, McpSchema.EnabledWhen)).toBe(
          McpInvocationContext.visibleToExternalControlOnly,
        );
      }
      expect(Object.keys(ControlPlaneToolkit.tools).toSorted()).toEqual(
        [
          "kcode_fleet_status",
          "maestro_read",
          "maestro_send",
          "maestro_status",
          "maestro_wait",
          "suite_create",
          "suite_get",
          "suite_list",
          "suite_read",
          "suite_send",
          "suite_update",
          "suite_wait",
        ].toSorted(),
      );
    });
  },
);

it.effect("lists the control plane over HTTP only to an outside client", () => {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const layerApiTokens = McpApiTokenStore.layer.pipe(
    Layer.provideMerge(Sqlite.layerMemory),
    Layer.provide(layerPlatform),
  );
  const layerTest = Layer.mergeAll(
    layerPlatform,
    layerApiTokens,
    ServerConfig.layerTest(process.cwd(), {
      prefix: "kcode-mcp-control-plane-http-test-",
    }).pipe(Layer.provide(layerPlatform)),
    NodeHttpServer.layerTest,
  );
  return Effect.scoped(
    Effect.gen(function* () {
      const store = yield* McpApiTokenStore.McpApiTokenStore;
      const created = yield* store.create({
        label: "Grok Bot",
        authority: "unattended",
        expiresInDays: null,
      });
      const threadToken = "provider-thread-control-plane";
      const threadScope: McpInvocationContext.McpThreadInvocationScope = {
        environmentId,
        requestNamespace: "provider-thread-control-plane",
        thread: {
          threadId: ThreadId.make("thread-control-plane"),
          providerSessionId: threadToken,
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
        client: undefined,
        capabilities: new Set(["orchestration"]),
        issuedAt: 1,
      };
      const layerServer = McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.toolkitRegistration(ControlPlaneToolkit, ControlPlaneHandlers.layer),
          McpHttpServer.toolkitRegistration(SuiteMemoryToolkit, SuiteMemoryHandlers.layer),
        ),
      ).pipe(
        // Production wires the real service into this registration; listing needs only its shape.
        Layer.provide(
          Layer.mergeAll(
            Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({}),
            Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({}),
            Layer.mock(ThreadManagementService.ThreadManagementService)({}),
            Layer.mock(MaestroService.MaestroService)({ workspaceRoot: "" }),
            Layer.mock(PeerForwarding.PeerForwarding)({}),
            Layer.mock(SuiteService.SuiteService)({ suiteOfThread: () => Effect.succeedNone }),
            Layer.mock(SuiteMirror.SuiteMirror)({
              suiteOfThread: () => Effect.succeedNone,
              kanban: {} as never,
            }),
          ),
        ),
        Layer.provide(ServerSettings.layerTest()),
        Layer.provide(
          Layer.mock(McpSessionRegistry.McpSessionRegistry)({
            resolve: (presented) =>
              Effect.succeed(presented === threadToken ? threadScope : undefined),
          }),
        ),
        Layer.provide(
          Layer.mock(ServerEnvironment.ServerEnvironment)({
            getEnvironmentId: Effect.succeed(environmentId),
            getDescriptor: Effect.die("unused"),
          }),
        ),
      );
      yield* HttpRouter.serve(layerServer, {
        disableListenLog: true,
        disableLogger: true,
      }).pipe(Layer.build);
      const httpClient = yield* HttpClient.HttpClient;
      const listedTools = (authorization: string) =>
        Effect.gen(function* () {
          const headers = {
            accept: "application/json, text/event-stream",
            authorization,
          };
          const initialize = yield* httpClient.post("/mcp", {
            headers,
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
              "application/json",
            ),
          });
          expect(initialize.status).toBe(200);
          const listed = yield* httpClient.post("/mcp", {
            headers: {
              ...headers,
              "mcp-session-id": initialize.headers["mcp-session-id"]!,
              "mcp-protocol-version": "2025-06-18",
            },
            body: HttpBody.text(
              `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
              "application/json",
            ),
          });
          expect(listed.status).toBe(200);
          const body = (yield* listed.json) as {
            readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
          };
          return body.result.tools.map((tool) => tool.name);
        });

      const apiTools = yield* listedTools(`Bearer ${created.secret}`);
      expect(apiTools).toEqual(
        expect.arrayContaining([
          "kcode_fleet_status",
          "suite_list",
          "maestro_status",
          "suite_memory_read",
        ]),
      );

      const threadTools = yield* listedTools(`Bearer ${threadToken}`);
      expect(threadTools).not.toContain("kcode_fleet_status");
      expect(threadTools).not.toContain("suite_list");
      expect(threadTools).not.toContain("maestro_status");
      expect(threadTools).not.toContain("suite_memory_read");
    }),
  ).pipe(Effect.provide(layerTest));
});

it.effect(
  "project tool discovery and recall skip the direct-turn lookup; a preference write resolves it lazily",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const turnThreadId = ThreadId.make("thread-project-lazy-turn");
        const projectId = ProjectId.make("project-lazy-turn");
        const token = "project-lazy-turn-token";
        const scope: McpInvocationContext.McpThreadInvocationScope = {
          environmentId,
          requestNamespace: token,
          thread: {
            threadId: turnThreadId,
            providerSessionId: token,
            providerInstanceId: ProviderInstanceId.make("codex"),
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 1,
        };
        let turnLookups = 0;
        const origins: Array<string> = [];
        const projections = Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: (threadId) =>
            Effect.succeed({
              ...McpToolAccessTestkit.liveThreadShell(threadId),
              projectId,
            }),
          getThreadRecords: ((threadId: ThreadId, fields: ReadonlyArray<string>) => {
            if (threadId === turnThreadId) turnLookups += 1;
            return Effect.succeed(
              fields.includes("runs")
                ? {
                    runs: [
                      {
                        id: "run:1",
                        threadId,
                        ordinal: 1,
                        status: "running",
                        userMessageId: MessageId.make("message:user"),
                      },
                    ],
                  }
                : {
                    messages: [
                      {
                        id: MessageId.make("message:user"),
                        createdBy: "user",
                      },
                    ],
                  },
            );
          }) as never,
        });
        const knowledge = Layer.mock(ProjectKnowledge.ProjectKnowledge)({
          writeMemory: ((input: {
            readonly key: string;
            readonly text: string;
            readonly kind?: string;
            readonly origin: string;
            readonly threadId?: ThreadId;
          }) =>
            Effect.sync(() => {
              origins.push(input.origin);
              return {
                entry: {
                  key: input.key,
                  text: input.text,
                  kind: input.kind ?? "fact",
                  origin: input.origin,
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  updatedByThreadId: input.threadId ?? null,
                },
                total: origins.length,
              };
            })) as never,
        });
        const database = NodeSqliteClient.layer({ filename: ":memory:" });
        const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
        const serverLayer = McpHttpServer.layerMcpTransport(
          McpHttpServer.layerProjectKnowledgeToolkit,
        ).pipe(
          Layer.provide(ServerSettings.layerTest({ projectKnowledge: { enabled: true } })),
          Layer.provide(
            Layer.mock(McpSessionRegistry.McpSessionRegistry)({
              resolve: (presented) =>
                Effect.succeed(
                  presented === token
                    ? (scope as McpInvocationContext.McpThreadInvocationScope)
                    : undefined,
                ),
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              database,
              migrations,
              projections,
              knowledge,
              Layer.mock(ProjectWiki.ProjectWiki)({}),
              McpToolAccessTestkit.liveThreadsLayer,
              Layer.mock(ProjectStore.ProjectStoreV2)({}),
              Layer.mock(ProjectService.ProjectService)({
                getById: (id) =>
                  Effect.succeed(
                    id === projectId
                      ? Option.some({ id, title: "Lazy Turn", deletedAt: null } as never)
                      : Option.none(),
                  ),
              }),
              Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
                namedProjectsRoot: "",
                isScratchProject: () => Effect.succeed(false),
                scratchProjectState: () => Effect.succeed("not-scratch" as const),
              }),
              NodeServices.layer,
              NodeCrypto.layer,
            ),
          ),
        );
        yield* HttpRouter.serve(serverLayer, {
          disableListenLog: true,
          disableLogger: true,
        }).pipe(Layer.build);
        const httpClient = yield* HttpClient.HttpClient;
        const headers = {
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${token}`,
        };
        const initialize = yield* httpClient.post("/mcp", {
          headers,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
            "application/json",
          ),
        });
        const sessionHeaders = {
          ...headers,
          "mcp-session-id": initialize.headers["mcp-session-id"]!,
          "mcp-protocol-version": "2025-06-18",
        };
        const listed = yield* httpClient.post("/mcp", {
          headers: sessionHeaders,
          body: HttpBody.text(
            `{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}`,
            "application/json",
          ),
        });
        expect(listed.status).toBe(200);
        const listedBody = (yield* listed.json) as {
          readonly result: { readonly tools: ReadonlyArray<{ readonly name: string }> };
        };
        expect(listedBody.result.tools.map((tool) => tool.name)).toEqual(
          expect.arrayContaining(["project_recall", "project_memory_write"]),
        );
        expect(turnLookups).toBe(0);

        let requestId = 3;
        const call = (name: string, args: Record<string, unknown>) =>
          Effect.gen(function* () {
            requestId += 1;
            const response = yield* httpClient.post("/mcp", {
              headers: sessionHeaders,
              body: HttpBody.text(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: requestId,
                  method: "tools/call",
                  params: { name, arguments: args },
                }),
                "application/json",
              ),
            });
            return yield* decodeToolStructuredContent(yield* response.text);
          });

        const recall = yield* call("project_recall", { query: "fact" });
        expect(recall.result.structuredContent).toMatchObject({ results: [] });
        expect(turnLookups).toBe(0);

        const factWrite = yield* call("project_memory_write", {
          key: "fact",
          text: "A project fact.",
          kind: "fact",
        });
        expect(factWrite.result.structuredContent).toMatchObject({
          entry: { origin: "member" },
        });
        expect(turnLookups).toBe(0);

        const preferenceWrite = yield* call("project_memory_write", {
          key: "preference",
          text: "A project preference.",
          kind: "preference",
        });
        expect(preferenceWrite.result.structuredContent).toMatchObject({
          entry: { origin: "owner" },
        });
        expect(turnLookups).toBe(2);
        expect(origins).toEqual(["member", "owner"]);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
