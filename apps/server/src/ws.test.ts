import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { WebSocket } from "@effect/platform-node/NodeWS";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Bind an isolated WebSocket negotiation fixture.
import * as NodeHttp from "node:http";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import {
  defaultProviderContinuationIdentity,
  type ProviderInstance,
} from "@kcode/provider-core/server/driver";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@kcode/provider-core/server/maintenanceResolver";
import { fromRunner } from "@kcode/provider-core/server/textGenerationOperations";
import * as FeatureFlags from "@kcode/shared/FeatureFlags";
import { assert, it } from "@effect/vitest";
import {
  AuthAccessReadScope,
  AuthEnvironmentScope,
  AuthOrchestrationReadScope,
  AuthSettingsWriteScope,
  AuthSessionId,
  CALM_HOST_PRESSURE,
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_V2_WS_METHODS,
  OrchestrationV2ThreadFamily,
  EnvironmentId,
  EventId,
  GitManagerError,
  MessageId,
  ProjectId,
  ThreadId,
  TurnItemId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  WS_METHODS,
  WsRpcGroup,
  WsServerRefreshProvidersRpc,
  WsSubscribeServerConfigRpc,
  isListedThreadLineage,
  OrchestrationV2ThreadStreamItem,
  SERVER_SETTINGS_DEFAULTS_DIGEST,
  ServerConfigStreamEvent,
  ServerSettingsUpdateResult,
  applyServerProviderDeltas,
  applyServerSettingsWirePatch,
  expandCompactServerConfig,
  expandProviderModelCapabilities,
  type AuthAccessStreamEvent,
  type OrchestrationV2AppThread,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2StoredEvent,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
  type OrchestrationProjectShell,
  type ProviderOptionDescriptor,
  type ServerProvider,
  UsageLimitSourceId,
  type UsageLimitSourceSnapshot,
  AuthOrchestrationOperateScope,
  CommandId,
  type KanbanCard,
  type KanbanComment,
  type ProjectArtifact,
  type ProjectKnowledgeSummary,
  type ProjectMemoryEntry,
  SUITES_PROJECT_ID,
  SuiteId,
  type WikiIndex,
  type WikiPage,
  type WikiRunDetail,
  type WikiSchedule,
} from "@kcode/contracts";
import {
  DEFAULT_RESOLVED_KEYBINDINGS,
  KEYBINDINGS_DEFAULTS_DIGEST,
  mergeWithDefaultKeybindings,
} from "@kcode/shared/keybindings";
import { CLIENT_SETTINGS_FILE_NAME } from "@kcode/shared/clientSettingsFile";
import * as Deferred from "effect/Deferred";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Cause from "effect/Cause";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Headers, HttpClient, HttpRouter, HttpServer } from "effect/http";
import * as Context from "effect/Context";
import * as Ws from "./ws.ts";
import { type Rpc, RpcGroup, RpcMessage, RpcSerialization, RpcServer } from "effect/rpc";
import * as RpcTest from "effect/rpc/RpcTest";
import * as SqlClient from "effect/sql/SqlClient";
import {
  applyShellStreamEvents,
  mergeShellSnapshotProjects,
} from "../../../packages/client-runtime/src/state/shellReducer.ts";
import * as Statement from "effect/sql/Statement";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as AcpRegistryRuntimeCoordinator from "@kcode/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as AcpRegistrySupport from "@kcode/provider-acp-registry/server/AcpRegistrySupport";
import * as AcpRegistrySessions from "./provider/AcpRegistrySessions.ts";
import * as AgentMcpServers from "./mcp/AgentMcpServers.ts";
import * as AgentSessionImporter from "./project/AgentSessionImporter.ts";
import * as AgentSessionScanner from "./project/AgentSessionScanner.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as BuiltInDrivers from "./sourceControl/builtInDrivers.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as ClientConnections from "./peer/ClientConnections.ts";
import * as ClientViewState from "./clientViewState.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ControlPlaneMove from "./controlPlane/ControlPlaneMove.ts";
import * as DatabaseStorage from "./persistence/DatabaseStorage.ts";
import * as DeviceService from "./device/DeviceService.ts";
import * as DocumentText from "./provider/DocumentText.ts";
import * as FeedbackStore from "./feedback/FeedbackStore.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import * as GlobalSkills from "./globalSkills/GlobalSkillService.ts";
import * as GuestShareService from "./guest/GuestShareService.ts";
import * as IssueService from "./issue/IssueService.ts";
import * as IssueTrackerConnections from "./issue/IssueTrackerConnections.ts";
import * as LayoutCommandApprovalWrites from "./workspace/LayoutCommandApprovalWrites.ts";
import * as MaestroMemory from "./maestro/MaestroMemory.ts";
import * as MaestroService from "./maestro/MaestroService.ts";
import * as McpApiTokenStore from "./auth/McpApiTokenStore.ts";
import * as McpAppRequests from "./mcpApps/McpAppRequests.ts";
import * as McpSignIn from "./mcpApps/McpSignIn.ts";
import * as MemoryConsolidation from "./consolidation/MemoryConsolidation.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import * as NativeChildWorkQuery from "./orchestration-v2/NativeChildWorkQuery.ts";
import * as NpmRelease from "./cloud/npmRelease.ts";
import * as PeerClientPairing from "./peer/PeerClientPairing.ts";
import * as PeerLinkRequests from "./peer/PeerLinkRequests.ts";
import * as PeerLinks from "./peer/PeerLinks.ts";
import * as PeerThreadRelay from "./peer/PeerThreadRelay.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as ProjectKnowledge from "./projectKnowledge/ProjectKnowledge.ts";
import * as ProjectSetupScriptRunner from "./project/ProjectSetupScriptRunner.ts";
import * as ProjectWiki from "./wiki/ProjectWiki.ts";
import * as ProviderAuthService from "./provider/ProviderAuthService.ts";
import * as ProviderInstallation from "./provider/providerInstallation.ts";
import * as ProviderLatestVersions from "@kcode/provider-core/server/ProviderLatestVersions";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as ProviderSessionManager from "./orchestration-v2/ProviderSessionManager.ts";
import * as PullRequestReviewGuideService from "./pullRequest/PullRequestReviewGuideService.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
import * as RelayClient from "@kcode/shared/relayClient";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as RuntimeLayer from "./orchestration-v2/runtimeLayer.ts";
import * as ScheduledTasks from "./scheduledTasks/ScheduledTaskService.ts";
import * as SecretCheck from "./secrets/SecretCheck.ts";
import * as SecretRequests from "./secrets/SecretRequests.ts";
import * as ServerBrowser from "./preview/ServerBrowser.ts";
import * as ServerConfigModule from "./config.ts";
import * as DesktopClientSettings from "./desktopClientSettings.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as SourceControlDiscovery from "./sourceControl/SourceControlDiscovery.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as SourceControlSignIn from "./sourceControl/SourceControlSignIn.ts";
import * as StorageCleanup from "./storageCleanup.ts";
import * as SuiteKanban from "./kanban/SuiteKanban.ts";
import * as SuiteService from "./suite/SuiteService.ts";
import * as SuiteWiki from "./wiki/SuiteWiki.ts";
import * as TaskFolders from "./workspace/TaskFolders.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as TextGenerators from "./textGeneration/TextGenerators.ts";
import * as ThreadHandoff from "./peer/handoff/ThreadHandoff.ts";
import * as ThreadIssueService from "./orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunchService from "./orchestration-v2/ThreadLaunchService.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as ThreadWorkspaceService from "./project/ThreadWorkspaceService.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as TriageService from "./triage/TriageService.ts";
import * as UsageService from "./usage/UsageService.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as WorkflowRuntime from "./workflows/WorkflowRuntime.ts";
import * as Workflows from "./workflows/Workflows.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspaceFolders from "./workspace/WorkspaceFolders.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import { ThreadWorktreeRestore } from "./workspace/restoreMissingWorktree.ts";

import {
  applyThreadStreamItem,
  initialThreadStreamState,
} from "../../../packages/client-runtime/src/state/threadStream.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as DirectEndpoints from "./environment/DirectEndpoints.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ManagedProjectFolders from "./project/ManagedProjectFolders.ts";
import * as Orchestrator from "./orchestration-v2/Orchestrator.ts";
import * as PairingGrantStore from "./auth/PairingGrantStore.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import * as ProviderInstanceRegistry from "./provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./provider/ProviderRegistry.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as AssetSigner from "./assets/AssetSigner.ts";
import * as WorkspacePreviewRevisions from "./assets/WorkspacePreviewRevisions.ts";
import * as HomeWidgets from "./homeWidgets.ts";
import * as SessionStore from "./auth/SessionStore.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as Keybindings from "./keybindings.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as RpcInstrumentation from "./observability/RpcInstrumentation.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as SecretResolverCore from "@kcode/secret-provider-core/server/SecretResolver";
import * as SecretResolver from "./secrets/SecretResolver.ts";
import { USAGE_LIMITS_COMMAND } from "@kcode/shared/usageLimits";
import * as ServerSettings from "./serverSettings.ts";

import { CodexProviderCapabilities } from "./orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandOutputHub from "./orchestration-v2/CommandOutputHub.ts";
import * as ThreadManagement from "./orchestration-v2/ThreadManagementService.ts";
import * as ThreadViewers from "./orchestration-v2/ThreadViewers.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as EventSink from "./orchestration-v2/EventSink.ts";
import { projectIdentitiesDigest } from "./orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./persistence/OrchestrationEventStore.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ProjectEnrichment from "./project/ProjectEnrichmentService.ts";
import * as ProjectService from "./project/ProjectService.ts";
import { makeMcpTestBaseLayer } from "../testkit/McpToolkitSupport.ts";
import {
  sameProvidersIgnoringCheckedAt,
  subscribeOrchestrationV2Shell,
  subscribeOrchestrationV2Thread,
  WS_RPC_SERVER_OPTIONS,
} from "./ws.ts";

it("sameProvidersIgnoringCheckedAt ignores volatile check stamps but catches real and legacy snapshot changes", () => {
  const base: ServerProvider = {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-10-25T00:00:00.000Z",
    models: [{ slug: "gpt", name: "GPT", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-10-25T00:00:00.000Z",
      windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
    },
    versionAdvisory: {
      status: "current",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      updateCommand: null,
      canUpdate: false,
      checkedAt: null,
      message: null,
    },
    workspaceSnapshots: [
      { cwd: "/repo", checkedAt: "2026-10-25T00:00:00.000Z", slashCommands: [], skills: [] },
    ],
  };

  assert.isTrue(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: { ...base.usageLimits!, checkedAt: "2026-10-25T00:05:00.000Z" },
          versionAdvisory: {
            ...base.versionAdvisory!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        },
      ],
    ),
  );
  assert.isFalse(sameProvidersIgnoringCheckedAt([base], [{ ...base, status: "warning" }]));
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          usageLimits: {
            ...base.usageLimits!,
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 30 }],
          },
        },
      ],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [{ ...base, versionAdvisory: { ...base.versionAdvisory!, latestVersion: "1.1.0" } }],
    ),
  );
  assert.isFalse(
    sameProvidersIgnoringCheckedAt(
      [base],
      [
        {
          ...base,
          workspaceSnapshots: [
            { cwd: "/repo", checkedAt: "2026-10-25T00:05:00.000Z", slashCommands: [], skills: [] },
          ],
        },
      ],
    ),
  );
});
const TEST_DEFAULT_ISO = "2026-10-27T00:00:00.000Z";
const TEST_DEFAULT_DATE = DateTime.makeUnsafe(TEST_DEFAULT_ISO);

const makeTestThreadShell = (
  overrides: Partial<OrchestrationV2ThreadShell> & { readonly id: ThreadId },
): OrchestrationV2ThreadShell => {
  const instanceId = overrides.providerInstanceId ?? ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    projectId: ProjectId.make("project:test"),
    title: overrides.id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: null,
    activeRunId: null,
    status: "completed",
    pendingRuntimeRequest: null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: TEST_DEFAULT_DATE,
    updatedAt: TEST_DEFAULT_DATE,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    ...overrides,
  };
};

const makeTestProjectShell = (
  overrides: Partial<OrchestrationProjectShell> & { readonly id: ProjectId },
): OrchestrationProjectShell => ({
  title: overrides.id,
  workspaceRoot: `/tmp/${overrides.id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: TEST_DEFAULT_ISO,
  updatedAt: TEST_DEFAULT_ISO,
  ...overrides,
});

const makeEmptyThreadProjection = (
  thread: OrchestrationV2AppThread,
): OrchestrationV2ThreadProjection => ({
  thread,
  runs: [],
  attempts: [],
  nodes: [],
  messages: [],
  turnItems: [],
  visibleTurnItems: [],
  checkpointScopes: [],
  checkpoints: [],
  plans: [],
  subagents: [],
  runtimeRequests: [],
  contextHandoffs: [],
  contextTransfers: [],
  providerSessions: [],
  providerThreads: [],
  providerTurns: [],
  updatedAt: thread.updatedAt,
});

const makeTestServerProvider = (overrides: Partial<ServerProvider> = {}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: TEST_DEFAULT_ISO,
  models: [],
  slashCommands: [],
  skills: [],
  ...overrides,
});

const makeTestProviderInstance = (overrides: Partial<ProviderInstance> = {}): ProviderInstance => {
  const instanceId = overrides.instanceId ?? ProviderInstanceId.make("codex");
  const driverKind = overrides.driverKind ?? ProviderDriverKind.make("codex");
  const provider = makeTestServerProvider({ instanceId, driver: driverKind });
  return {
    instanceId,
    driverKind,
    continuationIdentity: defaultProviderContinuationIdentity({ driverKind, instanceId }),
    displayName: undefined,
    enabled: true,
    snapshot: {
      resolveMaintenance: () =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: driverKind,
            packageName: null,
          }),
        ),
      getSnapshot: Effect.succeed(provider),
      refresh: Effect.succeed(provider),
      streamChanges: Stream.empty,
      applyUsageLimits: () => Effect.void,
    },
    orchestrationAdapter: {
      instanceId,
      driver: driverKind,
      getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
      planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
      openSession: () => Effect.die("openSession is not exercised by ws tests"),
    },
    textGeneration: fromRunner("ws-test", () =>
      Effect.die("textGeneration is not exercised by ws tests"),
    ),
    ...overrides,
  };
};

const makeTestAppThread = (
  overrides: Partial<OrchestrationV2AppThread> & { readonly id: ThreadId },
): OrchestrationV2AppThread => {
  const instanceId = overrides.providerInstanceId ?? ProviderInstanceId.make("codex");
  return {
    createdBy: "user",
    creationSource: "web",
    projectId: ProjectId.make("project:test"),
    title: overrides.id,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "default" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: overrides.id },
    forkedFrom: null,
    createdAt: TEST_DEFAULT_DATE,
    updatedAt: TEST_DEFAULT_DATE,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    ...overrides,
  };
};

const pickWsRpcs = <
  const Tags extends ReadonlyArray<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES>,
>(
  tags: Tags,
) =>
  WsRpcGroup.omit(
    ...[...WsRpcGroup.requests.keys()].filter(
      (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, Tags[number]> =>
        !(tags as ReadonlyArray<string>).includes(tag),
    ),
  );

const overrideService = <Id, S extends object>(
  tag: Context.Service<Id, S>,
  overrides: Partial<S>,
) =>
  Layer.effect(
    tag,
    Effect.map(tag, (base) => tag.of({ ...base, ...overrides })),
  );

const provideServiceOverride =
  <Id, S extends object>(tag: Context.Service<Id, S>, overrides: Partial<S>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.flatMap(tag, (base) =>
      Effect.provideService(effect, tag, tag.of({ ...base, ...overrides })),
    );

const makeServerConfigRpcLayer = (id: string, scopes: ReadonlyArray<AuthEnvironmentScope> = []) =>
  Ws.layerServerConfigWsRpc({
    currentSession: {
      sessionId: AuthSessionId.make(id),
      subject: id,
      method: "browser-session-cookie",
      scopes: [...scopes],
    },
    settingsClient: { secretReferences: true },
  });

const makeLayerConfigSources = (options?: {
  readonly mode?: "desktop" | "web";
  readonly wrapFileSystem?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
}) => {
  const base = ServerEnvironment.layerIdentity.pipe(
    Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "kcode-ws-config-" })),
  );
  const desktopConfig = overrideService(ServerConfigModule.ServerConfig, {
    mode: options?.mode ?? "web",
  });
  const desktopViewSettingsDependencies =
    options?.wrapFileSystem === undefined
      ? desktopConfig
      : Layer.mergeAll(
          desktopConfig,
          Layer.effect(
            FileSystem.FileSystem,
            Effect.map(FileSystem.FileSystem, options.wrapFileSystem),
          ),
        );
  const platform = Layer.mergeAll(
    DesktopClientSettings.layer.pipe(Layer.provide(desktopViewSettingsDependencies)),
    FeatureFlags.layer,
    McpProviderSessions.layer,
    EventLoopMonitor.layer,
    Keybindings.layer,
    EnvironmentTheme.layer,
    ProviderInstanceRegistry.layerEmpty,
    ExternalLauncher.layer,
    SessionStore.layer,
    PairingGrantStore.layer,
    Layer.succeed(
      HostResources.HostResources,
      HostResources.HostResources.of({
        read: Effect.succeed({
          sampledAt: 0,
          cpuUtilization: null,
          cpuCount: 1,
          availableMemoryBytes: 0,
          totalMemoryBytes: 0,
          diskFreeBytes: null,
          diskTotalBytes: null,
        }),
        pressure: Stream.never,
        readPressure: Effect.succeed(CALM_HOST_PRESSURE),
      }),
    ),
    Layer.succeed(
      UsageLimitSources.UsageLimitSources,
      UsageLimitSources.UsageLimitSources.of({
        current: Effect.succeed([]),
        streamChanges: Stream.make([]),
        refresh: Effect.void,
        consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
      }),
    ),
    Layer.succeed(
      RemoteOpenTargets.RemoteOpenTargets,
      RemoteOpenTargets.RemoteOpenTargets.of({
        resolveTargets: () => Effect.succeed([]),
        resolveSettledTargets: () => Effect.succeed([]),
      }),
    ),
    Layer.succeed(
      DirectEndpoints.DirectEndpoints,
      DirectEndpoints.DirectEndpoints.of({
        resolveAvailable: () => Effect.succeed([]),
        resolve: () => Effect.succeed([]),
      }),
    ),
  ).pipe(Layer.provideMerge(base));
  return Layer.mergeAll(
    SecretResolver.layer,
    EnvironmentAuth.layer,
    overrideService(ExternalLauncher.ExternalLauncher, {
      resolveAvailableEditors: () => Effect.succeed([]),
      resolveSettledAvailableEditors: () => Effect.succeed([]),
      resolveFileManagerRevealKind: () => Effect.undefined,
      resolveSettledFileManagerRevealKind: () => Effect.undefined,
    }),
    overrideService(ManagedProjectFolders.ManagedProjectFolders, {
      scratchRoot: Effect.succeedNone,
      settledScratchRoot: Effect.succeedNone,
      namedProjectsRoot: process.cwd(),
    }),
  ).pipe(Layer.provideMerge(platform));
};

const layerConfigSources = makeLayerConfigSources();

const layerServerConfigRpcServices = (id: string) =>
  Layer.mergeAll(
    Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(EnvironmentId.make(id)),
        getDescriptor: Effect.succeed({
          environmentId: EnvironmentId.make(id),
          label: id,
          platform: { os: "linux", arch: "x64" },
          serverVersion: "1.0.0",
          capabilities: { repositoryIdentity: false },
        }),
      }),
    ),
    overrideService(EnvironmentAuth.EnvironmentAuth, {
      getDescriptor: () =>
        Effect.succeed({
          policy: "loopback-browser",
          bootstrapMethods: [],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: `${id}-session`,
        }),
    }),
  );

const ReplayTestLayer = Layer.mergeAll(
  OrchestrationEventStore.layer,
  ThreadViewers.layer,
  CommandOutputHub.layer,
).pipe(Layer.provideMerge(makeMcpTestBaseLayer({ prefix: "kcode-ws-replay-" })));

const resumeSkipsUnknownTypes = (scope: "thread" | "shell") =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-01-05T00:00:00.000Z";
    const threadId = ThreadId.make("thread:replay");
    const projectId = ProjectId.make("project:replay");
    const project = makeTestProjectShell({
      id: projectId,
      title: "Replay",
      workspaceRoot: "/tmp/replay",
      createdAt: now,
      updatedAt: now,
    });
    const insert = (version: number, unknown = false) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`replay:${version}`}, ${scope === "thread" ? "thread" : "project"},
          ${scope === "thread" ? threadId : projectId}, ${version},
          ${unknown ? "future.event" : scope === "thread" ? "provider-session.detached" : "project.meta-updated"},
          ${now}, 'server', ${JSON.stringify(
            scope === "thread"
              ? { providerSessionId: "session:replay", detachedAt: now }
              : { projectId, updatedAt: now },
          )}, '{}', 2
        ) RETURNING sequence
      `;
    const [before] = yield* insert(0);
    yield* insert(1, true);
    const [after] = yield* insert(2);
    const [highWater] = yield* insert(3, true);
    const updates = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    let liveSequence = 0;
    const consume = <A extends { readonly kind: string; readonly sequence?: number }, E, R>(
      stream: Stream.Stream<A, E, R>,
    ) =>
      stream.pipe(
        Stream.tap((item) =>
          Effect.gen(function* () {
            if (item.kind !== "synchronized") return;
            const [live] = yield* insert(4);
            liveSequence = live!.sequence;
            const events = yield* store
              .readApplicationEvents({
                afterSequence: highWater!.sequence,
                throughSequence: liveSequence,
              })
              .pipe(Stream.runCollect);
            yield* store.publishCommitted(events);
          }),
        ),
        Stream.takeUntil((item) => item.sequence === liveSequence),
        Stream.map((item) => ({
          kind: item.kind as string,
          sequence: item.sequence,
          throughSequence: "throughSequence" in item ? item.throughSequence : undefined,
        })),
        Stream.runCollect,
      );
    const subscription = Effect.gen(function* () {
      return scope === "thread"
        ? yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume))
        : yield* subscribeOrchestrationV2Shell({
            afterSequence: before!.sequence,
            requestCompletionMarker: true,
          }).pipe(Effect.flatMap(consume));
    });
    const items = yield* subscription.pipe(
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        getShellSnapshot: () => Effect.die("shell resume must not load a full snapshot"),
        listActiveSubagentThreadIds: () => Effect.succeed([]),
        streamStoredEventsFrom: (input) => {
          assert.equal(input?.afterSequence, highWater!.sequence);
          return store.streamApplicationEvents({ afterSequence: input?.afterSequence ?? 0 }).pipe(
            Stream.filter((event): event is OrchestrationV2StoredEvent => "event" in event),
            Stream.orDie,
          );
        },
      }),
      provideServiceOverride(ProjectStore.ProjectStoreV2, {
        listShells: () => Effect.succeed([]),
      }),
      provideServiceOverride(ProjectService.ProjectService, {
        getShell: () => Effect.succeedSome(project),
      }),
      provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(updates),
      }),
    );
    assert.deepEqual(
      items.map((item) => item.kind),
      scope === "thread"
        ? ["event", "synchronized", "event"]
        : ["project.updated", "synchronized", "project.updated"],
    );
    assert.deepEqual(
      items.flatMap((item) => (item.sequence === undefined ? [] : [item.sequence])),
      [after!.sequence, liveSequence],
    );
    assert.equal(
      items.find((item) => item.kind === "synchronized")?.throughSequence,
      scope === "shell" ? highWater!.sequence : undefined,
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer));

it.effect("thread resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("thread"),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live("shell resume skips unknown types, synchronizes, and receives the live tail", () =>
  resumeSkipsUnknownTypes("shell"),
);

it.effect("coalesces streaming replay before synchronization and the live tail", () =>
  Effect.gen(function* () {
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:streaming-replay");
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (version: number, text: string, streaming: boolean) => sql<{
      sequence: number;
    }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`streaming-replay:${version}`}, 'thread', ${threadId}, ${version}, 'message.updated',
        ${now}, 'server', ${JSON.stringify({
          createdBy: "agent",
          creationSource: "web",
          id: "message:streaming-replay",
          threadId,
          runId: null,
          nodeId: null,
          role: "assistant",
          text,
          attachments: [],
          streaming,
          createdAt: now,
          updatedAt: now,
        })}, '{}', 2
      ) RETURNING sequence
    `;
    yield* insert(0, "H", true);
    yield* insert(1, "He", true);
    const [latest] = yield* insert(2, "Hello", true);
    const [completed] = yield* insert(3, "Hello!", false);
    const items = yield* subscribeOrchestrationV2Thread({
      threadId,
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      Effect.flatMap(Stream.runCollect),
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () =>
          Stream.unwrap(
            insert(4, "Next", false).pipe(
              Effect.map(() =>
                store.readAgentEvents({ threadId, afterSequence: completed!.sequence }),
              ),
            ),
          ).pipe(Stream.orDie),
      }),
    );
    assert.deepEqual(
      items.map((item) =>
        item.kind === "event"
          ? [item.sequence, item.event.type === "message.updated" ? item.event.payload.text : null]
          : [item.kind],
      ),
      [
        [latest!.sequence, "Hello"],
        [completed!.sequence, "Hello!"],
        ["synchronized"],
        [completed!.sequence + 1, "Next"],
      ],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell groups read distinct threads once and keep each event's own sequence", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-27T00:00:00.000Z";
    const insert = (aggregateKind: "thread" | "project", streamId: string, version: number) =>
      sql<{ sequence: number }>`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`shell-group:${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version},
        ${aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated"},
        ${now}, 'server', ${JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:shell-group", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        )}, '{}', 2
      ) RETURNING sequence
    `.pipe(Effect.map(([row]) => row!.sequence));
    const archivedDate = DateTime.makeUnsafe(now);
    const shell = (id: string, archivedAt: DateTime.Utc | null = null) =>
      makeTestThreadShell({ id: ThreadId.make(id), archivedAt });
    const project = makeTestProjectShell({ id: ProjectId.make("project:group") });

    const after = yield* insert("project", "project:before", 0);
    yield* insert("thread", "thread:active", 0);
    const archived = yield* insert("thread", "thread:archived", 0);
    const projectUpdated = yield* insert("project", project.id, 0);
    const active = yield* insert("thread", "thread:active", 1);
    const missing = yield* insert("thread", "thread:missing", 0);

    const shellReads: Array<ReadonlyArray<string> | undefined> = [];
    let batchFails = false;
    const collect = (afterSequence: number) =>
      subscribeOrchestrationV2Shell({ afterSequence, requestCompletionMarker: true }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.takeUntil((item) => item.kind === "synchronized"),
            Stream.runCollect,
          ),
        ),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          getShellSnapshot: (options) =>
            Effect.suspend(() => {
              shellReads.push(options?.threadIds);
              return batchFails
                ? Effect.fail(
                    new Orchestrator.OrchestratorProjectionError({
                      threadId: ThreadId.make("thread:shell"),
                      cause: "batch failed",
                    }),
                  )
                : Effect.succeed({
                    schemaVersion: 1,
                    snapshotSequence: Number.MAX_SAFE_INTEGER,
                    threads: [shell("thread:active")],
                    archivedThreads: [shell("thread:archived", archivedDate)],
                  });
            }),
          getThreadShell: (threadId) =>
            Effect.sync(() => {
              shellReads.push([`scalar:${threadId}`]);
              return threadId === "thread:missing"
                ? null
                : shell(threadId, threadId === "thread:archived" ? archivedDate : null);
            }),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        provideServiceOverride(ProjectService.ProjectService, {
          getShell: () => Effect.succeedSome(project),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
      );

    const collectSummary = (afterSequence: number) =>
      collect(afterSequence).pipe(
        Effect.map((items) =>
          items.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
            item.kind === "thread.updated"
              ? [[item.kind, item.sequence, item.thread.id]]
              : item.kind === "thread.removed"
                ? [[item.kind, item.sequence, item.threadId]]
                : item.kind === "project.updated"
                  ? [[item.kind, item.sequence, item.project.id]]
                  : [],
          ),
        ),
      );
    const expectedGroup = [
      ["thread.removed", archived, "thread:archived"],
      ["project.updated", projectUpdated, project.id],
      ["thread.updated", active, "thread:active"],
      ["thread.removed", missing, "thread:missing"],
    ];

    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [["thread:archived", "thread:active", "thread:missing"]]);

    shellReads.length = 0;
    assert.deepEqual(yield* collectSummary(active), [
      ["thread.removed", missing, "thread:missing"],
    ]);
    assert.deepEqual(shellReads, [["scalar:thread:missing"]]);

    shellReads.length = 0;
    batchFails = true;
    assert.deepEqual(yield* collectSummary(after), expectedGroup);
    assert.deepEqual(shellReads, [
      ["thread:archived", "thread:active", "thread:missing"],
      ["scalar:thread:archived"],
      ["scalar:thread:active"],
      ["scalar:thread:missing"],
    ]);

    // Past the event replay's cap, the published-event log replays one row per changed key.
    let longGapHead = 0;
    for (let version = 2; version < 1_200; version++) {
      longGapHead = yield* insert("thread", "thread:active", version);
    }
    const store = yield* OrchestrationEventStore.OrchestrationEventStore;
    yield* store.publishCommitted(
      yield* store
        .readApplicationEvents({ afterSequence: 0, throughSequence: longGapHead })
        .pipe(Stream.runCollect),
    );
    shellReads.length = 0;
    batchFails = false;
    const longGapItems = Array.from(yield* collect(after));
    assert.deepEqual(
      longGapItems.flatMap((item): ReadonlyArray<ReadonlyArray<string | number>> =>
        item.kind === "thread.updated"
          ? [[item.kind, item.sequence, item.thread.id]]
          : item.kind === "thread.removed"
            ? [[item.kind, item.sequence, item.threadId]]
            : item.kind === "project.updated"
              ? [[item.kind, item.sequence, item.project.id]]
              : [],
      ),
      [
        ["thread.removed", archived, "thread:archived"],
        ["project.updated", projectUpdated, project.id],
        ["thread.removed", missing, "thread:missing"],
        ["thread.updated", longGapHead, "thread:active"],
      ],
    );
    assert.deepEqual(longGapItems.at(-1), { kind: "synchronized", throughSequence: longGapHead });
    assert.deepEqual(shellReads, [["thread:archived", "thread:missing", "thread:active"]]);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "shell replay certifies highWater on synchronized so filtered gaps do not force a reload",
  () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-27T00:00:00.000Z";
      const subagentId = ThreadId.make("thread:filtered-subagent");
      const projectId = ProjectId.make("project:filtered-replay");
      const project = makeTestProjectShell({
        id: projectId,
        title: "Filtered",
        workspaceRoot: "/tmp/filtered",
        createdAt: now,
        updatedAt: now,
      });
      let nextVersion = 0;
      const insertProject = (sequence?: number) =>
        sequence === undefined
          ? sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence))
          : sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                sequence, event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${sequence}, ${`filtered-replay:project:${nextVersion}`}, 'project', ${projectId}, ${nextVersion++},
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `.pipe(Effect.map(([row]) => row!.sequence));
      const insertFilteredSubagentMessages = (count: number) =>
        sql.withTransaction(
          Effect.gen(function* () {
            let last = 0;
            for (let index = 0; index < count; index++) {
              const version = nextVersion++;
              const [row] = yield* sql<{ sequence: number }>`
                INSERT INTO orchestration_events (
                  event_id, aggregate_kind, stream_id, stream_version, event_type,
                  occurred_at, actor_kind, payload_json, metadata_json, application_event_version
                ) VALUES (
                  ${`filtered-replay:subagent:${version}`}, 'thread', ${subagentId}, ${version},
                  'message.updated', ${now}, 'server', ${JSON.stringify({
                    createdBy: "agent",
                    creationSource: "web",
                    id: `message:filtered:${version}`,
                    threadId: subagentId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "delta",
                    attachments: [],
                    streaming: true,
                    createdAt: now,
                    updatedAt: now,
                  })}, '{}', 2
                ) RETURNING sequence
              `;
              last = row!.sequence;
            }
            return last;
          }),
        );

      const baseline = yield* insertProject(10_000);
      assert.equal(baseline, 10_000);
      const afterFiltered = yield* insertFilteredSubagentMessages(900);
      assert.equal(afterFiltered, 10_900);

      const runShell = (
        input: Parameters<typeof subscribeOrchestrationV2Shell>[0],
        eventStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
          ...store,
          streamProjectedApplicationEvents: () => Stream.empty,
        },
      ) =>
        subscribeOrchestrationV2Shell(input).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, eventStore),
          provideServiceOverride(ThreadManagement.ThreadManagementService, {
            listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            listActiveShellIndex: () => Effect.succeed([]),
            readShellSnapshot: () =>
              Effect.succeed(
                Effect.succeed({
                  schemaVersion: 2,
                  snapshotSequence: afterFiltered,
                  threads: [],
                  archivedThreads: [],
                }),
              ),
          }),
          provideServiceOverride(ProjectStore.ProjectStoreV2, {
            listShells: () => Effect.succeed([]),
          }),
          provideServiceOverride(ProjectService.ProjectService, {
            getShell: () => Effect.succeedSome(project),
          }),
          (effect) =>
            PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
              Effect.tap(PubSub.shutdown),
              Effect.flatMap((changes) =>
                effect.pipe(
                  provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                    subscribeChanges: PubSub.subscribe(changes),
                  }),
                ),
              ),
            ),
        );

      // 1. 900 filtered subagent events emit only a verified synchronized marker at 10,900.
      const firstResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(firstResume, [{ kind: "synchronized", throughSequence: 10_900 }]);

      // Idle resume at highWater omits throughSequence.
      const idleResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(idleResume, [{ kind: "synchronized" }]);

      // Full snapshot omits throughSequence on synchronized (snapshot already carries snapshotSequence).
      const fullSnapshot = Array.from(
        yield* runShell({
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        fullSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized" }],
      );

      // Old client omitting requestCompletionMarker receives no synchronized marker.
      const legacyClient = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
        }),
      );
      assert.deepEqual(legacyClient, []);

      // 2. 101 more events push the gap from baseline to 1,001 (> 1,000), including one visible delta.
      const visible = yield* insertProject();
      const afterSecondGap = yield* insertFilteredSubagentMessages(100);
      assert.equal(afterSecondGap, 11_001);

      // Resuming from the certified 10,900 delivers the visible delta strictly before synchronized(11,001).
      const secondResume = Array.from(
        yield* runShell({
          afterSequence: afterFiltered,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        secondResume.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: 11_001 },
        ],
      );

      // Without the advanced cursor, baseline (10,000) would now be refused with snapshot-required.
      const staleResume = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(staleResume, [{ kind: "snapshot-required" }]);

      // 3. A mid-replay projection failure fails the stream and never emits synchronized.
      const runFailingReplay = (afterSequence: number) =>
        Effect.gen(function* () {
          const emittedBeforeFailure: Array<unknown> = [];
          const exit = yield* subscribeOrchestrationV2Shell({
            afterSequence,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          }).pipe(
            Effect.flatMap((stream) =>
              stream.pipe(
                Stream.tap((item) =>
                  Effect.sync(() => {
                    emittedBeforeFailure.push(item);
                  }),
                ),
                Stream.runDrain,
              ),
            ),
            Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
              ...store,
              streamProjectedApplicationEvents: () => Stream.empty,
            }),
            provideServiceOverride(ThreadManagement.ThreadManagementService, {
              listActiveSubagentThreadIds: () => Effect.succeed([subagentId]),
            }),
            provideServiceOverride(ProjectStore.ProjectStoreV2, {
              listShells: () => Effect.succeed([]),
            }),
            provideServiceOverride(ProjectService.ProjectService, {
              getShell: () =>
                Effect.fail(
                  new ProjectService.ProjectOperationError({
                    operation: "read-project",
                    cause: "project read failed",
                  }),
                ),
            }),
            (effect) =>
              PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
                Effect.flatMap((changes) =>
                  effect.pipe(
                    provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                      subscribeChanges: PubSub.subscribe(changes),
                    }),
                  ),
                ),
              ),
            Effect.exit,
          );
          assert.isTrue(Exit.isFailure(exit));
          assert.deepEqual(emittedBeforeFailure, []);
        });
      yield* runFailingReplay(afterFiltered);

      // 4. Changed-key replay (> 1,000 events in ShellChangeLog) certifies throughSequence on
      //    both visible+filtered and all-filtered/empty replays, and never on failed or evicted resumes.
      const publishRange = (fromExclusive: number, throughInclusive: number) =>
        store
          .readApplicationEvents({
            afterSequence: fromExclusive,
            throughSequence: throughInclusive,
          })
          .pipe(Stream.runCollect, Effect.flatMap(store.publishCommitted));
      yield* publishRange(baseline - 1, afterSecondGap);

      const changesWithVisible = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        changesWithVisible.map((item) =>
          item.kind === "project.updated" ? { kind: item.kind, sequence: item.sequence } : item,
        ),
        [
          { kind: "project.updated", sequence: visible },
          { kind: "synchronized", throughSequence: afterSecondGap },
        ],
      );

      // Changed-key replay mid-projection failure never emits synchronized.
      yield* runFailingReplay(baseline);

      // Purely filtered > 1,000-event changed-key replay emits only synchronized(throughSequence).
      const afterLongFiltered = yield* insertFilteredSubagentMessages(1_050);
      yield* publishRange(afterSecondGap, afterLongFiltered);
      const changesAllFiltered = Array.from(
        yield* runShell({
          afterSequence: afterSecondGap,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(changesAllFiltered, [
        { kind: "synchronized", throughSequence: afterLongFiltered },
      ]);

      // Oversize event replay falls back to verified changed-key replay when covered, or refuses when not.
      const oversizeStore: OrchestrationEventStore.OrchestrationEventStore["Service"] = {
        ...store,
        streamProjectedApplicationEvents: () => Stream.empty,
        getReplayStats: () => Effect.succeed({ eventCount: 1, rawPayloadBytes: 9 * 1024 * 1024 }),
      };
      const oversizeCovered = Array.from(
        yield* runShell(
          {
            afterSequence: afterSecondGap,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeCovered, [
        { kind: "synchronized", throughSequence: afterLongFiltered },
      ]);

      // Evicting the cursor from ShellChangeLog (> 50 distinct keys) forces snapshot-required or an
      // authoritative snapshot without throughSequence.
      const evictedHead = yield* sql.withTransaction(
        Effect.gen(function* () {
          let last = afterLongFiltered;
          for (let index = 0; index < 51; index++) {
            const evictProjectId = ProjectId.make(`project:evict:${index}`);
            const version = nextVersion++;
            const [row] = yield* sql<{ sequence: number }>`
              INSERT INTO orchestration_events (
                event_id, aggregate_kind, stream_id, stream_version, event_type,
                occurred_at, actor_kind, payload_json, metadata_json, application_event_version
              ) VALUES (
                ${`filtered-replay:evict:${version}`}, 'project', ${evictProjectId}, 0,
                'project.meta-updated', ${now}, 'server',
                ${JSON.stringify({ projectId: evictProjectId, updatedAt: now })}, '{}', 2
              ) RETURNING sequence
            `;
            last = row!.sequence;
          }
          return last;
        }),
      );
      yield* publishRange(afterLongFiltered, evictedHead);
      const evictedRefused = Array.from(
        yield* runShell({
          afterSequence: baseline,
          httpSnapshotFallback: true,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(evictedRefused, [{ kind: "snapshot-required" }]);
      const evictedSnapshot = Array.from(
        yield* runShell({
          afterSequence: baseline,
          requestCompletionMarker: true,
        }),
      );
      assert.deepEqual(
        evictedSnapshot.map((item) => (item.kind === "synchronized" ? item : { kind: item.kind })),
        [{ kind: "snapshot" }, { kind: "synchronized" }],
      );
      const oversizeEvicted = Array.from(
        yield* runShell(
          {
            afterSequence: afterLongFiltered,
            httpSnapshotFallback: true,
            requestCompletionMarker: true,
          },
          oversizeStore,
        ),
      );
      assert.deepEqual(oversizeEvicted, [{ kind: "snapshot-required" }]);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// Shell updates batch through `Stream.groupedWithin`, whose window needs real time to close.
it.live.each(["events", "changes", "live", "live-compact-deltas"] as const)(
  "a nested child that wakes after filtered events reaches its root on the client (%s)",
  (mode) =>
    Effect.gen(function* () {
      const compactDeltas = mode === "live-compact-deltas";
      const isLiveWake = mode === "live" || compactDeltas;
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-12-05T00:00:00.000Z";
      const versions = new Map<string, number>();
      const insert = (threadId: ThreadId, transcript = false) => {
        const version = versions.get(threadId) ?? 0;
        versions.set(threadId, version + 1);
        return sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${`wake:${threadId}:${version}`}, 'thread', ${threadId}, ${version},
            ${transcript ? "message.updated" : "provider-session.detached"}, ${now}, 'server',
            ${JSON.stringify(
              transcript
                ? {
                    createdBy: "agent",
                    creationSource: "web",
                    id: `message:wake:${version}`,
                    threadId,
                    runId: null,
                    nodeId: null,
                    role: "assistant",
                    text: "Working",
                    attachments: [],
                    streaming: true,
                    createdAt: now,
                    updatedAt: now,
                  }
                : { providerSessionId: "session:wake", detachedAt: now },
            )}, '{}', 2
          ) RETURNING sequence
        `.pipe(Effect.map(([row]) => row!.sequence));
      };
      const publish = (afterSequence: number) =>
        Effect.gen(function* () {
          yield* store.publishCommitted(
            yield* store
              .readApplicationEvents({
                afterSequence,
                throughSequence: yield* store.latestApplicationSequence,
              })
              .pipe(Stream.runCollect),
          );
        });
      const shell = (id: string, parent: string | null, title: string | null = null) =>
        makeTestThreadShell({
          id: ThreadId.make(id),
          projectId: ProjectId.make("project:wake"),
          title: title ?? id,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          pinnedAt: null,
          snoozedUntil: null,
          lineage: {
            parentThreadId: parent === null ? null : ThreadId.make(parent),
            relationshipToParent: parent === null ? null : "subagent",
            rootThreadId: ThreadId.make("thread:root"),
          },
          status: "completed",
          activityRunStatus: title === null ? null : "running",
          pendingRuntimeRequest: null,
          pendingBackgroundTasks: [],
        });
      const root = shell("thread:root", null);
      const middle = shell("thread:middle", "thread:root");
      let child = shell("thread:child", "thread:middle");
      const rows = () => [root, middle, child];
      const work = (title: string) =>
        Effect.suspend(() => {
          child = shell("thread:child", "thread:middle", title);
          return insert(child.id);
        });

      // The client holds a trimmed snapshot: the dormant middle and child are left out.
      const cursor = yield* insert(root.id);
      const filtered = mode === "changes" ? 1_100 : 10;
      for (let index = 0; index < filtered; index++) yield* insert(child.id, true);
      let wake = isLiveWake ? 0 : yield* work("Working");
      const highWater = yield* store.latestApplicationSequence;
      // Leave the log cold in the stored-event case, as after a server restart.
      if (mode !== "events") yield* publish(0);

      let again = 0;
      const items = yield* subscribeOrchestrationV2Shell({
        afterSequence: cursor,
        requestCompletionMarker: true,
        omitIdleSubagents: true,
        omitOlderSettled: true,
        ...(compactDeltas ? { compactShell: true, compactIds: true, acceptShellDeltas: true } : {}),
      }).pipe(
        Effect.flatMap((stream) =>
          stream.pipe(
            Stream.tap((item) =>
              Effect.gen(function* () {
                if (isLiveWake && item.kind === "synchronized") {
                  wake = yield* work("Working");
                  yield* publish(highWater);
                } else if (
                  again === 0 &&
                  wake > 0 &&
                  (item.kind === "snapshot" || ("sequence" in item && item.sequence >= wake))
                ) {
                  // The child works on, so the chain the client now holds is enough.
                  const before = yield* store.latestApplicationSequence;
                  again = yield* work("Still working");
                  yield* publish(before);
                }
              }),
            ),
            Stream.takeUntil((item) => "sequence" in item && item.sequence === again),
            Stream.runCollect,
          ),
        ),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          listActiveSubagentThreadIds: () => Effect.succeed([middle.id, child.id]),
          getThreadShell: (threadId) =>
            Effect.sync(() => rows().find((row) => row.id === threadId) ?? null),
          getShellSnapshot: (options) =>
            Effect.sync(() => ({
              schemaVersion: 1,
              snapshotSequence: 0,
              threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
              archivedThreads: [],
            })),
          listActiveShellIndex: () =>
            Effect.sync(() =>
              rows().map((row) => ({
                ...row,
                mayBeLive: row.activityRunStatus !== null,
                hasRemoteTasks: false,
              })),
            ),
          readShellSnapshot: (options) =>
            Effect.succeed(
              Effect.sync(() => ({
                schemaVersion: 1,
                snapshotSequence: 0,
                threads: rows().filter((row) => options?.threadIds?.includes(row.id) ?? true),
                archivedThreads: [],
              })),
            ),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
      );

      // The client's reducer commits a cursor after each item, and the completion marker moves it
      // past the filtered events it certifies.
      let held: OrchestrationV2ShellSnapshot = {
        schemaVersion: 1,
        snapshotSequence: cursor,
        projects: [],
        threads: [root],
        archivedThreads: [],
      };
      for (const item of items) {
        if (item.kind === "snapshot") {
          held = mergeShellSnapshotProjects(held, item.snapshot);
        } else if (item.kind === "synchronized" && item.throughSequence !== undefined) {
          held = {
            ...held,
            snapshotSequence: Math.max(held.snapshotSequence, item.throughSequence),
          };
        } else if ("sequence" in item) {
          held = applyShellStreamEvents(held, [item]);
        }
      }
      const byId = new Map(held.threads.map((thread) => [thread.id, thread] as const));
      let listed = byId.get(child.id);
      while (listed?.lineage.parentThreadId != null && !isListedThreadLineage(listed.lineage)) {
        listed = byId.get(listed.lineage.parentThreadId);
      }
      assert.equal(listed?.id, root.id);
      assert.equal(byId.get(child.id)?.title, "Still working");
      // One snapshot carries the chain; the child's next update goes out alone.
      const kinds = items.map((item) =>
        item.kind === "thread.updated"
          ? `${item.thread.id}@${item.sequence}`
          : item.kind === "thread.patched"
            ? `patch:${item.threadId}@${item.sequence}`
            : item.kind,
      );
      assert.deepEqual(
        kinds,
        compactDeltas
          ? ["synchronized", "snapshot", `patch:${child.id}@${again}`]
          : isLiveWake
            ? ["synchronized", "snapshot", `${child.id}@${again}`]
            : ["snapshot", "synchronized", `${child.id}@${again}`],
      );
      if (compactDeltas) {
        const syncItem = items[0];
        const snapItem = items[1];
        const patchItem = items[2];
        assert.deepEqual(syncItem, { kind: "synchronized", throughSequence: highWater });
        assert.isTrue(
          snapItem?.kind === "snapshot" &&
            snapItem.compactShell === true &&
            snapItem.idTable === true,
        );
        assert.deepEqual(patchItem, {
          kind: "thread.patched",
          sequence: again,
          location: "active",
          threadId: child.id,
          patch: { title: "Still working" },
        });
      }
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shares each live event item across subscribers and dedupes bodies per subscriber", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:shared-live");
    const messageId = MessageId.make("message:shared-live");
    const at = DateTime.makeUnsafe("2026-10-31T00:00:00.000Z");
    const owner = { threadId, runId: null, nodeId: null, createdAt: at, updatedAt: at };
    // DateTime memoizes its formatted parts, so only the plain records are frozen.
    const freeze = <A>(value: A): A => {
      if (typeof value === "object" && value !== null && !DateTime.isDateTime(value)) {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    };
    let serializedEvents = 0;
    const rawLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
      {
        sequence: 1,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:message"),
          type: "message.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: messageId,
            role: "assistant",
            text: "Done",
            attachments: [],
            streaming: false,
            createdBy: "agent",
            creationSource: "provider",
          },
        },
      },
      {
        sequence: 2,
        commandId: null,
        event: {
          id: EventId.make("event:shared-live:reply"),
          type: "turn-item.updated",
          threadId,
          occurredAt: at,
          payload: {
            ...owner,
            id: TurnItemId.make("item:shared-live:reply"),
            type: "assistant_message",
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            title: null,
            status: "completed",
            messageId,
            text: "Done",
            streaming: false,
            startedAt: at,
            completedAt: at,
          },
        },
      },
    ];
    for (const entry of rawLive) {
      Object.defineProperty(entry.event, "toJSON", {
        value() {
          serializedEvents += 1;
          return { ...entry.event };
        },
      });
    }
    const live = freeze(rawLive);
    // The EventSink hands every subscriber the same projected objects.
    const subscribe = (acceptDedupedBodies: boolean) =>
      subscribeOrchestrationV2Thread({ threadId, afterSequence: 0, acceptDedupedBodies }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(live),
        }),
      );
    const [deduped, first, second] = yield* Effect.forEach([true, false, false], subscribe);

    assert.lengthOf(first!, live.length);
    first!.forEach((item, index) => {
      assert.strictEqual(item, second![index]);
      assert.strictEqual(item.kind === "event" && item.event, live[index]!.event);
    });
    assert.strictEqual(deduped![0], first![0]);
    const reply = deduped![1];
    assert.deepInclude(reply?.kind === "event" ? reply.event.payload : undefined, {
      text: "",
      textOmitted: true,
    });
    // The live buffer sizes each shared item once, not once per subscriber.
    assert.equal(serializedEvents, live.length);
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("shell enrichment loads only projects at refreshed workspace roots", () =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.make;
    const changes = yield* PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>();
    const at = "2026-10-27T00:00:00.000Z";
    const workspaceRoot = "/tmp/enrichment-refresh";
    const ids = Array.from({ length: 64 }, (_, index) =>
      ProjectId.make(`project:enrichment:${index}`),
    );
    for (const [index, projectId] of ids.entries()) {
      yield* projects.apply({
        sequence: index + 1,
        eventId: EventId.make(`event:${projectId}`),
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: at,
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        type: "project.created",
        payload: {
          projectId,
          title: projectId,
          workspaceRoot: index < 2 ? workspaceRoot : `${workspaceRoot}/${index}`,
          defaultModelSelection: null,
          scripts: [],
          createdAt: at,
          updatedAt: at,
        },
      });
    }

    const rowsRead: Array<number> = [];
    const unresolved = {
      repositoryIdentity: null,
      faviconPath: null,
      repositoryIdentityResolved: false,
    };
    const stream = yield* subscribeOrchestrationV2Shell({
      afterSequence: 0,
      requestCompletionMarker: true,
    }).pipe(
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        listActiveSubagentThreadIds: () => Effect.succeed([]),
      }),
      Effect.provideService(ProjectStore.ProjectStoreV2, {
        ...projects,
        listShells: (options) =>
          projects
            .listShells(options)
            .pipe(Effect.tap((rows) => Effect.sync(() => rowsRead.push(rows.length)))),
      }),
      provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
        subscribeChanges: PubSub.subscribe(changes),
        getAvailable: () => Effect.succeed(unresolved),
      }),
    );
    const [refresh] = yield* stream.pipe(
      Stream.tap((item) =>
        item.kind === "synchronized"
          ? PubSub.publish(changes, {
              workspaceRoot,
              repositoryIdentityResolved: true,
              enrichment: { ...unresolved, repositoryIdentityResolved: true },
            }).pipe(Effect.andThen(TestClock.adjust("25 millis")))
          : Effect.void,
      ),
      Stream.filter((item) => item.kind === "snapshot"),
      Stream.take(1),
      Stream.runCollect,
    );
    assert.isDefined(refresh);
    assert.deepEqual(
      refresh.snapshot.projects.map((project) => project.id),
      ids.slice(0, 2),
    );
    assert.deepEqual(refresh.resolvedRepositoryIdentityRoots, [workspaceRoot]);
    assert.deepEqual(rowsRead, [64, 2], "startup and refresh project rows read");
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.live.each([
  { subject: "desktop-bootstrap", extensions: "" },
  { subject: "one-time-token", extensions: "permessage-deflate" },
])("negotiates compression for $subject sessions", ({ subject, extensions }) =>
  Effect.gen(function* () {
    const services = Layer.mergeAll(
      overrideService(EnvironmentAuth.EnvironmentAuth, {
        authenticateWebSocketUpgrade: () =>
          Effect.succeed({
            sessionId: AuthSessionId.make("compression-test"),
            subject,
            method: "bearer-access-token",
            scopes: [],
          }),
      }),
      overrideService(SessionStore.SessionStore, {
        markConnected: () => Effect.void,
        markDisconnected: () => Effect.void,
        awaitInvalidation: () => Effect.never,
      }),
    ).pipe(Layer.provide(Layer.fresh(layerConfigSources)));
    const route = Ws.makeWsRoute(() => RpcServer.make(RpcGroup.make(), WS_RPC_SERVER_OPTIONS));
    const context = yield* Layer.build(
      HttpRouter.serve(route, { disableListenLog: true }).pipe(
        Layer.provideMerge(
          NodeHttpServer.layer(NodeHttp.createServer, {
            host: "127.0.0.1",
            port: 0,
            websocket: { perMessageDeflate: true },
          }),
        ),
        Layer.provide(services),
      ),
    );
    const server = Context.get(context, HttpServer.HttpServer);
    const origin = HttpServer.formatAddress(server.address).replace(/^http/, "ws");
    const socket = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new WebSocket(
            `${origin}/ws?${ORCHESTRATION_PROTOCOL_QUERY_PARAM}=${ORCHESTRATION_PROTOCOL_VERSION}`,
            {
              origin: "kcode://app",
            },
          ),
      ),
      (socket) => Effect.sync(() => socket.terminate()),
    );
    yield* Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          socket.once("open", resolve);
          socket.once("error", reject);
        }),
    );
    assert.equal(socket.extensions, extensions);
  }).pipe(Effect.scoped),
);

it.effect.each([
  "pending",
  "cached",
  "omit-keybindings",
  "expired-editors",
  "expired-targets",
  "direct-pending",
  "direct-cached",
  "direct-settled",
  "direct-reversed-completion",
  "direct-failed",
  "direct-interrupted",
] as const)(
  "%s endpoint discovery preserves initial config and updates through discovery and ACK",
  (discovery) =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      const settings = yield* ServerSettings.ServerSettingsService;
      const keybindingsSubscribed = yield* Deferred.make<void>();
      const settingsSubscribed = yield* Deferred.make<void>();
      const keybindingsChanges = keybindings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(keybindingsSubscribed, undefined)),
      );
      const settingsChanges = settings.subscribeChanges.pipe(
        Effect.tap(() => Deferred.succeed(settingsSubscribed, undefined)),
      );
      const initialKeybindings = (yield* keybindings.getSnapshot).keybindings;
      const discoveryStarted = yield* Deferred.make<void>();
      const finishDiscovery = yield* Deferred.make<void>();
      const remoteDiscoveryStarted = yield* Deferred.make<void>();
      const finishRemoteDiscovery = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const omitKeybindings = discovery === "omit-keybindings";
      const direct = discovery.startsWith("direct-");
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const fresherBound = [
        ...bound,
        { kind: "lan" as const, httpBaseUrl: "http://192.168.1.20:3773/" },
      ];
      const tailnet = { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" };
      const endpoints = [...bound, tailnet];
      const mergedEndpoints = [...fresherBound, tailnet];
      const directStarted = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const directStopped = yield* Deferred.make<void>();
      const availableStarted = yield* Deferred.make<void>();
      const finishAvailable = yield* Deferred.make<void>();
      let resolveAvailableCalls = 0;
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("config-test"),
        overrideService(ExternalLauncher.ExternalLauncher, {
          // An expired cache answers stale at once; only the settled read sees its refresh.
          resolveAvailableEditors: () =>
            Deferred.succeed(discoveryStarted, undefined).pipe(
              Effect.andThen(
                discovery === "expired-editors" ? Effect.void : Deferred.await(finishDiscovery),
              ),
              Effect.as(discovery === "expired-editors" ? [] : (["file-manager"] as const)),
            ),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishDiscovery).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.succeed(
          RemoteOpenTargets.RemoteOpenTargets,
          RemoteOpenTargets.RemoteOpenTargets.of({
            resolveTargets: () =>
              Deferred.succeed(remoteDiscoveryStarted, undefined).pipe(
                Effect.andThen(
                  discovery === "cached" || direct || discovery === "expired-targets"
                    ? Effect.void
                    : Deferred.await(finishRemoteDiscovery),
                ),
                Effect.as(discovery === "expired-targets" ? [] : targets),
              ),
            resolveSettledTargets: () =>
              (discovery === "cached" || direct
                ? Effect.void
                : Deferred.await(finishRemoteDiscovery)
              ).pipe(Effect.as(targets)),
          }),
        ),
        Layer.succeed(
          DirectEndpoints.DirectEndpoints,
          DirectEndpoints.DirectEndpoints.of({
            resolveAvailable: () =>
              Effect.suspend(() => {
                resolveAvailableCalls += 1;
                return discovery === "direct-reversed-completion"
                  ? Deferred.succeed(availableStarted, undefined).pipe(
                      Effect.andThen(Deferred.await(finishAvailable)),
                      Effect.as(bound),
                    )
                  : Effect.succeed(discovery === "direct-cached" ? endpoints : bound);
              }),
            resolve: () =>
              direct
                ? Deferred.succeed(directStarted, undefined).pipe(
                    Effect.andThen(
                      discovery === "direct-cached" || discovery === "direct-settled"
                        ? Effect.void
                        : discovery === "direct-reversed-completion"
                          ? Deferred.await(availableStarted)
                          : Deferred.await(finishDirect),
                    ),
                    Effect.andThen(
                      discovery === "direct-failed"
                        ? Effect.die("probe failed")
                        : Effect.succeed(
                            discovery === "direct-reversed-completion"
                              ? mergedEndpoints
                              : endpoints,
                          ),
                    ),
                    Effect.tap(() =>
                      discovery === "direct-reversed-completion"
                        ? Deferred.succeed(finishAvailable, undefined)
                        : Effect.void,
                    ),
                    Effect.onExit(() => Deferred.succeed(directStopped, undefined)),
                  )
                : Effect.succeed(bound),
          }),
        ),
        // Signal subscription on either accessor so the test also fails, rather
        // than hangs, against a handler that subscribes after the snapshot.
        Layer.succeed(Keybindings.Keybindings, {
          ...keybindings,
          streamChanges: Stream.unwrap(keybindingsChanges),
          subscribeChanges: keybindingsChanges,
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          ...settings,
          streamChanges: Stream.unwrap(settingsChanges),
          subscribeChanges: settingsChanges,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("config-test").pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: omitKeybindings ? { omitKeybindings: true } : {},
        headers: Headers.empty,
      });
      yield* Deferred.await(discoveryStarted);
      assert.isTrue(yield* Deferred.isDone(remoteDiscoveryStarted));

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.deepEqual(snapshot.config.availableEditors, []);
      assert.deepEqual(
        snapshot.config.remoteOpenTargets,
        discovery === "cached" || direct ? targets : [],
      );
      assert.deepEqual(
        snapshot.config.directEndpoints,
        discovery === "direct-reversed-completion"
          ? mergedEndpoints
          : discovery === "direct-cached" || discovery === "direct-settled"
            ? endpoints
            : bound,
      );
      if (discovery === "direct-settled") {
        assert.equal(resolveAvailableCalls, 0);
      }
      assert.isFalse(snapshot.config.settings.defaultAutoPull);
      assert.deepEqual(snapshot.config.keybindings, omitKeybindings ? [] : initialKeybindings);
      const duringDiscovery = yield* settings.updateSettings({ defaultAutoPull: true });
      const duringAck = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+y",
        command: "terminal.toggle",
      });
      yield* acknowledge;
      if (!omitKeybindings) yield* Deferred.await(keybindingsSubscribed);
      yield* Deferred.await(settingsSubscribed);

      // Later updates expose a dropped buffered event as a value mismatch, not a timeout.
      const latestSettings = yield* settings.updateSettings({ enableProviderUpdateChecks: false });
      const latestKeybindings = yield* keybindings.upsertKeybindingRule({
        key: "mod+alt+z",
        command: "terminal.split",
      });
      const expectedSettings = [duringDiscovery, latestSettings].map((value) =>
        ServerSettings.redactServerSettingsForClient(value, { secretReferences: true }),
      );
      const expectedKeybindings = omitKeybindings
        ? []
        : [duringAck.keybindings, latestKeybindings.keybindings];
      // The two sources can interleave, but each must retain its own publication order.
      const expectedUpdateCount = expectedSettings.length + expectedKeybindings.length;
      for (let i = 0; i < expectedUpdateCount; i++) {
        const event = yield* Queue.take(responses);
        if (event.type === "settingsUpdated") {
          assert.deepEqual(event.payload.settings, expectedSettings.shift());
        } else {
          assert.equal(event.type, "keybindingsUpdated");
          if (event.type !== "keybindingsUpdated")
            return yield* Effect.die("Unexpected config event");
          assert.deepEqual(event.payload.keybindings, expectedKeybindings.shift());
          assert.deepEqual(event.payload.issues, []);
        }
        yield* acknowledge;
      }
      assert.isEmpty(expectedSettings);
      assert.isEmpty(expectedKeybindings);
      if (discovery === "pending" || discovery === "expired-targets") {
        yield* Deferred.await(remoteDiscoveryStarted);
        yield* Deferred.succeed(finishRemoteDiscovery, undefined);
        const resolved = yield* Queue.take(responses);
        assert.equal(resolved.type, "snapshot");
        if (resolved.type !== "snapshot") return yield* Effect.die("Missing remote targets");
        assert.deepEqual(resolved.config.remoteOpenTargets, targets);
        assert.deepEqual(
          resolved.config.settings,
          ServerSettings.redactServerSettingsForClient(latestSettings, { secretReferences: true }),
        );
        assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
        yield* acknowledge;
      }
      if (direct) {
        yield* Deferred.await(directStarted);
        if (discovery === "direct-pending") {
          yield* Deferred.succeed(finishDirect, undefined);
          const resolved = yield* Queue.take(responses);
          assert.equal(resolved.type, "snapshot");
          if (resolved.type !== "snapshot") return yield* Effect.die("Missing direct endpoints");
          assert.deepEqual(resolved.config.directEndpoints, endpoints);
          assert.deepEqual(
            resolved.config.settings,
            ServerSettings.redactServerSettingsForClient(latestSettings, {
              secretReferences: true,
            }),
          );
          assert.deepEqual(resolved.config.keybindings, latestKeybindings.keybindings);
          yield* acknowledge;
        } else if (discovery === "direct-failed") {
          yield* Deferred.succeed(finishDirect, undefined);
          yield* Deferred.await(directStopped);
          yield* settings.updateSettings({ defaultAutoPull: false });
          const event = yield* Queue.take(responses);
          assert.equal(event.type, "settingsUpdated");
          yield* acknowledge;
        }
      }
      yield* Deferred.succeed(finishDiscovery, undefined);
      const resolvedEditors = yield* Queue.take(responses);
      assert.equal(resolvedEditors.type, "snapshot");
      if (resolvedEditors.type !== "snapshot") return yield* Effect.die("Missing editors");
      assert.deepEqual(resolvedEditors.config.availableEditors, ["file-manager"]);
      assert.equal(resolvedEditors.config.shellRevealInFileManagerKind, "file-explorer");
      assert.deepEqual(
        resolvedEditors.config.keybindings,
        omitKeybindings ? [] : latestKeybindings.keybindings,
      );
      yield* acknowledge;
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
      if (direct) yield* Deferred.await(directStopped);
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect(
  "subscribeServerConfig with discoveryDeltas emits compact discoveryUpdated events and delivers late scratch-root recovery",
  () =>
    Effect.gen(function* () {
      const finishEditors = yield* Deferred.make<void>();
      const finishRemote = yield* Deferred.make<void>();
      const finishDirect = yield* Deferred.make<void>();
      const finishScratch = yield* Deferred.make<void>();
      const targets = [{ kind: "mdns" as const, host: "test.local" }];
      const bound = [{ kind: "lan" as const, httpBaseUrl: "http://192.168.1.10:3773/" }];
      const endpoints = [
        ...bound,
        { kind: "tailnet" as const, httpBaseUrl: "https://test.ts.net/" },
      ];
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("config-delta-test"),
        overrideService(ExternalLauncher.ExternalLauncher, {
          resolveAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveSettledAvailableEditors: () =>
            Deferred.await(finishEditors).pipe(Effect.as(["file-manager"] as const)),
          resolveFileManagerRevealKind: () => Effect.succeed("file-explorer"),
          resolveSettledFileManagerRevealKind: () => Effect.succeed("file-explorer"),
        }),
        Layer.succeed(
          RemoteOpenTargets.RemoteOpenTargets,
          RemoteOpenTargets.RemoteOpenTargets.of({
            resolveTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
            resolveSettledTargets: () => Deferred.await(finishRemote).pipe(Effect.as(targets)),
          }),
        ),
        Layer.succeed(
          DirectEndpoints.DirectEndpoints,
          DirectEndpoints.DirectEndpoints.of({
            resolveAvailable: () => Effect.succeed(bound),
            resolve: () => Deferred.await(finishDirect).pipe(Effect.as(endpoints)),
          }),
        ),
        overrideService(ManagedProjectFolders.ManagedProjectFolders, {
          scratchRoot: Effect.succeedNone,
          settledScratchRoot: Deferred.await(finishScratch).pipe(
            Effect.as(Option.some("/kcode/scratch")),
          ),
          namedProjectsRoot: process.cwd(),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("config-delta-test").pipe(Layer.provide(configRpcServices)),
        ),
      );
      const requestId = RpcMessage.RequestId("config-delta");
      const acknowledge = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: { discoveryDeltas: true },
        headers: Headers.empty,
      });

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
      assert.isUndefined(snapshot.config.scratchWorkspaceRoot);
      const snapshotBytes = JSON.stringify(snapshot).length;
      yield* acknowledge;

      yield* Deferred.succeed(finishRemote, undefined);
      const remoteEvent = yield* Queue.take(responses);
      assert.deepEqual(remoteEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: { remoteOpenTargets: targets },
      });
      yield* acknowledge;

      yield* Deferred.succeed(finishDirect, undefined);
      const directEvent = yield* Queue.take(responses);
      assert.deepEqual(directEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: { directEndpoints: endpoints },
      });
      yield* acknowledge;

      yield* Deferred.succeed(finishEditors, undefined);
      const editorsEvent = yield* Queue.take(responses);
      assert.deepEqual(editorsEvent, {
        version: 1,
        type: "discoveryUpdated",
        payload: {
          availableEditors: ["file-manager"],
          shellRevealInFileManager: true,
          shellRevealInFileManagerKind: "file-explorer",
        },
      });
      yield* acknowledge;

      const deltaBytes = JSON.stringify([remoteEvent, directEvent, editorsEvent]).length;
      assert.isBelow(deltaBytes, snapshotBytes * 0.25);

      yield* Deferred.succeed(finishScratch, undefined);
      const recovered = yield* Queue.take(responses);
      if (recovered.type !== "snapshot") return yield* Effect.die("Expected a config snapshot");
      assert.equal(recovered.config.scratchWorkspaceRoot, "/kcode/scratch");
      yield* acknowledge;

      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect.each([
  {
    mode: "desktop" as const,
    expected: {
      chatWidth: "wide",
      glassOpacity: 55,
      showArchivedSuites: true,
      sidebarRowLayout: { top: ["agents"] },
      sidebarRowLayoutSetAt: "2026-12-23T00:00:00.000Z",
    },
  },
  { mode: "web" as const, expected: undefined },
])("server config sends desktop view settings only in desktop mode ($mode)", ({ mode, expected }) =>
  Effect.gen(function* () {
    const config = yield* ServerConfigModule.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    yield* fs.writeFileString(
      `${config.stateDir}/${CLIENT_SETTINGS_FILE_NAME}`,
      JSON.stringify({
        settings: {
          chatWidth: "wide",
          glassOpacity: 55,
          showArchivedSuites: true,
          sidebarRowLayout: { top: ["agents"] },
          sidebarRowLayoutSetAt: "2026-12-23T00:00:00.000Z",
          fontSizeInterface: 16,
          showSettledSuiteThreads: false,
          notificationMode: "sound",
          snapShotEnabled: true,
          browserLinkTarget: "app",
          confirmQuit: "direct",
          threadPopoutWindowsEnabled: true,
        },
      }),
    );
    const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
    const configRpcServices = Layer.mergeAll(
      layerServerConfigRpcServices("desktop-view-test"),
      overrideService(ServerConfigModule.ServerConfig, { mode }),
    );
    const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(WsSubscribeServerConfigRpc), {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
              { discard: true },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        makeServerConfigRpcLayer("desktop-view-test").pipe(Layer.provide(configRpcServices)),
      ),
    );
    const requestId = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { desktopViewSettings: true },
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.deepEqual(snapshot.config.desktopViewSettings, expected);
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(makeLayerConfigSources({ mode })))),
);

it.live("pushes desktop view settings changes to config subscribers", () => {
  let watches = 0;
  const layer = makeLayerConfigSources({
    mode: "desktop",
    wrapFileSystem: (baseFs) =>
      FileSystem.FileSystem.of({
        ...baseFs,
        watch: (directory, options) => {
          watches++;
          return baseFs.watch(directory, options);
        },
      }),
  });
  return Effect.gen(function* () {
    const config = yield* ServerConfigModule.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const settingsPath = `${config.stateDir}/${CLIENT_SETTINGS_FILE_NAME}`;
    yield* fs.writeFileString(settingsPath, JSON.stringify({ settings: { chatWidth: "wide" } }));
    const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
    const configRpcServices = Layer.mergeAll(
      layerServerConfigRpcServices("desktop-view-update-test"),
      overrideService(ServerConfigModule.ServerConfig, { mode: "desktop" }),
    );
    const server = yield* RpcServer.makeNoSerialization(RpcGroup.make(WsSubscribeServerConfigRpc), {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as ServerConfigStreamEvent),
              { discard: true },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        makeServerConfigRpcLayer("desktop-view-update-test").pipe(Layer.provide(configRpcServices)),
      ),
    );
    const requestIds = [RpcMessage.RequestId("config-a"), RpcMessage.RequestId("config-b")];
    for (const requestId of requestIds) {
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: { desktopViewSettings: true },
        headers: Headers.empty,
      });
    }
    for (const _requestId of requestIds) {
      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
    }
    for (const requestId of requestIds) {
      yield* server.write(0, { _tag: "Ack", requestId });
    }
    yield* fs.writeFileString(
      settingsPath,
      JSON.stringify({ settings: { chatWidth: "full", fontSizeInterface: 15 } }),
    );
    for (const _requestId of requestIds) {
      const update = yield* Queue.take(responses);
      assert.equal(update.type, "desktopViewSettingsUpdated");
      if (update.type !== "desktopViewSettingsUpdated") return;
      assert.deepEqual(update.payload.desktopViewSettings, {
        chatWidth: "full",
        fontSizeInterface: 15,
      });
    }
    assert.equal(watches, 1);
    for (const requestId of requestIds) {
      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }
  }).pipe(Effect.provide(Layer.fresh(layer)));
});

it.effect("access changes made while the snapshot loads reach the client after it", () =>
  Effect.gen(function* () {
    const pairingChanges = yield* PubSub.unbounded<PairingGrantStore.BootstrapCredentialChange>();
    const sessionChanges = yield* PubSub.unbounded<SessionStore.SessionCredentialChange>();
    const subscribed = yield* Queue.unbounded<void>();
    const subscribe = <A>(changes: PubSub.PubSub<A>) =>
      Stream.unwrap(
        PubSub.subscribe(changes).pipe(
          Effect.tap(() => Queue.offer(subscribed, undefined)),
          Effect.map(Stream.fromSubscription),
        ),
      );
    const revokedElsewhere = AuthSessionId.make("revoked-elsewhere");
    const responses = yield* Queue.unbounded<AuthAccessStreamEvent>();
    const server = yield* RpcServer.makeNoSerialization(Ws.AuthAccessWsRpcGroup, {
      ...WS_RPC_SERVER_OPTIONS,
      onFromServer: (response) =>
        response._tag === "Chunk"
          ? Effect.forEach(
              response.values,
              (event) => Queue.offer(responses, event as AuthAccessStreamEvent),
              {
                discard: true,
              },
            )
          : Effect.void,
    }).pipe(
      Effect.provide(
        Ws.layerAuthAccessWsRpc(AuthSessionId.make("current")).pipe(
          Layer.merge(RpcAuthorization.layer([AuthAccessReadScope])),
          Layer.merge(
            RpcInstrumentation.makeRpcInstrumentationLayer({
              userAgent: undefined,
              surface: undefined,
            }),
          ),
          Layer.provide(
            Layer.mergeAll(
              overrideService(EnvironmentAuth.EnvironmentAuth, {
                listPairingLinks: () => Effect.succeed([]),
                listConnectDevices: () => Effect.succeed([]),
                // Another client revokes a session after the snapshot read it.
                listClientSessions: () =>
                  PubSub.publish(sessionChanges, {
                    type: "clientRemoved",
                    sessionId: revokedElsewhere,
                  }).pipe(Effect.as([])),
              }),
              overrideService(PairingGrantStore.PairingGrantStore, {
                streamChanges: subscribe(pairingChanges),
              }),
              overrideService(SessionStore.SessionStore, {
                streamChanges: subscribe(sessionChanges),
              }),
            ),
          ),
        ),
      ),
    );
    const requestId = RpcMessage.RequestId("auth-access");
    yield* server.write(0, {
      _tag: "Request",
      id: requestId,
      tag: WS_METHODS.subscribeAuthAccess,
      payload: {},
      headers: Headers.empty,
    });
    const snapshot = yield* Queue.take(responses);
    assert.equal(snapshot.type, "snapshot");
    yield* server.write(0, { _tag: "Ack", requestId });
    yield* Queue.take(subscribed);
    yield* Queue.take(subscribed);

    // A later change arrives either way, so a dropped revocation fails as a mismatch.
    yield* PubSub.publish(pairingChanges, { type: "pairingLinkRemoved", id: "later" });
    const next = yield* Queue.take(responses);
    assert.deepEqual(next, {
      version: 1,
      revision: 2,
      type: "clientRemoved",
      payload: { sessionId: revokedElsewhere },
    });
    yield* server.write(0, { _tag: "Ack", requestId });
    assert.equal((yield* Queue.take(responses)).type, "pairingLinkRemoved");
    yield* server.write(0, { _tag: "Ack", requestId });

    // Device trust has no incremental event, so a change re-sends the whole snapshot.
    yield* PubSub.publish(pairingChanges, { type: "connectDevicesChanged" });
    assert.deepEqual(yield* Queue.take(responses), {
      version: 1,
      revision: 4,
      type: "snapshot",
      payload: { pairingLinks: [], clientSessions: [], connectDevices: [] },
    });
    yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect("on-demand clients get provider config without workspace snapshots", () =>
  Effect.gen(function* () {
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const snapshotFor = (cwd: string, checkedAt: string) => ({
      cwd,
      checkedAt,
      slashCommands: [{ name: `${cwd.slice(1)}-command` }],
      skills: [],
    });
    const provider: ServerProvider = {
      instanceId,
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      installed: true,
      version: "1.0.0",
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-10-25T00:00:00.000Z",
      models: [],
      slashCommands: [{ name: "machine-command", description: "A machine command" }],
      skills: [
        {
          name: "machine-skill",
          description: "Machine skill",
          path: "/skills/machine-skill",
          enabled: true,
        },
      ],
      workspaceSnapshots: [
        snapshotFor("/a", "2026-10-25T00:00:00.000Z"),
        snapshotFor("/b", "2026-10-25T00:00:00.000Z"),
      ],
    };
    let scansCwd = true;
    let registryProviders: ReadonlyArray<ServerProvider> = [provider];
    const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
    const pulled = yield* Queue.unbounded<void>();
    const responses = yield* Queue.unbounded<unknown>();
    const makeOnDemandInstance = () =>
      makeTestProviderInstance({
        instanceId,
        driverKind: ProviderDriverKind.make("claudeAgent"),
        ...(scansCwd
          ? { snapshotForCwd: () => Effect.die("snapshotForCwd is not called in this test") }
          : {}),
      });
    const configRpcServices = Layer.mergeAll(
      layerServerConfigRpcServices("config-test"),
      overrideService(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.sync(() => registryProviders),
        streamChanges: Stream.fromQueue(providerChanges).pipe(
          Stream.tap(() => Queue.offer(pulled, undefined)),
        ),
        refresh: () => Effect.sync(() => registryProviders),
        refreshWorkspaceSnapshot: () => Effect.sync(() => registryProviders),
      }),
      overrideService(ProjectService.ProjectService, {
        workspaceScanDirectory: (cwd) => Effect.succeed(cwd),
      }),
      overrideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        listInstances: Effect.sync(() => [makeOnDemandInstance()]),
        getInstance: () => Effect.sync(() => makeOnDemandInstance()),
      }),
      Layer.succeed(
        UsageLimitSources.UsageLimitSources,
        UsageLimitSources.UsageLimitSources.of({
          current: Effect.succeed([]),
          streamChanges: Stream.make([]),
          refresh: Effect.void,
          consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
        }),
      ),
    );
    const server = yield* RpcServer.makeNoSerialization(
      RpcGroup.make(WsSubscribeServerConfigRpc, WsServerRefreshProvidersRpc),
      {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: (response) =>
          response._tag === "Chunk"
            ? Effect.forEach(response.values, (value) => Queue.offer(responses, value), {
                discard: true,
              })
            : response._tag === "Exit" && response.exit._tag === "Success"
              ? Queue.offer(responses, response.exit.value)
              : Effect.void,
      },
    ).pipe(
      Effect.provide(
        makeServerConfigRpcLayer("config-test").pipe(Layer.provide(configRpcServices)),
      ),
    );
    const configRequest = RpcMessage.RequestId("config");
    yield* server.write(0, {
      _tag: "Request",
      id: configRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: { workspaceSnapshotsOnDemand: true, providerCatalogsOnDemand: true },
      headers: Headers.empty,
    });
    const snapshot = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (snapshot.type !== "snapshot") return yield* Effect.die("Missing initial snapshot");
    assert.isUndefined(snapshot.config.providers[0]?.workspaceSnapshots);
    // The cwd snapshot the client fetches carries the catalog, so only command names are sent.
    assert.deepEqual(snapshot.config.providers[0]?.slashCommands, [{ name: "machine-command" }]);
    assert.deepEqual(snapshot.config.providers[0]?.skills, [
      { name: "machine-skill", path: "/skills/machine-skill", enabled: true },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });

    // A rescan that only touches a snapshot sends nothing; the next real change does.
    yield* Queue.offer(providerChanges, [
      { ...provider, workspaceSnapshots: [snapshotFor("/a", "2026-10-25T00:05:00.000Z")] },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    // Late /usage-limits discovery still reaches the client, so it refetches its cwd snapshot.
    yield* Queue.offer(providerChanges, [
      {
        ...provider,
        status: "warning",
        slashCommands: [...provider.slashCommands, USAGE_LIMITS_COMMAND],
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const update = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (update.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.equal(update.payload.providers[0]?.status, "warning");
    assert.isUndefined(update.payload.providers[0]?.workspaceSnapshots);
    assert.deepEqual(update.payload.providers[0]?.slashCommands, [
      { name: "machine-command" },
      { name: USAGE_LIMITS_COMMAND.name },
    ]);
    yield* server.write(0, { _tag: "Ack", requestId: configRequest });
    // A replacement that cannot scan a cwd sends its full machine catalog.
    scansCwd = false;
    yield* Queue.offer(providerChanges, [{ ...provider, status: "warning" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const replaced = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (replaced.type !== "providerStatuses") return yield* Effect.die("Expected provider update");
    assert.deepEqual(replaced.payload.providers[0]?.slashCommands, provider.slashCommands);
    assert.deepEqual(replaced.payload.providers[0]?.skills, provider.skills);

    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { instanceId, cwd: "/b", workspaceSnapshotsOnDemand: true },
      headers: Headers.empty,
    });
    const refreshed = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(
      refreshed.providers.map((entry) => [entry.workspaceSnapshots, entry.slashCommands]),
      [[[snapshotFor("/b", "2026-10-25T00:00:00.000Z")], []]],
    );
    // A failed scan still gives a client without the machine catalog its commands.
    scansCwd = true;
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-failed-scan"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/c",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
      },
      headers: Headers.empty,
    });
    const fallback = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.deepEqual(fallback.providers[0]?.workspaceSnapshots, [
      {
        cwd: "/c",
        checkedAt: provider.checkedAt,
        slashCommands: provider.slashCommands,
        slashCommandsPending: true,
        skills: provider.skills,
      },
    ]);
    yield* server.write(0, { _tag: "Interrupt", requestId: configRequest, interruptors: [] });

    // A client that takes digests and deltas, against a catalog of over 200 KB.
    const heavy: ServerProvider = {
      ...provider,
      slashCommands: [
        ...Array.from({ length: 250 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(400),
        })),
        { name: "compact", description: "Compact the conversation" },
      ],
      skills: Array.from({ length: 200 }, (_, index) => ({
        name: `skill-${index}`,
        description: "d".repeat(500),
        path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
        enabled: true,
      })),
    };
    registryProviders = [heavy];
    const lightRequest = RpcMessage.RequestId("light-config");
    yield* server.write(0, {
      _tag: "Request",
      id: lightRequest,
      tag: WS_METHODS.subscribeServerConfig,
      payload: {
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        providerCatalogDigests: true,
        providerStatusDeltas: true,
      },
      headers: Headers.empty,
    });
    const light = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (light.type !== "snapshot") return yield* Effect.die("Missing light snapshot");
    const digest = light.config.providers[0]?.catalogDigest;
    assert.isString(digest);
    assert.deepEqual(
      [light.config.providers[0]?.slashCommands, light.config.providers[0]?.skills],
      [[{ name: "compact" }], []],
    );
    // Budget for the first config a phone decodes: the catalog stays out of it.
    assert.isBelow(JSON.stringify(light.config.providers).length, 1024);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A probe that only restamps checkedAt sends nothing: the next push is the 00:10 one below.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:01:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");

    // A health check sends the provider without the lists the client already holds.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:10:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const delta = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (delta.type !== "providerStatusDeltas") return yield* Effect.die("Expected provider deltas");
    assert.deepEqual(
      delta.payload.providers.map((entry) => [
        entry.checkedAt,
        entry.catalogDigest,
        entry.models,
        entry.slashCommands,
        entry.skills,
      ]),
      [["2026-10-25T00:10:00.000Z", digest, undefined, undefined, undefined]],
    );
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A backward checkedAt change is emitted immediately instead of being suppressed.
    yield* Queue.offer(providerChanges, [{ ...heavy, checkedAt: "2026-10-25T00:09:00.000Z" }]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const backward = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (backward.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.equal(backward.payload.providers[0]?.checkedAt, "2026-10-25T00:09:00.000Z");
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A changed description changes the digest, so the client loads the lists again.
    yield* Queue.offer(providerChanges, [
      {
        ...heavy,
        checkedAt: "2026-10-25T00:20:00.000Z",
        skills: heavy.skills.map((skill, index) =>
          index === 0 ? { ...skill, description: "changed" } : skill,
        ),
      },
    ]);
    yield* Queue.take(pulled);
    yield* TestClock.adjust("1 second");
    const redescribed = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
    if (redescribed.type !== "providerStatusDeltas") {
      return yield* Effect.die("Expected provider deltas");
    }
    assert.notEqual(redescribed.payload.providers[0]?.catalogDigest, digest);
    yield* server.write(0, { _tag: "Ack", requestId: lightRequest });

    // A caller that only waits for a machine refresh gets no provider list back.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-omitted"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: { workspaceSnapshotsOnDemand: true, omitProviders: true },
      headers: Headers.empty,
    });
    assert.deepEqual(yield* Queue.take(responses), { providers: [] });

    // The cwd snapshot brings the lists the digest stands for, under the same digest.
    yield* server.write(0, {
      _tag: "Request",
      id: RpcMessage.RequestId("refresh-machine-catalog"),
      tag: WS_METHODS.serverRefreshProviders,
      payload: {
        instanceId,
        cwd: "/b",
        workspaceSnapshotsOnDemand: true,
        providerCatalogsOnDemand: true,
        omitProviders: true,
        machineCatalog: true,
      },
      headers: Headers.empty,
    });
    const loaded = (yield* Queue.take(responses)) as {
      readonly providers: ReadonlyArray<ServerProvider>;
    };
    assert.equal(loaded.providers[0]?.catalogDigest, digest);
    assert.deepEqual(loaded.providers[0]?.slashCommands[0], { name: "command-0" });
    assert.deepEqual(loaded.providers[0]?.skills[0], {
      name: "skill-0",
      path: "/home/user/.claude/skills/skill-0/SKILL.md",
      enabled: true,
    });
    assert.lengthOf(loaded.providers[0]?.workspaceSnapshots ?? [], 1);
    yield* server.write(0, { _tag: "Interrupt", requestId: lightRequest, interruptors: [] });

    // A client that never reads keybindings and takes capability profiles gets neither the
    // keybindings nor the repeated option descriptors; an older client's snapshot is unchanged.
    const effort = {
      id: "effort",
      label: "Effort",
      type: "select" as const,
      options: [{ id: "low", label: "Low" }],
    };
    const withModels: ServerProvider = {
      ...provider,
      models: ["a", "b", "c"].map((slug) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: { optionDescriptors: [effort] },
      })),
    };
    registryProviders = [withModels];
    const snapshotWith = (id: string, payload: object) =>
      Effect.gen(function* () {
        const requestId = RpcMessage.RequestId(id);
        yield* server.write(0, {
          _tag: "Request",
          id: requestId,
          tag: WS_METHODS.subscribeServerConfig,
          payload,
          headers: Headers.empty,
        });
        const event = (yield* Queue.take(responses)) as ServerConfigStreamEvent;
        if (event.type !== "snapshot" && event.type !== "compactSnapshot") {
          return yield* Effect.die("Missing snapshot");
        }
        yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
        return event;
      });
    const legacy = yield* snapshotWith("legacy-config", { workspaceSnapshotsOnDemand: true });
    const slim = yield* snapshotWith("slim-config", {
      workspaceSnapshotsOnDemand: true,
      omitKeybindings: true,
      modelCapabilityProfiles: true,
    });
    assert.equal(legacy.type, "snapshot");
    assert.isAbove(legacy.config.keybindings.length, 0);
    assert.deepEqual(
      legacy.config.providers[0]?.models.map((model) => model.capabilities),
      [0, 1, 2].map(() => ({ optionDescriptors: [effort] })),
    );
    if (slim.type !== "compactSnapshot") return yield* Effect.die("Expected a compact snapshot");
    assert.deepEqual([slim.config.keybindings, slim.config.issues], [[], []]);
    assert.deepEqual(slim.config.modelCapabilityProfiles, { p0: [effort] });
    assert.deepEqual(
      slim.config.providers[0]?.models.map((model) => model.capabilities),
      [0, 1, 2].map(() => ({ optionProfileId: "p0" })),
    );
  }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

it.effect(
  "subscribeServerConfig with checkStampDeltas emits compact checkStampsUpdated deltas without resending catalogs",
  () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("claudeAgent");
      const hubId = UsageLimitSourceId.make("hub");
      const initialProvider: ServerProvider = {
        instanceId,
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: "2026-10-25T00:00:00.000Z",
        models: Array.from({ length: 40 }, (_, index) => ({
          slug: `model-${index}`,
          name: `Model ${index}`,
          isCustom: false,
          capabilities: null,
        })),
        slashCommands: Array.from({ length: 80 }, (_, index) => ({
          name: `command-${index}`,
          description: "d".repeat(200),
        })),
        skills: Array.from({ length: 60 }, (_, index) => ({
          name: `skill-${index}`,
          description: "s".repeat(200),
          path: `/home/user/.claude/skills/skill-${index}/SKILL.md`,
          enabled: true,
        })),
        usageLimits: {
          checkedAt: "2026-10-25T00:00:00.000Z",
          windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 10 }],
        },
        versionAdvisory: {
          status: "current",
          currentVersion: "1.0.0",
          latestVersion: "1.0.0",
          updateCommand: null,
          canUpdate: false,
          checkedAt: "2026-10-25T00:00:00.000Z",
          message: null,
        },
      };
      const initialSource: UsageLimitSourceSnapshot = {
        id: hubId,
        kind: "cliproxy",
        label: "Team Hub",
        origin: "http://hub.test:8317",
        endpoint: "http://hub.test:8317",
        checkedAt: "2026-10-25T00:00:00.000Z",
        accounts: [
          {
            id: "acc-1",
            driver: ProviderDriverKind.make("codex"),
            email: "first@example.com",
            plan: "Pro",
            models: Array.from({ length: 50 }, (_, index) => `gpt-model-${index}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 35 }],
            },
          },
          {
            id: "acc-2",
            driver: ProviderDriverKind.make("claudeAgent"),
            email: "second@example.com",
            plan: "Max",
            models: Array.from({ length: 50 }, (_, index) => `claude-model-${index}`),
            usageLimits: {
              checkedAt: "2026-10-25T00:00:00.000Z",
              windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 50 }],
            },
          },
        ],
      };

      const providerChanges = yield* Queue.unbounded<ReadonlyArray<ServerProvider>>();
      const providerPulled = yield* Queue.unbounded<void>();
      const sourceChanges = yield* PubSub.unbounded<ReadonlyArray<UsageLimitSourceSnapshot>>();
      const responses = yield* Queue.unbounded<ServerConfigStreamEvent>();
      const configRpcServices = Layer.mergeAll(
        layerServerConfigRpcServices("check-stamp-delta-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([initialProvider]),
          streamChanges: Stream.fromQueue(providerChanges).pipe(
            Stream.tap(() => Queue.offer(providerPulled, undefined)),
          ),
        }),
        overrideService(ProviderInstanceRegistry.ProviderInstanceRegistry, {
          listInstances: Effect.succeed([
            makeTestProviderInstance({
              instanceId,
              driverKind: ProviderDriverKind.make("claudeAgent"),
              snapshotForCwd: () => Effect.die("snapshotForCwd is not called in this test"),
            }),
          ]),
        }),
        Layer.succeed(
          UsageLimitSources.UsageLimitSources,
          UsageLimitSources.UsageLimitSources.of({
            current: Effect.succeed([initialSource]),
            streamChanges: Stream.unwrap(
              Effect.map(PubSub.subscribe(sourceChanges), (subscription) =>
                Stream.concat(Stream.make([initialSource]), Stream.fromSubscription(subscription)),
              ),
            ),
            refresh: Effect.void,
            consumeResetCredit: () => Effect.succeed({ outcome: "noCredit" as const }),
          }),
        ),
      );

      const server = yield* RpcServer.makeNoSerialization(
        RpcGroup.make(WsSubscribeServerConfigRpc),
        {
          ...WS_RPC_SERVER_OPTIONS,
          onFromServer: (response) =>
            response._tag === "Chunk"
              ? Effect.forEach(response.values, (event) => Queue.offer(responses, event), {
                  discard: true,
                })
              : Effect.void,
        },
      ).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("check-stamp-delta-test").pipe(Layer.provide(configRpcServices)),
        ),
      );

      const requestId = RpcMessage.RequestId("check-stamps");
      const ack = server.write(0, { _tag: "Ack", requestId });
      yield* server.write(0, {
        _tag: "Request",
        id: requestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          workspaceSnapshotsOnDemand: true,
          providerCatalogsOnDemand: true,
          providerCatalogDigests: true,
          providerStatusDeltas: true,
          usageLimitSources: true,
          discoveryDeltas: true,
          checkStampDeltas: true,
        },
        headers: Headers.empty,
      });

      const snapshot = yield* Queue.take(responses);
      assert.equal(snapshot.type, "snapshot");
      yield* ack;
      const initialSourcesEvent = yield* Queue.take(responses);
      assert.equal(initialSourcesEvent.type, "usageLimitSourcesUpdated");
      const fullSourceEventBytes = JSON.stringify(initialSourcesEvent).length;
      yield* ack;

      // 1. Provider health tick with only checkedAt changes sends a tiny checkStampsUpdated delta.
      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:05:00.000Z",
          usageLimits: {
            ...initialProvider.usageLimits!,
            checkedAt: "2026-10-25T00:05:00.000Z",
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const providerStampEvent = yield* Queue.take(responses);
      assert.deepEqual(providerStampEvent, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          providers: [
            {
              instanceId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              usageLimitsCheckedAt: "2026-10-25T00:05:00.000Z",
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(providerStampEvent).length, 256);
      yield* ack;

      // 2. Hub poll where acc-1 succeeded and acc-2 kept its last good reading sends only acc-1's stamp.
      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:05:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                ...initialSource.accounts[0]!.usageLimits,
                checkedAt: "2026-10-25T00:05:00.000Z",
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const sourceStampEvent = yield* Queue.take(responses);
      assert.deepEqual(sourceStampEvent, {
        version: 1,
        type: "checkStampsUpdated",
        payload: {
          usageLimitSources: [
            {
              id: hubId,
              checkedAt: "2026-10-25T00:05:00.000Z",
              accounts: [{ index: 0, id: "acc-1", checkedAt: "2026-10-25T00:05:00.000Z" }],
            },
          ],
        },
      });
      assert.isBelow(JSON.stringify(sourceStampEvent).length, fullSourceEventBytes * 0.2);
      yield* ack;

      // 3. A real quota change still delivers providerStatusDeltas (still omitting unchanged catalogs).
      yield* Queue.offer(providerChanges, [
        {
          ...initialProvider,
          checkedAt: "2026-10-25T00:10:00.000Z",
          usageLimits: {
            checkedAt: "2026-10-25T00:10:00.000Z",
            windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 25 }],
          },
        },
      ]);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");
      const realProviderDelta = yield* Queue.take(responses);
      assert.equal(realProviderDelta.type, "providerStatusDeltas");
      if (realProviderDelta.type === "providerStatusDeltas") {
        assert.equal(realProviderDelta.payload.providers[0]?.models, undefined);
        assert.equal(realProviderDelta.payload.providers[0]?.slashCommands, undefined);
        assert.equal(realProviderDelta.payload.providers[0]?.skills, undefined);
        assert.equal(
          realProviderDelta.payload.providers[0]?.usageLimits?.windows[0]?.usedPercent,
          25,
        );
      }
      yield* ack;

      // 4. A real hub balance change still delivers usageLimitSourcesUpdated.
      yield* PubSub.publish(sourceChanges, [
        {
          ...initialSource,
          checkedAt: "2026-10-25T00:10:00.000Z",
          accounts: [
            {
              ...initialSource.accounts[0]!,
              usageLimits: {
                checkedAt: "2026-10-25T00:10:00.000Z",
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 48 }],
              },
            },
            initialSource.accounts[1]!,
          ],
        },
      ]);
      const realSourceUpdate = yield* Queue.take(responses);
      assert.equal(realSourceUpdate.type, "usageLimitSourcesUpdated");

      yield* server.write(0, { _tag: "Interrupt", requestId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources))),
);

// Build the production RPC layer; unrelated capabilities fail if this test calls them.
const layerUnusedConfigRpcServices = Layer.mergeAll(
  Layer.mock(BuiltInDrivers.SourceControlDrivers)({ kinds: [], loaded: () => [] }),
  Layer.mock(DocumentText.DocumentText)({}),
  Layer.mock(ServerSecretStore.ServerSecretStore)({}),
  Layer.mock(SecretCheck.SecretCheck)({}),
  Layer.mock(WorkspacePaths.WorkspacePaths)({}),
  Layer.mock(TraceDiagnostics.TraceDiagnostics)({}),
  Layer.mock(TriageService.TriageService)({}),
  Layer.mock(TextGenerators.TextGenerators)({}),
  Layer.mock(ProjectFaviconResolver.ProjectFaviconResolver)({}),
  Layer.mock(ProjectEnrichment.ProjectEnrichmentService)({}),
  Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
  Layer.mock(AcpRegistrySupport.AcpRegistryCatalog)({}),
  Layer.mock(AcpRegistrySessions.AcpRegistrySessions)({}),
  Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
  Layer.mock(AgentSessionScanner.AgentSessionScanner)({}),
  Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: "/unused",
    supported: true,
  }),
  Layer.mock(BackgroundPolicy.BackgroundPolicy)({}),
  Layer.mock(CheckpointDiffQuery.CheckpointDiffQuery)({}),
  Layer.mock(NativeChildWorkQuery.NativeChildWorkQuery)({}),
  Layer.mock(CommandOutputHub.CommandOutputHub)({}),
  ThreadViewers.layer,
  Layer.mock(CodexInstallation.CodexInstallation)({ managedDirectory: "/unused" }),
  Layer.mock(DeviceService.DeviceService)({}),
  Layer.mock(EnvironmentTheme.EnvironmentThemeService)({}),
  Layer.mock(GitWorkflowService.GitWorkflowService)({}),
  Layer.mock(HostResources.HostResources)({}),
  Layer.mock(McpAppRequests.McpAppRequests)({}),
  Layer.mock(McpSignIn.McpSignIn)({}),
  Layer.mock(AgentMcpServers.AgentMcpServers)({}),
  Layer.mock(ModelManifest.ModelManifest)({}),
  Layer.mock(OrchestrationEventStore.OrchestrationEventStore)({}),
  Layer.mock(Orchestrator.OrchestratorV2)({}),
  Layer.mock(PairingGrantStore.PairingGrantStore)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerThreadRelay.PeerThreadRelay)({}),
  Layer.mock(PeerClientPairing.PeerClientPairing)({}),
  Layer.mock(ClientConnections.ClientConnections)({}),
  Layer.mock(ClientViewState.ClientViewState)({}),
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
  Layer.mock(PortScanner.PortDiscovery)({ trackAgent: () => () => undefined }),
  Layer.mock(PreviewManager.PreviewManager)({}),
  Layer.mock(ProcessDiagnostics.ProcessDiagnostics)({}),
  Layer.mock(ProcessResourceMonitor.ProcessResourceMonitor)({}),
  Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({}),
  Layer.mock(ProjectService.ProjectService)({}),
  Layer.mock(ProjectSetupScriptRunner.ProjectSetupScriptRunner)({}),
  Layer.mock(ProjectStore.ProjectStoreV2)({}),
  Layer.mock(ProviderAuthService.ProviderAuthService)({}),
  Layer.mock(ProviderInstallation.ProviderInstallation)({}),
  Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
  Layer.mock(ProviderLatestVersions.ProviderLatestVersions)({}),
  Layer.mock(ProviderMaintenanceRunner.ProviderMaintenanceRunner)({}),
  Layer.mock(ProviderSessionManager.ProviderSessionManagerV2)({}),
  Layer.mock(PullRequestReviewGuideService.PullRequestReviewGuideService)({}),
  Layer.mock(PullRequestService.PullRequestService)({ pollsChecks: () => false }),
  Layer.mock(IssueService.IssueService)({}),
  Layer.mock(ThreadIssueService.ThreadIssueService)({}),
  Layer.mock(IssueTrackerConnections.IssueTrackerConnections)({}),
  Layer.mock(PullRequestSyncReactor.PullRequestSyncReactor)({}),
  Layer.mock(RelayClient.RelayClient)({}),
  Layer.mock(RepositoryIdentityResolver.RepositoryIdentityResolver)({}),
  Layer.mock(ResourceTelemetry.ResourceTelemetry)({}),
  Layer.mock(ReviewService.ReviewService)({}),
  Layer.mock(ScheduledTasks.ScheduledTaskService)({}),
  Layer.mock(GlobalSkills.GlobalSkillService)({}),
  Layer.succeed(Workflows.Workflows, Workflows.off),
  Layer.mock(WorkflowRuntime.WorkflowDefinitions)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(FeedbackStore.FeedbackStore)({}),
  Layer.mock(SecretResolverCore.SecretResolver)({}),
  Layer.mock(GuestShareService.GuestShareService)({}),
  Layer.mock(ServerLifecycleEvents.ServerLifecycleEvents)({}),
  Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
  Layer.mock(ServerSelfUpdate.ServerSelfUpdate)({}),
  Layer.mock(NpmRelease.NpmRelease)({}),
  Layer.mock(SessionStore.SessionStore)({ cookieName: "config-test", legacyCookieName: undefined }),
  Layer.mock(McpApiTokenStore.McpApiTokenStore)({}),
  Layer.mock(SourceControlDiscovery.SourceControlDiscovery)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(SourceControlSignIn.SourceControlSignIn)({}),
  Layer.mock(StorageCleanup.StorageCleanup)({}),
  Layer.mock(DatabaseStorage.DatabaseStorage)({}),
  Layer.mock(TerminalManager.TerminalManager)({}),
  Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
  Layer.mock(ThreadManagement.ThreadManagementService)({}),
  Layer.mock(ThreadSearch.ThreadSearch)({}),
  Layer.mock(MaestroService.MaestroService)({ workspaceRoot: "/tmp/kcode-maestro-test" }),
  Layer.mock(MaestroMemory.MaestroMemory)({}),
  Layer.mock(SuiteService.SuiteService)({}),
  Layer.mock(ProjectKnowledge.ProjectKnowledge)({}),
  Layer.mock(MemoryConsolidation.MemoryConsolidation)({}),
  Layer.mock(ProjectWiki.ProjectWiki)({}),
  Layer.mock(SuiteWiki.SuiteWiki)({}),
  Layer.mock(SuiteKanban.SuiteKanban)({}),
  Layer.mock(ControlPlaneMove.ControlPlaneMove)({}),
  Layer.mock(UsageService.UsageService)({}),
  Layer.mock(VcsProvisioningService.VcsProvisioningService)({}),
  Layer.mock(VcsStatusBroadcaster.VcsStatusBroadcaster)({}),
  Layer.mock(WorkspaceEntries.WorkspaceEntries)({}),
  Layer.mock(WorkspaceFolders.WorkspaceFolders)({}),
  Layer.mock(TaskFolders.TaskFolders)({}),
  Layer.mock(ThreadWorktreeRestore)({}),
  Layer.mock(LayoutCommandApprovalWrites.LayoutCommandApprovalWrites)({}),
  Layer.mock(WorkspaceFileSystem.WorkspaceFileSystem)({}),
  Layer.mock(WorktreeSetupTracker.WorktreeSetupTracker)({}),
  Layer.mock(AssetSigner.AssetSigner)({}),
  Layer.mock(HomeWidgets.HomeWidgetService)({}),
  Layer.mock(WorkspacePreviewRevisions.WorkspacePreviewRevisions)({}),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make(() => Effect.die("unused http")),
  ),
  FeatureFlags.layerTest(),
);

const layerProjectMutationWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/\/$/, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerProjectMutationMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: (workspaceRoot) =>
      Effect.succeed({
        canonicalKey: `github.com/kcode/${workspaceRoot.split("/").at(-1)}`,
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: `git@github.com:kcode/${workspaceRoot.split("/").at(-1)}.git`,
        },
        rootPath: workspaceRoot,
      }),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: (workspaceRoot) => Effect.succeed(`${workspaceRoot}/favicon.svg`),
  }),
);

// Narrow the client to the one RPC under test; the full group's types are costly.
const projectsMutateRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.projectsMutate
    > => tag !== WS_METHODS.projectsMutate,
  ),
);

it.effect(
  "adding a folder that is already a project names the folder instead of failing generically",
  () =>
    Effect.gen(function* () {
      const scopes = [AuthOrchestrationOperateScope];
      const workspaceRoot = "/work/already-added";
      const firstProjectId = ProjectId.make("project:already-added");
      const secondProjectId = ProjectId.make("project:already-added-again");
      const sql = yield* SqlClient.SqlClient;
      const services = Layer.mergeAll(
        layerUnusedConfigRpcServices,
        Layer.succeed(ServerRuntimeStartup.ServerRuntimeStartup, {
          awaitCommandReady: Effect.void,
          markHttpListening: Effect.void,
          enqueueCommand: (effect) => effect,
        }),
        RuntimeLayer.layerProjectService.pipe(
          Layer.provideMerge(ProjectEnrichment.layer),
          Layer.provideMerge(layerProjectMutationWorkspacePaths),
          Layer.provideMerge(layerProjectMutationMetadata),
          Layer.provideMerge(ServerSettings.layerTest()),
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(SqlClient.SqlClient, sql),
              ServerConfigModule.layerTest(process.cwd(), {
                prefix: "ws-project-mutation-test-",
              }),
              NodeCrypto.layer,
            ).pipe(Layer.provide(NodeServices.layer)),
          ),
        ),
        Layer.mock(ExternalLauncher.ExternalLauncher)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(UsageLimitSources.UsageLimitSources)({}),
        Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
        Layer.mock(DirectEndpoints.DirectEndpoints)({}),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
        Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
        Layer.mock(ServerEnvironment.ServerEnvironment)({}),
        Layer.mock(EnvironmentAuth.EnvironmentAuth)({ isBrowserOriginAllowed: () => false }),
      );
      const serverBrowser = yield* ServerBrowser.ServerBrowser;
      const rpcLayer = Ws.layerWsRpc(
        {
          sessionId: AuthSessionId.make("project-mutation-test"),
          subject: "project-mutation-test",
          method: "browser-session-cookie",
          scopes,
        },
        serverBrowser,
        () => Effect.void,
        { secretReferences: true },
      ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

      yield* Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(projectsMutateRpcs);

        const created = yield* client[WS_METHODS.projectsMutate]({
          type: "project.create",
          commandId: CommandId.make("command:already-added:first"),
          projectId: firstProjectId,
          title: "Already added",
          workspaceRoot,
        });
        assert.equal(created.id, firstProjectId);

        const failure = yield* client[WS_METHODS.projectsMutate]({
          type: "project.create",
          commandId: CommandId.make("command:already-added:second"),
          projectId: secondProjectId,
          title: "Already added again",
          workspaceRoot,
        }).pipe(Effect.flip);
        if (failure._tag !== "ProjectMutationError") return yield* Effect.die(failure);
        assert.equal(failure.message, `${workspaceRoot} is already added as a project.`);
        assert.notInclude(failure.message, firstProjectId);
      }).pipe(Effect.provide(rpcLayer));
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.fresh(layerConfigSources),
          Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
          Layer.mock(ServerBrowser.ServerBrowser)({}),
        ),
      ),
    ),
);

// Narrow the client to the memory consolidation RPCs under test; the full group's types are costly.
const memoryConsolidationTags = [
  WS_METHODS.memoryConsolidationListRuns,
  WS_METHODS.memoryConsolidationGetRun,
  WS_METHODS.memoryConsolidationListProposals,
  WS_METHODS.memoryConsolidationUndoRun,
  WS_METHODS.memoryConsolidationApplyLosslessSet,
  WS_METHODS.memoryConsolidationApproveProposal,
  WS_METHODS.memoryConsolidationDismissProposal,
  WS_METHODS.memoryConsolidationApproveAllProposals,
  WS_METHODS.memoryConsolidationListJournal,
  WS_METHODS.memoryConsolidationEraseJournalEntry,
  WS_METHODS.memoryConsolidationRunNow,
] as const;
type MemoryConsolidationRpcTag = (typeof memoryConsolidationTags)[number];
const memoryConsolidationRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      MemoryConsolidationRpcTag
    > => !(memoryConsolidationTags as ReadonlyArray<string>).includes(tag),
  ),
);

it.effect("memory consolidation RPCs list runs, proposals and approvals", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const run = {
      runId: "run-1",
      scopeId: "maestro",
      suiteId: null,
      localDate: "2026-12-09",
      mode: "shadow",
      state: "planned",
      createdAt: "2026-12-09T04:00:00.000Z",
      appliedAt: null,
      undoneAt: null,
      appliedCount: 0,
      proposalCount: 1,
      droppedCount: 0,
      charsBefore: 10,
      charsAfter: null,
      reason: null,
    };
    let proposalState = "pending";
    const approvedIds: Array<string> = [];
    const proposalOf = () => ({
      proposalId: "proposal-1",
      runId: "run-1",
      op: { op: "archive", key: "a", reason: "cleanup" },
      sources: [
        {
          key: "a",
          text: "Old text",
          kind: "preference",
          origin: null,
          updatedAt: "2026-12-09T04:00:00.000Z",
        },
      ],
      state: proposalState,
      createdAt: "2026-12-09T04:00:00.000Z",
      resolvedAt: null,
    });
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(MemoryConsolidation.MemoryConsolidation)({
        listRuns: (() => Effect.succeed([run])) as never,
        listProposals: (() => Effect.succeed([proposalOf()])) as never,
        approveProposal: ((input: { readonly proposalId: string }) => {
          approvedIds.push(input.proposalId);
          proposalState = "approved";
          return Effect.succeed(proposalOf());
        }) as never,
        runNow: (() => Effect.succeed(run)) as never,
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({ isBrowserOriginAllowed: () => false }),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("memory-consolidation-test"),
        subject: "memory-consolidation-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(memoryConsolidationRpcs);

      const listed = yield* client[WS_METHODS.memoryConsolidationListRuns]({
        scope: { kind: "maestro" },
      });
      assert.lengthOf(listed.runs, 1);
      assert.equal(listed.runs[0]?.runId, "run-1");

      const proposals = yield* client[WS_METHODS.memoryConsolidationListProposals]({
        runId: "run-1",
      });
      assert.equal(proposals.proposals[0]?.state, "pending");

      const approved = yield* client[WS_METHODS.memoryConsolidationApproveProposal]({
        proposalId: "proposal-1",
      });
      assert.equal(approved.proposal.state, "approved");
      assert.deepEqual(approvedIds, ["proposal-1"]);

      const now = yield* client[WS_METHODS.memoryConsolidationRunNow]({
        scope: { kind: "maestro" },
      });
      assert.equal(now.run?.runId, "run-1");
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

// Narrow the client to the kanban RPCs under test; the full group's types are costly.
const kanbanTags = [
  WS_METHODS.suitesKanbanList,
  WS_METHODS.suitesKanbanReadCard,
  WS_METHODS.suitesKanbanCreateCard,
  WS_METHODS.suitesKanbanAddComment,
] as const;
type KanbanRpcTag = (typeof kanbanTags)[number];
const kanbanRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (tag): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, KanbanRpcTag> =>
      !(kanbanTags as ReadonlyArray<string>).includes(tag),
  ),
);

it.effect("kanban RPCs create a card, comment as the user and read it back", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const suiteId = SuiteId.make("suite-kanban-rpc-test");
    const writeActorRoles: Array<string> = [];
    let card: KanbanCard = {
      id: "card-1",
      suiteId,
      cardKey: "PK-001",
      seq: 1,
      title: "",
      status: "todo",
      position: 0,
      archivedAt: null,
      commentCount: 0,
      artifactCount: 0,
      createdAt: "2026-12-09T04:00:00.000Z",
      updatedAt: "2026-12-09T04:00:00.000Z",
      description: "",
      artifacts: [],
      comments: [],
      commentOffset: 0,
    };
    let comment: KanbanComment | null = null;
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(SuiteKanban.SuiteKanban)({
        createCard: (input) => {
          writeActorRoles.push(input.actor.role);
          card = {
            ...card,
            suiteId: input.suiteId,
            title: input.title,
            status: input.status ?? "todo",
            description: input.description ?? "",
          };
          return Effect.succeed(card);
        },
        addComment: (input) => {
          writeActorRoles.push(input.actor.role);
          comment = {
            id: "comment-1",
            cardId: card.id,
            body: input.body,
            authorRole: input.actor.role,
            authorThreadId: input.actor.threadId,
            createdAt: "2026-12-09T04:00:00.000Z",
          };
          return Effect.succeed(comment);
        },
        readCard: () =>
          Effect.succeed({
            ...card,
            comments: comment === null ? [] : [comment],
            commentCount: comment === null ? 0 : 1,
          }),
      }),
      Layer.mock(ExternalLauncher.ExternalLauncher)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(UsageLimitSources.UsageLimitSources)({}),
      Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
      Layer.mock(DirectEndpoints.DirectEndpoints)({}),
      Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({ namedProjectsRoot: "/unused" }),
      Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
      Layer.mock(ServerEnvironment.ServerEnvironment)({}),
      Layer.mock(EnvironmentAuth.EnvironmentAuth)({ isBrowserOriginAllowed: () => false }),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("kanban-rpc-test"),
        subject: "kanban-rpc-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(kanbanRpcs);

      const created = yield* client[WS_METHODS.suitesKanbanCreateCard]({
        suiteId,
        title: "First card",
      });
      assert.equal(created.cardKey, "PK-001");

      const added = yield* client[WS_METHODS.suitesKanbanAddComment]({
        suiteId,
        card: created.cardKey,
        body: "Hello board",
      });
      assert.equal(added.authorRole, "user");
      assert.deepEqual(writeActorRoles, ["user", "user"]);

      const read = yield* client[WS_METHODS.suitesKanbanReadCard]({
        suiteId,
        card: created.cardKey,
      });
      assert.equal(read.comments[0]?.authorRole, "user");
      assert.equal(read.comments[0]?.body, "Hello board");
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

const projectKnowledgeTags = [
  WS_METHODS.projectKnowledgeSubscribe,
  WS_METHODS.projectKnowledgeListMemories,
  WS_METHODS.projectKnowledgeWriteMemory,
  WS_METHODS.projectKnowledgeForgetMemory,
  WS_METHODS.projectKnowledgeUndoMemory,
  WS_METHODS.projectKnowledgeListArtifacts,
  WS_METHODS.projectKnowledgeReadArtifact,
  WS_METHODS.projectKnowledgeWriteArtifact,
  WS_METHODS.projectKnowledgeDeleteArtifact,
  WS_METHODS.projectKnowledgeExportSnapshot,
  WS_METHODS.projectKnowledgeInspectSnapshot,
  WS_METHODS.projectKnowledgeImportSnapshot,
  WS_METHODS.projectKnowledgeWikiIndex,
  WS_METHODS.projectKnowledgeWikiReadPage,
  WS_METHODS.projectKnowledgeWikiSearch,
  WS_METHODS.projectKnowledgeWikiListRuns,
  WS_METHODS.projectKnowledgeWikiReadRun,
  WS_METHODS.projectKnowledgeWikiSetEnabled,
  WS_METHODS.projectKnowledgeWikiSetSchedule,
  WS_METHODS.projectKnowledgeWikiSynthesize,
  WS_METHODS.projectKnowledgeWikiLint,
  WS_METHODS.projectKnowledgeWikiApplyRun,
  WS_METHODS.projectKnowledgeWikiRejectRun,
  WS_METHODS.projectKnowledgeWikiUndoRun,
] as const;
type ProjectKnowledgeRpcTag = (typeof projectKnowledgeTags)[number];
const projectKnowledgeRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, ProjectKnowledgeRpcTag> =>
      !(projectKnowledgeTags as ReadonlyArray<string>).includes(tag),
  ),
);
type SuiteWikiScheduleRpcTag =
  | typeof WS_METHODS.suitesWikiSetSchedule
  | typeof WS_METHODS.suitesWikiIndex;
const suitesWikiSetScheduleRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES, SuiteWikiScheduleRpcTag> =>
      tag !== WS_METHODS.suitesWikiSetSchedule && tag !== WS_METHODS.suitesWikiIndex,
  ),
);

interface MockProjectKnowledgeState {
  readonly memories: Map<string, ProjectMemoryEntry>;
  readonly history: Map<string, Array<ProjectMemoryEntry>>;
  readonly artifacts: Map<string, ProjectArtifact>;
  revision: number;
  wikiEnabled: boolean;
  wikiSchedule: "off" | "daily";
  wikiAutoApply: boolean;
}

const projectArtifactSummary = (artifact: ProjectArtifact) => ({
  name: artifact.name,
  revision: artifact.revision,
  updatedAt: artifact.updatedAt,
  updatedByThreadId: artifact.updatedByThreadId,
  size: artifact.size,
});

const makeProjectKnowledgeMock = () =>
  Effect.gen(function* () {
    const changes = yield* PubSub.unbounded<{ readonly projectId: ProjectId }>();
    const states = new Map<ProjectId, MockProjectKnowledgeState>();
    const writeMemoryInputs: Array<
      Parameters<ProjectKnowledge.ProjectKnowledge["Service"]["writeMemory"]>[0]
    > = [];
    const writeArtifactInputs: Array<
      Parameters<ProjectKnowledge.ProjectKnowledge["Service"]["writeArtifact"]>[0]
    > = [];
    let subscribed = false;
    let beforeNextSummaryRead:
      | ((
          projectId: ProjectId,
        ) => Effect.Effect<void, ProjectKnowledge.ProjectKnowledgeNotFoundError>)
      | undefined;
    const changesStream = Stream.unwrap(
      Effect.sync(() => {
        subscribed = true;
        return Stream.fromPubSub(changes);
      }),
    );

    const stateOf = (
      projectId: ProjectId,
    ): Effect.Effect<MockProjectKnowledgeState, ProjectKnowledge.ProjectKnowledgeNotFoundError> =>
      Effect.gen(function* () {
        const state = states.get(projectId);
        if (state === undefined) {
          return yield* new ProjectKnowledge.ProjectKnowledgeNotFoundError({ projectId });
        }
        return state;
      });
    const notify = (projectId: ProjectId) =>
      stateOf(projectId).pipe(
        Effect.flatMap((state) => {
          state.revision += 1;
          return PubSub.publish(changes, { projectId });
        }),
      );

    const layer = Layer.mock(ProjectKnowledge.ProjectKnowledge)({
      changes: changesStream,
      readSummary: (projectId) =>
        stateOf(projectId).pipe(
          Effect.flatMap((state) => {
            const summary: ProjectKnowledgeSummary = {
              projectId,
              memoryCount: state.memories.size,
              artifacts: [...state.artifacts.values()].map(projectArtifactSummary),
              wikiEnabled: state.wikiEnabled,
              wikiSchedule: state.wikiSchedule,
              wikiAutoApply: state.wikiAutoApply,
              revision: state.revision,
            };
            const hook = beforeNextSummaryRead;
            if (hook === undefined) return Effect.succeed(summary);
            beforeNextSummaryRead = undefined;
            return hook(projectId).pipe(Effect.as(summary));
          }),
        ),
      listMemories: (input) =>
        stateOf(input.projectId).pipe(
          Effect.map((state) => {
            const query = input.query?.trim().toLowerCase();
            const matching = [...state.memories.values()].filter(
              (entry) =>
                query === undefined ||
                query.length === 0 ||
                entry.key.toLowerCase().includes(query) ||
                entry.text.toLowerCase().includes(query),
            );
            const offset = Math.max(0, input.offset ?? 0);
            const page =
              input.limit === undefined
                ? matching.slice(offset)
                : matching.slice(offset, offset + input.limit);
            return {
              entries: page,
              total: matching.length,
              hasMore: offset + page.length < matching.length,
            };
          }),
        ),
      writeMemory: (input) =>
        Effect.gen(function* () {
          writeMemoryInputs.push(input);
          const state = yield* stateOf(input.projectId);
          const previous = state.memories.get(input.key);
          if (previous !== undefined) {
            const history = state.history.get(input.key) ?? [];
            history.push(previous);
            state.history.set(input.key, history);
          }
          const entry: ProjectMemoryEntry = {
            key: input.key,
            text: input.text,
            kind: input.kind ?? "fact",
            origin: input.origin,
            updatedAt: "2026-01-01T00:00:00.000Z",
            updatedByThreadId: input.threadId ?? null,
          };
          state.memories.set(entry.key, entry);
          yield* notify(input.projectId);
          return { entry, total: state.memories.size };
        }),
      forgetMemory: (input) =>
        Effect.gen(function* () {
          const state = yield* stateOf(input.projectId);
          const removed = state.memories.delete(input.key);
          yield* notify(input.projectId);
          return { removed, total: state.memories.size };
        }),
      undoMemory: (input) =>
        Effect.gen(function* () {
          const state = yield* stateOf(input.projectId);
          const history = state.history.get(input.key) ?? [];
          const entry = history.pop() ?? null;
          if (entry === null) {
            state.history.delete(input.key);
          } else {
            state.history.set(input.key, history);
            state.memories.set(entry.key, entry);
          }
          yield* notify(input.projectId);
          return { entry };
        }),
      listArtifacts: (projectId) =>
        stateOf(projectId).pipe(
          Effect.map((state) => [...state.artifacts.values()].map(projectArtifactSummary)),
        ),
      readArtifact: (input) =>
        stateOf(input.projectId).pipe(
          Effect.flatMap((state) => {
            const artifact = state.artifacts.get(input.name);
            return artifact === undefined
              ? Effect.fail(
                  new ProjectKnowledge.ProjectKnowledgeInputError({
                    reason: `No artifact named '${input.name}'.`,
                  }),
                )
              : Effect.succeed(artifact);
          }),
        ),
      writeArtifact: (input) =>
        Effect.gen(function* () {
          writeArtifactInputs.push(input);
          const state = yield* stateOf(input.projectId);
          const existing = state.artifacts.get(input.name);
          const currentRevision = existing?.revision ?? 0;
          if (input.expectedRevision !== undefined && input.expectedRevision !== currentRevision) {
            return yield* new ProjectKnowledge.ProjectKnowledgeInputError({
              reason: `The artifact changed (now revision ${currentRevision}).`,
            });
          }
          const artifact: ProjectArtifact = {
            name: input.name,
            content: input.content,
            revision: currentRevision + 1,
            updatedAt: "2026-01-01T00:00:00.000Z",
            updatedByThreadId: input.threadId ?? null,
            size: input.content.length,
          };
          state.artifacts.set(input.name, artifact);
          yield* notify(input.projectId);
          return artifact;
        }),
      deleteArtifact: (input) =>
        Effect.gen(function* () {
          const state = yield* stateOf(input.projectId);
          const removed = state.artifacts.delete(input.name);
          yield* notify(input.projectId);
          return { removed };
        }),
    });

    const seed = (
      projectId: ProjectId,
      input: {
        readonly memories?: ReadonlyArray<ProjectMemoryEntry>;
        readonly artifacts?: ReadonlyArray<ProjectArtifact>;
      } = {},
    ) => {
      const state: MockProjectKnowledgeState = states.get(projectId) ?? {
        memories: new Map(),
        history: new Map(),
        artifacts: new Map(),
        revision: 0,
        wikiEnabled: false,
        wikiSchedule: "off",
        wikiAutoApply: false,
      };
      states.set(projectId, state);
      for (const memory of input.memories ?? []) state.memories.set(memory.key, memory);
      for (const artifact of input.artifacts ?? []) state.artifacts.set(artifact.name, artifact);
    };

    return {
      layer,
      seed,
      writeMemoryInputs,
      writeArtifactInputs,
      notify,
      isSubscribed: () => subscribed,
      beforeNextSummaryRead: (
        hook: (
          projectId: ProjectId,
        ) => Effect.Effect<void, ProjectKnowledge.ProjectKnowledgeNotFoundError>,
      ) => {
        beforeNextSummaryRead = hook;
      },
    };
  });

const makeProjectWikiMock = () => {
  const at = "2026-01-01T00:00:00.000Z";
  const states = new Map<
    ProjectId,
    { enabled: boolean; schedule: WikiSchedule; autoApply: boolean }
  >();
  const stateOf = (projectId: ProjectId) => {
    const existing = states.get(projectId);
    if (existing !== undefined) return existing;
    const created = { enabled: false, schedule: "off" as WikiSchedule, autoApply: false };
    states.set(projectId, created);
    return created;
  };
  const pageOf = (slug: string): WikiPage => ({
    pageId: "page-1",
    slug,
    title: "Build and test",
    category: "guide",
    summary: "Run the test suite.",
    revision: 1,
    updatedAt: at,
    sourceCount: 1,
    generated: false,
    body: "# Build and test\n\nRun the test suite.",
    compiledThrough: at,
    updatedBy: "seed",
    citations: [],
    linksTo: [],
    linkedFrom: [],
  });
  const runDetailOf = (runId: string): WikiRunDetail => ({
    run: {
      runId,
      kind: "ingest",
      trigger: "user",
      state: "planned",
      localDate: "2026-01-01",
      calls: 0,
      createdAt: at,
      appliedAt: null,
      summary: null,
      undoesRunId: null,
    },
    pages: [],
    dropped: [],
    findings: [],
    pendingClaims: 0,
    pendingUnits: 0,
  });
  const indexOf = (projectId: ProjectId): WikiIndex => {
    const state = stateOf(projectId);
    return {
      enabled: state.enabled,
      schedule: state.schedule,
      autoApply: state.autoApply,
      indexMarkdown: "",
      logMarkdown: "",
      pages: [],
      categories: [],
      pendingClaims: 0,
      openConflicts: 0,
      compiledThrough: null,
      callsToday: 0,
      callCap: 24,
      activeRunId: null,
    };
  };
  const layer = Layer.mock(ProjectWiki.ProjectWiki)({
    index: (projectId) => Effect.sync(() => indexOf(projectId)),
    readPage: (_projectId, slug) => Effect.succeed(pageOf(slug)),
    search: () => Effect.succeed([]),
    listRuns: () => Effect.succeed([]),
    readRun: (_projectId, runId) => Effect.succeed(runDetailOf(runId)),
    setEnabled: (projectId, enabled) =>
      Effect.sync(() => {
        stateOf(projectId).enabled = enabled;
        return enabled;
      }),
    setSchedule: (projectId, schedule, autoApply) =>
      Effect.sync(() => {
        const state = stateOf(projectId);
        const scheduleChanged = schedule !== undefined && schedule !== state.schedule;
        if (schedule !== undefined) state.schedule = schedule;
        if (autoApply !== undefined && !(autoApply === false && scheduleChanged)) {
          state.autoApply = autoApply;
        }
        return { schedule: state.schedule, autoApply: state.autoApply };
      }),
    synthesize: ((_projectId: ProjectId, options?: { readonly trigger?: "user" | "daily" }) =>
      options?.trigger === "daily"
        ? Effect.succeed({ runId: "run-1", started: true })
        : Effect.succeed("run-1")) as unknown as ProjectWiki.ProjectWiki["Service"]["synthesize"],
    lint: () => Effect.succeed({ runId: "run-1", findings: [] }),
    applyRun: (_projectId, runId) => Effect.succeed(runDetailOf(runId)),
    rejectRun: (_projectId, runId) => Effect.succeed(runDetailOf(runId)),
    undoRun: (_projectId, runId) => Effect.succeed(runId),
  });
  return { layer };
};

const layerProjectKnowledgeRpcMocks = (
  managedFolders: Layer.Layer<ManagedProjectFolders.ManagedProjectFolders>,
) =>
  Layer.mergeAll(
    Layer.mock(ExternalLauncher.ExternalLauncher)({}),
    Layer.mock(ProviderRegistry.ProviderRegistry)({}),
    Layer.mock(UsageLimitSources.UsageLimitSources)({}),
    Layer.mock(RemoteOpenTargets.RemoteOpenTargets)({}),
    Layer.mock(DirectEndpoints.DirectEndpoints)({}),
    managedFolders,
    Layer.mock(ThreadWorkspaceService.ThreadWorkspaceService)({}),
    Layer.mock(ServerEnvironment.ServerEnvironment)({}),
    Layer.mock(EnvironmentAuth.EnvironmentAuth)({ isBrowserOriginAllowed: () => false }),
  );

it.effect("project knowledge RPCs read and edit memory and Artifacts as the owner", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const projectId = ProjectId.make("project:knowledge-rpc");
    const projectKnowledge = yield* makeProjectKnowledgeMock();
    projectKnowledge.seed(projectId);
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      projectKnowledge.layer,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          scratchProjectState: () => Effect.succeed("not-scratch" as const),
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-knowledge-rpc-test"),
        subject: "project-knowledge-rpc-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);

      const written = yield* client[WS_METHODS.projectKnowledgeWriteMemory]({
        projectId,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
      });
      assert.equal(written.entry.origin, "owner");
      assert.equal(written.total, 1);
      assert.equal(projectKnowledge.writeMemoryInputs[0]?.origin, "owner");
      assert.isFalse(Object.hasOwn(projectKnowledge.writeMemoryInputs[0] ?? {}, "threadId"));

      yield* client[WS_METHODS.projectKnowledgeWriteMemory]({
        projectId,
        key: "merge-policy",
        text: "Merge on Fridays after review.",
      });
      const undone = yield* client[WS_METHODS.projectKnowledgeUndoMemory]({
        projectId,
        key: "merge-policy",
      });
      assert.equal(undone.entry?.text, "Never merge on Fridays.");

      const listed = yield* client[WS_METHODS.projectKnowledgeListMemories]({
        projectId,
        query: "merge",
        limit: 10,
        offset: 0,
      });
      assert.equal(listed.entries[0]?.key, "merge-policy");
      assert.equal(listed.total, 1);
      assert.equal(listed.hasMore, false);

      const forgotten = yield* client[WS_METHODS.projectKnowledgeForgetMemory]({
        projectId,
        key: "merge-policy",
      });
      assert.deepEqual(forgotten, { removed: true, total: 0 });

      const artifact = yield* client[WS_METHODS.projectKnowledgeWriteArtifact]({
        projectId,
        name: "plan.md",
        content: "# Plan",
      });
      assert.equal(artifact.revision, 1);
      assert.isFalse(Object.hasOwn(projectKnowledge.writeArtifactInputs[0] ?? {}, "threadId"));
      const read = yield* client[WS_METHODS.projectKnowledgeReadArtifact]({
        projectId,
        name: "plan.md",
      });
      assert.equal(read.content, "# Plan");
      const artifacts = yield* client[WS_METHODS.projectKnowledgeListArtifacts]({ projectId });
      assert.equal(artifacts.artifacts[0]?.name, "plan.md");
      assert.equal(artifacts.artifacts[0]?.size, 6);

      const conflict = yield* client[WS_METHODS.projectKnowledgeWriteArtifact]({
        projectId,
        name: "plan.md",
        content: "# Stale",
        expectedRevision: 0,
      }).pipe(Effect.flip);
      assert.equal(conflict._tag, "ProjectKnowledgeError");
      assert.include(conflict.message, "The artifact changed");

      const deleted = yield* client[WS_METHODS.projectKnowledgeDeleteArtifact]({
        projectId,
        name: "plan.md",
      });
      assert.deepEqual(deleted, { removed: true });
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("project knowledge snapshot RPCs export, inspect and import across projects", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const projectA = ProjectId.make("project:snapshot-a");
    const projectB = ProjectId.make("project:snapshot-b");
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects
        (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES
        (${projectA}, 'Alpha', '/tmp/snapshot-a', '[]',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        (${projectB}, 'Beta', '/tmp/snapshot-b', '[]',
         '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_knowledge (project_id, wiki_enabled, wiki_schedule, updated_at)
      VALUES (${projectA}, 1, 'daily', '2026-01-01T00:00:00.000Z')
    `;
    yield* sql`
      INSERT INTO project_memories
        (project_id, key, text, kind, origin, updated_at, updated_by_thread_id)
      VALUES
        (${projectA}, 'alpha', 'Alpha fact.', 'preference', 'owner',
         '2026-01-02T00:00:00.000Z', NULL),
        (${projectA}, 'beta', 'Beta fact.', 'fact', 'owner',
         '2026-01-03T00:00:00.000Z', NULL)
    `;
    yield* sql`
      INSERT INTO project_artifacts
        (project_id, name, content, revision, updated_at, updated_by_thread_id)
      VALUES
        (${projectA}, 'notes.md', 'Notes body.', 1, '2026-01-02T00:00:00.000Z', NULL)
    `;
    yield* sql`
      INSERT INTO project_wiki_pages
        (project_id, page_id, slug, title, category, summary, body, revision, state,
         compiled_through, updated_at, updated_by, created_at)
      VALUES
        (${projectA}, 'page-overview', 'overview', 'Overview', 'overview', 'Summary.',
         'Body.', 1, 'active', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z',
         'agent', '2026-01-02T00:00:00.000Z')
    `;

    const dbLayer = Layer.succeed(SqlClient.SqlClient, sql);
    const realProjectKnowledge = ProjectKnowledge.layer.pipe(
      Layer.provide(Layer.merge(ProjectStore.layer.pipe(Layer.provide(dbLayer)), dbLayer)),
    );
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          scratchProjectState: () => Effect.succeed("not-scratch" as const),
        }),
      ),
      Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
        resolve: () => Effect.succeed(null),
      }),
      realProjectKnowledge,
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-knowledge-snapshot-rpc-test"),
        subject: "project-knowledge-snapshot-rpc-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);

      const exported = yield* client[WS_METHODS.projectKnowledgeExportSnapshot]({
        projectId: projectA,
      });
      assert.equal(exported.title, "Alpha");
      assert.equal(exported.version, 1);

      const inspection = yield* client[WS_METHODS.projectKnowledgeInspectSnapshot]({
        projectId: projectB,
        snapshot: exported,
      });
      assert.equal(inspection.title, "Alpha");
      assert.equal(inspection.exportedAt, exported.exportedAt);
      assert.deepEqual(inspection.incoming, { memories: 2, artifacts: 1, wikiPages: 1 });
      assert.deepEqual(inspection.current, { memories: 0, artifacts: 0, wikiPages: 0 });
      assert.deepEqual(inspection.merge, { memories: 2, artifacts: 1 });

      const imported = yield* client[WS_METHODS.projectKnowledgeImportSnapshot]({
        projectId: projectB,
        snapshot: exported,
        mode: "replace",
      });
      assert.deepEqual(imported, { mode: "replace", memories: 2, artifacts: 1, wikiPages: 1 });

      const exportedB = yield* client[WS_METHODS.projectKnowledgeExportSnapshot]({
        projectId: projectB,
      });
      assert.deepEqual(exportedB.tables, exported.tables);

      const memoriesA = yield* client[WS_METHODS.projectKnowledgeListMemories]({
        projectId: projectA,
      });
      const memoriesB = yield* client[WS_METHODS.projectKnowledgeListMemories]({
        projectId: projectB,
      });
      assert.deepEqual(memoriesB.entries, memoriesA.entries);
      const artifactsA = yield* client[WS_METHODS.projectKnowledgeListArtifacts]({
        projectId: projectA,
      });
      const artifactsB = yield* client[WS_METHODS.projectKnowledgeListArtifacts]({
        projectId: projectB,
      });
      assert.deepEqual(artifactsB.artifacts, artifactsA.artifacts);
      const artifactB = yield* client[WS_METHODS.projectKnowledgeReadArtifact]({
        projectId: projectB,
        name: "notes.md",
      });
      assert.equal(artifactB.content, "Notes body.");

      const wikiPages = yield* sql<{ readonly slug: string; readonly body: string }>`
        SELECT slug, body FROM project_wiki_pages
        WHERE project_id = ${projectB}
        ORDER BY slug
      `;
      assert.deepEqual(wikiPages, [{ slug: "overview", body: "Body." }]);

      const pending = yield* sql<{ readonly domain: string; readonly itemId: string }>`
        SELECT domain, item_id AS "itemId"
        FROM semantic_pending
        WHERE suite_id = ${projectB}
        ORDER BY domain, item_id
      `;
      assert.deepEqual(
        pending.map((row) => `${row.domain}:${row.itemId}`),
        [
          "project_artifact:notes.md",
          "project_memory:alpha",
          "project_memory:beta",
          "project_wiki:overview",
        ],
      );

      const tamperedTables = JSON.parse(JSON.stringify(exported.tables)) as typeof exported.tables;
      const memories = tamperedTables["project_memories"] ?? [];
      assert.isDefined(memories[0]);
      const tamperedInspection = yield* client[WS_METHODS.projectKnowledgeInspectSnapshot]({
        projectId: projectB,
        snapshot: {
          ...exported,
          tables: {
            ...tamperedTables,
            project_memories: memories.map((row, index) =>
              index === 0 ? { ...row, text: "Tampered." } : row,
            ),
          },
        },
      }).pipe(Effect.flip);
      assert.equal(tamperedInspection._tag, "ProjectKnowledgeError");
      if (tamperedInspection._tag !== "ProjectKnowledgeError") {
        return yield* Effect.die("Expected ProjectKnowledgeError");
      }
      assert.equal(tamperedInspection.code, "digest-mismatch");

      const missingProject = yield* client[WS_METHODS.projectKnowledgeExportSnapshot]({
        projectId: ProjectId.make("project:snapshot-missing"),
      }).pipe(Effect.flip);
      assert.equal(missingProject._tag, "ProjectKnowledgeError");
      if (missingProject._tag !== "ProjectKnowledgeError") {
        return yield* Effect.die("Expected ProjectKnowledgeError");
      }
      assert.equal(missingProject.code, "not-found");
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("project wiki RPCs enable, read, search, schedule and review a project's wiki", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const projectId = ProjectId.make("project:wiki-rpc");
    const projectKnowledge = yield* makeProjectKnowledgeMock();
    projectKnowledge.seed(projectId);
    const projectWiki = makeProjectWikiMock();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      projectKnowledge.layer,
      projectWiki.layer,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          scratchProjectState: () => Effect.succeed("not-scratch" as const),
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-wiki-rpc-test"),
        subject: "project-wiki-rpc-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);

      const initial = yield* client[WS_METHODS.projectKnowledgeWikiIndex]({ projectId });
      assert.isFalse(initial.enabled);
      assert.equal(initial.schedule, "off");

      const enabled = yield* client[WS_METHODS.projectKnowledgeWikiSetEnabled]({
        projectId,
        enabled: true,
      });
      assert.deepEqual(enabled, { enabled: true });
      const afterEnable = yield* client[WS_METHODS.projectKnowledgeWikiIndex]({ projectId });
      assert.isTrue(afterEnable.enabled);

      const scheduled = yield* client[WS_METHODS.projectKnowledgeWikiSetSchedule]({
        projectId,
        schedule: "daily",
      });
      assert.deepEqual(scheduled, { schedule: "daily", autoApply: false });
      const afterSchedule = yield* client[WS_METHODS.projectKnowledgeWikiIndex]({ projectId });
      assert.equal(afterSchedule.schedule, "daily");
      assert.equal(afterSchedule.autoApply, false);

      const autoScheduled = yield* client[WS_METHODS.projectKnowledgeWikiSetSchedule]({
        projectId,
        schedule: "daily",
        autoApply: true,
      });
      assert.deepEqual(autoScheduled, { schedule: "daily", autoApply: true });
      const afterAutoSchedule = yield* client[WS_METHODS.projectKnowledgeWikiIndex]({
        projectId,
      });
      assert.equal(afterAutoSchedule.schedule, "daily");
      assert.equal(afterAutoSchedule.autoApply, true);

      const keptScheduled = yield* client[WS_METHODS.projectKnowledgeWikiSetSchedule]({
        projectId,
        schedule: "daily",
      });
      assert.deepEqual(keptScheduled, { schedule: "daily", autoApply: true });
      const afterKeptSchedule = yield* client[WS_METHODS.projectKnowledgeWikiIndex]({
        projectId,
      });
      assert.equal(afterKeptSchedule.schedule, "daily");
      assert.equal(afterKeptSchedule.autoApply, true);

      const reviewScheduled = yield* client[WS_METHODS.projectKnowledgeWikiSetSchedule]({
        projectId,
        autoApply: false,
      });
      assert.deepEqual(reviewScheduled, { schedule: "daily", autoApply: false });
      const afterReviewSchedule = yield* client[WS_METHODS.projectKnowledgeWikiIndex]({
        projectId,
      });
      assert.equal(afterReviewSchedule.schedule, "daily");
      assert.equal(afterReviewSchedule.autoApply, false);

      const page = yield* client[WS_METHODS.projectKnowledgeWikiReadPage]({
        projectId,
        slug: "build-and-test",
      });
      assert.equal(page.slug, "build-and-test");
      assert.include(page.body, "Run the test suite.");
      assert.deepEqual(
        yield* client[WS_METHODS.projectKnowledgeWikiSearch]({ projectId, query: "test" }),
        { hits: [] },
      );
      assert.deepEqual(yield* client[WS_METHODS.projectKnowledgeWikiListRuns]({ projectId }), {
        runs: [],
      });
      const run = yield* client[WS_METHODS.projectKnowledgeWikiReadRun]({
        projectId,
        runId: "run-1",
      });
      assert.equal(run.run.runId, "run-1");
      assert.deepEqual(yield* client[WS_METHODS.projectKnowledgeWikiSynthesize]({ projectId }), {
        runId: "run-1",
      });
      assert.deepEqual(yield* client[WS_METHODS.projectKnowledgeWikiLint]({ projectId }), {
        runId: "run-1",
        findings: [],
      });
      assert.equal(
        (yield* client[WS_METHODS.projectKnowledgeWikiApplyRun]({
          projectId,
          runId: "run-1",
          slugs: ["build-and-test"],
        })).run.runId,
        "run-1",
      );
      assert.equal(
        (yield* client[WS_METHODS.projectKnowledgeWikiRejectRun]({
          projectId,
          runId: "run-1",
        })).run.runId,
        "run-1",
      );
      assert.deepEqual(
        yield* client[WS_METHODS.projectKnowledgeWikiUndoRun]({
          projectId,
          runId: "run-1",
        }),
        { runId: "run-1" },
      );
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("suites.wiki.setSchedule stores a Suite's wiki schedule", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const suiteId = SuiteId.make("suite:wiki-schedule");
    const calls: Array<{
      readonly suiteId: SuiteId;
      readonly schedule?: WikiSchedule;
      readonly autoApply?: boolean;
    }> = [];
    const state = { schedule: "off" as WikiSchedule, autoApply: false };
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      Layer.mock(SuiteWiki.SuiteWiki)({
        setSchedule: (id, schedule, autoApply) =>
          Effect.sync(() => {
            calls.push({
              suiteId: id,
              ...(schedule === undefined ? {} : { schedule }),
              ...(autoApply === undefined ? {} : { autoApply }),
            });
            const scheduleChanged = schedule !== undefined && schedule !== state.schedule;
            if (schedule !== undefined) state.schedule = schedule;
            if (autoApply !== undefined && !(autoApply === false && scheduleChanged)) {
              state.autoApply = autoApply;
            }
            return { schedule: state.schedule, autoApply: state.autoApply };
          }),
        index: () =>
          Effect.succeed({
            enabled: true,
            schedule: state.schedule,
            autoApply: state.autoApply,
            indexMarkdown: "",
            logMarkdown: "",
            pages: [],
            categories: [],
            pendingClaims: 0,
            openConflicts: 0,
            compiledThrough: null,
            callsToday: 0,
            callCap: 24,
            activeRunId: null,
          }),
      }),
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("suite-wiki-schedule-test"),
        subject: "suite-wiki-schedule-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(suitesWikiSetScheduleRpcs);
      const autoResult = yield* client[WS_METHODS.suitesWikiSetSchedule]({
        suiteId,
        schedule: "daily",
        autoApply: true,
      });
      assert.deepEqual(autoResult, { schedule: "daily", autoApply: true });
      assert.deepEqual(calls, [{ suiteId, schedule: "daily", autoApply: true }]);
      const autoIndex = yield* client[WS_METHODS.suitesWikiIndex]({ suiteId });
      assert.equal(autoIndex.schedule, "daily");
      assert.equal(autoIndex.autoApply, true);

      const keptResult = yield* client[WS_METHODS.suitesWikiSetSchedule]({
        suiteId,
        schedule: "daily",
      });
      assert.deepEqual(keptResult, { schedule: "daily", autoApply: true });
      assert.deepEqual(calls.at(-1), { suiteId, schedule: "daily" });
      const keptIndex = yield* client[WS_METHODS.suitesWikiIndex]({ suiteId });
      assert.equal(keptIndex.schedule, "daily");
      assert.equal(keptIndex.autoApply, true);

      const result = yield* client[WS_METHODS.suitesWikiSetSchedule]({
        suiteId,
        autoApply: false,
      });
      assert.deepEqual(result, { schedule: "daily", autoApply: false });
      assert.deepEqual(calls.at(-1), { suiteId, autoApply: false });
      const reviewIndex = yield* client[WS_METHODS.suitesWikiIndex]({ suiteId });
      assert.equal(reviewIndex.schedule, "daily");
      assert.equal(reviewIndex.autoApply, false);
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("refuses project knowledge RPCs when the project is ineligible", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const settings = yield* ServerSettings.ServerSettingsService;
    const projectId = ProjectId.make("project:knowledge-eligible");
    const scratchId = ProjectId.make("project:knowledge-scratch");
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: (id) => Effect.succeed(id === scratchId),
          scratchProjectState: (id) =>
            Effect.succeed(id === scratchId ? ("scratch" as const) : ("not-scratch" as const)),
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-knowledge-eligibility-test"),
        subject: "project-knowledge-eligibility-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);
      const expectRefused = (targetProjectId: ProjectId) =>
        Effect.gen(function* () {
          const expectError = <A, E extends { readonly _tag: string }>(
            effect: Effect.Effect<A, E>,
          ) =>
            Effect.gen(function* () {
              const failure = yield* effect.pipe(Effect.flip);
              assert.equal(failure._tag, "ProjectKnowledgeError");
              const error = failure as unknown as { readonly message: string };
              assert.equal(error.message, "Project knowledge is off for this project.");
            });
          yield* expectError(
            client[WS_METHODS.projectKnowledgeSubscribe]({ projectId: targetProjectId }).pipe(
              Stream.runDrain,
            ),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeListMemories]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWriteMemory]({
              projectId: targetProjectId,
              key: "k",
              text: "v",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeForgetMemory]({
              projectId: targetProjectId,
              key: "k",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeUndoMemory]({ projectId: targetProjectId, key: "k" }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeListArtifacts]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeReadArtifact]({
              projectId: targetProjectId,
              name: "a.md",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWriteArtifact]({
              projectId: targetProjectId,
              name: "a.md",
              content: "Body.",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeDeleteArtifact]({
              projectId: targetProjectId,
              name: "a.md",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeExportSnapshot]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeInspectSnapshot]({
              projectId: targetProjectId,
              snapshot: {},
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeImportSnapshot]({
              projectId: targetProjectId,
              snapshot: {},
              mode: "replace",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiIndex]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiReadPage]({
              projectId: targetProjectId,
              slug: "build-and-test",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiSearch]({
              projectId: targetProjectId,
              query: "test",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiListRuns]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiReadRun]({
              projectId: targetProjectId,
              runId: "run-1",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiSetEnabled]({
              projectId: targetProjectId,
              enabled: true,
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiSetSchedule]({
              projectId: targetProjectId,
              schedule: "daily",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiSynthesize]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiLint]({ projectId: targetProjectId }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiApplyRun]({
              projectId: targetProjectId,
              runId: "run-1",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiRejectRun]({
              projectId: targetProjectId,
              runId: "run-1",
            }),
          );
          yield* expectError(
            client[WS_METHODS.projectKnowledgeWikiUndoRun]({
              projectId: targetProjectId,
              runId: "run-1",
            }),
          );
        });

      yield* settings.updateSettings({ projectKnowledge: { enabled: false } });
      yield* expectRefused(projectId);
      yield* settings.updateSettings({ projectKnowledge: { enabled: true } });
      yield* expectRefused(scratchId);
      yield* expectRefused(SUITES_PROJECT_ID);
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("refuses project knowledge RPCs for a deleted project", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const deletedId = ProjectId.make("project:knowledge-deleted");
    const projectKnowledge = yield* makeProjectKnowledgeMock();
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      projectKnowledge.layer,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          scratchProjectState: () => Effect.succeed("not-scratch" as const),
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-knowledge-deleted-test"),
        subject: "project-knowledge-deleted-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);
      const expectError = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          const failure = yield* effect.pipe(Effect.flip);
          assert.equal(failure._tag, "ProjectKnowledgeError");
          const error = failure as unknown as { readonly message: string };
          assert.equal(error.message, "That project no longer exists.");
        });
      yield* expectError(
        client[WS_METHODS.projectKnowledgeSubscribe]({ projectId: deletedId }).pipe(
          Stream.runDrain,
        ),
      );
      yield* expectError(client[WS_METHODS.projectKnowledgeListMemories]({ projectId: deletedId }));
      yield* expectError(
        client[WS_METHODS.projectKnowledgeWriteMemory]({
          projectId: deletedId,
          key: "k",
          text: "v",
        }),
      );
      yield* expectError(
        client[WS_METHODS.projectKnowledgeListArtifacts]({ projectId: deletedId }),
      );
      yield* expectError(
        client[WS_METHODS.projectKnowledgeReadArtifact]({ projectId: deletedId, name: "a.md" }),
      );
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("project knowledge subscription streams a summary without text or content", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const watchedId = ProjectId.make("project:knowledge-watched");
    const otherId = ProjectId.make("project:knowledge-other");
    const projectKnowledge = yield* makeProjectKnowledgeMock();
    projectKnowledge.seed(watchedId, {
      memories: [
        {
          key: "existing-key",
          text: "Secret memory text.",
          kind: "fact",
          origin: "owner",
          updatedAt: "2026-01-01T00:00:00.000Z",
          updatedByThreadId: null,
        },
      ],
      artifacts: [
        {
          name: "existing.md",
          content: "Secret artifact content.",
          revision: 1,
          updatedAt: "2026-01-01T00:00:00.000Z",
          updatedByThreadId: null,
          size: 24,
        },
      ],
    });
    projectKnowledge.seed(otherId);
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      projectKnowledge.layer,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          scratchProjectState: () => Effect.succeed("not-scratch" as const),
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-knowledge-subscription-test"),
        subject: "project-knowledge-subscription-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);
      const events = yield* Queue.unbounded<ProjectKnowledgeSummary>();
      const fiber = yield* client[WS_METHODS.projectKnowledgeSubscribe]({
        projectId: watchedId,
      }).pipe(
        Stream.tap((event) => Queue.offer(events, event)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      const first = yield* Queue.take(events);
      assert.equal(first.memoryCount, 1);
      assert.deepEqual(
        first.artifacts.map((artifact) => artifact.name),
        ["existing.md"],
      );
      assert.notInclude(JSON.stringify(first), "Secret memory text");
      assert.notInclude(JSON.stringify(first), "Secret artifact content");

      yield* client[WS_METHODS.projectKnowledgeWriteMemory]({
        projectId: otherId,
        key: "other-key",
        text: "Other secret.",
      });
      yield* client[WS_METHODS.projectKnowledgeWriteMemory]({
        projectId: watchedId,
        key: "new-key",
        text: "New secret memory text.",
      });
      const second = yield* Queue.take(events);
      assert.equal(second.memoryCount, 2);
      assert.equal(second.revision, first.revision + 1);
      assert.notInclude(JSON.stringify(second), "New secret memory text");

      const collected = yield* Fiber.join(fiber);
      assert.lengthOf([...collected], 2);
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("project knowledge subscription listens before reading the first summary", () =>
  Effect.gen(function* () {
    const scopes = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
    const watchedId = ProjectId.make("project:knowledge-watched-order");
    const projectKnowledge = yield* makeProjectKnowledgeMock();
    projectKnowledge.seed(watchedId);
    let subscribedAtFirstRead: boolean | undefined;
    projectKnowledge.beforeNextSummaryRead((id) =>
      Effect.gen(function* () {
        subscribedAtFirstRead = projectKnowledge.isSubscribed();
        yield* projectKnowledge.notify(id);
      }),
    );
    const services = Layer.mergeAll(
      layerUnusedConfigRpcServices,
      projectKnowledge.layer,
      layerProjectKnowledgeRpcMocks(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/unused",
          isScratchProject: () => Effect.succeed(false),
          scratchProjectState: () => Effect.succeed("not-scratch" as const),
        }),
      ),
    );
    const serverBrowser = yield* ServerBrowser.ServerBrowser;
    const rpcLayer = Ws.layerWsRpc(
      {
        sessionId: AuthSessionId.make("project-knowledge-subscription-order-test"),
        subject: "project-knowledge-subscription-order-test",
        method: "browser-session-cookie",
        scopes,
      },
      serverBrowser,
      () => Effect.void,
      { secretReferences: true },
    ).pipe(Layer.provide(services), Layer.merge(RpcAuthorization.layer(scopes)));

    yield* Effect.gen(function* () {
      const client = yield* RpcTest.makeClient(projectKnowledgeRpcs);
      const events = yield* Queue.unbounded<ProjectKnowledgeSummary>();
      const fiber = yield* client[WS_METHODS.projectKnowledgeSubscribe]({
        projectId: watchedId,
      }).pipe(
        Stream.tap((event) => Queue.offer(events, event)),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      const first = yield* Queue.take(events);
      assert.equal(subscribedAtFirstRead, true);
      const second = yield* Queue.take(events);
      assert.equal(second.revision, first.revision + 1);
      const collected = yield* Fiber.join(fiber);
      assert.lengthOf([...collected], 2);
    }).pipe(Effect.provide(rpcLayer));
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.fresh(layerConfigSources),
        Layer.mock(PreviewAutomationBroker.PreviewAutomationBroker)({}),
        Layer.mock(ServerBrowser.ServerBrowser)({}),
      ),
    ),
  ),
);

it.effect("a git action that fails partway still refreshes the repository status", () =>
  Effect.gen(function* () {
    const failure = new GitManagerError({ operation: "test", cwd: "/repo", detail: "push failed" });
    const refreshFailure = new GitManagerError({
      operation: "refresh",
      cwd: "/repo",
      detail: "refresh failed",
    });
    const refreshed = yield* Deferred.make<string>();
    const exit = yield* Ws.runGitStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        gitWorkflow: { runStackedAction: () => Effect.fail(failure) },
        refreshStatus: (cwd) =>
          Ws.refreshGitStatus(
            {
              refreshStatus: (refreshCwd) =>
                Deferred.succeed(refreshed, refreshCwd).pipe(
                  Effect.andThen(Effect.fail(refreshFailure)),
                ),
            },
            cwd,
          ),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.void,
      },
    ).pipe(Stream.runDrain, Effect.exit);
    assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, failure);
    assert.equal(yield* Deferred.await(refreshed), "/repo");
  }),
);

it.effect("stopping a Git stream interrupts the push and refreshes after cleanup", () =>
  Effect.gen(function* () {
    const pushing = yield* Deferred.make<void>();
    const events: string[] = [];
    const push = Deferred.succeed(pushing, undefined).pipe(
      Effect.andThen(Effect.never),
      Effect.onInterrupt(() => Effect.sync(() => events.push("interrupted"))),
    );
    const fiber = yield* Ws.runGitStackedActionStream(
      { actionId: "action", cwd: "/repo", action: "commit_push" },
      {
        gitWorkflow: { runStackedAction: () => push },
        refreshStatus: (cwd) => Effect.sync(() => void events.push(cwd)),
        beforeCheckout: Effect.void,
        onSuccess: () => Effect.sync(() => void events.push("success")),
      },
    ).pipe(Stream.runDrain, Effect.forkChild);
    yield* Deferred.await(pushing);
    yield* Fiber.interrupt(fiber);
    assert.deepEqual(events, ["interrupted", "/repo"]);
  }),
);

// Pruned history cannot be replayed: a cursor below the boundary must resync from a snapshot,
// or, for a shell client that loads it over HTTP, be told to without the server building one.
it.effect.each([
  { scope: "thread", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: false },
  { scope: "shell", httpSnapshotFallback: true },
] as const)(
  "$scope resume from a cursor below the pruned boundary (HTTP fallback: $httpSnapshotFallback)",
  ({ scope, httpSnapshotFallback }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:pruned");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`pruned:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:pruned", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      const subscription = Effect.gen(function* () {
        const items: ReadonlyArray<unknown> =
          scope === "thread"
            ? yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence }),
              )
            : yield* Stream.runCollect(
                yield* subscribeOrchestrationV2Shell({
                  afterSequence: first!.sequence,
                  ...(httpSnapshotFallback ? { httpSnapshotFallback: true as const } : {}),
                }),
              );
        return items;
      });
      const exit = yield* subscription.pipe(
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.die("replay"),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
        Effect.exit,
      );
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        httpSnapshotFallback ? [{ kind: "snapshot-required" }] : "snapshot",
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("thread resume replays a deleted thread's deletion and nothing recorded before it", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = "2026-10-13T00:00:00.000Z";
    const threadId = ThreadId.make("thread:deleted-resume");
    const insert = (version: number, type: string, payload: object) => sql`
      INSERT INTO orchestration_events (
        event_id, aggregate_kind, stream_id, stream_version, event_type,
        occurred_at, actor_kind, payload_json, metadata_json, application_event_version
      ) VALUES (
        ${`deleted-resume:${version}`}, 'thread', ${threadId}, ${version}, ${type},
        ${now}, 'server', ${JSON.stringify(payload)}, '{}', 2
      )
    `;
    const detached = { providerSessionId: "session:deleted-resume", detachedAt: now };
    yield* insert(0, "provider-session.detached", detached);
    yield* insert(1, "provider-session.detached", detached);
    yield* insert(2, "thread.deleted", {
      createdBy: "user",
      creationSource: "web",
      id: threadId,
      projectId: "project:deleted-resume",
      title: "Deleted",
      providerInstanceId: "codex",
      modelSelection: { instanceId: "codex", model: "default" },
      runtimeMode: "approval-required",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      deletedAt: now,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
    });

    const items = yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: 0 }).pipe(
      Effect.flatMap(Stream.runCollect),
      provideServiceOverride(ThreadManagement.ThreadManagementService, {
        ensureLegacyTranscript: () => Effect.void,
        streamStoredEventsFrom: () => Stream.empty,
      }),
    );
    assert.deepEqual(
      Array.from(items).map((item) => item.kind === "event" && item.event.type),
      ["thread.deleted"],
    );
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect("subscribeOrchestrationV2Thread emits text-deltas only when opted in", () =>
  Effect.gen(function* () {
    const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
    const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
    const threadId = ThreadId.make("thread:text-deltas-opt-in");
    const messageId = MessageId.make("message:text-deltas");
    const itemId = TurnItemId.make("item:text-deltas");
    const stored = (
      sequence: number,
      event: Omit<OrchestrationV2DomainEvent, "id" | "threadId">,
    ): OrchestrationV2StoredEvent => ({
      sequence,
      commandId: null,
      event: {
        id: EventId.make(`delta:${sequence}`),
        threadId,
        ...event,
      } as OrchestrationV2DomainEvent,
    });
    const makeMessage = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
      id: messageId,
      threadId,
      runId: null,
      nodeId: null,
      role: "assistant" as const,
      text,
      attachments: [],
      streaming,
      createdBy: "agent" as const,
      creationSource: "provider" as const,
      createdAt: now,
      updatedAt,
    });
    const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
      id: itemId,
      type: "assistant_message" as const,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 1,
      status: streaming ? ("running" as const) : ("completed" as const),
      title: null,
      startedAt: now,
      completedAt: streaming ? null : updatedAt,
      updatedAt,
      messageId,
      text,
      streaming,
    });
    const makeToolItem = (id: string, ordinal: number) => ({
      id: TurnItemId.make(id),
      type: "command_execution" as const,
      threadId,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal,
      status: "completed" as const,
      title: "Check",
      input: "pwd",
      exitCode: 0,
      startedAt: now,
      completedAt: now,
      updatedAt: now,
    });
    const liveEvents: ReadonlyArray<OrchestrationV2StoredEvent> = [
      stored(1, {
        type: "message.updated",
        occurredAt: now,
        payload: makeMessage("Hel", true, now),
      }),
      stored(2, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeReplyItem("Hel", true, now),
      }),
      // Non-coalescible completed tool flushes each streaming pair immediately without timers.
      stored(3, {
        type: "turn-item.updated",
        occurredAt: now,
        payload: makeToolItem("item:tool-1", 2),
      }),
      stored(4, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello", true, later),
      }),
      stored(5, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello", true, later),
      }),
      stored(6, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeToolItem("item:tool-2", 3),
      }),
      stored(7, {
        type: "message.updated",
        occurredAt: later,
        payload: makeMessage("Hello!", false, later),
      }),
      stored(8, {
        type: "turn-item.updated",
        occurredAt: later,
        payload: makeReplyItem("Hello!", false, later),
      }),
    ];
    const collect = (acceptTextDeltas: boolean) =>
      subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        acceptDedupedBodies: true,
        ...(acceptTextDeltas ? { acceptTextDeltas: true } : {}),
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: () => Stream.fromIterable(liveEvents),
        }),
      );

    const legacyItems = yield* collect(false);
    const deltaItems = yield* collect(true);

    assert.deepEqual(
      legacyItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      liveEvents.map((event) => ["event" as const, event.sequence]),
    );
    assert.deepEqual(
      deltaItems.map((item) => [item.kind, "sequence" in item ? item.sequence : null]),
      [
        ["event", 1],
        ["event", 2],
        ["event", 3],
        ["text-delta", 5],
        ["event", 6],
        ["text-delta", 8],
      ],
    );
    assert.deepEqual(deltaItems[3], {
      kind: "text-delta",
      sequence: 5,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 3,
      chunk: "lo",
      occurredAt: later,
    });
    assert.deepEqual(deltaItems[5], {
      kind: "text-delta",
      sequence: 8,
      target: "message",
      id: messageId,
      mirrorItemId: itemId,
      offset: 5,
      chunk: "!",
      occurredAt: later,
      done: true,
    });
  }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "settled reasoning keeps its final chunk as a delta before compaction, live and on replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const later = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const threadId = ThreadId.make("thread:reasoning-compact-delta");
      const itemId = TurnItemId.make("item:reasoning-compact-delta");
      // Longer than the compaction threshold, so the settled body would become a preview.
      const streamedText = "Reasoning step that keeps going. ".repeat(10);
      const reasoning = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: itemId,
        type: "reasoning" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: now,
        completedAt: streaming ? null : updatedAt,
        updatedAt,
        text,
        streaming,
      });
      const events = [
        { occurredAt: now, payload: reasoning(streamedText, true, now) },
        { occurredAt: later, payload: reasoning(`${streamedText}Final tail.`, false, later) },
      ];
      const subscribe = (live: ReadonlyArray<OrchestrationV2StoredEvent>) =>
        subscribeOrchestrationV2Thread({
          threadId,
          afterSequence: 0,
          acceptDedupedBodies: true,
          acceptTextDeltas: true,
          acceptCompactItemBodies: true,
        }).pipe(
          Effect.flatMap(Stream.runCollect),
          Effect.map((items) => Array.from(items)),
          provideServiceOverride(ThreadManagement.ThreadManagementService, {
            ensureLegacyTranscript: () => Effect.void,
            streamStoredEventsFrom: () => Stream.fromIterable(live),
          }),
        );
      const finalDelta = (sequence: number) => ({
        kind: "text-delta" as const,
        sequence,
        target: "turn-item" as const,
        id: itemId,
        offset: streamedText.length,
        chunk: "Final tail.",
        occurredAt: later,
        done: true as const,
      });

      const liveItems = yield* subscribe(
        events.map((event, index) => ({
          sequence: index + 1,
          commandId: null,
          event: {
            id: EventId.make(`reasoning-delta:${index}`),
            threadId,
            type: "turn-item.updated" as const,
            ...event,
          },
        })),
      );
      assert.deepEqual(liveItems.at(-1), finalDelta(2));

      let lastSequence = 0;
      for (const [version, event] of events.entries()) {
        const [row] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`reasoning-replay:${version}`}, 'thread', ${threadId}, ${version}, 'turn-item.updated',
          ${DateTime.formatIso(event.occurredAt)}, 'server',
          ${JSON.stringify(event.payload)}, '{}', 2
        ) RETURNING sequence
      `;
        lastSequence = row!.sequence;
      }
      const replayItems = yield* subscribe([]);
      assert.deepEqual(replayItems.at(-1), finalDelta(lastSequence));
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

it.effect(
  "mid-turn socket drop and afterSequence resume with text-deltas matches legacy projection",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const t0 = DateTime.makeUnsafe("2026-10-13T00:00:00.000Z");
      const t1 = DateTime.makeUnsafe("2026-10-13T00:00:01.000Z");
      const t2 = DateTime.makeUnsafe("2026-10-13T00:00:02.000Z");
      const kcode = DateTime.makeUnsafe("2026-10-13T00:00:03.000Z");
      const t4 = DateTime.makeUnsafe("2026-10-13T00:00:04.000Z");
      const threadId = ThreadId.make("thread:text-deltas-resume");
      const projectId = ProjectId.make("project:text-deltas-resume");
      const messageId = MessageId.make("message:text-deltas-resume");
      const itemId = TurnItemId.make("item:text-deltas-resume");
      const makeMessage = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "assistant" as const,
        text,
        attachments: [],
        streaming,
        createdBy: "agent" as const,
        creationSource: "provider" as const,
        createdAt: t0,
        updatedAt,
      });
      const makeReplyItem = (text: string, streaming: boolean, updatedAt: DateTime.Utc) => ({
        id: itemId,
        type: "assistant_message" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: streaming ? ("running" as const) : ("completed" as const),
        title: null,
        startedAt: t0,
        completedAt: streaming ? null : updatedAt,
        updatedAt,
        messageId,
        text,
        streaming,
      });
      const makeToolItem = (id: string, ordinal: number, updatedAt: DateTime.Utc) => ({
        id: TurnItemId.make(id),
        type: "command_execution" as const,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed" as const,
        title: `Check ${ordinal}`,
        input: "pwd",
        exitCode: 0,
        startedAt: updatedAt,
        completedAt: updatedAt,
        updatedAt,
      });

      let streamVersion = 0;
      const persistEvent = (
        event:
          | {
              readonly type: "message.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeMessage>;
            }
          | {
              readonly type: "turn-item.updated";
              readonly occurredAt: DateTime.Utc;
              readonly payload: ReturnType<typeof makeReplyItem> | ReturnType<typeof makeToolItem>;
            },
      ) =>
        Effect.gen(function* () {
          const version = streamVersion++;
          const eventId = EventId.make(`resume-delta:${version}`);
          const [row] = yield* sql<{ sequence: number }>`
            INSERT INTO orchestration_events (
              event_id, aggregate_kind, stream_id, stream_version, event_type,
              occurred_at, actor_kind, payload_json, metadata_json, application_event_version
            ) VALUES (
              ${eventId}, 'thread', ${threadId}, ${version}, ${event.type},
              ${DateTime.formatIso(event.occurredAt)}, 'server',
              ${JSON.stringify(event.payload)}, '{}', 2
            ) RETURNING sequence
          `;
          return row!.sequence;
        });

      // Pre-drop turn: seq 1-3 already persisted, seq 4-5 arrive live as a fused text-delta before drop.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t0,
        payload: makeMessage("Hel", true, t0),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeReplyItem("Hel", true, t0),
      });
      const initialHighWater = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t0,
        payload: makeToolItem("item:resume-tool-1", 2, t0),
      });
      const preDropLive: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: initialHighWater + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:3"),
            threadId,
            type: "message.updated",
            occurredAt: t1,
            payload: makeMessage("Hello", true, t1),
          },
        },
        {
          sequence: initialHighWater + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:4"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t1,
            payload: makeReplyItem("Hello", true, t1),
          },
        },
      ];

      const provideLiveTailService = (
        events: ReadonlyArray<OrchestrationV2StoredEvent>,
        onAfterSequence?: (afterSequence: number | undefined) => void,
      ) =>
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          streamStoredEventsFrom: (input) => {
            onAfterSequence?.(input?.afterSequence);
            const afterSequence = input?.afterSequence ?? 0;
            return Stream.fromIterable(events.filter((event) => event.sequence > afterSequence));
          },
        });

      let preDropTailAfterSequence: number | undefined;
      const preDropItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(preDropLive, (afterSequence) => {
          preDropTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(preDropTailAfterSequence, initialHighWater);

      // Persist the two pre-drop live events plus missed mid-turn events recorded while disconnected.
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t1,
        payload: makeMessage("Hello", true, t1),
      });
      const dropSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t1,
        payload: makeReplyItem("Hello", true, t1),
      });
      assert.equal(dropSequence, initialHighWater + 2);
      yield* persistEvent({
        type: "message.updated",
        occurredAt: t2,
        payload: makeMessage("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeReplyItem("Hello, ", true, t2),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: t2,
        payload: makeToolItem("item:resume-tool-2", 3, t2),
      });
      yield* persistEvent({
        type: "message.updated",
        occurredAt: kcode,
        payload: makeMessage("Hello, world", true, kcode),
      });
      yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: kcode,
        payload: makeReplyItem("Hello, world", true, kcode),
      });
      const replayEndSequence = yield* persistEvent({
        type: "turn-item.updated",
        occurredAt: kcode,
        payload: makeToolItem("item:resume-tool-3", 4, kcode),
      });

      // Live tail events arriving after resume completes the turn.
      const liveTail: ReadonlyArray<OrchestrationV2StoredEvent> = [
        {
          sequence: replayEndSequence + 1,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-msg"),
            threadId,
            type: "message.updated",
            occurredAt: t4,
            payload: makeMessage("Hello, world!", false, t4),
          },
        },
        {
          sequence: replayEndSequence + 2,
          commandId: null,
          event: {
            id: EventId.make("resume-delta:live-item"),
            threadId,
            type: "turn-item.updated",
            occurredAt: t4,
            payload: makeReplyItem("Hello, world!", false, t4),
          },
        },
      ];

      let resumedTailAfterSequence: number | undefined;
      const resumedItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: dropSequence,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
        acceptTextDeltas: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(liveTail, (afterSequence) => {
          resumedTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(resumedTailAfterSequence, replayEndSequence);

      // Unbroken legacy non-delta stream over the exact same sequence of events.
      let legacyTailAfterSequence: number | undefined;
      const legacyItems = yield* subscribeOrchestrationV2Thread({
        threadId,
        afterSequence: 0,
        requestCompletionMarker: true,
        acceptDedupedBodies: true,
      }).pipe(
        Effect.flatMap(Stream.runCollect),
        Effect.map((items) => Array.from(items)),
        provideLiveTailService(liveTail, (afterSequence) => {
          legacyTailAfterSequence = afterSequence;
        }),
      );
      assert.equal(legacyTailAfterSequence, replayEndSequence);

      const codec = Schema.toCodecJson(OrchestrationV2ThreadStreamItem);
      const wireRoundTrip = (items: ReadonlyArray<OrchestrationV2ThreadStreamItem>) =>
        items.map((item) =>
          Schema.decodeSync(codec)(JSON.parse(JSON.stringify(Schema.encodeSync(codec)(item)))),
        );

      const initialProjection = makeEmptyThreadProjection(
        makeTestAppThread({
          id: threadId,
          projectId,
          title: "Resume delta test",
          createdAt: t0,
          updatedAt: t0,
        }),
      );
      const seed = applyThreadStreamItem(initialThreadStreamState, {
        kind: "snapshot",
        snapshotSequence: 0,
        projection: initialProjection,
      });

      const afterDrop = wireRoundTrip(preDropItems).reduce(applyThreadStreamItem, seed);
      const preDropSyncIndex = preDropItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(preDropSyncIndex, 0);
      assert.equal(afterDrop.sequence, dropSequence);
      assert.isTrue(
        preDropItems
          .slice(preDropSyncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.sequence === dropSequence),
      );

      const afterResume = wireRoundTrip(resumedItems).reduce(applyThreadStreamItem, afterDrop);
      const legacyFinal = wireRoundTrip(legacyItems).reduce(applyThreadStreamItem, seed);

      assert.isTrue(legacyItems.every((item) => item.kind !== "text-delta"));
      const syncIndex = resumedItems.findIndex((item) => item.kind === "synchronized");
      assert.isAbove(syncIndex, 0);
      assert.isTrue(resumedItems.slice(0, syncIndex).some((item) => item.kind === "text-delta"));
      assert.isTrue(
        resumedItems
          .slice(syncIndex + 1)
          .some((item) => item.kind === "text-delta" && item.target === "message" && item.done),
      );
      assert.equal(afterResume.sequence, replayEndSequence + 2);
      assert.deepEqual(afterResume.projection, legacyFinal.projection);
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A prune pass can delete replayed rows after the boundary check; the read must not be trusted.
it.effect.each(["thread", "shell"] as const)(
  "%s resume loads a snapshot when pruning advances during the replay read",
  (scope) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:prune-race");
      const insert = (version: number) => sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          ${`prune-race:${version}`}, 'thread', ${threadId}, ${version}, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:race", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      const [first] = yield* insert(0);
      const [second] = yield* insert(1);
      yield* insert(2);

      const readStarted = yield* Deferred.make<void>();
      const releaseRead = yield* Deferred.make<void>();
      let gated = false;
      const gateReplayRead: Statement.Transformer = (statement) => {
        const [query] = statement.compile();
        // The paged replay read (readApplicationRows), not the stats or high-water queries.
        if (!gated && /^\s*SELECT\s+sequence,\s+event_id,/.test(query)) {
          gated = true;
          return Deferred.succeed(readStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseRead)),
            Effect.as(statement),
          );
        }
        return Effect.succeed(statement);
      };
      const subscription = Effect.gen(function* () {
        const stream =
          scope === "thread"
            ? yield* subscribeOrchestrationV2Thread({ threadId, afterSequence: first!.sequence })
            : yield* subscribeOrchestrationV2Shell({
                afterSequence: first!.sequence,
                requestCompletionMarker: true,
              });
        return stream;
      }).pipe(
        Effect.provideService(Statement.CurrentTransformer, gateReplayRead),
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                }),
              ),
            ),
          ),
        Effect.exit,
        Effect.forkChild,
      );
      const fiber = yield* subscription;
      yield* Deferred.await(readStarted);
      // A pass publishes its boundary, then deletes the rows it covers.
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${second!.sequence}, ${now})
      `;
      yield* sql`DELETE FROM orchestration_events WHERE sequence = ${second!.sequence}`;
      yield* Deferred.succeed(releaseRead, undefined);
      const exit = yield* Fiber.join(fiber);
      assert.deepEqual(Exit.isFailure(exit) ? Cause.squash(exit.cause) : exit, "snapshot");
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

// A cursor at the high-water missed nothing, even below the boundary; resuming must not resend
// a snapshot. The shell cases are a client that just loaded the HTTP snapshot of a pruned
// database: it gets the marker, and the project identities only when it does not name them.
it.effect.each([
  { scope: "thread", knowsIdentities: false, isRepository: true, kinds: [] },
  {
    scope: "shell",
    knowsIdentities: false,
    isRepository: true,
    kinds: ["snapshot", "synchronized"],
  },
  { scope: "shell", knowsIdentities: true, isRepository: true, kinds: ["synchronized"] },
  // The client keeps a cached identity over an absent one, so "resolved to none" still goes out.
  {
    scope: "shell",
    knowsIdentities: true,
    isRepository: false,
    kinds: ["snapshot", "synchronized"],
  },
] as const)(
  "$scope resume at its own high-water below the pruned boundary skips the snapshot (knows identities: $knowsIdentities, repository: $isRepository)",
  ({ scope, knowsIdentities, isRepository, kinds }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const now = "2026-10-13T00:00:00.000Z";
      const threadId = ThreadId.make("thread:idle");
      const [last] = yield* sql<{ sequence: number }>`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type,
          occurred_at, actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (
          'idle:0', 'thread', ${threadId}, 0, 'provider-session.detached',
          ${now}, 'server', ${JSON.stringify({ providerSessionId: "session:idle", detachedAt: now })},
          '{}', 2
        ) RETURNING sequence
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_metadata (
          projection_name, schema_version, last_sequence, updated_at
        ) VALUES (${OrchestrationEventStore.EVENT_LOG_PRUNED_THROUGH}, 2, ${last!.sequence + 10}, ${now})
      `;
      const identity = isRepository
        ? ({
            canonicalKey: "github.com/kcode/idle",
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: "git@github.com:kcode/idle",
            },
          } as const)
        : null;
      const project = makeTestProjectShell({
        id: ProjectId.make("project:idle"),
        title: "Idle",
        workspaceRoot: "/tmp/idle",
        createdAt: now,
        updatedAt: now,
      });
      const subscription = Effect.gen(function* () {
        if (scope === "thread") {
          return yield* subscribeOrchestrationV2Thread({
            threadId,
            afterSequence: last!.sequence,
          }).pipe(Effect.as([]));
        }
        const events = yield* OrchestrationEventStore.OrchestrationEventStore;
        const stream = yield* subscribeOrchestrationV2Shell({
          afterSequence: last!.sequence,
          requestCompletionMarker: true,
          ...(knowsIdentities
            ? {
                knownProjectIdentities: projectIdentitiesDigest([
                  { ...project, repositoryIdentity: identity },
                ]),
              }
            : {}),
        }).pipe(
          Effect.provideService(OrchestrationEventStore.OrchestrationEventStore, {
            ...events,
            readApplicationEvents: () => Stream.die("A cursor at the head has no events to replay"),
          }),
        );
        return yield* stream.pipe(
          Stream.takeUntil((item) => item.kind === "synchronized"),
          Stream.map((item) => item.kind),
          Stream.runCollect,
        );
      });
      const exit = yield* subscription.pipe(
        provideServiceOverride(ThreadManagement.ThreadManagementService, {
          ensureLegacyTranscript: () => Effect.void,
          getThreadSnapshot: () => Effect.die("snapshot"),
          listActiveShellIndex: () => Effect.die("snapshot"),
          readShellSnapshot: () => Effect.die("snapshot"),
          listActiveSubagentThreadIds: () => Effect.succeed([]),
          streamStoredEventsFrom: () => Stream.empty,
        }),
        provideServiceOverride(ProjectStore.ProjectStoreV2, {
          listShells: () => Effect.succeed([project]),
        }),
        (effect) =>
          PubSub.unbounded<ProjectEnrichment.ProjectEnrichmentChange>().pipe(
            Effect.flatMap((changes) =>
              effect.pipe(
                provideServiceOverride(ProjectEnrichment.ProjectEnrichmentService, {
                  subscribeChanges: PubSub.subscribe(changes),
                  getAvailable: () =>
                    Effect.succeed({
                      repositoryIdentity: identity,
                      faviconPath: null,
                      repositoryIdentityResolved: true,
                    }),
                }),
              ),
            ),
          ),
        Effect.exit,
      );
      // A snapshot load dies with "snapshot", so success means the resume replayed nothing.
      assert.deepEqual(
        Exit.isFailure(exit) ? Cause.squash(exit.cause) : Array.from(exit.value),
        kinds,
      );
    }).pipe(Effect.scoped, Effect.provide(ReplayTestLayer)),
);

const decodeWireThreadFamily = Schema.decodeUnknownEffect(
  Schema.toCodecJson(OrchestrationV2ThreadFamily),
);

const seedOmittableShellThread = Effect.fn("test.seedOmittableShellThread")(function* (input: {
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly instanceId: ProviderInstanceId;
  readonly parentThreadId?: ThreadId | null;
  readonly rootThreadId?: ThreadId;
  readonly worktreePath?: string | null;
  readonly archived?: boolean;
  readonly deleted?: boolean;
}) {
  const sink = yield* EventSink.EventSinkV2;
  const now = DateTime.makeUnsafe("2026-10-23T00:00:00.000Z");
  const parentThreadId = input.parentThreadId ?? null;
  const baseThread = makeTestAppThread({
    id: input.id,
    projectId: input.projectId,
    title: `Thread ${input.id}`,
    providerInstanceId: input.instanceId,
    modelSelection: { instanceId: input.instanceId, model: "gpt-5.4" },
    runtimeMode: "full-access",
    worktreePath: input.worktreePath ?? null,
    lineage: {
      parentThreadId,
      relationshipToParent: parentThreadId === null ? null : "subagent",
      rootThreadId: input.rootThreadId ?? input.id,
    },
    createdAt: now,
    updatedAt: now,
  });
  const events: Array<OrchestrationV2DomainEvent> = [
    {
      id: EventId.make(`${input.id}:created`),
      type: "thread.created",
      threadId: input.id,
      occurredAt: now,
      payload: baseThread,
    },
  ];
  if (input.archived === true) {
    events.push({
      id: EventId.make(`${input.id}:archived`),
      type: "thread.archived",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, archivedAt: now },
    });
  }
  if (input.deleted === true) {
    events.push({
      id: EventId.make(`${input.id}:deleted`),
      type: "thread.deleted",
      threadId: input.id,
      occurredAt: now,
      payload: { ...baseThread, deletedAt: now },
    });
  }
  yield* sink.write({ events });
});

// Serves getThreadFamily through RpcServer JSON wire serialization against real SQLite stores.
const makeOmittableShellWireCaller = Effect.fn("test.makeOmittableShellWireCaller")(function* () {
  const scopes = [AuthOrchestrationReadScope];
  const responses = yield* Queue.unbounded<RpcMessage.FromServerEncoded>();
  const receive = yield* Deferred.make<Parameters<RpcServer.Protocol["Service"]["run"]>[0]>();
  const protocol = yield* RpcServer.Protocol.make((write) =>
    Effect.gen(function* () {
      yield* Deferred.succeed(receive, write);
      const serialization = yield* RpcSerialization.RpcSerialization;
      return {
        disconnects: yield* Queue.unbounded<number>(),
        send: (_clientId, response) => Queue.offer(responses, response),
        end: () => Effect.void,
        clientIds: Effect.succeed(new Set([0])),
        initialMessage: Effect.succeedNone,
        supportsAck: true,
        supportsTransferables: false,
        supportsSpanPropagation: false,
        supportsNotifications: true,
        codecFor: serialization.codecFor,
      };
    }),
  ).pipe(Effect.provide(RpcSerialization.layerJson));

  yield* RpcServer.make(Ws.OrchestrationReadWsRpcGroup, WS_RPC_SERVER_OPTIONS).pipe(
    Effect.provide(
      Layer.mergeAll(
        Ws.layerOrchestrationReadWsRpc,
        RpcAuthorization.layer(scopes),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: undefined,
          surface: undefined,
        }),
      ),
    ),
    Effect.provideService(RpcServer.Protocol, protocol),
    Effect.forkScoped,
  );

  const write = yield* Deferred.await(receive);
  let nextRequestId = 1;
  return Effect.fn("test.callOmittableShellWire")(function* (
    tag: typeof ORCHESTRATION_V2_WS_METHODS.getThreadFamily,
    payload: unknown,
  ) {
    const id = String(nextRequestId++);
    yield* write(0, { _tag: "Request", id, tag, payload, headers: [] });
    const response = yield* Queue.take(responses);
    assert.strictEqual(response._tag, "Exit");
    if (response._tag !== "Exit") throw new Error(`Unexpected RPC response: ${response._tag}`);
    assert.strictEqual(response.exit._tag, "Success");
    if (response.exit._tag !== "Success") {
      throw new Error(`RPC ${tag} failed: ${JSON.stringify(response.exit)}`);
    }
    return response.exit.value;
  });
});

it.effect(
  "getThreadFamily with compactShell and compactIds encodes active family threads compactly and excludes archived ones",
  () =>
    Effect.gen(function* () {
      const projectId = ProjectId.make("project:family-compact");
      const instanceId = ProviderInstanceId.make("codex-family-instance");
      const rootId = ThreadId.make("thread:family-root");
      const activeChildId = ThreadId.make("thread:family-active-child");
      const archivedChildId = ThreadId.make("thread:family-archived-child");
      const unrelatedId = ThreadId.make("thread:unrelated-root");

      yield* seedOmittableShellThread({ id: rootId, projectId, instanceId });
      yield* seedOmittableShellThread({
        id: activeChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
      });
      yield* seedOmittableShellThread({
        id: archivedChildId,
        projectId,
        instanceId,
        parentThreadId: rootId,
        rootThreadId: rootId,
        archived: true,
      });
      yield* seedOmittableShellThread({ id: unrelatedId, projectId, instanceId });

      const call = yield* makeOmittableShellWireCaller();
      const plainWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: rootId,
      })) as Record<string, unknown>;
      const compactWire = (yield* call(ORCHESTRATION_V2_WS_METHODS.getThreadFamily, {
        threadId: activeChildId,
        compactShell: true,
        compactIds: true,
      })) as Record<string, unknown>;

      assert.isUndefined(plainWire.compactShell);
      assert.isUndefined(plainWire.ids);
      assert.strictEqual(compactWire.compactShell, true);
      assert.isTrue(Array.isArray(compactWire.ids));
      const ids = compactWire.ids as ReadonlyArray<string>;
      assert.isTrue(ids.includes(projectId));
      assert.isTrue(ids.includes(rootId));
      assert.isTrue(ids.includes(instanceId));
      assert.isTrue(ids.includes("gpt-5.4"));
      const compactRows = compactWire.threads as ReadonlyArray<Record<string, unknown>>;
      assert.strictEqual(compactRows.length, 2);
      for (const row of compactRows) {
        assert.isFalse("runtimeMode" in row);
        assert.isFalse("interactionMode" in row);
        assert.isFalse("providerInstanceId" in row);
        assert.isFalse("archivedAt" in row);
        assert.strictEqual(typeof row.projectId, "number");
      }
      assert.isBelow(JSON.stringify(compactWire).length, JSON.stringify(plainWire).length);

      const plainDecoded = yield* decodeWireThreadFamily(plainWire);
      const compactDecoded = yield* decodeWireThreadFamily(compactWire);
      assert.deepEqual(compactDecoded, plainDecoded);
      assert.deepEqual(
        compactDecoded.threads.map((thread) => thread.id).toSorted(),
        [activeChildId, rootId].toSorted(),
      );
    }).pipe(Effect.provide(Layer.fresh(ReplayTestLayer)), Effect.scoped),
);

const serverConfigEventJsonCodec = Schema.toCodecJson(ServerConfigStreamEvent);
const encodeServerConfigEventJson = Schema.encodeSync(serverConfigEventJsonCodec);
const decodeServerConfigEventJson = Schema.decodeUnknownSync(serverConfigEventJsonCodec);
const serverSettingsUpdateResultJsonCodec = Schema.toCodecJson(ServerSettingsUpdateResult);
const encodeServerSettingsUpdateResultJson = Schema.encodeSync(serverSettingsUpdateResultJsonCodec);
const decodeServerSettingsUpdateResultJson = Schema.decodeUnknownSync(
  serverSettingsUpdateResultJsonCodec,
);

const compactConfigRpcs = pickWsRpcs([
  WS_METHODS.subscribeServerConfig,
  WS_METHODS.serverUpdateSettings,
  WS_METHODS.serverUpsertKeybinding,
]);
type CompactConfigRpcError = Rpc.ErrorExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;
type CompactConfigRpcSuccess = Rpc.SuccessExit<RpcGroup.Rpcs<typeof compactConfigRpcs>>;

const takeSettingsUpdateReply = (
  unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
) =>
  Queue.take(unaryReplies).pipe(
    Effect.flatMap(([, value]) =>
      value === undefined || "keybindings" in value
        ? Effect.die("Expected serverUpdateSettings reply")
        : Effect.succeed(value),
    ),
  );

const takeKeybindingReply = (
  unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
) =>
  Queue.take(unaryReplies).pipe(
    Effect.flatMap(([, value]) =>
      value !== undefined && "keybindings" in value
        ? Effect.succeed(value)
        : Effect.die("Expected keybinding mutation reply"),
    ),
  );

const makeCompactConfigResponseHandler =
  (
    streamQueues: ReadonlyMap<
      RpcMessage.RequestId,
      Queue.Queue<ServerConfigStreamEvent, CompactConfigRpcError>
    >,
    unaryReplies: Queue.Queue<readonly [string, CompactConfigRpcSuccess], CompactConfigRpcError>,
  ) =>
  (
    response: RpcMessage.FromServer<RpcGroup.Rpcs<typeof compactConfigRpcs>>,
  ): Effect.Effect<void> => {
    if (response._tag === "Chunk") {
      const target = streamQueues.get(response.requestId);
      return target
        ? Effect.forEach(
            response.values,
            (event) => Queue.offer(target, event as ServerConfigStreamEvent),
            { discard: true },
          )
        : Effect.void;
    }
    if (response._tag === "Exit") {
      const streamTarget = streamQueues.get(response.requestId);
      if (streamTarget) {
        return response.exit._tag === "Failure"
          ? Queue.failCause(streamTarget, response.exit.cause).pipe(Effect.asVoid)
          : Queue.failCause(
              streamTarget,
              Cause.die(`Subscription ${String(response.requestId)} ended unexpectedly`),
            ).pipe(Effect.asVoid);
      }
      return response.exit._tag === "Success"
        ? Queue.offer(unaryReplies, [String(response.requestId), response.exit.value]).pipe(
            Effect.asVoid,
          )
        : Queue.failCause(unaryReplies, response.exit.cause).pipe(Effect.asVoid);
    }
    if (response._tag === "Defect") {
      const cause = Cause.die(response.defect);
      return Effect.forEach(streamQueues.values(), (queue) => Queue.failCause(queue, cause), {
        discard: true,
      }).pipe(Effect.andThen(Queue.failCause(unaryReplies, cause)), Effect.asVoid);
    }
    return Effect.void;
  };

it.effect(
  "compact ServerConfig cuts bootstrap and settings-edit RX bytes while keeping exact parity with legacy clients",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const claudeOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          description: "Controls reasoning depth and response latency.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
            { id: "max", label: "Max" },
          ],
        },
        {
          id: "fastMode",
          label: "Fast mode",
          type: "boolean",
          currentValue: false,
          description: "Use lower-latency routing when available.",
        },
        {
          id: "contextWindow",
          label: "Context window",
          type: "select",
          currentValue: "200k",
          options: [
            { id: "200k", label: "200K", isDefault: true },
            { id: "1m", label: "1M" },
          ],
        },
      ];
      const codexOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "reasoningEffort",
          label: "Reasoning effort",
          type: "select",
          currentValue: "medium",
          description: "Controls Codex reasoning token budget.",
          options: [
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
            { id: "xhigh", label: "Extra high" },
          ],
        },
        {
          id: "serviceTier",
          label: "Service tier",
          type: "select",
          currentValue: "default",
          options: [
            { id: "default", label: "Default", isDefault: true },
            { id: "fast", label: "Fast" },
          ],
        },
      ];
      const antigravityOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "thought_level",
          label: "Thinking level",
          type: "select",
          currentValue: "medium",
          description: "Controls thinking budget for Antigravity models.",
          options: [
            { id: "minimal", label: "Minimal" },
            { id: "low", label: "Low" },
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
        },
      ];

      const makeProvider = (
        instanceId: string,
        driver: string,
        count: number,
        optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
        checkedAt = "2026-11-01T00:00:00.000Z",
      ): ServerProvider => ({
        instanceId: ProviderInstanceId.make(instanceId),
        driver: ProviderDriverKind.make(driver),
        enabled: true,
        installed: true,
        version: "1.0.0",
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt,
        models: Array.from({ length: count }, (_, index) => ({
          slug: `${driver}-model-${index}`,
          name: `${driver} Model ${index}`,
          isCustom: false,
          capabilities: { optionDescriptors },
        })),
        slashCommands: [],
        skills: [],
      });

      const initialProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 10, claudeOptions),
        makeProvider("codex", "codex", 8, codexOptions),
        makeProvider("antigravity", "antigravity", 8, antigravityOptions),
      ];
      let currentProviders = initialProviders;
      const providerChanges = yield* PubSub.unbounded<ReadonlyArray<ServerProvider>>();
      const providerSubscribed = yield* Queue.unbounded<void>();
      const providerPulled = yield* Queue.unbounded<void>();
      const legacyEvents = yield* Queue.unbounded<ServerConfigStreamEvent, CompactConfigRpcError>();
      const compactEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const legacyRequestId = RpcMessage.RequestId("legacy-config");
      const compactRequestId = RpcMessage.RequestId("compact-config");
      const streamQueues = new Map([
        [legacyRequestId, legacyEvents],
        [compactRequestId, compactEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("compact-config-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.sync(() => currentProviders),
          streamChanges: Stream.unwrap(
            PubSub.subscribe(providerChanges).pipe(
              Effect.tap(() => Queue.offer(providerSubscribed, undefined)),
              Effect.map((subscription) =>
                Stream.fromSubscription(subscription).pipe(
                  Stream.tap(() => Queue.offer(providerPulled, undefined)),
                ),
              ),
            ),
          ),
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("compact-test", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: legacyRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {},
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: compactRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
          providerStatusDeltas: true,
        },
        headers: Headers.empty,
      });

      const legacyBootstrap = yield* Queue.take(legacyEvents);
      const compactBootstrap = yield* Queue.take(compactEvents);
      assert.equal(legacyBootstrap.type, "snapshot");
      assert.equal(compactBootstrap.type, "compactSnapshot");
      if (legacyBootstrap.type !== "snapshot" || compactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Missing initial bootstrap snapshots");
      }

      const legacyBootstrapWire = JSON.stringify(encodeServerConfigEventJson(legacyBootstrap));
      const compactBootstrapWire = JSON.stringify(encodeServerConfigEventJson(compactBootstrap));
      const decodedCompactBootstrap = decodeServerConfigEventJson(JSON.parse(compactBootstrapWire));
      assert.equal(decodedCompactBootstrap.type, "compactSnapshot");
      if (decodedCompactBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected compactSnapshot after wire round-trip");
      }
      assert.deepEqual(decodedCompactBootstrap.config.keybindings, []);
      assert.equal(decodedCompactBootstrap.config.keybindingsOverridesOnly, true);
      assert.equal(
        Object.keys(decodedCompactBootstrap.config.modelCapabilityProfiles ?? {}).length,
        3,
      );
      assert.isDefined(decodedCompactBootstrap.config.sparseSettings);
      assert.equal(decodedCompactBootstrap.config.sparseSettings?.idleCompaction, "onReturn");
      assert.isAtMost(Object.keys(decodedCompactBootstrap.config.sparseSettings ?? {}).length, 3);

      const expandedBootstrap = {
        ...expandCompactServerConfig(decodedCompactBootstrap.config),
        keybindings: mergeWithDefaultKeybindings(decodedCompactBootstrap.config.keybindings),
      };
      const { serverTime: _expandedServerTime, ...expandedWithoutTime } = expandedBootstrap;
      const { serverTime: _legacyServerTime, ...legacyWithoutTime } = legacyBootstrap.config;
      assert.deepEqual(expandedWithoutTime, legacyWithoutTime);
      assert.isAtMost(
        Buffer.byteLength(compactBootstrapWire),
        Buffer.byteLength(legacyBootstrapWire) * 0.3,
      );

      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-legacy"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { defaultAutoPull: true } },
        headers: Headers.empty,
      });
      const legacyReplyValue = yield* takeSettingsUpdateReply(unaryReplies);
      const legacySettingsEvent = yield* Queue.take(legacyEvents);
      const compactSettingsEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-compact"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: SERVER_SETTINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const compactReplyValue = yield* takeSettingsUpdateReply(unaryReplies);
      const legacySettingsEvent2 = yield* Queue.take(legacyEvents);
      const compactSettingsEvent2 = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacySettingsEvent.type, "settingsUpdated");
      assert.equal(compactSettingsEvent.type, "settingsPatched");
      assert.equal(legacySettingsEvent2.type, "settingsUpdated");
      assert.equal(compactSettingsEvent2.type, "settingsPatched");
      if (
        legacySettingsEvent.type !== "settingsUpdated" ||
        compactSettingsEvent.type !== "settingsPatched" ||
        legacySettingsEvent2.type !== "settingsUpdated" ||
        compactSettingsEvent2.type !== "settingsPatched"
      ) {
        return yield* Effect.die("Expected settings update events");
      }

      const afterFirstPatch = applyServerSettingsWirePatch(
        expandedBootstrap.settings,
        compactSettingsEvent.payload,
      );
      assert.deepEqual(afterFirstPatch, legacySettingsEvent.payload.settings);
      const afterSecondPatch = applyServerSettingsWirePatch(
        afterFirstPatch,
        compactSettingsEvent2.payload,
      );
      assert.deepEqual(afterSecondPatch, legacySettingsEvent2.payload.settings);

      const legacyFirstReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacyReplyValue),
      );
      assert.isUndefined((JSON.parse(legacyFirstReplyWire) as Record<string, unknown>)._tag);
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(legacyFirstReplyWire)),
        legacySettingsEvent.payload.settings,
      );

      // Encode an unmarked full reply for the same second edit so the size ratio isolates compaction.
      const legacyReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(legacySettingsEvent2.payload.settings),
      );
      assert.isUndefined((JSON.parse(legacyReplyWire) as Record<string, unknown>)._tag);
      const compactReplyWire = JSON.stringify(
        encodeServerSettingsUpdateResultJson(compactReplyValue),
      );
      assert.deepEqual(
        decodeServerSettingsUpdateResultJson(JSON.parse(compactReplyWire)),
        legacySettingsEvent2.payload.settings,
      );

      const legacyEditRxBytes =
        Buffer.byteLength(legacyReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(legacySettingsEvent2)));
      const compactEditRxBytes =
        Buffer.byteLength(compactReplyWire) +
        Buffer.byteLength(JSON.stringify(encodeServerConfigEventJson(compactSettingsEvent2)));
      assert.isAtMost(compactEditRxBytes, legacyEditRxBytes * 0.25);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-kb"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+d",
          command: "diff.toggle",
          when: "false",
          replace: { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
          overridesOnly: true,
          keybindingsDefaultsDigest: KEYBINDINGS_DEFAULTS_DIGEST,
        },
        headers: Headers.empty,
      });
      const upsertReply = yield* takeKeybindingReply(unaryReplies);
      const legacyKbEvent = yield* Queue.take(legacyEvents);
      const compactKbEvent = yield* Queue.take(compactEvents);
      yield* server.write(0, { _tag: "Ack", requestId: legacyRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: compactRequestId });

      assert.equal(legacyKbEvent.type, "keybindingsUpdated");
      assert.equal(compactKbEvent.type, "keybindingsUpdated");
      if (
        legacyKbEvent.type !== "keybindingsUpdated" ||
        compactKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected keybindingsUpdated");
      }
      assert.equal(compactKbEvent.payload.keybindings.length, 1);
      assert.equal(compactKbEvent.payload.overridesOnly, true);
      assert.deepEqual(upsertReply.keybindings, compactKbEvent.payload.keybindings);
      assert.equal(upsertReply.overridesOnly, true);
      assert.equal(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.deepEqual(
        mergeWithDefaultKeybindings(compactKbEvent.payload.keybindings).filter(
          (rule) => rule.command === "diff.toggle",
        ),
        legacyKbEvent.payload.keybindings.filter((rule) => rule.command === "diff.toggle"),
      );

      yield* Queue.take(providerSubscribed);
      yield* Queue.take(providerSubscribed);
      const updatedProviders: ReadonlyArray<ServerProvider> = [
        makeProvider("claudeAgent", "claudeAgent", 11, claudeOptions, "2026-11-01T00:05:00.000Z"),
        initialProviders[1]!,
        initialProviders[2]!,
      ];
      currentProviders = updatedProviders;
      yield* PubSub.publish(providerChanges, updatedProviders);
      yield* Queue.take(providerPulled);
      yield* Queue.take(providerPulled);
      yield* TestClock.adjust("1 second");

      const legacyProviderEvent = yield* Queue.take(legacyEvents);
      const compactProviderEvent = yield* Queue.take(compactEvents);
      assert.equal(legacyProviderEvent.type, "providerStatuses");
      assert.equal(compactProviderEvent.type, "providerStatusDeltas");
      if (
        legacyProviderEvent.type !== "providerStatuses" ||
        compactProviderEvent.type !== "providerStatusDeltas"
      ) {
        return yield* Effect.die("Expected provider status events");
      }
      assert.isDefined(compactProviderEvent.payload.modelCapabilityProfiles);
      const expandedDeltaProviders = applyServerProviderDeltas(
        expandedBootstrap.providers,
        expandProviderModelCapabilities(
          compactProviderEvent.payload.providers,
          compactProviderEvent.payload.modelCapabilityProfiles,
        ),
      );
      assert.deepEqual(expandedDeltaProviders, legacyProviderEvent.payload.providers);

      yield* server.write(0, { _tag: "Interrupt", requestId: legacyRequestId, interruptors: [] });
      yield* server.write(0, { _tag: "Interrupt", requestId: compactRequestId, interruptors: [] });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources)), Effect.scoped),
);

it.effect(
  "falls back to full settings and keybindings when defaults digests are missing or mismatched",
  () =>
    Effect.gen(function* () {
      const keybindings = yield* Keybindings.Keybindings;
      yield* keybindings.syncDefaultKeybindingsOnStartup;

      const sharedOptions: ReadonlyArray<ProviderOptionDescriptor> = [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { id: "low", label: "Low" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
      ];
      const providers: ReadonlyArray<ServerProvider> = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          version: "1.0.0",
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt: "2026-11-01T00:00:00.000Z",
          models: [
            {
              slug: "claude-a",
              name: "Claude A",
              isCustom: false,
              capabilities: { optionDescriptors: sharedOptions },
            },
            {
              slug: "claude-b",
              name: "Claude B",
              isCustom: false,
              capabilities: { optionDescriptors: sharedOptions },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];

      const missingEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const mismatchedEvents = yield* Queue.unbounded<
        ServerConfigStreamEvent,
        CompactConfigRpcError
      >();
      const unaryReplies = yield* Queue.unbounded<
        readonly [string, CompactConfigRpcSuccess],
        CompactConfigRpcError
      >();
      const missingRequestId = RpcMessage.RequestId("missing-digest-config");
      const mismatchedRequestId = RpcMessage.RequestId("mismatched-digest-config");
      const streamQueues = new Map([
        [missingRequestId, missingEvents],
        [mismatchedRequestId, mismatchedEvents],
      ]);
      const scopes = [AuthOrchestrationReadScope, AuthSettingsWriteScope];
      const services = Layer.mergeAll(
        layerServerConfigRpcServices("digest-mismatch-test"),
        overrideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed(providers),
          streamChanges: Stream.never,
        }),
      );
      const server = yield* RpcServer.makeNoSerialization(compactConfigRpcs, {
        ...WS_RPC_SERVER_OPTIONS,
        onFromServer: makeCompactConfigResponseHandler(streamQueues, unaryReplies),
      }).pipe(
        Effect.provide(
          makeServerConfigRpcLayer("digest-mismatch", scopes).pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer(scopes)),
          ),
        ),
      );

      yield* server.write(0, {
        _tag: "Request",
        id: missingRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          sparseSettings: true,
        },
        headers: Headers.empty,
      });
      yield* server.write(0, {
        _tag: "Request",
        id: mismatchedRequestId,
        tag: WS_METHODS.subscribeServerConfig,
        payload: {
          keybindingsOverridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
          modelCapabilityProfiles: true,
          sparseSettings: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });

      const missingBootstrap = yield* Queue.take(missingEvents);
      const mismatchedBootstrap = yield* Queue.take(mismatchedEvents);
      assert.equal(missingBootstrap.type, "snapshot");
      assert.equal(mismatchedBootstrap.type, "compactSnapshot");
      if (missingBootstrap.type !== "snapshot" || mismatchedBootstrap.type !== "compactSnapshot") {
        return yield* Effect.die("Expected fallback bootstrap events");
      }
      assert.deepEqual(missingBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.deepEqual(mismatchedBootstrap.config.keybindings, DEFAULT_RESOLVED_KEYBINDINGS);
      assert.isUndefined(mismatchedBootstrap.config.keybindingsOverridesOnly);
      assert.isUndefined(mismatchedBootstrap.config.sparseSettings);
      assert.deepEqual(mismatchedBootstrap.config.settings, missingBootstrap.config.settings);
      assert.isDefined(mismatchedBootstrap.config.modelCapabilityProfiles);

      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-missing-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: { patch: { defaultAutoPull: true }, sparseResult: true },
        headers: Headers.empty,
      });
      const missingUpdateReply = yield* takeSettingsUpdateReply(unaryReplies);
      const missingSettingsEvent = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("update-mismatched-digest"),
        tag: WS_METHODS.serverUpdateSettings,
        payload: {
          patch: { enableProviderUpdateChecks: false },
          sparseResult: true,
          settingsDefaultsDigest: "ffffffffffffffff",
        },
        headers: Headers.empty,
      });
      const mismatchedUpdateReply = yield* takeSettingsUpdateReply(unaryReplies);
      const missingSettingsEvent2 = yield* Queue.take(missingEvents);
      const mismatchedSettingsEvent2 = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingSettingsEvent.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent.type, "settingsUpdated");
      assert.equal(missingSettingsEvent2.type, "settingsUpdated");
      assert.equal(mismatchedSettingsEvent2.type, "settingsUpdated");

      const missingReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(missingUpdateReply)),
      ) as Record<string, unknown>;
      const mismatchedReplyWire = JSON.parse(
        JSON.stringify(encodeServerSettingsUpdateResultJson(mismatchedUpdateReply)),
      ) as Record<string, unknown>;
      assert.isUndefined(missingReplyWire._tag);
      assert.isUndefined(mismatchedReplyWire._tag);
      assert.equal(missingReplyWire.defaultAutoPull, true);
      assert.equal(mismatchedReplyWire.enableProviderUpdateChecks, false);

      yield* server.write(0, {
        _tag: "Request",
        id: RpcMessage.RequestId("upsert-mismatched-digest"),
        tag: WS_METHODS.serverUpsertKeybinding,
        payload: {
          key: "mod+alt+y",
          command: "terminal.toggle",
          replace: { key: "mod+j", command: "terminal.toggle" },
          overridesOnly: true,
          keybindingsDefaultsDigest: "0000000000000000",
        },
        headers: Headers.empty,
      });
      const upsertResult = yield* takeKeybindingReply(unaryReplies);
      const missingKbEvent = yield* Queue.take(missingEvents);
      const mismatchedKbEvent = yield* Queue.take(mismatchedEvents);
      yield* server.write(0, { _tag: "Ack", requestId: missingRequestId });
      yield* server.write(0, { _tag: "Ack", requestId: mismatchedRequestId });

      assert.equal(missingKbEvent.type, "keybindingsUpdated");
      assert.equal(mismatchedKbEvent.type, "keybindingsUpdated");
      if (
        missingKbEvent.type !== "keybindingsUpdated" ||
        mismatchedKbEvent.type !== "keybindingsUpdated"
      ) {
        return yield* Effect.die("Expected full keybindingsUpdated events");
      }
      assert.isUndefined(missingKbEvent.payload.overridesOnly);
      assert.isUndefined(mismatchedKbEvent.payload.overridesOnly);
      assert.equal(missingKbEvent.payload.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);
      assert.equal(
        mismatchedKbEvent.payload.keybindings.length,
        DEFAULT_RESOLVED_KEYBINDINGS.length,
      );
      assert.isUndefined(upsertResult.overridesOnly);
      assert.equal(upsertResult.keybindings.length, DEFAULT_RESOLVED_KEYBINDINGS.length);

      yield* server.write(0, { _tag: "Interrupt", requestId: missingRequestId, interruptors: [] });
      yield* server.write(0, {
        _tag: "Interrupt",
        requestId: mismatchedRequestId,
        interruptors: [],
      });
    }).pipe(Effect.provide(Layer.fresh(layerConfigSources)), Effect.scoped),
);

const targetedProjectionRpcs = pickWsRpcs([ORCHESTRATION_V2_WS_METHODS.getThreadProjection]);

it.effect(
  "getThreadProjection serves targeted slices without materializing full snapshots and keeps full legacy reads working",
  () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe("2026-11-05T00:00:00.000Z");
      const threadId = ThreadId.make("thread-targeted-projection");
      const projectId = ProjectId.make("project-targeted-projection");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const thread = makeTestAppThread({
        id: threadId,
        projectId,
        title: "Targeted",
        providerInstanceId,
        modelSelection: { instanceId: providerInstanceId, model: "claude-sonnet-4-5" },
        runtimeMode: "full-access",
        createdAt: now,
        updatedAt: now,
      });
      const session: OrchestrationV2ProviderSession = {
        id: ProviderSessionId.make("session-targeted"),
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        status: "ready",
        cwd: "/workspace/targeted",
        model: "claude-sonnet-4-5",
        capabilities: {
          sessions: {
            supportsMultipleProviderThreadsPerSession: false,
            supportsModelSwitchInSession: false,
            supportsProviderSwitchingViaHandoff: false,
            supportsRuntimeModeSwitchInSession: false,
            pendingRequestsSurviveRestart: false,
          },
          threads: {
            canCreateEmptyThread: false,
            canReadThreadSnapshot: false,
            canRollbackThread: false,
            canForkThread: false,
            canForkFromTurn: false,
            canForkFromSubagentThread: false,
            exposesNativeThreadId: false,
          },
          turns: {
            exposesNativeTurnId: false,
            emitsTurnStarted: false,
            emitsTurnCompleted: false,
            supportsInterrupt: false,
            supportsActiveSteering: false,
            supportsSteeringByInterruptRestart: false,
            supportsQueuedMessages: false,
            terminalStatusQuality: "none",
          },
          streaming: {
            streamsAssistantText: false,
            streamsReasoning: false,
            streamsToolOutput: false,
            streamsPlanText: false,
            emitsMessageCompleted: false,
          },
          tools: {
            exposesToolItemIds: false,
            emitsToolStarted: false,
            emitsToolCompleted: false,
            emitsToolOutput: false,
            supportsMcpTools: false,
            supportsDynamicToolCallbacks: false,
          },
          approvals: {
            supportsCommandApproval: false,
            supportsFileReadApproval: false,
            supportsFileChangeApproval: false,
            supportsApplyPatchApproval: false,
            approvalsHaveNativeRequestIds: false,
            approvalCallbacksAreLiveOnly: false,
            approvalsCanOriginateFromSubagents: false,
          },
          planning: {
            emitsPlanUpdated: false,
            emitsTodoList: false,
            emitsProposedPlan: false,
            supportsStructuredQuestions: false,
            planDeltasHaveItemIds: false,
          },
          subagents: {
            supportsSubagents: false,
            exposesSubagentThreadIds: false,
            emitsSubagentLifecycle: false,
            canWaitForSubagents: false,
            canCloseSubagents: false,
            canForkSubagentThread: false,
          },
          context: {
            acceptsSystemContext: false,
            acceptsDeveloperContext: false,
            acceptsSyntheticUserContext: false,
            canGenerateSummaries: false,
            canConsumeHandoffSummaries: false,
            supportsDeltaHandoff: false,
            supportsFullThreadHandoff: false,
            maxRecommendedHandoffChars: null,
          },
          checkpointing: {
            appCanCheckpointFilesystem: false,
            supportsNestedCheckpointScopes: false,
            providerCanRollbackConversation: false,
            providerRollbackReturnsSnapshot: false,
            providerCanReadConversationSnapshot: false,
          },
          identity: {
            nativeThreadIds: "none",
            nativeTurnIds: "none",
            nativeItemIds: "none",
            nativeRequestIds: "none",
          },
          runtimePolicy: { enforcement: "client-boundary" },
        },
        extensionStatuses: [],
        createdAt: now,
        updatedAt: now,
        lastError: null,
      };
      const subagentA: OrchestrationV2Subagent = {
        id: NodeId.make("subagent-a"),
        threadId,
        runId: RunId.make("run-1"),
        parentNodeId: NodeId.make("node-root"),
        origin: "provider_native",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId,
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "First",
        title: null,
        model: null,
        result: null,
        status: "running",
        startedAt: now,
        completedAt: null,
        updatedAt: now,
      };
      const subagentB: OrchestrationV2Subagent = {
        ...subagentA,
        id: NodeId.make("subagent-b"),
        prompt: "Second",
      };
      const scope: OrchestrationV2CheckpointScope = {
        id: CheckpointScopeId.make("scope-root"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-root"),
        parentScopeId: null,
        providerThreadId: null,
        kind: "root_run",
        ordinalWithinParent: 0,
        advancesAppRunCount: true,
        cwd: "/workspace/targeted",
        createdAt: now,
      };
      const checkpoint: OrchestrationV2Checkpoint = {
        id: CheckpointId.make("checkpoint-1"),
        threadId,
        scopeId: scope.id,
        runId: RunId.make("run-1"),
        nodeId: NodeId.make("node-root"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: 1,
        ref: CheckpointRef.make("refs/kcode/1"),
        status: "ready",
        files: [{ path: "src/index.ts", kind: "modified", additions: 10, deletions: 2 }],
        capturedAt: now,
      };
      const messageId = MessageId.make("msg-1");
      const userTurnItem = {
        createdBy: "user",
        creationSource: "web",
        id: TurnItemId.make("item-msg-1"),
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text: "Heavy history message",
        attachments: [],
      } as const;
      const checkpointTurnItem = {
        createdBy: "system",
        creationSource: "server",
        id: TurnItemId.make("item-checkpoint-1"),
        threadId,
        runId: null,
        nodeId: NodeId.make("node-root"),
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "completed",
        title: null,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "checkpoint",
        checkpointId: checkpoint.id,
        scopeId: scope.id,
        files: checkpoint.files,
      } as const;
      const fullProjection: OrchestrationV2ThreadProjection = {
        thread,
        runs: [],
        attempts: [],
        nodes: [],
        subagents: [subagentA, subagentB],
        providerSessions: [session],
        providerThreads: [],
        providerTurns: [],
        runtimeRequests: [],
        messages: [
          {
            createdBy: "user",
            creationSource: "web",
            id: messageId,
            threadId,
            runId: null,
            nodeId: null,
            role: "user",
            text: "Heavy history message",
            attachments: [],
            streaming: false,
            createdAt: now,
            updatedAt: now,
          },
        ],
        plans: [],
        turnItems: [userTurnItem, checkpointTurnItem],
        checkpointScopes: [scope],
        checkpoints: [checkpoint],
        contextHandoffs: [],
        contextTransfers: [],
        visibleTurnItems: [
          {
            position: 0,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: userTurnItem.id,
            item: userTurnItem,
          },
          {
            position: 1,
            visibility: "local",
            sourceThreadId: threadId,
            sourceItemId: checkpointTurnItem.id,
            item: checkpointTurnItem,
          },
        ],
        updatedAt: now,
      };
      const recordCalls: Array<{
        readonly fields: ReadonlyArray<string>;
        readonly filter: unknown;
      }> = [];
      let snapshotWindowCalls = 0;
      const deletedThreadId = ThreadId.make("thread-targeted-deleted");

      const services = overrideService(ThreadManagement.ThreadManagementService, {
        getThreadRecords: (requestedThreadId, fields, filter) =>
          Effect.sync(() => {
            recordCalls.push({ fields, filter });
            return requestedThreadId === deletedThreadId
              ? {
                  ...fullProjection,
                  thread: { ...thread, id: deletedThreadId, deletedAt: now },
                }
              : fullProjection;
          }),
        getThreadSnapshotWindow: () =>
          Effect.sync(() => {
            snapshotWindowCalls += 1;
            return {
              schemaVersion: 1,
              snapshotSequence: 1,
              projection: fullProjection,
              historyCursor: null,
              hasMoreHistory: false,
              latestLocalTurnOrdinal: null,
            };
          }),
      });
      const client = yield* RpcTest.makeClient(targetedProjectionRpcs).pipe(
        Effect.provide(
          Ws.layerOrchestrationReadWsRpc.pipe(
            Layer.provide(services),
            Layer.merge(RpcAuthorization.layer([AuthOrchestrationReadScope])),
          ),
        ),
      );

      const sessionsOnly = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["providerSessions"],
      });
      assert.deepEqual(
        sessionsOnly.providerSessions.map((entry) => entry.id),
        [session.id],
      );
      assert.deepEqual(sessionsOnly.messages, []);
      assert.deepEqual(sessionsOnly.checkpoints, []);

      const singleSubagent = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["subagents"],
        subagentId: subagentB.id,
      });
      assert.deepEqual(
        singleSubagent.subagents.map((entry) => entry.id),
        [subagentB.id],
      );
      assert.deepEqual(singleSubagent.providerSessions, []);

      const expectedFilesTotal = { count: 1, additions: 10, deletions: 2 };
      const checkpointsLight = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["checkpoints", "checkpointScopes"],
        omitCheckpointFiles: true,
      });
      assert.deepEqual(
        checkpointsLight.checkpoints.map((entry) => [entry.id, entry.files, entry.filesTotal]),
        [[checkpoint.id, [], expectedFilesTotal]],
      );
      assert.deepEqual(
        checkpointsLight.checkpointScopes.map((entry) => entry.id),
        [scope.id],
      );
      assert.equal(snapshotWindowCalls, 0);
      assert.deepEqual(recordCalls, [
        { fields: ["providerSessions"], filter: undefined },
        { fields: ["subagents"], filter: { subagentIds: [subagentB.id] } },
        { fields: ["checkpoints", "checkpointScopes"], filter: undefined },
      ]);

      const deletedError = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId: deletedThreadId,
        fields: [],
      }).pipe(Effect.flip);
      assert.strictEqual(deletedError._tag, "OrchestrationV2GetThreadProjectionError");

      const transcriptSlice = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
        fields: ["runs", "providerThreads", "turnItems"],
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 1);
      assert.deepEqual(transcriptSlice.messages, []);
      assert.deepEqual(transcriptSlice.checkpoints, []);
      assert.deepEqual(transcriptSlice.providerSessions, []);
      const slicedCheckpointItem = transcriptSlice.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      assert.deepEqual(slicedCheckpointItem?.files, []);
      assert.deepEqual(slicedCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(slicedCheckpointItem?.filesOmitted, true);

      const legacyFull = yield* client[ORCHESTRATION_V2_WS_METHODS.getThreadProjection]({
        threadId,
      });
      assert.equal(snapshotWindowCalls, 2);
      assert.equal(legacyFull.messages.length, 1);
      const legacyFullCheckpointItem = legacyFull.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const legacyFullVisibleCheckpointItem = legacyFull.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyFull.checkpoints[0]?.files.length,
          legacyFullCheckpointItem?.files.length,
          legacyFullVisibleCheckpointItem?.type === "checkpoint"
            ? legacyFullVisibleCheckpointItem.files.length
            : -1,
        ],
        [1, 1, 1],
      );

      const legacyWithoutCheckpointFiles = yield* client[
        ORCHESTRATION_V2_WS_METHODS.getThreadProjection
      ]({
        threadId,
        omitCheckpointFiles: true,
      });
      assert.equal(snapshotWindowCalls, 3);
      assert.equal(legacyWithoutCheckpointFiles.messages.length, 1);
      const omittedTurnCheckpointItem = legacyWithoutCheckpointFiles.turnItems.find(
        (item) => item.type === "checkpoint",
      );
      const omittedVisibleCheckpointItem = legacyWithoutCheckpointFiles.visibleTurnItems.find(
        (row) => row.item.type === "checkpoint",
      )?.item;
      assert.deepEqual(
        [
          legacyWithoutCheckpointFiles.checkpoints[0]?.files.length,
          omittedTurnCheckpointItem?.files.length,
          omittedVisibleCheckpointItem?.type === "checkpoint"
            ? omittedVisibleCheckpointItem.files.length
            : -1,
        ],
        [0, 0, 0],
      );
      assert.deepEqual(legacyWithoutCheckpointFiles.checkpoints[0]?.filesTotal, expectedFilesTotal);
      assert.deepEqual(omittedTurnCheckpointItem?.filesTotal, expectedFilesTotal);
      assert.strictEqual(omittedTurnCheckpointItem?.filesOmitted, true);
      assert.strictEqual(omittedVisibleCheckpointItem?.type, "checkpoint");
      if (omittedVisibleCheckpointItem?.type === "checkpoint") {
        assert.deepEqual(omittedVisibleCheckpointItem.filesTotal, expectedFilesTotal);
        assert.strictEqual(omittedVisibleCheckpointItem.filesOmitted, true);
      }
    }).pipe(Effect.provide(Layer.fresh(ReplayTestLayer)), Effect.scoped),
);
