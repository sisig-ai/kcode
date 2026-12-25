import * as DocumentText from "../provider/DocumentText.ts";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type AuthMcpClientAccess,
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  managedPolicyDeniedMessage,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  ProjectId,
  ProviderInstanceId,
  ProviderTurnId,
  RunId,
  SecretRef,
  SecretRequestError,
  type SourceControlCloneRepositoryInput,
  SUITES_PROJECT_ID,
  ThreadId,
  TurnItemId,
} from "@kcode/contracts";
import * as ProviderContinuationRequests from "@kcode/provider-core/server/ProviderContinuationRequests";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import { McpSchema, McpServer } from "effect/ai";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GlobalSkillService from "../globalSkills/GlobalSkillService.ts";
import * as Keybindings from "../keybindings.ts";
import * as MaestroProvidersHandlers from "../mcp/toolkits/maestroProviders/handlers.ts";
import { MaestroProvidersToolkit } from "../mcp/toolkits/maestroProviders/tools.ts";
import * as MaestroSettingsHandlers from "../mcp/toolkits/maestroSettings/handlers.ts";
import { MaestroSettingsToolkit } from "../mcp/toolkits/maestroSettings/tools.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderInstanceRegistryMutator from "../provider/ProviderInstanceRegistryMutator.ts";
import * as SecretRequests from "../secrets/SecretRequests.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import type { ProjectionTimelinePageOptions } from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as PeerForwarding from "./PeerForwarding.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const boxProject = ProjectId.make("project:box");
const boxThread = ThreadId.make("thread:box-auto");
const boxRun = RunId.make("run:box-auto");

/** What B's thread service was asked to do. */
interface Seen {
  readonly sends: ReadonlyArray<ThreadManagement.ThreadManagementSendInput>;
  readonly waits: ReadonlyArray<ThreadManagement.ThreadManagementWaitInput>;
  readonly reads: ReadonlyArray<ProjectionTimelinePageOptions>;
  readonly launches: ReadonlyArray<ThreadLaunch.ThreadLaunchInput>;
  readonly projects: ReadonlyArray<ProjectService.ProjectCreateInput>;
  readonly clones: ReadonlyArray<SourceControlCloneRepositoryInput>;
  /** Commands dispatched and delegated-task stops, as `<type> <threadId>`. */
  readonly stops: ReadonlyArray<string>;
}
const nothingSeen: Seen = {
  sends: [],
  waits: [],
  reads: [],
  launches: [],
  projects: [],
  clones: [],
  stops: [],
};

const makeRun = (threadId: ThreadId, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: boxRun,
  threadId,
  ordinal: 1,
  providerInstanceId: ProviderInstanceId.make("codex"),
  modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
  providerThreadId: null,
  userMessageId: MessageId.make(`msg:${threadId}:1`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  requestedAt: DateTime.makeUnsafe(0),
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

/** Real OrchestrationV2 + SQLite core for either the box or the laptop. */
const layerOrchestrationCore = (name: string) => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provide(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provide(layerDatabase), Layer.provide(NodeCrypto.layer)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    { name },
    ProviderAdapterRegistry.layerFromAdapters([]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      continuationRequests: Layer.succeed(
        ProviderContinuationRequests.ProviderContinuationRequests,
        { offer: () => Effect.void, take: Effect.never },
      ),
    },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/**
 * B's threads on real ThreadManagement + SQLite: one `auto` thread in `boxProject` that the
 * laptop's link started, and the box user's own. Every send, wait, read, and stop is recorded.
 */
const wrapBoxThreads = (seen: Ref.Ref<Seen>, linkSession: Ref.Ref<string>) =>
  Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const real = yield* ThreadManagement.ThreadManagementService;
      const attachLinkOrigin = <T extends { readonly id: ThreadId }>(thread: T): Effect.Effect<T> =>
        thread.id !== boxThread
          ? Effect.succeed(thread)
          : Ref.get(linkSession).pipe(
              Effect.map((sessionId) => ({
                ...thread,
                linkOrigin: { sessionId, label: "KCode · Laptop" },
              })),
            );
      return ThreadManagement.ThreadManagementService.of({
        ...real,
        getThreadShell: (threadId) =>
          real
            .getThreadShell(threadId)
            .pipe(
              Effect.flatMap((shell) =>
                shell === null ? Effect.succeed(null) : attachLinkOrigin(shell),
              ),
            ),
        getProjectThreadRecords: (input, kinds, options) =>
          real
            .getProjectThreadRecords(input, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        getThreadRecords: (threadId, kinds, options) =>
          real
            .getThreadRecords(threadId, kinds, options)
            .pipe(
              Effect.flatMap((records) =>
                attachLinkOrigin(records.thread).pipe(
                  Effect.map((thread) => ({ ...records, thread })),
                ),
              ),
            ),
        listProjectThreads: (input) =>
          real
            .listProjectThreads(input)
            .pipe(Effect.flatMap((threads) => Effect.forEach(threads, attachLinkOrigin))),
        getShellSnapshot: () =>
          real
            .getShellSnapshot()
            .pipe(
              Effect.flatMap((snapshot) =>
                Effect.forEach(snapshot.threads, attachLinkOrigin).pipe(
                  Effect.map((threads) => ({ ...snapshot, threads })),
                ),
              ),
            ),
        getTimelinePage: (threadId, options) =>
          Ref.update(seen, (current) => ({ ...current, reads: [...current.reads, options] })).pipe(
            Effect.andThen(real.getTimelinePage(threadId, options)),
          ),
        sendToThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, sends: [...current.sends, input] })).pipe(
            Effect.as({
              dispatch: { sequence: 1, storedEvents: [] },
              message: {
                id: input.messageId,
                threadId: input.threadId,
                runId: boxRun,
                nodeId: null,
                createdBy: "agent" as const,
                creationSource: "mcp" as const,
                role: "user" as const,
                text: input.text,
                attachments: [],
                turnId: null,
                streaming: false,
                createdAt: DateTime.makeUnsafe(0),
                updatedAt: DateTime.makeUnsafe(0),
              },
              run: makeRun(input.threadId, "running"),
              turnItem: null,
              delivery: "started" as const,
            }),
          ),
        dispatch: (command) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [
              ...current.stops,
              `${command.type} ${"threadId" in command ? command.threadId : ""}`,
            ],
          })).pipe(
            Effect.andThen(
              command.type === "thread.stop"
                ? Effect.succeed({
                    sequence: 1,
                    storedEvents: [
                      {
                        sequence: 1,
                        commandId: command.commandId,
                        event: {
                          id: EventId.make(`event:interrupt:${command.commandId}`),
                          type: "turn-item.updated" as const,
                          threadId: command.threadId,
                          runId: boxRun,
                          occurredAt: DateTime.makeUnsafe(0),
                          payload: {
                            id: TurnItemId.make(`item:interrupt:${command.commandId}`),
                            threadId: command.threadId,
                            runId: boxRun,
                            nodeId: null,
                            providerThreadId: null,
                            providerTurnId: ProviderTurnId.make("provider-turn:box-auto"),
                            nativeItemRef: null,
                            parentItemId: null,
                            ordinal: 1,
                            type: "run_interrupt_request" as const,
                            message: "Interrupt requested",
                            status: "completed" as const,
                            title: null,
                            startedAt: DateTime.makeUnsafe(0),
                            completedAt: DateTime.makeUnsafe(0),
                            updatedAt: DateTime.makeUnsafe(0),
                          },
                        },
                      },
                    ],
                  })
                : real.dispatch(command),
            ),
          ),
        stopDelegatedTasks: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            stops: [...current.stops, `delegated-tasks.stop ${input.threadId}`],
          })),
        waitForThread: (input) =>
          Ref.update(seen, (current) => ({ ...current, waits: [...current.waits, input] })).pipe(
            Effect.as({
              threadId: input.threadId,
              run: makeRun(input.threadId, "completed"),
              timedOut: false,
            }),
          ),
      });
    }),
  );

/** B launches whatever it is asked to, and records it. */
const wrapBoxLaunches = (seen: Ref.Ref<Seen>) =>
  Layer.effect(
    ThreadLaunch.ThreadLaunchService,
    Effect.map(ThreadLaunch.ThreadLaunchService, (real) =>
      ThreadLaunch.ThreadLaunchService.of({
        ...real,
        launch: (input) =>
          Ref.update(seen, (current) => ({
            ...current,
            launches: [...current.launches, input],
          })).pipe(
            Effect.as({
              threadId: input.threadId!,
              projection: idleThreadProjection({
                ...liveThreadShell(input.threadId!, {
                  runtimeMode: input.runtimeMode,
                  interactionMode: input.interactionMode,
                }),
                projectId: input.projectId,
                title: input.title,
                modelSelection: input.modelSelection ?? {
                  instanceId: ProviderInstanceId.make("codex"),
                  model: "gpt-5.4",
                },
              }),
              resumed: false,
            }),
          ),
      }),
    ),
  );

/** B clones and registers whatever it is asked to, and records it. */
const wrapBoxProjects = (seen: Ref.Ref<Seen>) =>
  Layer.merge(
    Layer.effect(
      ProjectService.ProjectService,
      Effect.map(ProjectService.ProjectService, (real) =>
        ProjectService.ProjectService.of({
          ...real,
          create: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              projects: [...current.projects, input],
            })).pipe(
              Effect.as({
                id: input.projectId,
                title: input.title,
                workspaceRoot: input.workspaceRoot,
                defaultModelSelection: null,
                scripts: [],
                createdAt: "2026-10-18T00:00:00.000Z",
                updatedAt: "2026-10-18T00:00:00.000Z",
                deletedAt: null,
              }),
            ),
        }),
      ),
    ),
    Layer.effect(
      SourceControlRepositoryService.SourceControlRepositoryService,
      Effect.map(SourceControlRepositoryService.SourceControlRepositoryService, (real) =>
        SourceControlRepositoryService.SourceControlRepositoryService.of({
          ...real,
          cloneRepository: (input) =>
            Ref.update(seen, (current) => ({
              ...current,
              clones: [...current.clones, input],
            })).pipe(
              Effect.as({
                cwd: input.destinationPath,
                remoteUrl: "https://github.com/kcode/kcode.git",
                repository: null,
              }),
            ),
        }),
      ),
    ),
  );

const seedBoxState = Layer.effectDiscard(
  Effect.gen(function* () {
    const projectStore = yield* ProjectStore.ProjectStoreV2;
    yield* projectStore.apply({
      sequence: 1,
      eventId: EventId.make("seed:project:box"),
      aggregateKind: "project",
      aggregateId: boxProject,
      occurredAt: "2026-10-18T00:00:00.000Z",
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: boxProject,
        title: "kcode",
        workspaceRoot: "/box/kcode",
        defaultModelSelection: null,
        scripts: [],
        createdAt: "2026-10-18T00:00:00.000Z",
        updatedAt: "2026-10-18T00:00:00.000Z",
      },
    });
    const eventSink = yield* EventSink.EventSinkV2;
    const boxShell = {
      ...liveThreadShell(boxThread, { runtimeMode: "auto" }),
      projectId: boxProject,
    };
    const events: ReadonlyArray<OrchestrationV2DomainEvent> = [
      {
        id: EventId.make("seed:thread:box"),
        type: "thread.created",
        threadId: boxThread,
        occurredAt: DateTime.makeUnsafe(0),
        payload: idleThreadProjection(boxShell).thread,
      },
      {
        id: EventId.make("seed:run:box"),
        type: "run.created",
        threadId: boxThread,
        runId: boxRun,
        occurredAt: DateTime.makeUnsafe(0),
        payload: makeRun(boxThread, "running"),
      },
    ];
    yield* eventSink.write({ events });
  }),
).pipe(Layer.provide(ProjectStore.layer));

const layerNamedProjectsRoot = Layer.effect(
  ManagedProjectFolders.ManagedProjectFolders,
  Effect.map(ManagedProjectFolders.ManagedProjectFolders, (real) =>
    ManagedProjectFolders.ManagedProjectFolders.of({
      ...real,
      namedProjectsRoot: "/projects",
    }),
  ),
);

/**
 * A toolkit registration for Maestro's settings tools, with the services the
 * real server provides around it. B gets it only when the call under test needs
 * it there; its absence is what an older KCode there looks like.
 */
const layerMaestroSettings = McpHttpServer.toolkitRegistration(
  MaestroSettingsToolkit,
  MaestroSettingsHandlers.layer,
).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
  Layer.provide(Layer.mock(Keybindings.Keybindings)({})),
  Layer.provide(Layer.mock(GlobalSkillService.GlobalSkillService)({})),
);

const layerProviderInstanceMutator = Layer.succeed(
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator.of({
    reconcile: () => Effect.void,
    reloadSecrets: () => Effect.void,
    rebuild: () => Effect.void,
    applySecret: () => Effect.succeed([]),
  }),
);

interface ProviderSecretTestState {
  readonly refs: Map<string, string>;
  readonly files: Map<string, string>;
  readonly consumed: Array<string>;
  readonly fileReads: Array<string>;
  readonly removedFiles: Array<string>;
}

const layerProviderSecretRequests = (state: ProviderSecretTestState) =>
  Layer.effect(
    SecretRequests.SecretRequests,
    Effect.map(SecretRequests.SecretRequests, (real) =>
      SecretRequests.SecretRequests.of({
        ...real,
        consume: (input) => {
          const value = state.refs.get(input.ref);
          if (value === undefined) {
            return Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }));
          }
          state.consumed.push(input.ref);
          state.refs.delete(input.ref);
          return Effect.succeed(value);
        },
        readFile: (input) => {
          state.fileReads.push(input.file);
          const value = state.files.get(input.file);
          return value === undefined
            ? Effect.fail(new SecretRequestError({ reason: "file_unavailable" }))
            : Effect.succeed(value);
        },
        removeFile: (input) =>
          Effect.sync(() => {
            state.removedFiles.push(input.file);
            state.files.delete(input.file);
          }),
      }),
    ),
  );

const makeLayerMaestroProviders = (providerSecrets?: ProviderSecretTestState) => {
  const base = McpHttpServer.toolkitRegistration(
    MaestroProvidersToolkit,
    MaestroProvidersHandlers.layer,
  ).pipe(Layer.provide(ThreadCommandExecutor.layer), Layer.provide(layerProviderInstanceMutator));
  return providerSecrets === undefined
    ? base
    : base.pipe(Layer.provide(layerProviderSecretRequests(providerSecrets)));
};

/**
 * The orchestrator and project toolkits on B's real `/mcp`, behind its real
 * OAuth. `linkSession` is filled in once A links, so B's fixture thread reads
 * as one that link started.
 */
const serveBox = (
  seen: Ref.Ref<Seen>,
  linkSession: Ref.Ref<string>,
  options: { readonly maestroSettings?: boolean; readonly maestroProviders?: boolean } = {},
) =>
  Effect.gen(function* () {
    const layerConfig = ServerConfig.layerTest(process.cwd(), {
      prefix: "kcode-peer-forwarding-box-",
    }).pipe(Layer.provide(NodeServices.layer));
    const layerBoxSecrets = ServerSecretStore.layer.pipe(
      Layer.provideMerge(layerConfig),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxCore = layerOrchestrationCore("peer-forwarding-box").pipe(
      Layer.provideMerge(layerBoxSecrets),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(box.environmentId),
      getDescriptor: Effect.succeed(box),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedBoxState),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
      ...(options.maestroSettings === true ? [layerMaestroSettings] : []),
      ...(options.maestroProviders === true ? [makeLayerMaestroProviders()] : []),
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provide(wrapBoxThreads(seen, linkSession)),
      Layer.provide(wrapBoxLaunches(seen)),
      Layer.provide(wrapBoxProjects(seen)),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(layerBoxSupport),
      Layer.provide(layerBoxCore),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    return yield* servePeer(box, tools);
  });

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "peer-forwarding-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "peer-forwarding-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});

const seedLaptopThreads = Layer.effectDiscard(
  Effect.gen(function* () {
    const eventSink = yield* EventSink.EventSinkV2;
    const shells = [
      liveThreadShell(ThreadId.make("thread:laptop-full"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-other"), { runtimeMode: "full-access" }),
      liveThreadShell(ThreadId.make("thread:laptop-plan"), {
        runtimeMode: "full-access",
        interactionMode: "plan",
      }),
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-maestro"), { runtimeMode: "full-access" }),
        projectId: MAESTRO_PROJECT_ID,
      },
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-suite"), { runtimeMode: "full-access" }),
        projectId: SUITES_PROJECT_ID,
      },
      {
        ...liveThreadShell(ThreadId.make("thread:laptop-from-desk"), {
          runtimeMode: "full-access",
        }),
        // Work another environment's link started on this laptop.
        linkOrigin: { sessionId: "session:desk", label: "KCode · Desk" },
      },
    ];
    yield* eventSink.write({
      events: shells.flatMap((shell, index): ReadonlyArray<OrchestrationV2DomainEvent> => {
        const runId = RunId.make(`run:laptop:${index}`);
        return [
          {
            id: EventId.make(`seed:laptop:thread:${index}`),
            type: "thread.created",
            threadId: shell.id,
            occurredAt: DateTime.makeUnsafe(0),
            payload: idleThreadProjection(shell).thread,
          },
          {
            id: EventId.make(`seed:laptop:run:${index}`),
            type: "run.created",
            threadId: shell.id,
            runId,
            occurredAt: DateTime.makeUnsafe(0),
            payload: { ...makeRun(shell.id, "running"), id: runId },
          },
        ];
      }),
    });
  }),
);

/**
 * Environment A: its own orchestrator toolkit with forwarding, and a thread
 * caller whose modes the test picks. Its local threads never matter here.
 */
const makeLaptop = (options: { readonly providerSecrets?: ProviderSecretTestState } = {}) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const layerLaptopCore = layerOrchestrationCore("peer-forwarding-laptop").pipe(
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
    const laptopCoreContext = yield* Layer.build(layerLaptopCore);
    const layerMaestroProviders = makeLayerMaestroProviders(options.providerSecrets);
    const layerHere = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerThreadToolkit,
      layerMaestroSettings,
      layerMaestroProviders,
    ).pipe(
      Layer.provide(DocumentText.layer),
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(layerNamedProjectsRoot),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(seedLaptopThreads),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(Layer.succeedContext(laptopCoreContext)),
      Layer.provide(
        ServerConfig.layerTest(process.cwd(), { prefix: "kcode-peer-forwarding-laptop-" }).pipe(
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    const server = Context.get(here, McpServer.McpServer);
    const scopeOf = (
      caller: string,
      capabilities: ReadonlySet<McpInvocationContext.McpCapability> = new Set(["orchestration"]),
    ): McpInvocationContext.McpInvocationScope => ({
      environmentId: laptop.environmentId,
      requestNamespace: `provider-session:${caller}`,
      thread: {
        threadId: ThreadId.make(caller),
        providerSessionId: `provider-session:${caller}`,
        providerInstanceId: ProviderInstanceId.make("codex"),
      },
      client: undefined,
      capabilities,
      issuedAt: 1,
      // `/mcp` reads this from the calling thread's project; the fixture keeps it to the Maestro one.
      ...(caller === "thread:laptop-maestro" ? { maestro: true } : {}),
    });
    const call = (
      caller: string,
      name: string,
      args: Record<string, unknown>,
      capabilities?: ReadonlySet<McpInvocationContext.McpCapability>,
    ) =>
      server
        .callTool({ name, arguments: args })
        .pipe(
          Effect.provideService(
            McpInvocationContext.McpInvocationContext,
            scopeOf(caller, capabilities),
          ),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
        );
    const callAsClient = (name: string, args: Record<string, unknown>) =>
      server.callTool({ name, arguments: args }).pipe(
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          ...scopeOf("outside-client"),
          requestNamespace: "client:session-1",
          thread: undefined,
          client: { sessionId: "session-1", label: "claude.ai", access: "read-only" },
        }),
        Effect.provideService(McpSchema.McpServerClient, mcpClient),
      );
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      settings: Context.get(laptopCoreContext, ServerSettings.ServerSettingsService),
      call,
      callAsClient,
    };
  });

const setupLinked = (access: AuthMcpClientAccess = "auto") =>
  Effect.gen(function* () {
    const seen = yield* Ref.make<Seen>(nothingSeen);
    const linkSession = yield* Ref.make("");
    const b = yield* serveBox(seen, linkSession);
    const a = yield* makeLaptop();
    yield* linkTo(a.links, b, access);
    yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);
    return { a, b, seen };
  });

const failureOf = (result: McpSchema.CallToolResult) => {
  const text = result.content[0];
  return result.isError === true && text?.type === "text" ? JSON.parse(text.text) : undefined;
};

it.effect("an agent here works on a linked environment's threads within its own modes", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const listed = yield* a.call("thread:laptop-full", "kcode_environment_links", {});
      expect(listed.structuredContent).toMatchObject({
        environmentId: laptop.environmentId,
        links: [
          { environmentId: box.environmentId, label: "Box", status: "reachable", access: "auto" },
        ],
      });

      const threads = yield* a.call("thread:laptop-full", "kcode_thread_list", {
        environmentId: box.environmentId,
        projectId: boxProject,
      });
      expect(threads.isError).toBe(false);
      expect(threads.structuredContent).toMatchObject({
        projectId: boxProject,
        threads: [{ threadId: boxThread, runtimeMode: "auto" }],
      });

      // A full-access agent here is held to the link's `auto` there, which
      // the box's `auto` thread is within.
      const sent = yield* a.call("thread:laptop-full", "kcode_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-1",
      });
      expect(sent.isError).toBe(false);
      expect(sent.structuredContent).toMatchObject({ threadId: boxThread, delivery: "started" });
      // The box records which thread here sent it.
      expect((yield* Ref.get(seen)).sends[0]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-full",
        title: "thread:laptop-full",
      });
      // A plan-mode agent here may not steer that thread there: the box
      // refuses it, because the call carries the agent's own modes.
      const planned = yield* a.call("thread:laptop-plan", "kcode_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Change course.",
      });
      expect(failureOf(planned)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      expect((yield* Ref.get(seen)).sends).toHaveLength(1);

      // stop=true stops the thread there as its Stop button does: the whole
      // thread and the tasks it delegated, not just the running turn.
      const stopped = yield* a.call("thread:laptop-full", "kcode_thread_interrupt", {
        environmentId: box.environmentId,
        threadId: boxThread,
        stop: true,
        clientRequestId: "stop-1",
      });
      expect(stopped.structuredContent).toMatchObject({
        threadId: boxThread,
        runId: boxRun,
        status: "interrupt_requested",
      });
      expect((yield* Ref.get(seen)).stops).toEqual([
        `thread.stop ${boxThread}`,
        `delegated-tasks.stop ${boxThread}`,
      ]);

      // Maestro's own thread says so, so the box queues its reports for this laptop's Maestro.
      const fromMaestro = yield* a.call("thread:laptop-maestro", "kcode_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Carry on there.",
        clientRequestId: "send-2",
      });
      expect(fromMaestro.isError).toBe(false);
      expect((yield* Ref.get(seen)).sends[1]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-maestro",
        title: "thread:laptop-maestro",
        agentRole: "maestro",
      });

      // A Suite agent's own thread says so too, so the box queues its reports for this laptop's Suite agent.
      const fromSuite = yield* a.call("thread:laptop-suite", "kcode_thread_send", {
        environmentId: box.environmentId,
        threadId: boxThread,
        message: "Keep going there.",
        clientRequestId: "send-3",
      });
      expect(fromSuite.isError).toBe(false);
      expect((yield* Ref.get(seen)).sends[2]?.linkedSender).toEqual({
        environmentId: laptop.environmentId,
        threadId: "thread:laptop-suite",
        title: "thread:laptop-suite",
        agentRole: "suite",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect(
  "a policy turning links off stops existing ones from reading threads or probing peers",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const seen = yield* Ref.make<Seen>(nothingSeen);
        const linkSession = yield* Ref.make("");
        const b = yield* serveBox(seen, linkSession);
        const linking = yield* Layer.build(layerLinkingEnvironment(laptop));
        yield* linkTo(Context.get(linking, PeerLinks.PeerLinks), b);
        yield* Ref.set(linkSession, (yield* b.linkedSessions)[0]!.sessionId);

        const readThread = Effect.gen(function* () {
          const forwarding = yield* PeerForwarding.PeerForwarding;
          return yield* forwarding.readThread(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "client:test",
              thread: undefined,
              client: { sessionId: "test", label: "Test", access: "full-access" },
              capabilities: new Set(["orchestration"]),
              issuedAt: 1,
            },
            box.environmentId,
            { threadId: boxThread },
          );
        }).pipe(
          Effect.provide(
            PeerForwarding.layer.pipe(
              Layer.provide(
                layerOrchestrationCore("peer-forwarding-policy").pipe(
                  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
                ),
              ),
            ),
          ),
        );
        yield* readThread.pipe(Effect.provideContext(linking));

        const policy = {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { linkedEnvironments: false },
        };
        const locked = yield* Layer.build(
          layerLinkingEnvironment(
            laptop,
            Layer.succeed(
              ServerSecretStore.ServerSecretStore,
              Context.get(linking, ServerSecretStore.ServerSecretStore),
            ),
            Layer.succeed(SqlClient.SqlClient, Context.get(linking, SqlClient.SqlClient)),
            ServerSettings.layerTest({}, policy),
          ),
        );
        yield* Ref.set(b.probes, 0);
        yield* Ref.set(b.bearers, []);
        const read = yield* readThread.pipe(Effect.provideContext(locked), Effect.result);
        const links = yield* Context.get(locked, PeerLinks.PeerLinks).list;
        const message = managedPolicyDeniedMessage(policy.organization, "linked environments");
        expect.soft(read).toMatchObject({ _tag: "Failure", failure: { message } });
        expect
          .soft(links)
          .toMatchObject([
            { environmentId: box.environmentId, status: "unreachable", lastError: message },
          ]);
        expect.soft(yield* Ref.get(b.probes)).toBe(0);
        expect(yield* Ref.get(b.bearers)).toHaveLength(0);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a forwarded wait short and its retries scoped to the caller", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const overCap = yield* a.call("thread:laptop-full", "kcode_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 600_000,
      });
      expect(failureOf(overCap)).toMatchObject({ code: "invalid_request" });
      expect(failureOf(overCap)?.message).toContain("45000");
      expect((yield* Ref.get(seen)).waits).toEqual([]);

      const waited = yield* a.call("thread:laptop-full", "kcode_thread_wait", {
        environmentId: box.environmentId,
        threadId: boxThread,
        timeoutMs: 45_000,
      });
      expect(waited.structuredContent).toEqual({
        threadId: boxThread,
        runId: boxRun,
        status: "completed",
        timedOut: false,
      });
      expect((yield* Ref.get(seen)).waits.map(({ timeoutMs }) => timeoutMs)).toEqual([45_000]);

      const send = (caller: string, clientRequestId: string) =>
        a.call(caller, "kcode_thread_send", {
          environmentId: box.environmentId,
          threadId: boxThread,
          message: "Once.",
          clientRequestId,
        });
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-full", "same-key");
      yield* send("thread:laptop-other", "same-key");
      const [first, retried, other] = (yield* Ref.get(seen)).sends.map((input) => input.commandId);
      // The box sees every caller here as the one link, so the key is scoped
      // to its caller before it leaves: a retry matches, another agent's same
      // key does not.
      expect(retried).toBe(first);
      expect(other).not.toBe(first);
      expect(first).not.toContain("same-key");
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("launches in a linked environment with the caller's modes, retry-safe", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" };
      const launch = (caller: string, args: Record<string, unknown> = {}) =>
        a.call(caller, "kcode_thread_launch", {
          environmentId: box.environmentId,
          projectId: boxProject,
          title: "Run the suite there",
          modelSelection: codex,
          message: "Run the suite.",
          clientRequestId: "launch-1",
          ...args,
        });

      const first = yield* launch("thread:laptop-plan");
      expect(first.isError).toBe(false);
      expect(first.structuredContent).toMatchObject({
        projectId: boxProject,
        modelSelection: codex,
      });
      const retried = yield* launch("thread:laptop-plan");
      const [launched, relaunched] = (yield* Ref.get(seen)).launches;
      // The thread there runs with the caller's own modes here, below the
      // link's full access, and a retry asks for the same thread.
      expect(launched).toMatchObject({ runtimeMode: "full-access", interactionMode: "plan" });
      expect(relaunched?.threadId).toBe(launched?.threadId);
      expect(retried.structuredContent).toEqual(first.structuredContent);

      // An escalation past the caller's own modes is refused here.
      const escalated = yield* launch("thread:laptop-plan", { interactionMode: "default" });
      expect(failureOf(escalated)).toMatchObject({ code: "interaction_mode_escalation_denied" });
      // A pending upload lives here, so it cannot go along.
      yield* Ref.set(b.bearers, []);
      const withUpload = yield* launch("thread:laptop-full", {
        clientRequestId: "launch-2",
        attachments: [
          { type: "image", id: "upload-1", name: "a.png", mimeType: "image/png", sizeBytes: 1 },
        ],
      });
      expect(failureOf(withUpload)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);
      expect((yield* Ref.get(seen)).launches).toHaveLength(2);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("brings a repository to a linked environment, only through full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b, seen } = yield* setupLinked("full-access");
      const clone = { repository: "kcode/kcode", destinationPath: "/home/box/kcode" };
      const register = { title: "kcode", workspaceRoot: "/home/box/kcode" };

      const cloned = yield* a.call("thread:laptop-full", "kcode_project_clone", {
        environmentId: box.environmentId,
        ...clone,
      });
      expect(cloned.structuredContent).toMatchObject({ cwd: clone.destinationPath });
      const created = yield* a.call("thread:laptop-full", "kcode_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(created.structuredContent).toMatchObject(register);
      expect((yield* Ref.get(seen)).clones).toEqual([clone]);
      expect((yield* Ref.get(seen)).projects).toMatchObject([register]);

      // A plan-mode agent here may not, and nothing leaves.
      yield* Ref.set(b.bearers, []);
      const planned = yield* a.call("thread:laptop-plan", "kcode_project_create", {
        environmentId: box.environmentId,
        ...register,
      });
      expect(failureOf(planned)).toMatchObject({ code: "capability_denied" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Nor may a full-access agent through a link with less: the box holds it.
      yield* linkTo(a.links, b, "auto");
      for (const [name, args] of [
        ["kcode_project_clone", clone],
        ["kcode_project_create", register],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, {
          environmentId: box.environmentId,
          ...args,
        });
        const failure = failureOf(refused);
        expect(failure, name).toMatchObject({ code: "capability_denied" });
        // The agent's thread is full access; what holds it is the link's access.
        expect(failure.message, name).toContain("linked environment");
        expect(failure.message, name).not.toContain("calling thread");
      }
      expect((yield* Ref.get(seen)).clones).toHaveLength(1);
      expect((yield* Ref.get(seen)).projects).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("runs any tool that takes a linked environment there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, seen } = yield* setupLinked("auto");

      const there = yield* a.call("thread:laptop-full", "kcode_thread_configure", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(there.structuredContent).toMatchObject({ threadId: boxThread, runtimeMode: "auto" });
      const archived = yield* a.call("thread:laptop-full", "kcode_thread_organize", {
        environmentId: box.environmentId,
        threadId: boxThread,
        action: "archive",
      });
      expect(archived.isError).toBe(false);
      expect((yield* Ref.get(seen)).stops).toEqual([`thread.archive ${boxThread}`]);
      // A cursorless read from here gets the newest page there, as it does locally.
      const read = yield* a.call("thread:laptop-full", "kcode_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(read.isError).toBe(false);
      const clientRead = yield* a.callAsClient("kcode_thread_read", {
        environmentId: box.environmentId,
        threadId: boxThread,
      });
      expect(clientRead.isError).toBe(false);
      expect((yield* Ref.get(seen)).reads).toEqual([
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
        { beforePosition: Number.MAX_SAFE_INTEGER, limit: 10, view: "messages" },
      ]);

      // This environment's own id keeps the call here.
      const own = yield* a.call("thread:laptop-full", "kcode_thread_configure", {
        environmentId: laptop.environmentId,
      });
      expect(own.structuredContent).toMatchObject({
        threadId: "thread:laptop-full",
        runtimeMode: "full-access",
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses what a linked environment cannot take before anything leaves", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { a, b } = yield* setupLinked("auto");
      yield* Ref.set(b.bearers, []);

      const unknown = yield* a.call("thread:laptop-full", "kcode_thread_read", {
        environmentId: EnvironmentId.make("environment-elsewhere"),
        threadId: boxThread,
      });
      expect(failureOf(unknown)).toMatchObject({ code: "invalid_request" });
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // The box sees only the link's credential, so one that may not control
      // threads here may not reach them there either.
      const previewOnly = new Set<McpInvocationContext.McpCapability>(["preview"]);
      for (const [name, args] of [
        ["kcode_environment_links", {}],
        ["kcode_project_list", { environmentId: box.environmentId }],
        ["kcode_thread_list", { environmentId: box.environmentId, projectId: boxProject }],
        ["kcode_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        ["kcode_thread_wait", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "kcode_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "Carry on there." },
        ],
        [
          "kcode_thread_organize",
          { environmentId: box.environmentId, threadId: boxThread, action: "archive" },
        ],
        [
          "kcode_thread_launch",
          {
            environmentId: box.environmentId,
            projectId: boxProject,
            title: "Start there",
            modelSelection: { instanceId: "codex", model: "gpt-5" },
            message: "Start there.",
          },
        ],
      ] as const) {
        const refused = yield* a.call("thread:laptop-full", name, args, previewOnly);
        expect(failureOf(refused), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);

      // Work a desk's link started here never uses this laptop's links: the
      // box would see the laptop, not the desk, so its fence could not hold.
      for (const [name, args] of [
        ["kcode_thread_read", { environmentId: box.environmentId, threadId: boxThread }],
        [
          "kcode_thread_send",
          { environmentId: box.environmentId, threadId: boxThread, message: "From the desk." },
        ],
        [
          "kcode_thread_launch",
          { environmentId: box.environmentId, projectId: boxProject, title: "x" },
        ],
      ] as const) {
        const relayed = yield* a.call("thread:laptop-from-desk", name, args);
        expect(failureOf(relayed), name).toMatchObject({ code: "capability_denied" });
      }
      expect(yield* Ref.get(b.bearers)).toEqual([]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const providerList = (result: McpSchema.CallToolResult) =>
  (
    result.structuredContent as {
      readonly settings: {
        readonly providers: ReadonlyArray<{
          readonly instanceId: string;
          readonly enabled: boolean;
        }>;
      };
    }
  ).settings.providers;

it.effect("changes a linked environment's settings from Maestro here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroSettings: true });
      const a = yield* makeLaptop();
      // Full access there is what changing its settings needs.
      yield* linkTo(a.links, b, "full-access");

      const changed = yield* a.call("thread:laptop-maestro", "maestro_settings_update", {
        environmentId: box.environmentId,
        providers: [{ instanceId: "pi", enabled: true }],
      });
      expect(changed.isError).toBe(false);

      const there = yield* a.call("thread:laptop-maestro", "maestro_settings_read", {
        environmentId: box.environmentId,
        keys: ["providers"],
      });
      expect(providerList(there).find(({ instanceId }) => instanceId === "pi")?.enabled).toBe(true);

      const here = yield* a.call("thread:laptop-maestro", "maestro_settings_read", {
        keys: ["providers"],
      });
      expect(providerList(here).find(({ instanceId }) => instanceId === "pi")?.enabled).toBe(false);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a non-Maestro caller's settings change on a linked environment", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroSettings: true });
      const a = yield* makeLaptop();
      yield* linkTo(a.links, b, "full-access");

      // Its own thread is not Maestro's, so this laptop never offers it the tool at all.
      const refused = yield* Effect.exit(
        a.call("thread:laptop-full", "maestro_settings_update", {
          environmentId: box.environmentId,
          providers: [{ instanceId: "pi", enabled: true }],
        }),
      );
      expect(Exit.isFailure(refused)).toBe(true);
      // Nothing left this machine for the linked one.
      const there = yield* a.call("thread:laptop-maestro", "maestro_settings_read", {
        environmentId: box.environmentId,
        keys: ["providers"],
      });
      expect(providerList(there).find(({ instanceId }) => instanceId === "pi")?.enabled).toBe(
        false,
      );
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("tells the agent when a linked environment runs an older KCode", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      // No settings toolkit there: what a peer from before this feature looks like.
      const b = yield* serveBox(seen, linkSession);
      const a = yield* makeLaptop();
      yield* linkTo(a.links, b, "full-access");

      const refused = yield* a.call("thread:laptop-maestro", "maestro_settings_update", {
        environmentId: box.environmentId,
        providers: [{ instanceId: "pi", enabled: true }],
      });
      expect(failureOf(refused)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("older KCode without maestro_settings_update"),
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

const providerSecretState = (refs: Readonly<Record<string, string>> = {}) => ({
  refs: new Map(Object.entries(refs)),
  files: new Map<string, string>(),
  consumed: [] as Array<string>,
  fileReads: [] as Array<string>,
  removedFiles: [] as Array<string>,
});

const linkedProviderKey = "sk-test-linked-0000000000000000";
const linkedFileKey = "sk-test-linked-file-000000000000";
const linkedFailedFileKey = "sk-test-linked-failed-0000000000";

it.effect("stores a linked provider key only on the target machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ref = SecretRef.make("secret-ref:dddddddddddddddddddddddddddddddd");
      const state = providerSecretState({ [ref]: linkedProviderKey });
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroProviders: true });
      const a = yield* makeLaptop({ providerSecrets: state });
      yield* linkTo(a.links, b, "full-access");

      const changed = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "linked-openai",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        apiKey: { secretRef: ref },
      });
      expect(changed.isError).toBe(false);
      expect(JSON.stringify(changed)).not.toContain(linkedProviderKey);
      expect(state.consumed).toEqual([ref]);
      expect(state.refs.has(ref)).toBe(false);

      const retryRef = SecretRef.make("secret-ref:14141414141414141414141414141414");
      const retryKey = "sk-test-linked-retry-00000000000";
      state.refs.set(retryRef, retryKey);
      const failed = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "linked-openai",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        apiKey: { secretRef: retryRef },
      });
      expect(failed.isError).toBe(true);
      expect(failureOf(failed)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("already exists"),
      });
      expect(state.consumed).toEqual([ref]);
      expect(state.refs.get(retryRef)).toBe(retryKey);

      const target = yield* b.settings.getSettings;
      const targetConfig = target.providerInstances[ProviderInstanceId.make("linked-openai")]
        ?.config as Record<string, unknown> | undefined;
      expect(targetConfig?.apiKey).toBe(linkedProviderKey);
      const local = yield* a.settings.getSettings;
      expect(local.providerInstances[ProviderInstanceId.make("linked-openai")]).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a secretRef usable when the linked target runs an older KCode", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ref = SecretRef.make("secret-ref:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee");
      const state = providerSecretState({ [ref]: linkedProviderKey });
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroSettings: true });
      const a = yield* makeLaptop({ providerSecrets: state });
      yield* linkTo(a.links, b, "full-access");

      const refused = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "older-openai",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        apiKey: { secretRef: ref },
      });
      expect(refused.isError).toBe(true);
      expect(failureOf(refused)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("older KCode"),
      });
      expect(state.consumed).toEqual([]);
      expect(state.refs.get(ref)).toBe(linkedProviderKey);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("deletes a linked secret file only after the update succeeds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const file = "/tmp/kcode-linked-secret-file";
      const failedFile = "/tmp/kcode-linked-secret-file-failed";
      const state = providerSecretState();
      state.files.set(file, linkedFileKey);
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroProviders: true });
      const a = yield* makeLaptop({ providerSecrets: state });
      yield* linkTo(a.links, b, "full-access");

      const changed = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "linked-file",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        apiKey: { file },
      });
      expect(changed.isError).toBe(false);
      expect(JSON.stringify(changed)).not.toContain(linkedFileKey);
      expect(state.removedFiles).toEqual([file]);
      expect(state.files.has(file)).toBe(false);
      const target = yield* b.settings.getSettings;
      const targetConfig = target.providerInstances[ProviderInstanceId.make("linked-file")]
        ?.config as Record<string, unknown> | undefined;
      expect(targetConfig?.apiKey).toBe(linkedFileKey);

      state.files.set(failedFile, linkedFailedFileKey);
      const failed = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "codex",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
        apiKey: { file: failedFile },
      });
      expect(failed.isError).toBe(true);
      expect(state.fileReads).toEqual([file]);
      expect(state.removedFiles).toEqual([file]);
      expect(state.files.get(failedFile)).toBe(linkedFailedFileKey);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("refuses a forwarded remove with extra fields before reading the ref or file", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ref = SecretRef.make("secret-ref:16161616161616161616161616161616");
      const file = "/tmp/kcode-linked-remove-file";
      const state = providerSecretState({ [ref]: linkedProviderKey });
      state.files.set(file, linkedFileKey);
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroProviders: true });
      const a = yield* makeLaptop({ providerSecrets: state });
      yield* linkTo(a.links, b, "full-access");
      yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "linked-keep",
        driver: "openaiCompatibleApi",
        baseUrl: "https://api.example.test/v1",
      });

      for (const extra of [
        { apiKey: { secretRef: ref } },
        { apiKey: { file } },
        { config: { maxSteps: "5" } },
      ]) {
        const refused = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
          environmentId: box.environmentId,
          action: "remove",
          instanceId: "linked-keep",
          ...extra,
        });
        expect(failureOf(refused)).toMatchObject({
          code: "invalid_request",
          message: expect.stringContaining(Object.keys(extra)[0]!),
        });
      }
      expect(state.consumed).toEqual([]);
      expect(state.fileReads).toEqual([]);
      expect(state.removedFiles).toEqual([]);
      expect(state.refs.get(ref)).toBe(linkedProviderKey);
      expect(state.files.get(file)).toBe(linkedFileKey);
      const target = yield* b.settings.getSettings;
      expect(target.providerInstances[ProviderInstanceId.make("linked-keep")]).toBeDefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("keeps a ref usable when a forwarded update fails against the target driver", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const ref = SecretRef.make("secret-ref:17171717171717171717171717171717");
      const state = providerSecretState({ [ref]: linkedProviderKey });
      const seen = yield* Ref.make<Seen>(nothingSeen);
      const linkSession = yield* Ref.make("");
      const b = yield* serveBox(seen, linkSession, { maestroProviders: true });
      const a = yield* makeLaptop({ providerSecrets: state });
      yield* linkTo(a.links, b, "full-access");
      yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "create",
        instanceId: "linked-anthropic",
        driver: "anthropicCompatibleApi",
        baseUrl: "https://api.example.test",
      });

      const refused = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "update",
        instanceId: "linked-anthropic",
        apiKey: { secretRef: ref },
        apiFormat: "responses",
      });
      expect(failureOf(refused)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("apiFormat"),
      });
      expect(state.consumed).toEqual([]);
      expect(state.refs.get(ref)).toBe(linkedProviderKey);

      const badPreset = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "update",
        instanceId: "linked-anthropic",
        apiKey: { secretRef: ref },
        preset: "no-such-preset",
      });
      expect(failureOf(badPreset)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("preset"),
      });
      expect(state.consumed).toEqual([]);
      expect(state.refs.get(ref)).toBe(linkedProviderKey);

      const badFilePath = "/tmp/kcode-linked-bad-preset-file";
      state.files.set(badFilePath, linkedFileKey);
      const badFile = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "update",
        instanceId: "linked-anthropic",
        apiKey: { file: badFilePath },
        preset: "no-such-preset",
      });
      expect(failureOf(badFile)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("preset"),
      });
      expect(state.fileReads).not.toContain(badFilePath);
      expect(state.files.get(badFilePath)).toBe(linkedFileKey);

      const missing = yield* a.call("thread:laptop-maestro", "maestro_provider_update", {
        environmentId: box.environmentId,
        action: "update",
        instanceId: "linked-missing",
        apiKey: { secretRef: ref },
      });
      expect(failureOf(missing)).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("linked-missing"),
      });
      expect(state.consumed).toEqual([]);
      expect(state.refs.get(ref)).toBe(linkedProviderKey);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
