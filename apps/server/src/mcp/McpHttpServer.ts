import * as Cache from "effect/Cache";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FeatureFlags from "@kcode/shared/FeatureFlags";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as Types from "effect/Types";
import { AiError, McpProtocol, McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpBody, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  AgentRole,
  AuthSessionId,
  DeviceToolError,
  MAESTRO_PROJECT_ID,
  McpApiTokenId,
  type McpApiToken,
  managedCapabilityDenial,
  OrchestratorMcpFailure,
  PreviewAutomationError,
  type ProjectId,
  ProviderInteractionMode,
  RuntimeMode,
  OrchestrationV2LinkedSender,
  type Suite,
  ThreadId,
} from "@kcode/contracts";

import packageJson from "../../package.json" with { type: "json" };
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { parseBearerToken } from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as McpApiTokenStore from "../auth/McpApiTokenStore.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as HtmlRender from "../htmlRender/HtmlRender.ts";
import * as MilestoneEvents from "../milestones/MilestoneEvents.ts";
import * as ThreadCommandExecutor from "../orchestration-v2/ThreadCommandExecutor.ts";
import * as Keybindings from "../keybindings.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { projectKnowledgeEligible } from "../projectKnowledge/eligibility.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as PullRequestWatchService from "../pullRequest/PullRequestWatchService.ts";
import { advertisedJsonSchema } from "./advertisedJsonSchema.ts";
import * as McpClientInput from "./McpClientInput.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpToolAccess from "./McpToolAccess.ts";
import * as McpToolExposure from "./McpToolExposure.ts";
import * as ThreadAccess from "./threadAccess.ts";
import { runToolBatch } from "./McpToolBatch.ts";
import * as ToolFailures from "./ToolFailures.ts";
import * as McpWebhookTransport from "./McpWebhookTransport.ts";
import { HTML_RENDER_TOOL_NAME } from "@kcode/shared/htmlRender";
import {
  compactKCodeMcpToolOutput,
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@kcode/shared/toolOutput";
import { resolveKCodeMcpToolId, type KCodeMcpToolId } from "@kcode/shared/kcodeMcpToolPresentation";
import { normalizeKcodeMcpToolName } from "@kcode/shared/kcodeMcpToolName";
import * as McpProviderSessions from "@kcode/provider-core/server/McpProviderSessions";
import {
  CODEX_DIRECT_ONLY_KCODE_TOOL_SET,
  MCP_DIRECT_TOOLS_HEADER,
  MCP_TOOL_EXPOSURE_HEADER,
  parseMcpToolExposureMode,
} from "@kcode/provider-core/server/mcpSession";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { PreviewControlsToolkit } from "./toolkits/previewControls/tools.ts";
import * as PreviewControlsHandlers from "./toolkits/previewControls/handlers.ts";
import * as FeedbackHandlers from "./toolkits/feedback/handlers.ts";
import { FeedbackToolkit } from "./toolkits/feedback/tools.ts";
import * as Feedback from "../feedback/FeedbackService.ts";
import { AdvisorToolkit } from "./toolkits/advisor/tools.ts";
import * as AdvisorHandlers from "./toolkits/advisor/handlers.ts";
import * as Advisor from "../advisor/AdvisorService.ts";
import { EnvironmentToolkit } from "./toolkits/environment/tools.ts";
import * as EnvironmentHandlers from "./toolkits/environment/handlers.ts";
import { ThemeToolkit } from "./toolkits/theme/tools.ts";
import * as ThemeHandlers from "./toolkits/theme/handlers.ts";
import { GlobalSkillsToolkit } from "./toolkits/globalSkills/tools.ts";
import * as GlobalSkillsHandlers from "./toolkits/globalSkills/handlers.ts";
import { HomeWidgetToolkit } from "./toolkits/homeWidgets/tools.ts";
import * as HomeWidgetHandlers from "./toolkits/homeWidgets/handlers.ts";
import { ProjectToolkit } from "./toolkits/project/tools.ts";
import * as ProjectHandlers from "./toolkits/project/handlers.ts";
import { AttachmentToolkit } from "./toolkits/attachment/tools.ts";
import * as AttachmentHandlers from "./toolkits/attachment/handlers.ts";
import { ThreadToolkit } from "./toolkits/thread/tools.ts";
import { WorkflowToolkit } from "./toolkits/workflow/tools.ts";
import * as WorkflowHandlers from "./toolkits/workflow/handlers.ts";
import * as ThreadHandlers from "./toolkits/thread/handlers.ts";
import * as ThreadMetadataMcpService from "./ThreadMetadataMcpService.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./PreviewAutomationBroker.ts";
import * as OrchestratorHandlers from "./toolkits/orchestrator/handlers.ts";
import { OrchestratorToolkit } from "./toolkits/orchestrator/tools.ts";
import * as PreviewHandlers from "./toolkits/preview/handlers.ts";
import {
  PreviewSnapshotTool,
  PreviewSnapshotToolkit,
  PreviewStandardToolkit,
} from "./toolkits/preview/tools.ts";
import * as WorktreeHandlers from "./toolkits/worktree/handlers.ts";
import { WorktreeToolkit } from "./toolkits/worktree/tools.ts";
import * as WorktreeMcpService from "./WorktreeMcpService.ts";
import * as PullRequestsHandlers from "./toolkits/pullRequests/handlers.ts";
import * as ToolSearchHandlers from "./toolkits/toolSearch/handlers.ts";
import { ToolSearchToolkit } from "./toolkits/toolSearch/tools.ts";
import { PullRequestsToolkit } from "./toolkits/pullRequests/tools.ts";
import * as IssuesHandlers from "./toolkits/issues/handlers.ts";
import { IssuesToolkit } from "./toolkits/issues/tools.ts";
import { MaestroReadFileToolkit } from "./toolkits/maestroReadFile/tools.ts";
import * as MaestroReadFileHandlers from "./toolkits/maestroReadFile/handlers.ts";
import { MaestroMemoryToolkit } from "./toolkits/maestroMemory/tools.ts";
import * as MaestroMemoryHandlers from "./toolkits/maestroMemory/handlers.ts";
import { MaestroSettingsToolkit } from "./toolkits/maestroSettings/tools.ts";
import * as MaestroSettingsHandlers from "./toolkits/maestroSettings/handlers.ts";
import { MaestroProvidersToolkit } from "./toolkits/maestroProviders/tools.ts";
import * as MaestroProvidersHandlers from "./toolkits/maestroProviders/handlers.ts";
import { MaestroSendToolkit } from "./toolkits/maestroSend/tools.ts";
import * as MaestroSendHandlers from "./toolkits/maestroSend/handlers.ts";
import { SuiteSendToolkit } from "./toolkits/suiteSend/tools.ts";
import * as SuiteSendHandlers from "./toolkits/suiteSend/handlers.ts";
import * as MaestroThreadReports from "../maestro/MaestroThreadReports.ts";
import { SuiteMemoryToolkit } from "./toolkits/suiteMemory/tools.ts";
import * as SuiteMemoryHandlers from "./toolkits/suiteMemory/handlers.ts";
import { SuiteThreadsToolkit } from "./toolkits/suiteThreads/tools.ts";
import * as SuiteThreadsHandlers from "./toolkits/suiteThreads/handlers.ts";
import { SuiteCommitmentsToolkit } from "./toolkits/suiteCommitments/tools.ts";
import * as SuiteCommitmentsHandlers from "./toolkits/suiteCommitments/handlers.ts";
import { SuiteArtifactsToolkit } from "./toolkits/suiteArtifacts/tools.ts";
import * as SuiteArtifactsHandlers from "./toolkits/suiteArtifacts/handlers.ts";
import { ProjectKnowledgeToolkit } from "./toolkits/projectKnowledge/tools.ts";
import * as ProjectKnowledgeHandlers from "./toolkits/projectKnowledge/handlers.ts";
import { SuiteWikiToolkit } from "./toolkits/suiteWiki/tools.ts";
import * as SuiteWikiHandlers from "./toolkits/suiteWiki/handlers.ts";
import { SuiteKanbanToolkit } from "./toolkits/suiteKanban/tools.ts";
import * as SuiteKanbanHandlers from "./toolkits/suiteKanban/handlers.ts";
import { MaestroSuitesToolkit } from "./toolkits/maestroSuites/tools.ts";
import * as MaestroSuitesHandlers from "./toolkits/maestroSuites/handlers.ts";
import { SuiteSyncToolkit } from "./toolkits/suiteSync/tools.ts";
import * as SuiteSyncHandlers from "./toolkits/suiteSync/handlers.ts";
import { ControlPlaneToolkit } from "./toolkits/controlPlane/tools.ts";
import * as ControlPlaneHandlers from "./toolkits/controlPlane/handlers.ts";
import { ControlPlaneMoveToolkit } from "./toolkits/controlPlaneMove/tools.ts";
import * as ControlPlaneMoveHandlers from "./toolkits/controlPlaneMove/handlers.ts";
import { GlobalSkillSyncToolkit } from "./toolkits/globalSkillSync/tools.ts";
import * as GlobalSkillSyncHandlers from "./toolkits/globalSkillSync/handlers.ts";
import * as SuiteMirror from "../suite/SuiteMirror.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import { isDirectTurn } from "./directTurn.ts";
import * as DeviceHandlers from "./toolkits/device/handlers.ts";
import {
  DeviceScreenshotTool,
  DeviceScreenshotToolkit,
  DeviceStandardToolkit,
} from "./toolkits/device/tools.ts";
import * as HtmlHandlers from "./toolkits/html/handlers.ts";
import { MessageToolkit } from "./toolkits/message/tools.ts";
import * as MessageHandlers from "./toolkits/message/handlers.ts";
import { HtmlPreviewTool, HtmlPreviewToolkit, HtmlRenderToolkit } from "./toolkits/html/tools.ts";
import { MCP_HTTP_PATH } from "../httpCors.ts";
import { requestUrl } from "../requestUrl.ts";
import { routineSpan } from "@kcode/shared/observability";

const mcpResourceMetadataUrl = (request: HttpServerRequest.HttpServerRequest) =>
  requestUrl(request).pipe(
    Option.map((url) => `${url.origin}/.well-known/oauth-protected-resource/mcp`),
  );

/** Launched agents cannot open OAuth browsers; OAuth would mint credentials outliving their session. */
const unauthorized = (input: {
  readonly request: HttpServerRequest.HttpServerRequest;
  readonly presentedToken: boolean;
  readonly offerOAuth: boolean;
}) => {
  const metadataUrl = input.offerOAuth
    ? Option.getOrUndefined(mcpResourceMetadataUrl(input.request))
    : undefined;
  const challenge = [
    "Bearer",
    [
      ...(metadataUrl === undefined ? [] : [`resource_metadata="${metadataUrl}"`]),
      ...(input.presentedToken ? ['error="invalid_token"'] : []),
    ].join(", "),
  ]
    .filter((part) => part.length > 0)
    .join(" ");
  return HttpServerResponse.jsonUnsafe(
    {
      error: "invalid_mcp_credential",
      message: "A valid KCode MCP credential is required.",
    },
    {
      status: 401,
      headers: {
        "cache-control": "no-store",
        "www-authenticate": challenge,
      },
    },
  );
};

export class McpClientAuthenticator extends Context.Service<
  McpClientAuthenticator,
  {
    readonly authenticate: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<McpInvocationContext.McpInvocationScope | undefined>;
  }
>()("kcode/mcp/McpHttpServer/McpClientAuthenticator") {}

type AuthenticatedHttpEffect = Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  McpInvocationContext.McpInvocationContext
>;

type McpAuthMiddleware = (
  httpEffect: AuthenticatedHttpEffect,
) => Effect.Effect<
  HttpServerResponse.HttpServerResponse,
  Types.unhandled,
  HttpServerRequest.HttpServerRequest
>;

const normalizeMcpHttpResponse = (
  response: HttpServerResponse.HttpServerResponse,
): HttpServerResponse.HttpServerResponse => {
  const bodyIsEmpty =
    response.body._tag === "Empty" ||
    (response.body._tag === "Uint8Array" && response.body.contentLength === 0) ||
    (response.body._tag === "Raw" && response.body.contentLength === 0);
  return response.status === 200 && bodyIsEmpty
    ? HttpServerResponse.setStatus(response, 202)
    : response;
};

// The first protocol is the fallback for clients that offer an unknown version.
const mcpProtocols = [McpProtocol.v2025_06_18, McpProtocol.v2026_07_28] as const;

/**
 * Effect answers 400 to a notification a sessionless protocol does not define, because it requires
 * `_meta` before it checks the method. The Go MCP SDK still sends `notifications/roots/list_changed`
 * there and closes its connection on that 400. Remove once Effect ignores undefined notifications.
 */
const isUndefinedNotification = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
) {
  const method = request.headers["mcp-method"];
  const protocol = mcpProtocols.find(
    (candidate) => candidate.protocolVersion === request.headers["mcp-protocol-version"],
  );
  if (
    request.method !== "POST" ||
    protocol?.runtime._tag !== "Stateless" ||
    !method?.startsWith("notifications/") ||
    protocol.clientRpcs.requests.has(method)
  ) {
    return false;
  }
  const message = yield* Effect.orElseSucceed(request.json, () => undefined);
  return (
    Predicate.isReadonlyObject(message) &&
    message.jsonrpc === "2.0" &&
    message.method === method &&
    !Predicate.hasProperty(message, "id")
  );
});

const isInputRequired = Schema.is(McpSchema.InputRequired);

// Session tokens are `<payload>.<signature>`; registry tokens are a bare base64url secret.
const looksLikeProviderToken = (token: string) => token.length > 0 && !token.includes(".");

const decodeModeLimit = Schema.decodeUnknownOption(
  Schema.Struct({ runtimeMode: RuntimeMode, interactionMode: ProviderInteractionMode }),
);
const parseModeLimit = (value: string) => {
  const [runtimeMode, interactionMode, ...rest] = value.trim().split("/");
  return rest.length === 0 ? decodeModeLimit({ runtimeMode, interactionMode }) : Option.none();
};

const invalidModeLimit = HttpServerResponse.jsonUnsafe(
  {
    error: "invalid_mode_limit",
    message: "KCode-Mode-Limit must be <runtimeMode>/<interactionMode>, e.g. auto/default.",
  },
  { status: 400, headers: { "cache-control": "no-store" } },
);

/** Applies a client's requested mode limit; undefined when the header is malformed. */
const withModeLimit = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope | undefined => {
  const header = request.headers[McpInvocationContext.MODE_LIMIT_HEADER];
  if (header === undefined || invocation.client === undefined) return invocation;
  const limit = parseModeLimit(header);
  return Option.isNone(limit)
    ? undefined
    : { ...invocation, client: { ...invocation.client, narrowedTo: limit.value } };
};

const decodeSenderThread = Schema.decodeUnknownOption(OrchestrationV2LinkedSender);
const decodeSenderRole = Schema.decodeUnknownOption(AgentRole);

/** Records the thread a linked environment calls for; a malformed header only loses the name. */
const withSenderThread = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope => {
  const header = request.headers[McpInvocationContext.SENDER_THREAD_HEADER];
  if (header === undefined || invocation.client?.linked !== true) return invocation;
  const [environmentId, threadId, title, ...rest] = header.trim().split("/");
  if (environmentId === undefined || threadId === undefined || title === undefined)
    return invocation;
  if (rest.length > 0) return invocation;
  let decoded: Option.Option<OrchestrationV2LinkedSender>;
  try {
    decoded = decodeSenderThread({
      environmentId: decodeURIComponent(environmentId),
      threadId: decodeURIComponent(threadId),
      title: decodeURIComponent(title),
    });
  } catch {
    return invocation;
  }
  if (Option.isNone(decoded)) return invocation;
  const roleHeader = request.headers[McpInvocationContext.SENDER_ROLE_HEADER];
  const role = roleHeader === undefined ? Option.none() : decodeSenderRole(roleHeader.trim());
  const directTurn =
    request.headers[McpInvocationContext.SENDER_TURN_HEADER]?.trim().toLowerCase() === "user";
  return {
    ...invocation,
    client: {
      ...invocation.client,
      senderThread: {
        ...decoded.value,
        ...(Option.isSome(role) ? { agentRole: role.value } : {}),
        ...(directTurn ? { directTurn: true as const } : {}),
      },
    },
  };
};

/** Same bound as a client name at registration (`McpOAuth`). */
const LINK_LABEL_MAX_LENGTH = 100;

/** Names a linked environment as it is called now; a malformed header keeps the paired name. */
const withLinkLabel = (
  invocation: McpInvocationContext.McpInvocationScope,
  request: HttpServerRequest.HttpServerRequest,
): McpInvocationContext.McpInvocationScope => {
  const header = request.headers[McpInvocationContext.LINK_LABEL_HEADER];
  if (header === undefined || invocation.client?.linked !== true) return invocation;
  let label: string;
  try {
    label = Array.from(decodeURIComponent(header).trim()).slice(0, LINK_LABEL_MAX_LENGTH).join("");
  } catch {
    return invocation;
  }
  return label.length === 0
    ? invocation
    : { ...invocation, client: { ...invocation.client, label } };
};

// Unanswered by then, the request goes on with forge tools listed, as when the lookup fails.
const FORGE_LOOKUP_WAIT = Duration.seconds(1);
const FORGE_LOOKUP_WAIT_NANOS = Duration.toNanosUnsafe(FORGE_LOOKUP_WAIT);

const makeMcpAuthMiddleware = Effect.gen(function* () {
  const registry = yield* McpSessionRegistry.McpSessionRegistry;
  const clients = yield* Effect.serviceOption(McpClientAuthenticator);
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const runtimeModeCeiling = serverSettings.managedPolicy?.limits?.maxRuntimeMode;
  const linksDisabled = managedCapabilityDenial(serverSettings.managedPolicy, "linkedEnvironments");
  // A managed policy turns links off here: they wait until it no longer does.
  const linkedEnvironmentsOff = HttpServerResponse.jsonUnsafe(
    { error: "linked_environments_off", message: linksDisabled },
    { status: 403, headers: { "cache-control": "no-store" } },
  );
  const settingsFlags = serverSettings.getSettings.pipe(
    Effect.map((settings) => ({
      agentFeedback: settings.agentFeedback.mode,
      workflows: settings.workflowsEnabled,
      threadGroups: settings.threadGroupsEnabled,
      projectKnowledgeEnabled: settings.projectKnowledge.enabled,
    })),
    Effect.orElseSucceed(() => ({
      agentFeedback: "off" as const,
      workflows: false,
      threadGroups: false,
      projectKnowledgeEnabled: false,
    })),
  );
  const pullRequests = yield* Effect.serviceOption(PullRequestService.PullRequestService);
  const projections = yield* Effect.serviceOption(ProjectionStore.ProjectionStoreV2);
  const sessions = yield* Effect.serviceOption(SessionStore.SessionStore);
  const apiTokens = yield* Effect.serviceOption(McpApiTokenStore.McpApiTokenStore);
  const serverEnvironment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const environmentId = Option.isSome(serverEnvironment)
    ? yield* serverEnvironment.value.getEnvironmentId
    : undefined;
  const maestroReports = yield* Effect.serviceOption(MaestroThreadReports.MaestroThreadReports);
  const advisors = yield* Effect.serviceOption(Advisor.AdvisorService);
  // Auth runs once per request, so a response that streams on ends when the outside client's
  // session is revoked or expires. `events/stream` ends itself first with
  // `notifications/events/terminated`, which cutting the body here would lose.
  const endWithSession = (
    response: HttpServerResponse.HttpServerResponse,
    request: HttpServerRequest.HttpServerRequest,
    client: McpInvocationContext.McpClientCaller | undefined,
  ) => {
    const body = response.body;
    if (client === undefined || body._tag !== "Stream") return response;
    if (request.headers["mcp-method"] === "events/stream") return response;
    // A static API token has no session lifetime; its stream ends when the token is revoked.
    const invalidated =
      client.apiTokenId !== undefined
        ? Option.isSome(apiTokens)
          ? apiTokens.value
              .awaitRevocation(McpApiTokenId.make(client.apiTokenId))
              .pipe(Effect.ignore)
          : undefined
        : Option.isSome(sessions)
          ? sessions.value
              .awaitInvalidation(AuthSessionId.make(client.sessionId))
              .pipe(Effect.ignore)
          : undefined;
    if (invalidated === undefined) return response;
    return HttpServerResponse.setBody(
      response,
      HttpBody.stream(
        Stream.interruptWhen(body.stream, invalidated),
        body.contentType,
        body.contentLength,
      ),
    );
  };
  const lookupScope = yield* Effect.scope;
  // Every request reads it, and a remote added mid-thread shows the tools within a minute.
  const forgeOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.minutes(1),
    lookup: (threadId: ThreadId): Effect.Effect<boolean | undefined> =>
      Option.isNone(pullRequests) || Option.isNone(projections)
        ? Effect.undefined
        : projections.value.getThreadShell(threadId).pipe(
            Effect.flatMap((thread) =>
              thread === null
                ? Effect.undefined
                : pullRequests.value.servesProject(thread.projectId),
            ),
            Effect.orElseSucceed(() => undefined),
          ),
  });
  // Threads never change projects, so the first request for each thread pays for the read.
  const maestroOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.minutes(1),
    lookup: (threadId: ThreadId): Effect.Effect<boolean> =>
      Option.isNone(projections)
        ? Effect.succeed(false)
        : projections.value.getThreadShell(threadId).pipe(
            Effect.map((thread) => thread?.projectId === MAESTRO_PROJECT_ID),
            Effect.orElseSucceed(() => false),
          ),
  });
  // The advisor can change mid-thread, so a renewed read keeps discovery within seconds of it.
  const advisorOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.seconds(10),
    lookup: (threadId: ThreadId): Effect.Effect<boolean> =>
      Option.isNone(advisors)
        ? Effect.succeed(false)
        : advisors.value.resolve(threadId).pipe(
            Effect.map((resolution) => resolution.active),
            Effect.orElseSucceed(() => false),
          ),
  });
  // Modes decide whether tool_batch is listed and a client may list once, so they are read per request (a primary-key read).
  const threadModesOf = (
    threadId: ThreadId,
  ): Effect.Effect<McpInvocationContext.ClientModes | undefined> =>
    Option.isNone(projections)
      ? Effect.undefined
      : projections.value.getThreadShell(threadId).pipe(
          Effect.map((thread) =>
            thread === null
              ? undefined
              : { runtimeMode: thread.runtimeMode, interactionMode: thread.interactionMode },
          ),
          Effect.orElseSucceed(() => undefined),
        );
  // Membership can change while a thread runs, so the first request for each thread is reused only
  // briefly. A thread whose Suite lives on a linked machine is known by the mirror kept here.
  const suites = yield* Effect.serviceOption(SuiteService.SuiteService);
  const mirrors = yield* Effect.serviceOption(SuiteMirror.SuiteMirror);
  const projects = yield* Effect.serviceOption(ProjectService.ProjectService);
  const folders = yield* Effect.serviceOption(ManagedProjectFolders.ManagedProjectFolders);
  const lookupSuiteOfThread = Effect.fn("McpHttpServer.suiteOfThread")(function* (
    threadId: ThreadId,
  ) {
    if (Option.isSome(suites)) {
      const found: Option.Option<{ readonly suite: Suite; readonly agent: boolean }> =
        yield* suites.value
          .suiteOfThread({ threadId })
          .pipe(Effect.orElseSucceed(() => Option.none()));
      if (Option.isSome(found)) {
        return {
          suiteId: found.value.suite.id,
          agent: found.value.agent,
          title: found.value.suite.title,
        };
      }
    }
    // A thread whose Suite lives on a linked machine reads the copy mirrored here.
    if (Option.isNone(mirrors)) return undefined;
    const mirrored = yield* mirrors.value
      .suiteOfThread(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<SuiteMirror.SuiteMirrorHome>()));
    return Option.isSome(mirrored)
      ? { suiteId: mirrored.value.suiteId, agent: false, title: mirrored.value.suiteTitle }
      : undefined;
  });
  const suiteOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.seconds(10),
    lookup: lookupSuiteOfThread,
  });
  const lookupProjectOfThread = Effect.fn("McpHttpServer.projectOfThread")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<
    { readonly projectId: ProjectId; readonly title: string } | undefined,
    never,
    never
  > {
    if (Option.isNone(projections) || Option.isNone(projects) || Option.isNone(folders)) {
      return undefined;
    }
    const thread = yield* projections.value
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread === null) return undefined;
    const eligible = yield* projectKnowledgeEligible(thread.projectId).pipe(
      Effect.provideService(ManagedProjectFolders.ManagedProjectFolders, folders.value),
      Effect.provideService(ServerSettings.ServerSettingsService, serverSettings),
      Effect.orElseSucceed(() => false),
    );
    if (!eligible) return undefined;
    const project = yield* projects.value
      .getById(thread.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    return Option.isSome(project) && project.value.deletedAt === null
      ? { projectId: thread.projectId, title: project.value.title }
      : undefined;
  });
  // Eligibility can change while a thread runs, so the read is reused only briefly.
  const projectOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.minutes(1),
    lookup: lookupProjectOfThread,
  });
  // Ownership follows the turn, so a thread a coordinator just messaged lists the tool within seconds.
  const ownerKindOfThread = yield* Cache.make({
    capacity: 1_000,
    timeToLive: Duration.seconds(10),
    lookup: (threadId: ThreadId): Effect.Effect<"maestro" | "suite" | null> =>
      Option.isNone(maestroReports)
        ? Effect.succeed(null)
        : maestroReports.value.ownerKindOf(threadId),
  });
  interface InFlightForgeLookup {
    readonly result: Deferred.Deferred<boolean | undefined>;
    readonly waitUntilNanos: bigint;
  }
  const inFlightForgeLookups = new Map<ThreadId, InFlightForgeLookup>();
  // Untraced: called inside `McpHttpServer.authenticateRequest`, which already owns the span.
  // A hung forge CLI must not hold requests past the client's connect timeout, an abandoned wait
  // must not interrupt the lookup, and one in-flight lookup only charges its wait budget once.
  const lookupForge = Effect.fnUntraced(function* (threadId: ThreadId) {
    if (Option.isNone(pullRequests) || Option.isNone(projections)) return undefined;
    const cached = yield* Cache.getSuccess(forgeOfThread, threadId);
    if (Option.isSome(cached)) return cached.value;

    const clock = yield* Clock.Clock;
    const entry = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const existing = inFlightForgeLookups.get(threadId);
        if (existing !== undefined) return existing;
        const created: InFlightForgeLookup = {
          result: Deferred.makeUnsafe<boolean | undefined>(),
          waitUntilNanos: clock.monotonicTimeNanosUnsafe() + FORGE_LOOKUP_WAIT_NANOS,
        };
        inFlightForgeLookups.set(threadId, created);
        const fiber = yield* Cache.get(forgeOfThread, threadId).pipe(Effect.forkIn(lookupScope));
        fiber.addObserver((exit) => {
          if (inFlightForgeLookups.get(threadId) === created) {
            inFlightForgeLookups.delete(threadId);
          }
          Deferred.doneUnsafe(
            created.result,
            Effect.succeed(exit._tag === "Success" ? exit.value : undefined),
          );
        });
        return created;
      }),
    );

    const completed = yield* Deferred.poll(entry.result);
    if (Option.isSome(completed)) return yield* completed.value;
    const remainingNanos = entry.waitUntilNanos - clock.monotonicTimeNanosUnsafe();
    if (remainingNanos <= 0n) return undefined;
    return yield* Deferred.await(entry.result).pipe(
      Effect.timeoutOption(Duration.nanos(remainingNanos)),
      Effect.map(Option.getOrUndefined),
    );
  });
  const authenticateRequest = Effect.fn("McpHttpServer.authenticateRequest")(function* (
    request: HttpServerRequest.HttpServerRequest,
  ) {
    const authorization = request.headers.authorization;
    const token = parseBearerToken(request) ?? "";
    const apiTokenInvocation =
      Option.isSome(apiTokens) && environmentId !== undefined && token.length > 0
        ? yield* apiTokens.value.authenticate(token).pipe(
            Effect.catchTags({
              McpApiTokenStoreError: (cause) =>
                Effect.logWarning("MCP API token authentication failed.", { cause }).pipe(
                  Effect.as(Option.none<McpApiToken>()),
                ),
            }),
            Effect.flatMap((found) =>
              Option.isNone(found)
                ? Effect.undefined
                : Clock.currentTimeMillis.pipe(
                    Effect.map((issuedAt): McpInvocationContext.McpInvocationScope => ({
                      environmentId,
                      requestNamespace: `api-token:${found.value.id}`,
                      thread: undefined,
                      client: {
                        sessionId: `api-token:${found.value.id}`,
                        label: found.value.label,
                        access: "full-access",
                        apiTokenId: found.value.id,
                        authority: found.value.authority,
                      },
                      capabilities: new Set<McpInvocationContext.McpCapability>([
                        "orchestration",
                        "worktree",
                        "pull-requests",
                      ]),
                      issuedAt,
                    })),
                  ),
            ),
          )
        : undefined;
    const invocation =
      (yield* registry.resolve(token)) ??
      apiTokenInvocation ??
      (Option.isSome(clients) && token.length > 0
        ? yield* clients.value.authenticate(request)
        : undefined);
    if (!invocation) {
      yield* Effect.logWarning("rejected MCP request with an unusable credential", {
        reason:
          authorization === undefined
            ? "missing_authorization_header"
            : authorization.split(" ", 1)[0]?.toLowerCase() !== "bearer"
              ? "unsupported_scheme"
              : token.length === 0
                ? "missing_bearer_token"
                : "unknown_or_expired_token",
      });
      return unauthorized({
        request,
        presentedToken: token.length > 0,
        offerOAuth: Option.isSome(clients) && !looksLikeProviderToken(token),
      });
    }
    const asked = withModeLimit(
      withLinkLabel(withSenderThread(invocation, request), request),
      request,
    );
    if (asked === undefined) return invalidModeLimit;
    const limited = McpInvocationContext.withRuntimeModeCeiling(asked, runtimeModeCeiling);
    const { agentFeedback, workflows, threadGroups, projectKnowledgeEnabled } =
      yield* settingsFlags;
    if (limited.client?.linked === true && linksDisabled !== undefined) {
      return linkedEnvironmentsOff;
    }
    const origin = Option.getOrUndefined(Option.map(requestUrl(request), (url) => url.origin));
    const forge =
      limited.thread === undefined ? undefined : yield* lookupForge(limited.thread.threadId);
    const toolExposure = parseMcpToolExposureMode(request.headers[MCP_TOOL_EXPOSURE_HEADER]);
    const maestro =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(maestroOfThread, limited.thread.threadId);
    const advisorActive =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(advisorOfThread, limited.thread.threadId);
    const threadModes =
      limited.thread === undefined ? undefined : yield* threadModesOf(limited.thread.threadId);
    const ownerKind =
      limited.thread === undefined || maestro === true
        ? undefined
        : yield* Cache.get(ownerKindOfThread, limited.thread.threadId);
    const suite =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(suiteOfThread, limited.thread.threadId);
    const project =
      limited.thread === undefined
        ? undefined
        : yield* Cache.get(projectOfThread, limited.thread.threadId);
    const directTurn =
      suite?.agent === true && limited.thread !== undefined
        ? yield* isDirectTurn(limited.thread.threadId)
        : false;
    return {
      ...limited,
      questionCursor:
        limited.client?.linked === true
          ? request.headers[McpInvocationContext.QUESTION_CURSOR_HEADER]
          : undefined,
      linkedEnvironments: linksDisabled === undefined,
      agentFeedback,
      workflows,
      threadGroups,
      projectKnowledgeEnabled,
      origin,
      ...(forge === undefined ? {} : { forge }),
      ...(maestro === undefined ? {} : { maestro }),
      ...(advisorActive === undefined ? {} : { advisorActive }),
      ...(threadModes === undefined ? {} : { threadModes }),
      ...(ownerKind === "maestro" ? { reportsToMaestro: true } : {}),
      ...(ownerKind === "suite" ? { reportsToSuite: true } : {}),
      ...(suite === undefined
        ? {}
        : {
            suite:
              suite.agent === true && directTurn ? { ...suite, directTurn: true as const } : suite,
          }),
      ...(project === undefined ? {} : { project }),
      ...(toolExposure === undefined ? {} : { toolExposure }),
    };
  });
  // Untraced: a span here would wrap the tool call; the HTTP server span already covers it.
  return Effect.fnUntraced(function* (httpEffect) {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // The transport allows no browser Origin; refuse it before credentials, as the MCP spec requires.
    if (request.headers.origin !== undefined) return HttpServerResponse.empty({ status: 403 });
    const admitted = yield* authenticateRequest(request);
    if (HttpServerResponse.isHttpServerResponse(admitted)) return admitted;
    if (yield* isUndefinedNotification(request)) return HttpServerResponse.empty({ status: 202 });
    const linkExpiresAt = admitted.client?.linkExpiresAt;
    return yield* httpEffect.pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, admitted),
      Effect.map(normalizeMcpHttpResponse),
      Effect.map((response) => endWithSession(response, request, admitted.client)),
      Effect.map((response) =>
        linkExpiresAt === undefined
          ? response
          : HttpServerResponse.setHeader(
              response,
              McpInvocationContext.LINK_EXPIRES_AT_HEADER,
              DateTime.formatIso(linkExpiresAt),
            ),
      ),
    );
  }) satisfies McpAuthMiddleware;
}).pipe(Effect.withSpan("McpHttpServer.makeAuthMiddleware"));

const layerMcpAuthMiddleware = HttpRouter.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(makeMcpAuthMiddleware).layer;

/** Claude Code spills oversized results to files, losing locators; bound both text and its preferred structuredContent. */
export const MAX_SNAPSHOT_TEXT_BYTES = 20_000;
const MAX_SNAPSHOT_VISIBLE_TEXT_CHARS = 8_000;
// Page text and the ARIA tree both shrink to this before either drops below it.
const SNAPSHOT_TEXT_FLOOR_CHARS = 2_000;
const MAX_SNAPSHOT_LOG_ENTRIES = 40;
const MAX_SNAPSHOT_LOG_TEXT_CHARS = 500;
const MAX_SNAPSHOT_IDENTIFIER_CHARS = 2_048;

const encodeJsonText = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const utf8Length = (text: string) => Buffer.byteLength(text, "utf8");
const cutText = (text: string, max: number) => {
  if (text.length <= max) return text;
  // Half an emoji serializes to a lone surrogate escape, which provider JSON parsers reject.
  const last = text.charCodeAt(max - 1);
  return `${text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max)}…`;
};

const cutEntryStrings = <A>(entry: A): A =>
  typeof entry === "object" && entry !== null
    ? (Object.fromEntries(
        Object.entries(entry).map(([key, value]) => [
          key,
          typeof value === "string" ? cutText(value, MAX_SNAPSHOT_LOG_TEXT_CHARS) : value,
        ]),
      ) as A)
    : entry;

const hasLongString = (entry: unknown, max: number) =>
  typeof entry === "object" &&
  entry !== null &&
  Object.values(entry).some((value) => typeof value === "string" && value.length > max);

type SnapshotMetadata = {
  readonly url: string;
  readonly title: string;
  readonly visibleText: string;
  readonly consoleEntries: ReadonlyArray<unknown>;
  readonly networkEntries: ReadonlyArray<unknown>;
  readonly actionTimeline: ReadonlyArray<unknown>;
  readonly [key: string]: unknown;
};

const halveToFloor = (chars: number) =>
  chars > SNAPSHOT_TEXT_FLOOR_CHARS
    ? Math.max(SNAPSHOT_TEXT_FLOOR_CHARS, Math.floor(chars / 2))
    : Math.floor(chars / 2);

const boundSnapshotMetadata = (metadata: SnapshotMetadata) => {
  const omitted: Array<string> = [];
  const { accessibilityTree, ...withoutTree } = metadata;
  const ariaTree = typeof accessibilityTree === "string" ? accessibilityTree : undefined;
  if (accessibilityTree !== undefined && ariaTree === undefined) {
    omitted.push("accessibilityTree (use preview_evaluate)");
  }
  const tail = <A>(entries: ReadonlyArray<A>, label: string) => {
    if (entries.length > MAX_SNAPSHOT_LOG_ENTRIES) {
      omitted.push(`${entries.length - MAX_SNAPSHOT_LOG_ENTRIES} older ${label}`);
    }
    const kept = entries.slice(-MAX_SNAPSHOT_LOG_ENTRIES);
    if (kept.some((entry) => hasLongString(entry, MAX_SNAPSHOT_LOG_TEXT_CHARS))) {
      omitted.push(`${label} text after ${MAX_SNAPSHOT_LOG_TEXT_CHARS} characters`);
    }
    return kept.map(cutEntryStrings);
  };
  if (
    metadata.url.length > MAX_SNAPSHOT_IDENTIFIER_CHARS ||
    metadata.title.length > MAX_SNAPSHOT_IDENTIFIER_CHARS
  ) {
    omitted.push(`url or title after ${MAX_SNAPSHOT_IDENTIFIER_CHARS} characters`);
  }
  const bounded = {
    ...withoutTree,
    url: cutText(metadata.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    title: cutText(metadata.title, MAX_SNAPSHOT_IDENTIFIER_CHARS),
    consoleEntries: tail(metadata.consoleEntries, "console entries"),
    networkEntries: tail(metadata.networkEntries, "network entries"),
    actionTimeline: tail(metadata.actionTimeline, "action timeline entries"),
  };

  // Per-field character caps can still exceed the total byte ceiling.
  const shedOrder = ["actionTimeline", "networkEntries", "consoleEntries"] as const;
  const lists: Record<(typeof shedOrder)[number], ReadonlyArray<unknown>> = {
    consoleEntries: bounded.consoleEntries,
    networkEntries: bounded.networkEntries,
    actionTimeline: bounded.actionTimeline,
  };
  const dropped: Record<(typeof shedOrder)[number], number> = {
    consoleEntries: 0,
    networkEntries: 0,
    actionTimeline: 0,
  };
  let visibleTextChars = Math.min(metadata.visibleText.length, MAX_SNAPSHOT_VISIBLE_TEXT_CHARS);
  let ariaTreeChars = Math.min(ariaTree?.length ?? 0, 20_000);
  const value = () => ({
    ...bounded,
    ...(ariaTree === undefined ? {} : { accessibilityTree: cutText(ariaTree, ariaTreeChars) }),
    visibleText: cutText(metadata.visibleText, visibleTextChars),
    ...lists,
  });
  let text = encodeJsonText(value());
  while (utf8Length(text) > MAX_SNAPSHOT_TEXT_BYTES) {
    // Logs shed first, oldest first. Below the floors, the locator-bearing tree goes last.
    const key =
      shedOrder.find((candidate) => lists[candidate].length > 0) ??
      (visibleTextChars > SNAPSHOT_TEXT_FLOOR_CHARS
        ? "visibleText"
        : ariaTreeChars > SNAPSHOT_TEXT_FLOOR_CHARS
          ? "accessibilityTree"
          : visibleTextChars > 0
            ? "visibleText"
            : ariaTreeChars > 0
              ? "accessibilityTree"
              : undefined);
    if (key === undefined) break;
    if (key === "visibleText") {
      visibleTextChars = halveToFloor(visibleTextChars);
    } else if (key === "accessibilityTree") {
      ariaTreeChars = halveToFloor(ariaTreeChars);
    } else {
      const keep = Math.floor(lists[key].length / 2);
      dropped[key] += lists[key].length - keep;
      lists[key] = keep === 0 ? [] : lists[key].slice(-keep);
    }
    text = encodeJsonText(value());
  }
  if (visibleTextChars < metadata.visibleText.length) {
    omitted.push(
      `visibleText after ${visibleTextChars} characters (use preview_evaluate for more)`,
    );
  }
  if (ariaTree !== undefined && ariaTreeChars < ariaTree.length) {
    omitted.push(`accessibilityTree after ${ariaTreeChars} characters`);
  }
  for (const key of shedOrder) {
    if (dropped[key] > 0) {
      omitted.push(`${dropped[key]} of ${bounded[key].length} ${key}`);
    }
  }
  return { value: value(), text, omitted };
};

export class PreviewScreenshotSaveError extends Schema.TaggedError<PreviewScreenshotSaveError>()(
  "PreviewScreenshotSaveError",
  { screenshotPath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not save preview screenshot to ${this.screenshotPath}.`;
  }
}

const MAX_SCREENSHOT_SITE_SLUG_LENGTH = 40;

const screenshotSiteSlug = (rawUrl: string): string => {
  try {
    const slug = new URL(rawUrl).hostname
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, MAX_SCREENSHOT_SITE_SLUG_LENGTH)
      .replace(/-+$/g, "");
    return slug || "site";
  } catch {
    return "site";
  }
};

const saveScreenshot = Effect.fn("McpHttpServer.saveScreenshot")(function* (
  pageUrl: string,
  data: Uint8Array,
) {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const millis = yield* Clock.currentTimeMillis;
  const random = yield* SecureRandom.SecureRandom;
  const unique = (yield* random.uuidV4()).slice(0, 8);
  const fileName = `browser-screenshot-${screenshotSiteSlug(pageUrl)}-${millis.toString(36)}-${unique}.png`;
  const screenshotPath = path.join(config.browserArtifactsDir, fileName);
  yield* fileSystem.makeDirectory(config.browserArtifactsDir, { recursive: true }).pipe(
    Effect.andThen(fileSystem.writeFile(screenshotPath, data)),
    Effect.mapError((cause) => new PreviewScreenshotSaveError({ screenshotPath, cause })),
  );
  return screenshotPath;
});

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

/**
 * Rejects top-level arguments the advertised schema does not list, naming them. Nested objects stay lenient:
 * the advertised schema merges tagged unions, so strict decoding would reject keys agents were shown.
 */
const advertisedArgumentsOnly = (tool: Tool.Any) => {
  const { properties } = advertisedJsonSchema(tool);
  const accepted = new Set(Predicate.isObject(properties) ? Object.keys(properties) : []);
  const acceptedText = [...accepted].join(", ") || "none";
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((input) => {
      const unknown = Object.keys(input).filter((key) => !accepted.has(key));
      if (unknown.length === 0) return undefined;
      const named = unknown
        .slice(0, MAX_NAMED_ARGUMENTS)
        .map((key) => JSON.stringify(cutText(key, MAX_ARGUMENT_NAME_CHARS)));
      const more =
        unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
      return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
    }),
  );
};

/** Decode with the advertised JSON codec, which permits null for optional fields that the raw schema rejects. */
const decodeAsAdvertised = <Tools extends Record<string, Tool.Any>>(
  toolkit: Toolkit.Toolkit<Tools>,
): Toolkit.Toolkit<Tools> =>
  Toolkit.make(
    ...Object.values(toolkit.tools).map((tool) =>
      tool.setParameters(
        advertisedArgumentsOnly(tool).pipe(
          Schema.decodeTo(Schema.toCodecJson(tool.parametersSchema)),
        ),
      ),
    ),
  ) as unknown as Toolkit.Toolkit<Tools>;

const parameterValidationMessage = (error: unknown) =>
  AiError.isAiError(error) && error.reason._tag === "ToolParameterValidationError"
    ? error.reason.message
    : undefined;

const isPreviewAutomationError = Schema.is(PreviewAutomationError);
const isPreviewScreenshotSaveError = Schema.is(PreviewScreenshotSaveError);

const previewSnapshotFailure = Effect.fn("previewSnapshotFailure")(function <E>(
  cause: Cause.Cause<E>,
) {
  if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
    return Effect.failCause(cause).pipe(Effect.orDie);
  }
  const failures = cause.reasons.filter(Cause.isFailReason);
  const firstFailure = failures[0]?.error;
  const errorTag =
    typeof firstFailure === "object" &&
    firstFailure !== null &&
    "_tag" in firstFailure &&
    typeof firstFailure._tag === "string"
      ? firstFailure._tag
      : "PreviewSnapshotError";
  // Preview errors contain server-authored recovery guidance, never page output.
  const message =
    isPreviewAutomationError(firstFailure) ||
    isPreviewScreenshotSaveError(firstFailure) ||
    isOrchestratorMcpFailure(firstFailure)
      ? firstFailure.message
      : parameterValidationMessage(firstFailure);
  const result = new McpSchema.CallToolResult({
    isError: true,
    structuredContent: {
      error: {
        _tag: errorTag,
        operation: "snapshot",
        failureCount: failures.length,
        ...(message === undefined ? {} : { message }),
      },
    },
    // Some clients show only the text content and others only structuredContent, so both carry it.
    content: [{ type: "text", text: `Preview snapshot failed: ${message ?? `${errorTag}.`}` }],
  });
  return Effect.logWarning("preview snapshot failed", {
    operation: "snapshot",
    errorTag,
    failureCount: failures.length,
  }).pipe(Effect.as(result));
});

const registerPreviewSnapshot = Effect.fn("McpHttpServer.registerPreviewSnapshot")(function* () {
  const server = yield* McpServer.McpServer;
  const broker = yield* PreviewAutomationBroker.PreviewAutomationBroker;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const saveServices = yield* Effect.context<
    ServerConfig.ServerConfig | FileSystem.FileSystem | Path.Path | SecureRandom.SecureRandom
  >();
  const built = yield* decodeAsAdvertised(PreviewSnapshotToolkit);
  const tool = PreviewSnapshotTool;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return built.handle("preview_snapshot", payload).pipe(
          Stream.unwrap,
          Stream.run(Sink.last()),
          Effect.flatMap(Effect.fromOption),
          Effect.provideService(PreviewAutomationBroker.PreviewAutomationBroker, broker),
          Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.flatMap(({ encodedResult }) =>
            Effect.gen(function* () {
              const snapshot = encodedResult as SnapshotMetadata & {
                readonly url: string;
                readonly screenshot: {
                  readonly mimeType?: "image/png";
                  readonly data?: string;
                  readonly width: number;
                  readonly height: number;
                };
                readonly fullScreenshot?: { readonly data: string };
              };
              const { screenshot, fullScreenshot, ...page } = snapshot;
              const includeImage = payload?.includeImage === true;
              const needsPixels = payload?.save === true || includeImage;
              if (needsPixels && (screenshot.mimeType !== "image/png" || !screenshot.data)) {
                return yield* new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message: "Preview snapshot did not contain requested PNG pixels.",
                });
              }
              const png =
                needsPixels && screenshot.data
                  ? new Uint8Array(Buffer.from(screenshot.data, "base64"))
                  : undefined;
              const screenshotPath =
                payload?.save === true && png
                  ? yield* saveScreenshot(
                      snapshot.url,
                      fullScreenshot
                        ? new Uint8Array(Buffer.from(fullScreenshot.data, "base64"))
                        : png,
                    )
                  : undefined;
              // Providers replay images on later requests, and some reject them; include images only when requested.
              if (screenshotPath !== undefined && !includeImage) {
                const saved = {
                  url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                  screenshotPath,
                };
                return new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: saved,
                  content: [{ type: "text", text: encodeJsonText(saved) }],
                });
              }
              const metadata = {
                ...page,
                screenshot: {
                  mimeType: "image/png" as const,
                  width: screenshot.width,
                  height: screenshot.height,
                },
                ...(screenshotPath === undefined ? {} : { screenshotPath }),
              };
              const bounded = boundSnapshotMetadata(metadata);
              return new McpSchema.CallToolResult({
                isError: false,
                structuredContent:
                  bounded.omitted.length === 0
                    ? bounded.value
                    : { ...bounded.value, omitted: bounded.omitted },
                content: [
                  {
                    type: "text",
                    text: encodeJsonText({
                      url: cutText(snapshot.url, MAX_SNAPSHOT_IDENTIFIER_CHARS),
                    }),
                  },
                  { type: "text", text: bounded.text },
                  ...(bounded.omitted.length === 0
                    ? []
                    : [
                        {
                          type: "text" as const,
                          text: `Snapshot text was bounded. Omitted: ${bounded.omitted.join("; ")}.`,
                        },
                      ]),
                  ...(includeImage && png
                    ? [{ type: "image" as const, data: png, mimeType: "image/png" as const }]
                    : []),
                ],
              });
            }),
          ),
          Effect.provide(saveServices),
          Effect.matchCauseEffect({
            onFailure: previewSnapshotFailure,
            onSuccess: Effect.succeed,
          }),
        );
      }),
  });
});

interface ImageToolResult {
  readonly screenshot: {
    readonly mimeType: "image/png";
    readonly data: string;
    readonly width: number;
    readonly height: number;
  };
  readonly [key: string]: unknown;
}

/** Expose only undescribed failures' tags; remote messages may contain renderer or device output. */
const imageToolFailure =
  <E>(toolName: string, operation: string, failureText: string | ((error: E) => string)) =>
  (cause: Cause.Cause<E>) => {
    if (Cause.hasInterrupts(cause) || cause.reasons.some(Cause.isDieReason)) {
      return Effect.failCause(cause).pipe(Effect.orDie);
    }
    const failures = cause.reasons.filter(Cause.isFailReason);
    const firstFailure = failures[0]?.error;
    const errorTag =
      typeof firstFailure === "object" &&
      firstFailure !== null &&
      "_tag" in firstFailure &&
      typeof firstFailure._tag === "string"
        ? firstFailure._tag
        : `${toolName}Error`;
    const message =
      typeof failureText === "string" || failures[0] === undefined
        ? undefined
        : failureText(failures[0].error);
    const result = new McpSchema.CallToolResult({
      isError: true,
      structuredContent: {
        error: {
          _tag: errorTag,
          operation,
          failureCount: failures.length,
          ...(message === undefined ? {} : { message }),
        },
      },
      // Some clients show only the text content and others only structuredContent, so both carry it.
      content: [
        {
          type: "text",
          text: typeof failureText === "string" ? failureText : (message ?? `${toolName} failed.`),
        },
      ],
    });
    return Effect.logWarning(`${toolName} failed`, {
      operation,
      errorTag,
      failureCount: failures.length,
    }).pipe(Effect.as(result));
  };

/**
 * `McpServer.toolkit` serializes every result as JSON text, which is the wrong
 * shape for a screenshot: the model needs image content.
 */
const registerImageTool = Effect.fn("McpHttpServer.registerImageTool")(function* <
  T extends Tool.Any,
  E,
  R,
>(
  tool: T,
  handle: (payload: Schema.Json) => Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  provide: (
    effect: Effect.Effect<{ readonly encodedResult: unknown }, E, R>,
  ) => Effect.Effect<
    { readonly encodedResult: unknown },
    E,
    McpInvocationContext.McpInvocationContext
  >,
  operation: string,
  failureText: string | ((error: E) => string),
) {
  const server = yield* McpServer.McpServer;
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: tool.name,
      description: Tool.getDescription(tool),
      inputSchema: advertisedJsonSchema(tool),
      annotations: {
        ...Context.getOption(tool.annotations, Tool.Title).pipe(
          Option.map((title) => ({ title })),
          Option.getOrUndefined,
        ),
        readOnlyHint: Context.get(tool.annotations, Tool.Readonly),
        destructiveHint: Context.get(tool.annotations, Tool.Destructive),
        idempotentHint: Context.get(tool.annotations, Tool.Idempotent),
        openWorldHint: Context.get(tool.annotations, Tool.OpenWorld),
      },
    }),
    annotations: tool.annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getUnsafe(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        return provide(handle(payload)).pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
          Effect.matchCauseEffect({
            onFailure: imageToolFailure(tool.name, operation, failureText),
            onSuccess: ({ encodedResult }) => {
              const { screenshot, ...rest } = encodedResult as ImageToolResult;
              const metadata = {
                ...rest,
                screenshot: {
                  mimeType: screenshot.mimeType,
                  width: screenshot.width,
                  height: screenshot.height,
                },
              };
              return Effect.succeed(
                new McpSchema.CallToolResult({
                  isError: false,
                  structuredContent: metadata,
                  content: [
                    { type: "text", text: JSON.stringify(metadata) },
                    {
                      type: "image" as const,
                      data: new Uint8Array(Buffer.from(screenshot.data, "base64")),
                      mimeType: screenshot.mimeType,
                    },
                  ],
                }),
              );
            },
          }),
        );
      }),
  });
});

const registerDeviceScreenshot = Effect.fn("McpHttpServer.registerDeviceScreenshot")(function* () {
  const devices = yield* DeviceService.DeviceService;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(DeviceScreenshotToolkit);
  yield* registerImageTool(
    DeviceScreenshotTool,
    (payload) =>
      built
        .handle("device_screenshot", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(DeviceService.DeviceService, devices),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "screenshot",
    (error) => {
      if (!isDeviceToolError(error)) {
        return isOrchestratorMcpFailure(error)
          ? error.message
          : (parameterValidationMessage(error) ?? "Device screenshot failed.");
      }
      return error._tag === "DeviceOperationError" && error.reason === "hub_rejected"
        ? `${error.message} Call device_list to check the device state, and device_open if it needs to be reopened.`
        : error.message;
    },
  );
});

const isOrchestratorMcpFailure = Schema.is(OrchestratorMcpFailure);
const isDeviceToolError = Schema.is(DeviceToolError);

const registerHtmlPreview = Effect.fn("McpHttpServer.registerHtmlPreview")(function* () {
  const htmlRender = yield* HtmlRender.HtmlRender;
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const built = yield* decodeAsAdvertised(HtmlPreviewToolkit);
  yield* registerImageTool(
    HtmlPreviewTool,
    (payload) =>
      built
        .handle("html_preview", payload)
        .pipe(Stream.unwrap, Stream.run(Sink.last()), Effect.flatMap(Effect.fromOption)),
    (effect) =>
      effect.pipe(
        Effect.provideService(HtmlRender.HtmlRender, htmlRender),
        Effect.provideService(ThreadManagementService.ThreadManagementService, threads),
      ),
    "preview",

    (error) =>
      isOrchestratorMcpFailure(error) || AiError.isAiError(error)
        ? error.message
        : "HTML preview failed.",
  );
});

const isMcpInvalidParams = Schema.is(McpSchema.InvalidParams);

const exitFailureCode = (cause: Cause.Cause<unknown>): string | undefined => {
  if (Cause.hasInterruptsOnly(cause)) return "cancelled";
  if (
    cause.reasons.some((reason) => Cause.isFailReason(reason) && isMcpInvalidParams(reason.error))
  ) {
    return "invalid_params";
  }
  return undefined;
};

/** Notes failed tool calls for the feedback card's error code. Nothing leaves the machine. */
const withToolFailureTracking =
  /* Request instrumentation already owns the span; keep this helper in that context. */
  Effect.fnUntraced(function* <A, E, R>(registration: Effect.Effect<A, E, R>) {
    const server = yield* McpServer.McpServer;
    const failures = yield* ToolFailures.ToolFailures;
    const trackingServer = McpServer.McpServer.of({
      ...server,
      addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
        return server.addTool({
          ...options,
          handle:
            /* Request instrumentation already owns the span; keep this helper in that context. */
            Effect.fnUntraced(function* (payload) {
              const invocation = Option.getOrUndefined(
                yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
              )?.thread;
              const failure: { code?: string } = {};
              return yield* options.handle(payload).pipe(
                Effect.provideService(ToolFailures.ToolCallFailure, failure),
                Effect.onExit((exit) => {
                  const result = exit._tag === "Success" ? exit.value : undefined;
                  // A call that asks for input is retried with it, and that call is the one counted.
                  if (isInputRequired(result)) return Effect.void;
                  const declared =
                    failure.code ??
                    (exit._tag === "Failure" ? exitFailureCode(exit.cause) : undefined);
                  if (declared === undefined || declared === "cancelled") return Effect.void;
                  if (invocation === undefined) return Effect.void;
                  return Clock.currentTimeMillis.pipe(
                    Effect.map((now) =>
                      failures.note(invocation.threadId, options.tool.name, declared, now),
                    ),
                    Effect.ignoreCause,
                  );
                }),
              );
            }),
        });
      }),
    });
    return yield* registration.pipe(Effect.provideService(McpServer.McpServer, trackingServer));
  });

const SCREENSHOT_TOOLS: ReadonlySet<string> = new Set([
  "preview_snapshot",
  "device_screenshot",
  "html_preview",
]);

/** A screenshot tool's images and details, in the shape an MCP result takes on a tool item. */
const isCallToolResult = Schema.is(McpSchema.CallToolResult);

function screenshotToolOutput(result: unknown): Record<string, unknown> | undefined {
  if (!isCallToolResult(result) || result.isError === true) return undefined;
  const images = result.content.flatMap((block) => {
    if (block.type !== "image") return [];
    const data = Buffer.from(block.data).toString("base64");
    return data.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
      ? [{ type: "image", mimeType: block.mimeType, data }]
      : [];
  });
  const details = Predicate.isObject(result.structuredContent)
    ? (result.structuredContent as Record<string, unknown>)
    : undefined;
  if (images.length === 0) return details;
  return {
    content: images.slice(0, MAX_TOOL_OUTPUT_IMAGES),
    ...(details === undefined ? {} : { structuredContent: details }),
  };
}

/**
 * ACP runtimes and Code Mode wrappers can drop or replace structured MCP tool results on
 * completion. Recording each thread-scoped call's compact result before returning lets adapters
 * recover sent messages, IDs, counts, and error flags without depending on output passthrough.
 */
const withToolResultCapture = Effect.fn("McpHttpServer.withToolResultCapture")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const mcpSessions = yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions);
  if (Option.isNone(mcpSessions)) {
    return yield* registration;
  }
  const capturingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const toolName = options.tool.name;
      // html_render tracks its own path/hash recovery with publish cleanup in HtmlRender.
      if (toolName === HTML_RENDER_TOOL_NAME) {
        return server.addTool(options);
      }
      return server.addTool({
        ...options,
        // Untraced: withToolSpans already opens a span per tool call.
        handle: Effect.fnUntraced(function* (payload) {
          const scopeOption = yield* Effect.serviceOption(
            McpInvocationContext.McpInvocationContext,
          );
          const thread = Option.getOrUndefined(scopeOption)?.thread;
          const epoch =
            thread === undefined
              ? undefined
              : yield* mcpSessions.value.toolResultEpoch(thread.threadId);
          return yield* options.handle(payload).pipe(
            Effect.onExit(
              Effect.fnUntraced(function* (exit) {
                if (thread === undefined) return;
                if (exit._tag === "Success" && isInputRequired(exit.value)) {
                  return;
                }
                if (exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause)) {
                  return;
                }
                const screenshot =
                  exit._tag === "Success" &&
                  SCREENSHOT_TOOLS.has(resolveKCodeMcpToolId(toolName) ?? toolName) &&
                  (yield* mcpSessions.value.areToolResultImagesRecovered(thread.providerInstanceId))
                    ? screenshotToolOutput(exit.value)
                    : undefined;
                const output =
                  exit._tag === "Success"
                    ? (screenshot ?? compactKCodeMcpToolOutput(toolName, exit.value))
                    : { isError: true };
                if (output === undefined) return;
                yield* mcpSessions.value.recordToolResult(
                  thread.threadId,
                  toolName,
                  payload,
                  output,
                  { providerSessionId: thread.providerSessionId, epoch },
                );
              }),
            ),
          );
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, capturingServer));
});

/** Each tool call gets a span named for its tool; arguments stay out, as they carry prompts and IDs. */
const withToolSpans = Effect.fn("McpHttpServer.withToolSpans")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const tracingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const name = options.tool.name;
      return server.addTool({
        ...options,
        // Never the current span: Toolkit.handle annotates that one with the raw arguments.
        handle: (payload) =>
          Effect.useSpan(
            `mcp.tool.${name}`,
            {
              attributes: {
                "rpc.system": "mcp",
                "rpc.method": "tools/call",
                "mcp.tool.name": name,
              },
            },
            () => options.handle(payload),
          ),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, tracingServer));
});

/**
 * A toolkit handler returns its tool's result type, so it cannot answer with a request for the
 * client's input. It leaves one in `McpClientInput` and ends, and that request is the answer.
 */
const withClientInput = Effect.fn("McpHttpServer.withClientInput")(function* <A, E, R>(
  registration: Effect.Effect<A, E, R>,
) {
  const server = yield* McpServer.McpServer;
  const sessions = Option.getOrUndefined(
    yield* Effect.serviceOption(McpProviderSessions.McpProviderSessions),
  );
  const askingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      return server.addTool({
        ...options,
        handle: Effect.fnUntraced(function* (payload) {
          const request = yield* Ref.make<McpSchema.InputRequired | undefined>(undefined);
          const exit = yield* options
            .handle(payload)
            .pipe(
              Effect.provideService(McpClientInput.McpClientInput, { request, sessions }),
              Effect.exit,
            );
          return (yield* Ref.get(request)) ?? (yield* exit);
        }),
      });
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, askingServer));
});

/** `McpServer.registerToolkit` advertises the full codec schema; agents get the compact one. */
const withAdvertisedSchemas = Effect.fn("McpHttpServer.withAdvertisedSchemas")(function* <
  Tools extends Record<string, Tool.Any>,
  A,
  E,
  R,
>(toolkit: Toolkit.Toolkit<Tools>, registration: Effect.Effect<A, E, R>) {
  const server = yield* McpServer.McpServer;
  const tools: Record<string, Tool.Any> = toolkit.tools;
  const advertisingServer = McpServer.McpServer.of({
    ...server,
    addTool: Effect.fn("McpServer.addTool", { attributes: routineSpan })(function (options) {
      const tool = tools[options.tool.name];
      return server.addTool(
        tool === undefined
          ? options
          : {
              ...options,
              tool: new McpSchema.Tool({
                ...options.tool,
                inputSchema: advertisedJsonSchema(tool),
              }),
            },
      );
    }),
  });
  return yield* registration.pipe(Effect.provideService(McpServer.McpServer, advertisingServer));
});

/** Hands each call the services its registration was built with; the request's own still win. */
const provideRegistrationServices = <Services>() =>
  McpServer.middleware<{ provides: Services }>()(
    Effect.map(
      Effect.context<Services>(),
      (services) => (effect) =>
        Effect.updateContext(effect, (request: Context.Context<never>) =>
          Context.merge(services, request),
        ),
    ),
  );

/**
 * Tools declare their handler services as request-level dependencies. Those
 * built with the server are provided here; `McpInvocationContext` is left to
 * the transport, whose auth middleware resolves it per request.
 */
export const toolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX>,
) =>
  Layer.effectDiscard(
    withToolFailureTracking(
      withToolResultCapture(
        withToolSpans(
          withClientInput(
            withAdvertisedSchemas(toolkit, McpServer.registerToolkit(decodeAsAdvertised(toolkit))),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provide(
      provideRegistrationServices<
        Exclude<Tool.Requirements<Tools[keyof Tools]>, McpInvocationContext.McpInvocationContext>
      >().layer,
    ),
    Layer.provide(McpServer.McpServer.layer),
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

/** A served tool without work-log copy in `KCODE_MCP_TOOLS` fails to compile here. */
type RequirePresentation<Tools> = [Exclude<keyof Tools & string, KCodeMcpToolId>] extends [never]
  ? unknown
  : { readonly missingKCodeMcpToolPresentation: Exclude<keyof Tools & string, KCodeMcpToolId> };

/** Registers one of KCode's own toolkits. */
const servedToolkitRegistration = <Tools extends Record<string, Tool.Any>, EX, RX>(
  toolkit: Toolkit.Toolkit<Tools>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX> & RequirePresentation<Tools>,
) => toolkitRegistration(toolkit, handlers);

const imageToolRegistration = <Tools extends Record<string, Tool.Any>, A, E, R, EX, RX>(
  register: Effect.Effect<A, E, R>,
  handlers: McpToolAccess.HandlersLayer<Tools, EX, RX> & RequirePresentation<Tools>,
) =>
  Layer.effectDiscard(withToolFailureTracking(withToolResultCapture(withToolSpans(register)))).pipe(
    Layer.provide(McpToolAccess.HandlersLayer.layer(handlers)),
  );

export const layerHtmlToolkit = Layer.mergeAll(
  servedToolkitRegistration(HtmlRenderToolkit, HtmlHandlers.layerRender),
  imageToolRegistration(registerHtmlPreview(), HtmlHandlers.layerPreview),
).pipe(Layer.provide(HtmlRender.layer));

const layerPreviewStandardToolkitRegistration = servedToolkitRegistration(
  PreviewStandardToolkit,
  PreviewHandlers.layerStandard,
);

const layerPreviewSnapshotRegistration = imageToolRegistration(
  registerPreviewSnapshot(),
  PreviewHandlers.layerSnapshot,
);

export const layerPreviewToolkit = Layer.mergeAll(
  layerPreviewStandardToolkitRegistration,
  layerPreviewSnapshotRegistration,
);

export const layerOrchestratorToolkit = servedToolkitRegistration(
  OrchestratorToolkit,
  OrchestratorHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer), Layer.provide(ThreadMetadataMcpService.layer));

export const layerThreadToolkit = servedToolkitRegistration(ThreadToolkit, ThreadHandlers.layer);
const layerAdvisorToolkit = toolkitRegistration(AdvisorToolkit, AdvisorHandlers.layer);
const layerWorkflowToolkit = servedToolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer);

export const layerMessageToolkit = servedToolkitRegistration(MessageToolkit, MessageHandlers.layer);

const layerWorktreeToolkitRegistration = servedToolkitRegistration(
  WorktreeToolkit,
  WorktreeHandlers.layer,
).pipe(Layer.provide(WorktreeMcpService.layer));

const layerPreviewControlsRegistration = servedToolkitRegistration(
  PreviewControlsToolkit,
  PreviewControlsHandlers.layer,
);

const layerEnvironmentToolkit = servedToolkitRegistration(
  EnvironmentToolkit,
  EnvironmentHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

const layerThemeToolkit = servedToolkitRegistration(ThemeToolkit, ThemeHandlers.layer).pipe(
  Layer.provide(ThreadCommandExecutor.layer),
);

const layerGlobalSkillsToolkit = toolkitRegistration(
  GlobalSkillsToolkit,
  GlobalSkillsHandlers.layer,
);

// Only the unreleased Nitro app can place these widgets, so agents see the tools behind a flag.
const layerHomeWidgetToolkit = Layer.unwrap(
  Effect.map(Effect.serviceOption(FeatureFlags.FeatureFlags), (flags) =>
    Option.exists(flags, ({ homeWidgets }) => homeWidgets)
      ? servedToolkitRegistration(HomeWidgetToolkit, HomeWidgetHandlers.layer)
      : Layer.empty,
  ),
);

export const layerProjectRegistration = servedToolkitRegistration(
  ProjectToolkit,
  ProjectHandlers.layer,
);

// Reports may name any tool this server advertises, read when a report arrives.
const layerFeedbackToolkit = servedToolkitRegistration(
  FeedbackToolkit,
  FeedbackHandlers.layer,
).pipe(
  Layer.provide(
    Layer.unwrap(
      Effect.map(McpServer.McpServer, (server) =>
        Feedback.layer(() => server.tools.map(({ tool }) => tool.name)),
      ),
    ),
  ),
);

export const layerAttachmentToolkit = servedToolkitRegistration(
  AttachmentToolkit,
  AttachmentHandlers.layer,
).pipe(Layer.provide(PendingUploadOwners.layer));

export const layerPullRequestsToolkit = servedToolkitRegistration(
  PullRequestsToolkit,
  PullRequestsHandlers.layer,
).pipe(Layer.provide(PullRequestWatchService.layer));

const layerIssuesToolkit = servedToolkitRegistration(IssuesToolkit, IssuesHandlers.layer);

const layerMaestroReadFileToolkit = toolkitRegistration(
  MaestroReadFileToolkit,
  MaestroReadFileHandlers.layer,
);

const layerMaestroMemoryToolkit = toolkitRegistration(
  MaestroMemoryToolkit,
  MaestroMemoryHandlers.layer,
);

const layerMaestroSettingsToolkit = toolkitRegistration(
  MaestroSettingsToolkit,
  MaestroSettingsHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer), Layer.provide(Keybindings.layer));

const layerMaestroProvidersToolkit = toolkitRegistration(
  MaestroProvidersToolkit,
  MaestroProvidersHandlers.layer,
).pipe(Layer.provide(ThreadCommandExecutor.layer));

export const layerMaestroSendToolkit = toolkitRegistration(
  MaestroSendToolkit,
  MaestroSendHandlers.layer,
);

const layerSuiteSendToolkit = toolkitRegistration(SuiteSendToolkit, SuiteSendHandlers.layer);

const layerSuiteMemoryToolkit = toolkitRegistration(SuiteMemoryToolkit, SuiteMemoryHandlers.layer);

const layerSuiteThreadsToolkit = toolkitRegistration(
  SuiteThreadsToolkit,
  SuiteThreadsHandlers.layer,
);

const layerSuiteCommitmentsToolkit = toolkitRegistration(
  SuiteCommitmentsToolkit,
  SuiteCommitmentsHandlers.layer,
);

const layerSuiteArtifactsToolkit = toolkitRegistration(
  SuiteArtifactsToolkit,
  SuiteArtifactsHandlers.layer,
);

export const layerProjectKnowledgeToolkit = toolkitRegistration(
  ProjectKnowledgeToolkit,
  ProjectKnowledgeHandlers.layer,
);

const layerSuiteWikiToolkit = toolkitRegistration(SuiteWikiToolkit, SuiteWikiHandlers.layer);

const layerSuiteKanbanToolkit = toolkitRegistration(SuiteKanbanToolkit, SuiteKanbanHandlers.layer);

const layerMaestroSuitesToolkit = toolkitRegistration(
  MaestroSuitesToolkit,
  MaestroSuitesHandlers.layer,
);

const layerSuiteSyncToolkit = toolkitRegistration(SuiteSyncToolkit, SuiteSyncHandlers.layer);

/**
 * The standalone control plane an outside orchestrator drives. Every tool is listed only to an
 * outside control client (`visibleToExternalControlOnly`), so no thread's tool list grows.
 */
const layerControlPlaneToolkit = toolkitRegistration(
  ControlPlaneToolkit,
  ControlPlaneHandlers.layer,
).pipe(Layer.provide(OrchestratorMcpService.layer));

const layerControlPlaneMoveToolkit = toolkitRegistration(
  ControlPlaneMoveToolkit,
  ControlPlaneMoveHandlers.layer,
);

const layerGlobalSkillSyncToolkit = toolkitRegistration(
  GlobalSkillSyncToolkit,
  GlobalSkillSyncHandlers.layer,
);

/**
 * Maestro's own tools, listed only inside its project (`visibleToMaestroOnly`), the one every
 * other thread messages it with (`visibleToNonMaestroThreads`), and its settings tools, which
 * Maestro or a linked client use (`visibleToMaestroOrLinkedClient`).
 */
export const layerMaestroToolkits = Layer.mergeAll(
  layerMaestroReadFileToolkit,
  layerMaestroMemoryToolkit,
  layerMaestroSettingsToolkit,
  layerMaestroProvidersToolkit,
  layerMaestroSendToolkit,
);

/**
 * A Suite agent's own tools (`visibleToSuiteAgentOnly`), the artifact tools every member of a
 * Suite may use (`visibleToSuiteThreadsOnly`), the one a thread working for a Suite agent messages
 * it with (`visibleToSuiteOwnedOnly`), and the ones Maestro reads Suites with.
 */
export const layerSuiteToolkits = Layer.mergeAll(
  layerSuiteMemoryToolkit,
  layerSuiteThreadsToolkit,
  layerSuiteCommitmentsToolkit,
  layerSuiteArtifactsToolkit,
  layerSuiteWikiToolkit,
  layerSuiteKanbanToolkit,
  layerSuiteSendToolkit,
  layerMaestroSuitesToolkit,
  layerSuiteSyncToolkit,
  layerControlPlaneMoveToolkit,
  layerGlobalSkillSyncToolkit,
);

const layerDeviceStandardToolkitRegistration = servedToolkitRegistration(
  DeviceStandardToolkit,
  DeviceHandlers.layerStandard,
);

const layerDeviceScreenshotRegistration = imageToolRegistration(
  registerDeviceScreenshot(),
  DeviceHandlers.layerScreenshot,
);

export const layerDeviceToolkit = Layer.mergeAll(
  layerDeviceStandardToolkitRegistration,
  layerDeviceScreenshotRegistration,
);

/**
 * `McpServer` for in-process calls, which provide `McpInvocationContext`
 * around `callTool` as the auth middleware does for each /mcp request.
 */
export const layerInProcessMcpServer = McpServer.middleware<{
  provides: McpInvocationContext.McpInvocationContext;
}>()(
  (effect) =>
    Effect.flatMap(
      Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      Option.match({
        onNone: () => Effect.die("Provide McpInvocationContext around the in-process MCP call."),
        onSome: (scope) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, scope),
      }),
    ),
  { global: true },
).pipe(Layer.provideMerge(McpServer.McpServer.layer));

export const layerMcpTransport = <RA, RE, RR>(registrations: Layer.Layer<RA, RE, RR>) =>
  McpServer.layerHttp({
    name: "KCode",
    version: packageJson.version,
    path: MCP_HTTP_PATH,
    protocols: mcpProtocols,
    allowSessionTermination: true,
    registrations,
  }).pipe(Layer.provide(layerMcpAuthMiddleware));

/** Every tool the KCode MCP server advertises. AgentContextBudget.test.ts measures this set. */
export const layerTools = Layer.mergeAll(
  layerPreviewToolkit,
  layerOrchestratorToolkit,
  layerThreadToolkit,
  layerAdvisorToolkit,
  layerWorkflowToolkit,
  layerAttachmentToolkit,
  layerProjectRegistration,
  layerFeedbackToolkit,
  layerEnvironmentToolkit,
  layerThemeToolkit,
  layerGlobalSkillsToolkit,
  layerHomeWidgetToolkit,
  layerPreviewControlsRegistration,
  layerWorktreeToolkitRegistration,
  layerPullRequestsToolkit,
  layerIssuesToolkit,
  layerMaestroToolkits,
  layerSuiteToolkits,
  layerProjectKnowledgeToolkit,
  layerControlPlaneToolkit,
  layerDeviceToolkit,
  layerHtmlToolkit,
  layerMessageToolkit,
);

const enabledWhenFallbackClient = {
  protocolVersion: "2025-06-18",
  capabilities: {},
  clientInfo: { name: "kcode", version: packageJson.version },
} as const;

const isToolRegistrationEnabled = (
  annotations: Context.Context<never>,
  initializePayload?: (typeof McpSchema.Initialize.payloadSchema)["Type"],
): boolean => {
  const enabledWhen = Context.getOrUndefined(annotations, McpSchema.EnabledWhen);
  if (enabledWhen === undefined) return true;
  if (initializePayload !== undefined) return enabledWhen(initializePayload);
  const fiber = Fiber.getCurrent();
  const client = fiber
    ? Context.getOrUndefined(fiber.context, McpSchema.McpServerClient)
    : undefined;
  return enabledWhen(client?.initializePayload ?? enabledWhenFallbackClient);
};

const layerToolExposure = Layer.effect(
  McpToolExposure.McpToolExposure,
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    return McpToolExposure.make(
      () =>
        server.tools.map(({ tool, annotations }) => ({
          name: tool.name,
          description: tool.description ?? "",
          inputSchema: tool.inputSchema,
          isEnabled: () => isToolRegistrationEnabled(annotations),
        })),
      () => server.notifications["notifications/tools/list_changed"]({}),
    );
  }),
);

const isMcpInternalError = Schema.is(McpSchema.InternalError);

/**
 * agy requires a display-only `toolSummary` on every MCP call and models copy it into the
 * proxied arguments, where the target tool's strict argument check would reject the call.
 */
const withoutUndeclaredToolSummary = (
  args: Record<string, unknown>,
  inputSchema: unknown,
): Record<string, unknown> => {
  if (!("toolSummary" in args)) return args;
  const properties = Predicate.isObject(inputSchema)
    ? (inputSchema as { readonly properties?: unknown }).properties
    : undefined;
  if (Predicate.isObject(properties) && "toolSummary" in properties) return args;
  const { toolSummary: _toolSummary, ...rest } = args;
  return rest;
};

/**
 * Runs a deferred KCode MCP tool by name for ACP harnesses that freeze their tool list
 * per turn. Registered directly on `McpServer` so image results pass through intact.
 */
const registerToolCall = Effect.fn("McpHttpServer.registerToolCall")(function* () {
  const server = yield* McpServer.McpServer;
  const capturedThreads = yield* ThreadManagementService.ThreadManagementService;
  const annotations = Context.make(
    McpSchema.EnabledWhen,
    McpInvocationContext.hiddenFromOutsideClients,
  );
  const batchAnnotations = Context.make(
    McpSchema.EnabledWhen,
    McpInvocationContext.visibleToBatchCallers,
  );
  const isKnownTool = (name: string) =>
    server.tools.some((candidate) => candidate.tool.name === name);
  const normalize = (name: string) => normalizeKcodeMcpToolName(name, isKnownTool);
  const clientOf = (context: Context.Context<never>) => {
    const requestContext = Context.getOrUndefined(context, McpSchema.McpRequestContext);
    return (
      Context.getOrUndefined(context, McpSchema.McpServerClient) ??
      McpSchema.McpServerClient.of({
        clientId: 0,
        clientCapabilities: requestContext?.clientCapabilities ?? {},
        clientInfo: requestContext?.clientInfo ?? enabledWhenFallbackClient.clientInfo,
        protocolVersion: enabledWhenFallbackClient.protocolVersion,
        initializePayload: {
          protocolVersion: enabledWhenFallbackClient.protocolVersion,
          capabilities: requestContext?.clientCapabilities ?? {},
          clientInfo: requestContext?.clientInfo ?? enabledWhenFallbackClient.clientInfo,
        },
        getClient: Effect.die("Stateless MCP requests do not expose a client RPC handle."),
      })
    );
  };
  const invokeNamed = (
    name: string,
    args: Record<string, unknown>,
    invocation: McpInvocationContext.McpInvocationScope,
    client: McpSchema.McpServerClient["Service"],
  ): Effect.Effect<McpSchema.CallToolResult, McpSchema.InternalError | McpSchema.InvalidParams> =>
    server
      .callTool({
        name,
        arguments: withoutUndeclaredToolSummary(
          args,
          server.tools.find((candidate) => candidate.tool.name === name)?.tool.inputSchema,
        ),
      })
      .pipe(
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
        Effect.catch(
          (
            error,
          ): Effect.Effect<
            McpSchema.CallToolResult,
            McpSchema.InternalError | McpSchema.InvalidParams
          > => {
            if (isMcpInvalidParams(error)) {
              const entry = server.tools.find(
                (candidate) =>
                  candidate.tool.name === name &&
                  isToolRegistrationEnabled(candidate.annotations, client.initializePayload),
              );
              if (entry !== undefined) {
                return Effect.succeed(
                  new McpSchema.CallToolResult({
                    isError: true,
                    content: [
                      {
                        type: "text",
                        text: `${error.message}\nExpected inputSchema: ${encodeJsonText(entry.tool.inputSchema)}`,
                      },
                    ],
                  }),
                );
              }
              return Effect.fail(error);
            }
            return Effect.fail(
              isMcpInternalError(error)
                ? error
                : new McpSchema.InternalError({ message: error.message }),
            );
          },
        ),
      );
  // Batching must not widen approvals: only a live full-access/default thread caller may batch,
  // and never a subagent. Coordinators and Maestro may batch; each item still runs in the
  // caller's scope, so its own gates keep applying.
  const assertBatchCaller = Effect.fn("McpHttpServer.assertBatchCaller")(function* (
    invocation: McpInvocationContext.McpInvocationScope,
  ) {
    if (invocation.thread?.subagent === true) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "tool_batch is not available to subagents. Call tools directly.",
      });
    }
    if (
      invocation.runtimeModeCeiling !== undefined &&
      invocation.runtimeModeCeiling !== "full-access"
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "tool_batch requires a full-access caller; this caller's runtime ceiling is narrower. Call tools directly.",
      });
    }
    const narrowed = invocation.client?.narrowedTo;
    if (
      narrowed !== undefined &&
      (narrowed.runtimeMode !== "full-access" || narrowed.interactionMode !== "default")
    ) {
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message:
          "tool_batch requires a full-access/default caller; this caller narrowed its modes. Call tools directly.",
      });
    }
    const callerContext = yield* ThreadAccess.loadCaller().pipe(
      Effect.provideService(ThreadManagementService.ThreadManagementService, capturedThreads),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    yield* ThreadAccess.assertLiveCaller(callerContext);
    yield* ThreadAccess.assertFullAccess(
      callerContext,
      "tool_batch requires a live full-access/default caller. Call tools directly.",
    );
  });
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: McpToolExposure.TOOL_CALL,
      description: "Invoke any KCode MCP tool by exact name (find schemas with tool_search first).",
      inputSchema: {
        type: "object",
        properties: {
          name: { type: "string", description: "Exact KCode MCP tool name." },
          arguments: { type: "object", description: "Arguments object for that tool." },
        },
        required: ["name"],
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false,
      },
    }),
    annotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getOrUndefined(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        if (invocation?.thread === undefined) {
          return Effect.fail(
            new McpSchema.InvalidParams({
              message: "tool_call requires an active KCode thread session.",
            }),
          );
        }
        const record =
          typeof payload === "object" && payload !== null && !Array.isArray(payload)
            ? (payload as Record<string, unknown>)
            : undefined;
        const rawName = typeof record?.name === "string" ? record.name.trim() : "";
        if (rawName.length === 0) {
          return Effect.fail(new McpSchema.InvalidParams({ message: "name is required." }));
        }
        const name = normalize(rawName);
        if (
          name === McpToolExposure.TOOL_CALL ||
          name === McpToolExposure.TOOL_SEARCH ||
          name === McpToolExposure.TOOL_BATCH
        ) {
          return Effect.fail(
            new McpSchema.InvalidParams({
              message: `'${name}' is a wrapper and cannot be nested inside tool_call.`,
            }),
          );
        }
        if (!isKnownTool(name)) {
          return Effect.fail(
            new McpSchema.InvalidParams({
              message: `Unknown KCode tool '${rawName}'. Use a bare KCode tool name such as suite_wiki_search; find names with tool_search.`,
            }),
          );
        }
        const rawArgs = record?.arguments;
        if (
          rawArgs !== undefined &&
          (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))
        ) {
          return Effect.fail(
            new McpSchema.InvalidParams({ message: "arguments must be a JSON object." }),
          );
        }
        return invokeNamed(
          name,
          (rawArgs as Record<string, unknown> | undefined) ?? {},
          invocation,
          clientOf(fiber.context),
        );
      }),
  });
  yield* server.addTool({
    tool: new McpSchema.Tool({
      name: McpToolExposure.TOOL_BATCH,
      description:
        'Invoke 1 to 8 KCode MCP tools in one request, by bare name: reviewed read tools run in parallel; delegate_task and kcode_thread_launch with a stable clientRequestId run serially; call all other tools directly. For full-access/default threads, Suite agents and Maestro; not subagents. Example: calls:[{name:"suite_wiki_search",arguments:{query:"auth"}},{name:"suite_kanban_search",arguments:{query:"auth"}}]',
      inputSchema: {
        type: "object",
        properties: {
          calls: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            description: "Calls to run, in order.",
            items: {
              type: "object",
              properties: {
                name: { type: "string", description: "Bare KCode MCP tool name." },
                arguments: { type: "object", description: "Arguments object for that tool." },
              },
              required: ["name"],
            },
          },
          timeoutMs: {
            type: "integer",
            minimum: 1,
            maximum: 45000,
            description: "Deadline for the whole batch in milliseconds (default 30000).",
          },
        },
        required: ["calls"],
      },
      annotations: {
        readOnlyHint: false,
        openWorldHint: false,
      },
    }),
    annotations: batchAnnotations,
    handle: (payload) =>
      Effect.withFiber((fiber) => {
        const invocation = Context.getOrUndefined(
          fiber.context,
          McpInvocationContext.McpInvocationContext,
        );
        if (invocation?.thread === undefined) {
          return Effect.fail(
            new McpSchema.InvalidParams({
              message: "tool_batch requires an active KCode thread session.",
            }),
          );
        }
        const client = clientOf(fiber.context);
        const isEnabled = (name: string): boolean =>
          server.tools.some(
            (candidate) =>
              candidate.tool.name === name &&
              isToolRegistrationEnabled(candidate.annotations, client.initializePayload),
          );
        const isReadOnly = (name: string): boolean => {
          const entry = server.tools.find(
            (candidate) =>
              candidate.tool.name === name &&
              isToolRegistrationEnabled(candidate.annotations, client.initializePayload),
          );
          if (entry === undefined) return false;
          return entry.tool.annotations?.readOnlyHint === true;
        };
        const invoke = (
          name: string,
          args: Record<string, unknown>,
        ): Effect.Effect<
          McpSchema.CallToolResult,
          McpSchema.InvalidParams | McpSchema.InternalError
        > =>
          assertBatchCaller(invocation).pipe(
            Effect.mapError(
              (error: OrchestratorMcpFailure) =>
                new McpSchema.InvalidParams({ message: error.message }),
            ),
            Effect.flatMap(() => invokeNamed(name, args, invocation, client)),
          );
        return runToolBatch(
          payload,
          { normalize, isKnown: isKnownTool, isEnabled, isReadOnly },
          invoke,
        );
      }),
  });
});

/**
 * A provider session sending `MCP_TOOL_EXPOSURE_HEADER` (`deferred` or `deferred-proxy`)
 * lists only its core set (plus any tools dynamically loaded in `deferred` mode).
 * Calls are never gated, and every other client lists everything except `tool_search`/`tool_call`.
 */
const layerDeferredListing = McpServer.visibility(
  Effect.gen(function* () {
    const exposure = yield* McpToolExposure.McpToolExposure;
    // Untraced: it runs once per tool on every list request.
    return Effect.fnUntraced(function* ({ method, target, headers }: McpServer.MiddlewareOptions) {
      if (method !== "tools/list") return true;
      const scope = Option.getOrUndefined(
        yield* Effect.serviceOption(McpInvocationContext.McpInvocationContext),
      );
      const providerSessionId = scope?.thread?.providerSessionId;
      if (
        providerSessionId !== undefined &&
        headers[MCP_DIRECT_TOOLS_HEADER]?.trim() === "1" &&
        !CODEX_DIRECT_ONLY_KCODE_TOOL_SET.has(target)
      ) {
        return false;
      }
      const mode = parseMcpToolExposureMode(headers[MCP_TOOL_EXPOSURE_HEADER]);
      if (providerSessionId === undefined) {
        return (
          target !== McpToolExposure.TOOL_SEARCH &&
          target !== McpToolExposure.TOOL_CALL &&
          target !== McpToolExposure.TOOL_BATCH
        );
      }
      if (mode === undefined) {
        return target !== McpToolExposure.TOOL_SEARCH && target !== McpToolExposure.TOOL_CALL;
      }
      const directTools =
        scope?.maestro === true
          ? McpToolExposure.MAESTRO_DIRECT_TOOLS
          : scope?.suite?.agent === true
            ? McpToolExposure.SUITE_DIRECT_TOOLS
            : undefined;
      return exposure.isListed(providerSessionId, target, mode, directTools);
    });
  }),
  { global: true },
);

/** Outside layerTools: the clients its budget measures never list `tool_search` or `tool_call`. */
export const layerToolSearch = Layer.mergeAll(
  servedToolkitRegistration(ToolSearchToolkit, ToolSearchHandlers.layer),
  Layer.effectDiscard(registerToolCall()),
  layerDeferredListing,
).pipe(Layer.provide(layerToolExposure));

/**
 * A webhook subscription belongs to the outside client's session. Its id is the same for the
 * session's whole life, and a client signs in again rather than refreshing a token, so a new
 * sign-in is a new principal whose subscriptions the old session's end does not touch.
 */
const webhookPrincipal = Effect.serviceOption(McpInvocationContext.McpInvocationContext).pipe(
  Effect.flatMap((scope) => {
    const client = Option.getOrUndefined(scope)?.client;
    return client === undefined
      ? Effect.fail(
          new McpSchema.Forbidden({
            message: "Webhook delivery needs an outside client's sign-in",
          }),
        )
      : Effect.succeed(client.sessionId);
  }),
);

/** Webhooks reach public addresses only, through a client pinned to the address it checked. */
const layerWebhookTransport = Layer.unwrap(
  Effect.gen(function* () {
    const transport = McpWebhookTransport.make(yield* McpWebhookTransport.allowedHosts);
    return Layer.merge(
      Layer.succeed(McpServer.CallbackGuard, {
        allowsPlaintext: transport.allowsPlaintext,
        check: Effect.fn("McpHttpServer.webhookCallbackCheck")(function* (url: URL) {
          return yield* transport
            .check(url)
            .pipe(Effect.mapError((error) => new McpServer.CallbackRejected(error)));
        }),
      }),
      transport.layerClient,
    );
  }).pipe(Effect.orDie),
);

/**
 * Milestones as MCP events (SEP-3415) for outside clients to poll, stream or receive by webhook.
 * Protocol-level, so no thread lists them.
 */
export const layerMilestoneEvents = Layer.effectDiscard(
  Effect.gen(function* () {
    const annotations = Context.make(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);
    const events = yield* MilestoneEvents.make;
    for (const options of events.threads) {
      yield* McpServer.registerEvent({ ...options, annotations });
    }
    // Listed only while Labs → Workflows is on, since no run can reach them otherwise.
    const workflowAnnotations = Context.make(
      McpSchema.EnabledWhen,
      McpInvocationContext.hiddenUnlessWorkflowEvents,
    );
    for (const options of events.workflows) {
      yield* McpServer.registerEvent({ ...options, annotations: workflowAnnotations });
    }
  }),
).pipe(
  Layer.provide(McpServer.layerEventWebhooks({ principal: webhookPrincipal })),
  Layer.provide(layerWebhookTransport),
);

export const layer = layerMcpTransport(
  Layer.mergeAll(layerTools, layerToolSearch, layerMilestoneEvents).pipe(
    Layer.provide(ToolFailures.layer),
  ),
);
