import {
  type AgentFeedbackMode,
  type AuthMcpClientAccess,
  type EnvironmentId,
  McpCapabilityUnavailableError,
  OrchestratorMcpFailure,
  PreviewAutomationUnavailableError,
  type ProviderInstanceId,
  type ProviderInteractionMode,
  type ProjectId,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2OutsideSender,
  type RuntimeMode,
  type SuiteId,
  type ThreadId,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import type * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import type { McpToolExposureMode } from "@kcode/provider-core/server/mcpSession";
import { formatThreadLink, hostedThreadLink } from "@kcode/shared/threadLinks";

const ALL_MCP_CAPABILITIES = [
  "preview",
  "orchestration",
  "worktree",
  "device",
  "pull-requests",
  "issues",
  "background-wait",
] as const;
export type McpCapability = (typeof ALL_MCP_CAPABILITIES)[number];

export interface McpThreadCaller {
  readonly threadId: ThreadId;
  readonly providerSessionId: string;
  readonly providerInstanceId: ProviderInstanceId;
  /** A delegated child task; its parent owns the work it hands back. */
  readonly subagent?: boolean;
}

export interface McpClientCaller {
  readonly sessionId: string;
  readonly label: string;
  readonly access: AuthMcpClientAccess;
  /** Set for a static API token; its stream ends when that token is revoked. */
  readonly apiTokenId?: string | undefined;
  /** A static API token's mode. OAuth clients leave it unset, which reads as unattended. */
  readonly authority?: "delegated" | "unattended" | undefined;
  /**
   * Another KCode environment's peer link. What it starts here carries its
   * session as `linkOrigin`, and it changes only that work (`linkOrigin.ts`).
   */
  readonly linked?: boolean | undefined;
  /** When a peer link's session ends unless it is used again, answered as `KCode-Link-Expires-At`. */
  readonly linkExpiresAt?: DateTime.Utc | undefined;
  /**
   * Narrower modes the client asked for on this request (`KCode-Mode-Limit`):
   * another environment passing on the limits of the agent it calls for.
   */
  readonly narrowedTo?: ClientModes | undefined;
  /** A linked environment's thread this request is made for (`KCode-Sender-Thread`). */
  readonly senderThread?: OrchestrationV2LinkedSender | undefined;
  /** An outside client's thread links go through this hosted app, as Copy thread's do. */
  readonly hostedAppUrl?: string | undefined;
}

/**
 * `KCode-Mode-Limit: <runtimeMode>/<interactionMode>` lets an OAuth client cap
 * a request below what it was approved with: another environment passes on
 * the limits of the agent it calls for. It can only narrow (see
 * `clientModeCeiling`), so a client gains nothing by sending a broad one.
 */
export const MODE_LIMIT_HEADER = "kcode-mode-limit";

/**
 * `KCode-Link-Expires-At: <ISO time>` answers a peer link's request with when its
 * session now ends. Using a link renews it, so the linking side keeps this.
 */
export const LINK_EXPIRES_AT_HEADER = "kcode-link-expires-at";

/**
 * `KCode-Sender-Thread: <environmentId>/<threadId>/<title>`, each URI-encoded: the
 * thread another environment makes a request for, so what it sends here can name
 * it. Read only from a linked client.
 */
export const SENDER_THREAD_HEADER = "kcode-sender-thread";

/** A header because older peers reject unknown tool arguments. */
export const QUESTION_CURSOR_HEADER = "kcode-question-cursor";

/**
 * `KCode-Sender-Role: <role>` with the sender thread header: the role of the thread there, when
 * KCode gives it one beyond an ordinary agent. Read only from a linked client.
 */
export const SENDER_ROLE_HEADER = "kcode-sender-role";

/**
 * `KCode-Sender-Turn: user` with the sender thread header: the user typed the turn that made the
 * call, so a Suite agent there still has the user's authority. Read only from a linked client.
 */
export const SENDER_TURN_HEADER = "kcode-sender-turn";

/**
 * `KCode-Link-Label: <URI-encoded name>`: a linked environment's current name. The
 * session keeps the name it had when it paired, so a rename reaches here this way.
 * Read only from a linked client.
 */
export const LINK_LABEL_HEADER = "kcode-link-label";

export interface ClientModes {
  readonly runtimeMode: RuntimeMode;
  readonly interactionMode: ProviderInteractionMode;
}

const runtimeModeRank: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};
const interactionModeRank: Record<ProviderInteractionMode, number> = { plan: 0, default: 1 };

/**
 * The modes a client caller's writes are capped at: what it was approved
 * with, narrowed by what it asked for on this request. A read-only client
 * never reaches a write (`McpToolAccess` refuses it first), so it maps to the
 * lowest runtime mode rather than to nothing.
 */
export const clientModeCeiling = (client: McpClientCaller | undefined): ClientModes => {
  const approved: ClientModes = {
    runtimeMode:
      client === undefined || client.access === "read-only" ? "approval-required" : client.access,
    interactionMode: "default",
  };
  const asked = client?.narrowedTo;
  if (asked === undefined) return approved;
  return {
    runtimeMode:
      runtimeModeRank[asked.runtimeMode] < runtimeModeRank[approved.runtimeMode]
        ? asked.runtimeMode
        : approved.runtimeMode,
    interactionMode:
      interactionModeRank[asked.interactionMode] < interactionModeRank[approved.interactionMode]
        ? asked.interactionMode
        : approved.interactionMode,
  };
};

/**
 * A client approved above an administrator's runtime-mode ceiling acts as if it had narrowed
 * itself to the ceiling, so what it starts and schedules is not refused for a mode it never chose.
 */
export const withRuntimeModeCeiling = (
  scope: McpInvocationScope,
  ceiling: RuntimeMode | undefined,
): McpInvocationScope => {
  if (ceiling === undefined) return scope;
  if (scope.client === undefined) return { ...scope, runtimeModeCeiling: ceiling };
  const asked = scope.client.narrowedTo;
  return {
    ...scope,
    runtimeModeCeiling: ceiling,
    client: {
      ...scope.client,
      narrowedTo: {
        runtimeMode:
          asked !== undefined && runtimeModeRank[asked.runtimeMode] < runtimeModeRank[ceiling]
            ? asked.runtimeMode
            : ceiling,
        interactionMode: asked?.interactionMode ?? "default",
      },
    },
  };
};

/** Thread callers default to their own thread; client callers need thread for tools that act as the caller. */
export interface McpInvocationScope {
  readonly questionCursor?: string | undefined;
  readonly environmentId: EnvironmentId;
  readonly capabilities: ReadonlySet<McpCapability>;
  readonly issuedAt: number;
  readonly requestNamespace: string;
  readonly thread: McpThreadCaller | undefined;
  readonly client: McpClientCaller | undefined;
  /** False while a managed policy turns links off here. */
  readonly linkedEnvironments?: boolean;
  /** The Agent feedback mode here; `/mcp` reads it per request. Unset is off. */
  readonly agentFeedback?: AgentFeedbackMode;
  /** The broadest runtime mode an administrator lets a thread run in here. Unset is full access. */
  readonly runtimeModeCeiling?: RuntimeMode | undefined;
  /** True while Labs → Workflows is on here; `/mcp` reads it per request. Unset is off. */
  readonly workflows?: boolean;
  /** True while Labs → Thread groups is on here; `/mcp` reads it per request. Unset is off. */
  readonly threadGroups?: boolean;
  /**
   * The origin this `/mcp` request reached, e.g. a KCode Connect tunnel. Hosted clients cannot
   * see the URL they were configured with, so links they must fetch carry it. Unset in-process.
   */
  readonly origin?: string | undefined;
  /** False when the calling thread's project is on no forge KCode reads; `/mcp` reads it per request. */
  readonly forge?: boolean;
  /** True when the calling thread is in the Maestro project; `/mcp` reads it per request. */
  readonly maestro?: boolean;
  /** True while the Project knowledge setting is on here; `/mcp` reads it per request. */
  readonly projectKnowledgeEnabled?: boolean;
  /** True when the calling thread's advisor resolves active; `/mcp` reads it per request. */
  readonly advisorActive?: boolean;
  /** The calling thread's own modes; `/mcp` reads it per request. */
  readonly threadModes?: ClientModes | undefined;
  /** True when the calling thread's current turn is Maestro's; `/mcp` reads it per request. */
  readonly reportsToMaestro?: boolean;
  /** True when the calling thread's current turn is a Suite agent's; `/mcp` reads it per request. */
  readonly reportsToSuite?: boolean;
  /**
   * The Suite the calling thread belongs to, whether it coordinates it and the Suite's title;
   * `/mcp` reads it per request. Membership can change mid-thread, so the read is cached only
   * briefly. A thread whose Suite lives on a linked machine is known by this environment's mirror.
   */
  readonly suite?: {
    readonly suiteId: SuiteId;
    readonly agent: boolean;
    readonly title: string;
    /** The user typed the message that started this turn, so a Suite agent has their authority. */
    readonly directTurn?: true;
  };
  /**
   * The project the calling thread works in, when project knowledge is on for it; `/mcp` reads it
   * per request. Eligible project threads read and write the project's memory and Artifacts.
   */
  readonly project?: {
    readonly projectId: ProjectId;
    readonly title: string;
  };
  /** Set from `kcode-tool-exposure` when an ACP client defers optional KCode MCP tools. */
  readonly toolExposure?: McpToolExposureMode | undefined;
}

/**
 * KCode renders `kcode-thread://` links as thread chips. Other MCP clients cannot open them, so
 * they get the hosted link Copy thread copies, which opens the thread in either app or a browser.
 * A known `title` labels the chip for clients that cannot load this environment's threads.
 */
export const threadLinkFor = (
  scope: Pick<McpInvocationScope, "environmentId" | "client">,
  threadId: ThreadId,
  title?: string,
): string => {
  const hostedAppUrl = scope.client?.hostedAppUrl;
  const ref = { environmentId: scope.environmentId, threadId };
  return hostedAppUrl === undefined
    ? formatThreadLink(ref, title)
    : hostedThreadLink(ref, hostedAppUrl);
};

export class McpInvocationContext extends Context.Service<
  McpInvocationContext,
  McpInvocationScope
>()("kcode/mcp/McpInvocationContext") {}

export const pendingUploadOwner = (scope: McpInvocationScope): string =>
  scope.thread?.threadId ?? scope.requestNamespace;

/**
 * A caller signed in from outside KCode with no thread to act as: an OAuth client, a static API
 * token, or the CLI. A linked peer is another KCode environment, not an outside orchestrator, and
 * it acts through what that environment's thread sent.
 */
export const externalControlClient = (scope: McpInvocationScope): boolean =>
  scope.thread === undefined && scope.client !== undefined && scope.client.linked !== true;

/** The sender label an outside control client's message carries; absent for threads and links. */
export const outsideSenderOf = (
  scope: McpInvocationScope,
): OrchestrationV2OutsideSender | undefined =>
  scope.client === undefined || !externalControlClient(scope)
    ? undefined
    : {
        label: scope.client.label,
        authority: scope.client.authority ?? "unattended",
      };

/**
 * `McpSchema.EnabledWhen` for tools a delegated child must not see or call.
 * EnabledWhen only receives the MCP client profile, so read the KCode caller from the request fiber.
 */
export const hiddenFromSubagents = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread?.subagent !== true;
};

/**
 * `McpSchema.EnabledWhen` for `tool_batch`: only a thread caller a full-access/default
 * thread may batch. Discovery only; the handler re-checks the live caller.
 */
export const visibleToBatchCallers = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  if (scope === undefined) return true;
  if (scope.thread === undefined || scope.thread.subagent === true) return false;
  if (scope.runtimeModeCeiling !== undefined && scope.runtimeModeCeiling !== "full-access")
    return false;
  const narrowed = scope.client?.narrowedTo;
  if (
    narrowed !== undefined &&
    (narrowed.runtimeMode !== "full-access" || narrowed.interactionMode !== "default")
  )
    return false;
  const modes = scope.threadModes;
  if (
    modes !== undefined &&
    (modes.runtimeMode !== "full-access" || modes.interactionMode !== "default")
  )
    return false;
  return true;
};

/**
 * `McpSchema.EnabledWhen` for tools that act as the calling thread: a client
 * from outside has none. Discovery only; `McpToolAccess` still refuses the
 * call, and `toLayer` requires this on every thread-bound declaration.
 */
export const hiddenFromOutsideClients = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope === undefined || scope.thread !== undefined;
};

/** `hiddenFromOutsideClients`, and hidden from a thread whose provider cannot hold for background work. */
export const hiddenWithoutBackgroundWait = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    scope === undefined || (scope.thread !== undefined && scope.capabilities.has("background-wait"))
  );
};

/** `McpSchema.EnabledWhen` for tools only a client outside a thread drives, such as the CLI. */
export const hiddenFromThreads = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread === undefined;
};

/**
 * `McpSchema.EnabledWhen` for tools one environment calls on another over a link, which no agent
 * and no other outside client is offered. Discovery only: the handler refuses the call too.
 */
export const linkedCallersOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.client?.linked === true;
};

/** `McpSchema.EnabledWhen` for tools that only serve links, hidden while a policy turns them off. */
export const hiddenWhileLinksOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.linkedEnvironments !== false;
};

/** `McpSchema.EnabledWhen` for thread group tools. Discovery only: the handler refuses the call too. */
export const hiddenWhileThreadGroupsOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.threadGroups === true;
};

/** `McpSchema.EnabledWhen` for agent feedback tools, for every client including `kcode feedback`. */
export const hiddenWhileFeedbackOff = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.agentFeedback !== undefined && scope.agentFeedback !== "off";
};

/** `McpSchema.EnabledWhen` for workflow event types: outside clients only, while Workflows is on. */
export const hiddenUnlessWorkflowEvents = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope !== undefined && scope.thread === undefined && scope.workflows === true;
};

/** `McpSchema.EnabledWhen` for tools that act on the thread's forge, hidden where it has none. */
export const hiddenWithoutForge = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.forge !== false;
};

/**
 * `McpSchema.EnabledWhen` for `kcode_advisor`: a calling thread whose advisor resolves active.
 * Discovery only; the handler resolves again and answers `unavailable`.
 */
export const visibleWhenAdvisorActive = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.advisorActive === true;
};

/**
 * `McpSchema.EnabledWhen` for Maestro's own tools, which no other thread pays for. A request with
 * no scope at all is discovery, which is not a Maestro thread, so they stay unlisted. Discovery
 * only: the handlers refuse other callers too.
 */
export const visibleToMaestroOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.maestro === true;
};

/** `McpSchema.EnabledWhen` for tools only a thread working for Maestro can use. */
export const visibleToMaestroOwnedOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.reportsToMaestro === true;
};

/**
 * `McpSchema.EnabledWhen` for `kcode_maestro_send`: every thread except Maestro's own, which has
 * only itself to message. Any agent can ask Maestro for a decision or a KCode setting change.
 */
export const visibleToNonMaestroThreads = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.maestro !== true;
};

/** `McpSchema.EnabledWhen` for tools only a thread working for a Suite agent can use. */
export const visibleToSuiteOwnedOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.reportsToSuite === true;
};

/**
 * `McpSchema.EnabledWhen` for a Suite agent's own tools, which no other thread pays for. Discovery
 * only: the handlers refuse other callers too.
 */
export const visibleToSuiteAgentOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.suite?.agent === true;
};

/**
 * `McpSchema.EnabledWhen` for tools every thread in a project with project knowledge can use,
 * and for Maestro while the Project knowledge setting is on. Discovery only: the handlers refuse
 * other callers too.
 */
export const visibleToProjectThreadsOrMaestro = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    scope?.project !== undefined ||
    (scope?.thread !== undefined &&
      scope.maestro === true &&
      scope.projectKnowledgeEnabled === true)
  );
};

/** `McpSchema.EnabledWhen` for tools every thread in a Suite can use, its agent included. */
export const visibleToSuiteThreadsOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope?.thread !== undefined && scope.suite !== undefined;
};

/**
 * `visibleToSuiteThreadsOnly`, and listed for an outside control client, which names its Suite in
 * the call instead of acting as one of its threads.
 */
export const visibleToSuiteThreadsOrExternal = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    (scope?.thread !== undefined && scope.suite !== undefined) ||
    (scope !== undefined && externalControlClient(scope))
  );
};

/**
 * `visibleToSuiteThreadsOrExternal`, and listed for Maestro, which reads the wikis of every
 * Suite on this machine.
 */
export const visibleToSuiteThreadsExternalOrMaestro = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    (scope?.thread !== undefined && (scope.suite !== undefined || scope.maestro === true)) ||
    (scope !== undefined && externalControlClient(scope))
  );
};

/**
 * `visibleToSuiteAgentOnly`, and listed for an outside control client, which acts for the Suite's
 * owner rather than as one of its threads.
 */
export const visibleToSuiteAgentOrExternal = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    (scope?.thread !== undefined && scope.suite?.agent === true) ||
    (scope !== undefined && externalControlClient(scope))
  );
};

/** `visibleToMaestroOnly`, and listed for an outside control client, which reads one Maestro memory. */
export const visibleToMaestroOrExternal = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return (
    (scope?.thread !== undefined && scope.maestro === true) ||
    (scope !== undefined && externalControlClient(scope))
  );
};

/**
 * `McpSchema.EnabledWhen` for the standalone control plane: an outside client with no thread to
 * act as. The control plane names its Suite or Maestro explicitly, so no thread's tool list grows.
 * Discovery only: the handlers refuse other callers too.
 */
export const visibleToExternalControlOnly = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope = fiber && Context.getOrUndefined(fiber.context, McpInvocationContext);
  return scope !== undefined && externalControlClient(scope);
};

export type McpCapabilityError<C extends McpCapability> = C extends "preview"
  ? PreviewAutomationUnavailableError
  : McpCapabilityUnavailableError;

const missingCapability = (
  invocation: McpInvocationScope,
  capability: McpCapability,
): PreviewAutomationUnavailableError | McpCapabilityUnavailableError => {
  const fields = {
    environmentId: invocation.environmentId,
    ...(invocation.thread === undefined
      ? {}
      : {
          threadId: invocation.thread.threadId,
          providerSessionId: invocation.thread.providerSessionId,
          providerInstanceId: invocation.thread.providerInstanceId,
        }),
  };
  return capability === "preview"
    ? new PreviewAutomationUnavailableError({ capability, ...fields })
    : new McpCapabilityUnavailableError({ capability, ...fields });
};

export const requireMcpCapability = <const C extends McpCapability>(
  capability: C,
): Effect.Effect<McpInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation) => invocation.capabilities.has(capability),
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

export const requireThreadMcpCapability = <const C extends "preview" | "device">(
  capability: C,
): Effect.Effect<McpThreadInvocationScope, McpCapabilityError<C>, McpInvocationContext> =>
  McpInvocationContext.pipe(
    Effect.filterOrFail(
      (invocation): invocation is McpThreadInvocationScope =>
        invocation.capabilities.has(capability) && invocation.thread !== undefined,
      (invocation) => missingCapability(invocation, capability) as McpCapabilityError<C>,
    ),
    Effect.withSpan("mcp.requireCapability"),
  );

const threadCallerRequired = (operation: string) =>
  new OrchestratorMcpFailure({
    code: "thread_credential_required",
    message: `${operation} acts as the calling KCode thread, so it needs an agent running inside KCode. This MCP client signed in from outside a thread.`,
  });

export type McpThreadInvocationScope = McpInvocationScope & { readonly thread: McpThreadCaller };

export const requireThreadScope = (scope: McpInvocationScope, operation: string) =>
  scope.thread === undefined
    ? Effect.fail(threadCallerRequired(operation))
    : Effect.succeed(scope as McpThreadInvocationScope);

/**
 * A tool that acts as the calling thread, or takes an explicit Suite from an outside control
 * client. A linked peer has no thread here and does not get this: its own environment acts for it.
 */
export const requireThreadOrExternalClient = (scope: McpInvocationScope, operation: string) =>
  scope.thread !== undefined
    ? Effect.succeed(scope as McpThreadInvocationScope)
    : externalControlClient(scope)
      ? Effect.succeed(scope)
      : Effect.fail(threadCallerRequired(operation));
