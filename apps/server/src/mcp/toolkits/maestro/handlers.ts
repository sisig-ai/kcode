import {
  CommandId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ChatAttachment,
  type ModelSelection,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as NodeOS from "node:os";

import * as ServerConfig from "../../../config.ts";
import { MAESTRO_PROJECT_ID } from "../../../orchestration/Services/MaestroService.ts";
import * as OrchestrationEngine from "../../../orchestration/Services/OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import {
  MaestroDispatchFailedError,
  MaestroFileAccessDeniedError,
  MaestroFileReadFailedError,
  MaestroFileTooLargeError,
  MaestroModelUnavailableError,
  MaestroProjectNotFoundError,
  MaestroProjectTargetError,
  MaestroSelfSteeringError,
  MaestroSpawnCapError,
  MaestroThreadNotFoundError,
  MaestroToolkit,
  type MaestroReadThreadResult,
  type MaestroSpawnThreadResult,
  type MaestroWaitThreadResult,
  type MaestroFindProjectsInput,
  type MaestroInterruptThreadInput,
  type MaestroListThreadsInput,
  type MaestroReadFileInput,
  type MaestroReadThreadInput,
  type MaestroSendThreadInput,
  type MaestroSpawnThreadInput,
  type MaestroWaitThreadInput,
} from "./tools.ts";

export const MAX_SPAWNS_PER_TURN = 8;
export const READ_FILE_LIMIT_BYTES = 256 * 1024;
const MESSAGE_HEAD_CHARS = 2_000;
const ASSISTANT_HEAD_CHARS = 4_000;
const ACTIVITY_LIMIT = 50;
const DEFAULT_MESSAGE_LIMIT = 20;
const MAX_MESSAGE_LIMIT = 100;
const DEFAULT_WAIT_MS = 600_000;
const WAIT_POLL_INTERVAL_MS = 2_000;
const LIST_LIMIT = 50;

const SECRET_DIR_NAMES = [
  ".ssh",
  ".gnupg",
  ".aws",
  ".azure",
  ".kube",
  ".password-store",
  ".config/gh",
  ".config/gcloud",
] as const;

const MAX_TITLE_CHARS = 80;

const isRunningSession = (shell: OrchestrationThreadShell): boolean =>
  shell.session?.status === "starting" || shell.session?.status === "running";

const isRunningTurn = (shell: OrchestrationThreadShell): boolean =>
  shell.latestTurn?.state === "running";

/**
 * A spawn can be visible before its provider session reports `starting`, so a
 * thread with a user message and no turn yet still counts as in flight.
 */
const isRunningOrStarting = (shell: OrchestrationThreadShell): boolean =>
  isRunningSession(shell) ||
  isRunningTurn(shell) ||
  (shell.latestTurn === null && shell.session === null && shell.latestUserMessageAt !== null);

const threadStatus = (
  shell: OrchestrationThreadShell,
): "running" | "blocked" | "idle" | "archived" => {
  if (shell.archivedAt !== null) return "archived";
  if (isRunningOrStarting(shell)) return "running";
  if (shell.hasPendingApprovals || shell.hasPendingUserInput) return "blocked";
  return "idle";
};

const latestTurnOf = (thread: Pick<OrchestrationThread, "latestTurn">) =>
  thread.latestTurn === null
    ? null
    : {
        turnId: thread.latestTurn.turnId,
        state: thread.latestTurn.state,
        requestedAt: thread.latestTurn.requestedAt,
        completedAt: thread.latestTurn.completedAt,
      };

const shellTurnOf = latestTurnOf;

const attachmentSummary = (attachments: ReadonlyArray<ChatAttachment> | undefined) =>
  (attachments ?? []).map((attachment) => ({ type: attachment.type, name: attachment.name }));

export const titleFromPrompt = (prompt: string): string => {
  const firstLine = prompt.split(/\r?\n/, 1)[0]?.trim() ?? "";
  const title = firstLine.slice(0, MAX_TITLE_CHARS).trim();
  return title.length > 0 ? title : "Delegated task";
};

const head = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

const samePath = (a: string, b: string): boolean => {
  const strip = (value: string) => value.replace(/[/\\]+$/, "");
  return strip(a) === strip(b);
};

const isWithin = (path: Path.Path, root: string, target: string): boolean => {
  const relative = path.relative(root, target);
  if (relative === "") return true;
  return !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
};

const failureOf = (error: unknown) => new MaestroDispatchFailedError({ cause: error });

const make = Effect.gen(function* () {
  const engine = yield* OrchestrationEngine.OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* Crypto.Crypto;

  const commandId = (tag: string) =>
    crypto.randomUUIDv4.pipe(
      Effect.orDie,
      Effect.map((uuid) => CommandId.make(`server:mcp-maestro:${tag}:${uuid}`)),
    );

  const randomId = () => crypto.randomUUIDv4.pipe(Effect.orDie);

  const nowIso = () => DateTime.now.pipe(Effect.map(DateTime.formatIso));

  /** Per provider session, one running turn's spawn budget; a new turn resets it. */
  const spawnBudgets = new Map<string, { readonly turnKey: string; count: number }>();

  const reserveSpawn = (
    scope: McpInvocationContext.McpInvocationScope,
    caller: Option.Option<OrchestrationThreadShell>,
  ): boolean => {
    const turnKey = Option.isSome(caller)
      ? (caller.value.latestTurn?.turnId ?? caller.value.session?.activeTurnId ?? "idle")
      : "idle";
    const current = spawnBudgets.get(scope.providerSessionId);
    if (current === undefined || current.turnKey !== turnKey) {
      spawnBudgets.set(scope.providerSessionId, { turnKey, count: 1 });
      return true;
    }
    if (current.count >= MAX_SPAWNS_PER_TURN) return false;
    current.count += 1;
    return true;
  };

  const requireCapability = McpInvocationContext.requireMcpCapability("orchestration");

  const callerShell = (scope: McpInvocationContext.McpInvocationScope) =>
    snapshots
      .getThreadShellById(scope.threadId)
      .pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not read the Maestro thread shell", { cause }).pipe(
            Effect.as(Option.none()),
          ),
        ),
      );

  const requireThread = (threadId: ThreadId) =>
    snapshots.getThreadShellById(threadId).pipe(
      Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })),
      Effect.flatMap((thread) =>
        Effect.fromOption(thread, () => new MaestroThreadNotFoundError({ threadId })),
      ),
    );

  const dispatch = (command: OrchestrationCommand) =>
    engine
      .dispatch(command)
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause as Cause.Cause<never>)
            : Effect.fail(failureOf(Cause.squash(cause))),
        ),
      );

  const projectSummary = (project: OrchestrationProjectShell) => ({
    projectId: project.id,
    title: project.title,
    workspaceRoot: project.workspaceRoot,
    defaultModel: project.defaultModelSelection?.model ?? null,
    defaultProviderInstanceId: project.defaultModelSelection?.instanceId ?? null,
  });

  /**
   * Resolves the project a spawn targets. `requested` may be a project id, an
   * existing workspace-root path, or a NEW absolute/`~/` path — in which case
   * the project is created on the spot so Maestro can always open a fresh
   * workspace for fresh work. Relative paths resolve against the process cwd
   * and are rejected when they land outside the user's home.
   */
  const resolveProject = Effect.fn("mcp.toolkits.maestro.resolveProject")(function* (
    projects: ReadonlyArray<OrchestrationProjectShell>,
    requested: string | undefined,
  ) {
    if (requested === undefined) {
      const candidates = projects.filter((project) => project.id !== MAESTRO_PROJECT_ID);
      if (candidates.length === 1 && candidates[0] !== undefined) {
        return candidates[0];
      }
      return yield* new MaestroProjectNotFoundError({ project: "(unspecified)" });
    }
    const match = projects.find(
      (project) =>
        project.id === requested ||
        samePath(project.workspaceRoot, requested) ||
        samePath(project.workspaceRoot, path.resolve(requested)),
    );
    if (match !== undefined) return match;

    // A path that matches no project creates one, so Maestro can always open
    // a fresh workspace for fresh work. A concurrent create or a lost race
    // falls back to whatever the projection shows.
    const home = NodeOS.homedir();
    const expanded =
      requested === "~" || requested.startsWith(`~${path.sep}`)
        ? path.join(home, requested.slice(2))
        : requested;
    const resolved = path.resolve(expanded);
    const title = path.basename(resolved).trim();
    if (!title || resolved === path.sep || !isWithin(path, home, resolved)) {
      return yield* new MaestroProjectNotFoundError({ project: requested });
    }
    const projectId = ProjectId.make(yield* randomId());
    const createdAt = yield* nowIso();
    // Dispatch the create; a duplicate (lost race) is not an error — the
    // projection re-read below is the source of truth either way.
    yield* dispatch({
      type: "project.create",
      commandId: yield* commandId("spawn-project-create"),
      projectId,
      title,
      workspaceRoot: resolved,
      createWorkspaceRootIfMissing: true,
      createdAt,
    }).pipe(Effect.catch(() => Effect.void));
    const fresh = yield* snapshots
      .getProjectShells()
      .pipe(Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })));
    const shell = fresh.find((project) => samePath(project.workspaceRoot, resolved));
    if (shell === undefined) {
      return yield* new MaestroProjectNotFoundError({ project: requested });
    }
    return shell;
  });

  const readDetail = (threadId: ThreadId, limit: number) =>
    snapshots
      .getThreadDetailSnapshot(threadId, {
        turnLimit: Math.max(1, Math.min(limit, 20)),
      })
      .pipe(
        Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })),
        Effect.flatMap((snapshot) =>
          Effect.fromOption(snapshot, () => new MaestroThreadNotFoundError({ threadId })),
        ),
      );

  const readThreadResult = (
    snapshot: { readonly thread: OrchestrationThread },
    limit: number,
  ): MaestroReadThreadResult => {
    const thread = snapshot.thread;
    return {
      threadId: thread.id,
      projectId: thread.projectId,
      title: thread.title,
      sessionStatus: thread.session?.status ?? null,
      latestTurn: latestTurnOf(thread),
      messages: thread.messages.slice(-limit).map((message) => ({
        role: message.role,
        text: head(message.text, MESSAGE_HEAD_CHARS),
        attachments: attachmentSummary(message.attachments),
        turnId: message.turnId,
        streaming: message.streaming,
        createdAt: message.createdAt,
      })),
      activities: thread.activities.slice(-ACTIVITY_LIMIT).map((activity) => ({
        kind: activity.kind,
        summary: activity.summary,
        tone: activity.tone,
        createdAt: activity.createdAt,
      })),
    };
  };

  const assertNotSelf = (scope: McpInvocationContext.McpInvocationScope, threadId: ThreadId) =>
    threadId === scope.threadId
      ? Effect.fail(new MaestroSelfSteeringError({ threadId }))
      : Effect.void;

  return MaestroToolkit.of({
    maestro_spawn_thread: (input: MaestroSpawnThreadInput) =>
      Effect.gen(function* () {
        const scope = yield* requireCapability;
        const caller = yield* callerShell(scope);
        const projects = yield* snapshots
          .getProjectShells()
          .pipe(Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })));
        const project = yield* resolveProject(projects, input.project);
        if (project.id === MAESTRO_PROJECT_ID) {
          return yield* new MaestroProjectTargetError({});
        }
        const modelSelection: ModelSelection | undefined =
          input.model !== undefined
            ? {
                instanceId: ProviderInstanceId.make(input.model.providerInstanceId),
                model: input.model.model,
              }
            : (project.defaultModelSelection ??
              (Option.isSome(caller) ? caller.value.modelSelection : undefined));
        if (modelSelection === undefined) {
          return yield* new MaestroModelUnavailableError({});
        }
        if (!reserveSpawn(scope, caller)) {
          return yield* new MaestroSpawnCapError({ limit: MAX_SPAWNS_PER_TURN });
        }

        const threadId = ThreadId.make(yield* randomId());
        const createdAt = yield* nowIso();
        const title = input.title ?? titleFromPrompt(input.prompt);
        const runtimeMode = input.runtimeMode ?? "approval-required";

        yield* dispatch({
          type: "thread.create",
          commandId: yield* commandId("spawn-create"),
          threadId,
          projectId: project.id,
          title,
          modelSelection,
          runtimeMode,
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdAt,
        });
        yield* dispatch({
          type: "thread.turn.start",
          commandId: yield* commandId("spawn-turn-start"),
          threadId,
          message: {
            messageId: MessageId.make(yield* randomId()),
            role: "user",
            text: input.prompt,
            attachments: [],
          },
          modelSelection,
          titleSeed: title,
          runtimeMode,
          interactionMode: "default",
          createdAt,
        });

        const result: MaestroSpawnThreadResult = {
          threadId,
          projectId: project.id,
          title,
          link: `/${scope.environmentId}/${threadId}`,
        };
        return result;
      }),

    maestro_send_thread: (input: MaestroSendThreadInput) =>
      Effect.gen(function* () {
        const scope = yield* requireCapability;
        yield* assertNotSelf(scope, input.threadId);
        const thread = yield* requireThread(input.threadId);
        const running = isRunningOrStarting(thread);
        const mode = input.mode ?? "queue";
        if (mode === "interrupt" && running) {
          yield* dispatch({
            type: "thread.turn.interrupt",
            commandId: yield* commandId("send-interrupt"),
            threadId: input.threadId,
            createdAt: yield* nowIso(),
          });
        }
        yield* dispatch({
          type: "thread.turn.start",
          commandId: yield* commandId("send-turn-start"),
          threadId: input.threadId,
          message: {
            messageId: MessageId.make(yield* randomId()),
            role: "user",
            text: input.message,
            attachments: [],
          },
          runtimeMode: thread.runtimeMode,
          interactionMode: thread.interactionMode,
          createdAt: yield* nowIso(),
        });
        return { threadId: input.threadId, mode, threadWasRunning: running };
      }),

    maestro_read_thread: (input: MaestroReadThreadInput) =>
      Effect.gen(function* () {
        yield* requireCapability;
        const limit = Math.min(
          Math.max(input.limit ?? DEFAULT_MESSAGE_LIMIT, 1),
          MAX_MESSAGE_LIMIT,
        );
        const snapshot = yield* readDetail(input.threadId, limit);
        return readThreadResult(snapshot, limit);
      }),

    maestro_list_threads: (input: MaestroListThreadsInput) =>
      Effect.gen(function* () {
        yield* requireCapability;
        const shell = yield* snapshots
          .getShellSnapshot()
          .pipe(Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })));

        // Maestro conversations are not steer targets; only project threads
        // are listed.
        let threads = shell.threads.filter((thread) => thread.projectId !== MAESTRO_PROJECT_ID);
        const projectFilter = input.project;
        if (projectFilter !== undefined) {
          const project = shell.projects.find(
            (candidate) =>
              candidate.id === projectFilter ||
              samePath(candidate.workspaceRoot, projectFilter) ||
              samePath(candidate.workspaceRoot, path.resolve(projectFilter)),
          );
          threads =
            project === undefined
              ? []
              : threads.filter((thread) => thread.projectId === project.id);
        }
        const query = input.query?.trim();
        if (query !== undefined && query.length >= 2) {
          const matches = yield* snapshots
            .searchThreads({ query, limit: LIST_LIMIT })
            .pipe(Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })));
          const matchedIds = new Set(matches.matches.map((match) => match.threadId));
          threads = threads.filter((thread) => matchedIds.has(thread.id));
        } else if (query !== undefined && query.length > 0) {
          const needle = query.toLowerCase();
          threads = threads.filter(
            (thread) =>
              thread.title.toLowerCase().includes(needle) ||
              thread.id.toLowerCase().includes(needle),
          );
        }
        if (input.active === true) {
          threads = threads.filter((thread) => thread.archivedAt === null);
        }

        return {
          threads: threads
            .toSorted((a, b) =>
              a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
            )
            .slice(0, LIST_LIMIT)
            .map((thread) => ({
              threadId: thread.id,
              projectId: thread.projectId,
              title: thread.title,
              status: threadStatus(thread),
              sessionStatus: thread.session?.status ?? null,
              latestTurnState: thread.latestTurn?.state ?? null,
              updatedAt: thread.updatedAt,
            })),
        };
      }),

    maestro_wait_thread: (input: MaestroWaitThreadInput) =>
      Effect.gen(function* () {
        yield* requireCapability;
        const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_WAIT_MS, 1_800_000);
        const deadline = (yield* Clock.currentTimeMillis) + timeoutMs;
        let thread = yield* requireThread(input.threadId);
        let timedOut = false;

        while (isRunningOrStarting(thread)) {
          const now = yield* Clock.currentTimeMillis;
          if (now >= deadline) {
            timedOut = true;
            break;
          }
          yield* Effect.sleep(Duration.millis(Math.min(WAIT_POLL_INTERVAL_MS, deadline - now)));
          const next = yield* snapshots
            .getThreadShellById(input.threadId)
            .pipe(Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })));
          if (Option.isSome(next)) thread = next.value;
        }

        let latestAssistantMessage: string | null = null;
        if (!timedOut) {
          const snapshot = yield* readDetail(input.threadId, 10).pipe(
            Effect.catchTag("MaestroThreadNotFoundError", () => Effect.succeed(null)),
          );
          if (snapshot !== null) {
            const assistant = snapshot.thread.messages
              .filter((message) => message.role === "assistant")
              .at(-1);
            latestAssistantMessage =
              assistant === undefined ? null : head(assistant.text, ASSISTANT_HEAD_CHARS);
          }
        }

        const result: MaestroWaitThreadResult = {
          threadId: input.threadId,
          timedOut,
          sessionStatus: thread.session?.status ?? null,
          latestTurn: shellTurnOf(thread),
          latestAssistantMessage,
        };
        return result;
      }),

    maestro_interrupt_thread: (input: MaestroInterruptThreadInput) =>
      Effect.gen(function* () {
        const scope = yield* requireCapability;
        yield* assertNotSelf(scope, input.threadId);
        const thread = yield* requireThread(input.threadId);
        if (!isRunningOrStarting(thread)) {
          return { threadId: input.threadId, interrupted: false };
        }
        yield* dispatch({
          type: "thread.turn.interrupt",
          commandId: yield* commandId("interrupt"),
          threadId: input.threadId,
          createdAt: yield* nowIso(),
        });
        return { threadId: input.threadId, interrupted: true };
      }),

    maestro_read_file: (input: MaestroReadFileInput) =>
      Effect.gen(function* () {
        yield* requireCapability;
        const home = NodeOS.homedir();
        const requested = input.path.startsWith("~")
          ? path.join(home, input.path.slice(1).replace(/^[/\\]/, ""))
          : input.path;
        const resolved = path.resolve(requested);
        const allowedRoots = [home, config.stateDir].map((root) => path.resolve(root));
        const deniedRoots = [
          config.secretsDir,
          ...SECRET_DIR_NAMES.map((name) => path.join(home, name)),
        ].map((root) => path.resolve(root));

        const allowed = allowedRoots.some((root) => isWithin(path, root, resolved));
        const denied = deniedRoots.some((root) => isWithin(path, root, resolved));
        if (!allowed || denied) {
          return yield* new MaestroFileAccessDeniedError({ path: resolved });
        }

        const info = yield* fileSystem
          .stat(resolved)
          .pipe(
            Effect.mapError((cause) => new MaestroFileReadFailedError({ path: resolved, cause })),
          );
        if (info.type !== "File") {
          return yield* new MaestroFileReadFailedError({
            path: resolved,
            cause: new Error("not a regular file"),
          });
        }
        const bytes = Number(info.size);
        if (bytes > READ_FILE_LIMIT_BYTES) {
          return yield* new MaestroFileTooLargeError({
            path: resolved,
            sizeBytes: bytes,
            limitBytes: READ_FILE_LIMIT_BYTES,
          });
        }
        const contents = yield* fileSystem
          .readFileString(resolved)
          .pipe(
            Effect.mapError((cause) => new MaestroFileReadFailedError({ path: resolved, cause })),
          );
        return { path: resolved, contents, bytes };
      }),

    maestro_find_projects: (input: MaestroFindProjectsInput) =>
      Effect.gen(function* () {
        yield* requireCapability;
        const projects = yield* snapshots
          .getProjectShells()
          .pipe(Effect.mapError((cause) => new MaestroDispatchFailedError({ cause })));
        const needle = input.query?.trim().toLowerCase();
        return {
          projects: projects
            // The Maestro project is not a workspace for delegated work;
            // hide it so Maestro only offers real projects to spawn into.
            .filter((project) => project.id !== MAESTRO_PROJECT_ID)
            .filter(
              (project) =>
                needle === undefined ||
                needle.length === 0 ||
                project.title.toLowerCase().includes(needle) ||
                project.workspaceRoot.toLowerCase().includes(needle) ||
                project.id.toLowerCase().includes(needle),
            )
            .map(projectSummary),
        };
      }),
  });
});

export const MaestroToolkitHandlersLive = MaestroToolkit.toLayer(make);
