// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import {
  EnvironmentId,
  EventId,
  MAESTRO_PROJECT_ID,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationProjectShell,
  type OrchestrationThread,
  type OrchestrationThreadShell,
} from "@kcode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Crypto from "effect/Crypto";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import type { Tool } from "effect/unstable/ai";
import * as NodeServices from "@effect/platform-node/NodeServices";

import * as ServerConfig from "../../../config.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../../../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../../../orchestration/Services/ProjectionSnapshotQuery.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { MAX_SPAWNS_PER_TURN, MaestroToolkitHandlersLive, titleFromPrompt } from "./handlers.ts";
import { MaestroToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const THREAD_ID = ThreadId.make("thread-maestro");
const TARGET_ID = ThreadId.make("thread-target");
const TURN_ID = TurnId.make("turn-1");

const stateDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-maestro-toolkit-"));
const readablePath = NodePath.join(stateDir, "notes.txt");
NodeFS.writeFileSync(readablePath, "hello maestro", "utf8");
const secretPath = NodePath.join(stateDir, "secrets", "token.txt");
NodeFS.mkdirSync(NodePath.dirname(secretPath), { recursive: true });
NodeFS.writeFileSync(secretPath, "top secret", "utf8");

const testCrypto = Crypto.make({
  randomBytes: (size) => new Uint8Array(size).fill(7),
  digest: (_algorithm, data) => Effect.succeed(data),
});

const invocation = (
  capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  threadId: THREAD_ID,
  providerSessionId: "provider-session-maestro",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(capabilities),
  issuedAt: 1,
});

const project: OrchestrationProjectShell = {
  id: PROJECT_ID,
  title: "Project",
  workspaceRoot: "/workspace/project",
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

const latestTurn = {
  turnId: TURN_ID,
  state: "running" as const,
  requestedAt: "2026-08-20T00:00:00.000Z",
  startedAt: "2026-08-20T00:00:01.000Z",
  completedAt: null,
  assistantMessageId: null,
};

function makeShell(overrides: Partial<OrchestrationThreadShell> = {}): OrchestrationThreadShell {
  return {
    id: TARGET_ID,
    projectId: PROJECT_ID,
    title: "Target thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestTurn: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    ...overrides,
  };
}

const maestroShell = makeShell({
  id: THREAD_ID,
  title: "Maestro",
  projectId: MAESTRO_PROJECT_ID,
  latestTurn,
});

function makeThread(overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: TARGET_ID,
    projectId: PROJECT_ID,
    title: "Target thread",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    pullRequests: [],
    latestTurn: null,
    createdAt: "2026-08-01T00:00:00.000Z",
    updatedAt: "2026-08-20T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    deletedAt: null,
    messages: [
      {
        id: MessageId.make("message-user"),
        role: "user",
        text: "Please fix it",
        attachments: [],
        turnId: null,
        streaming: false,
        createdAt: "2026-08-20T00:00:00.000Z",
        updatedAt: "2026-08-20T00:00:00.000Z",
      },
      {
        id: MessageId.make("message-assistant"),
        role: "assistant",
        text: "I fixed it.",
        attachments: [],
        turnId: TURN_ID,
        streaming: false,
        createdAt: "2026-08-20T00:00:05.000Z",
        updatedAt: "2026-08-20T00:00:05.000Z",
      },
    ],
    proposedPlans: [],
    activities: [
      {
        id: EventId.make("activity-1"),
        tone: "tool",
        kind: "tool.call",
        summary: "Ran the tests",
        payload: null,
        turnId: TURN_ID,
        createdAt: "2026-08-20T00:00:03.000Z",
      },
    ],
    checkpoints: [],
    session: null,
    ...overrides,
  };
}

const serverConfigLayer = Layer.succeed(ServerConfig.ServerConfig, {
  stateDir,
  secretsDir: NodePath.join(stateDir, "secrets"),
} as unknown as ServerConfig.ServerConfig["Service"]);

interface HarnessOptions {
  readonly shell?: OrchestrationThreadShell | null;
  readonly thread?: OrchestrationThread | null;
  readonly shells?: ReadonlyArray<OrchestrationThreadShell>;
  readonly projects?: ReadonlyArray<OrchestrationProjectShell>;
  /** When true, dispatched project.create commands land in the projection (for path-creation tests). */
  readonly materializeProjectCreates?: boolean;
}

const makeHarness = Effect.fn("makeMaestroToolkitHarness")(function* (
  options: HarnessOptions = {},
) {
  const commands = yield* Ref.make<ReadonlyArray<OrchestrationCommand>>([]);
  const shell = options.shell === undefined ? makeShell() : options.shell;
  const shells = options.shells ?? [maestroShell, ...(shell === null ? [] : [shell])];
  const projectsRef = yield* Ref.make<ReadonlyArray<OrchestrationProjectShell>>(
    options.projects ?? [project],
  );
  const projects = options.projects ?? [project];
  const thread = options.thread === undefined ? makeThread() : options.thread;

  const lookupShell = (threadId: ThreadId) => {
    if (threadId === THREAD_ID) return Option.some(maestroShell);
    const found = shells.find((candidate) => candidate.id === threadId);
    return Option.fromNullishOr(found);
  };

  const dispatch: OrchestrationEngineShape["dispatch"] = (command) =>
    Effect.gen(function* () {
      yield* Ref.update(commands, (recorded) => [...recorded, command]);
      if (options.materializeProjectCreates === true && command.type === "project.create") {
        const createdAt = command.createdAt;
        yield* Ref.update(projectsRef, (current) => [
          ...current,
          {
            id: command.projectId,
            title: command.title,
            workspaceRoot: command.workspaceRoot,
            defaultModelSelection: null,
            scripts: [],
            createdAt,
            updatedAt: createdAt,
          } satisfies OrchestrationProjectShell,
        ]);
      }
      return { sequence: 1 };
    });

  const dependencies = Layer.mergeAll(
    Layer.mock(ProjectionSnapshotQuery)({
      getThreadShellById: (threadId) => Effect.succeed(lookupShell(threadId)),
      getProjectShells: () => Ref.get(projectsRef),
      getProjectShellById: (projectId) =>
        Effect.succeed(
          Option.fromNullishOr(projects.find((candidate) => candidate.id === projectId)),
        ),
      getThreadDetailSnapshot: (threadId) =>
        Effect.succeed(
          threadId !== TARGET_ID || thread === null
            ? Option.none()
            : Option.some({ snapshotSequence: 1, thread }),
        ),
      getShellSnapshot: () =>
        Effect.succeed({
          snapshotSequence: 1,
          projects,
          threads: shells,
          updatedAt: "2026-08-20T00:00:00.000Z",
        }),
      searchThreads: () => Effect.succeed({ matches: [] }),
    }),
    Layer.mock(OrchestrationEngineService)({
      readEvents: () => Stream.empty,
      dispatch,
      streamDomainEvents: Stream.empty,
      latestSequence: Effect.succeed(0),
    }),
    Layer.succeed(Crypto.Crypto, testCrypto),
    serverConfigLayer,
    NodeServices.layer,
  );

  const toolkit = yield* MaestroToolkit.pipe(
    Effect.provide(MaestroToolkitHandlersLive.pipe(Layer.provide(dependencies))),
  );
  const call = <Name extends keyof typeof MaestroToolkit.tools>(
    name: Name,
    params: Parameters<typeof toolkit.handle<Name>>[1],
    capabilities: ReadonlyArray<McpInvocationContext.McpCapability> = ["orchestration"],
  ) =>
    toolkit.handle(name, params).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map(
        (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof MaestroToolkit.tools)[Name]>,
      ),
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation(capabilities)),
      Effect.provide(dependencies),
    );
  return { commands, call };
});

describe("maestro toolkit handlers", () => {
  it.effect("refuses a credential without the orchestration capability", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("maestro_find_projects", {}, ["preview", "pull-requests"])
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "McpCapabilityUnavailableError",
        capability: "orchestration",
        threadId: THREAD_ID,
      });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("spawns a thread with a create and a turn start", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("maestro_spawn_thread", {
        prompt: "Fix the flaky test",
        project: PROJECT_ID,
        model: { providerInstanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      });
      expect(result).toMatchObject({
        projectId: PROJECT_ID,
        title: "Fix the flaky test",
      });
      expect(result.link).toBe(`/environment-1/${result.threadId}`);
      expect(yield* Ref.get(harness.commands)).toMatchObject([
        { type: "thread.create", projectId: PROJECT_ID, title: "Fix the flaky test" },
        {
          type: "thread.turn.start",
          threadId: result.threadId,
          message: { role: "user", text: "Fix the flaky test" },
          runtimeMode: "approval-required",
        },
      ]);
    }),
  );

  it.effect("creates a project from a new path and spawns into it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ materializeProjectCreates: true });
      const newRoot = NodePath.join(NodeOS.homedir(), "brand-new-project");
      const result = yield* harness.call("maestro_spawn_thread", {
        prompt: "Fresh workspace work",
        project: newRoot,
      });
      const dispatched = yield* Ref.get(harness.commands);
      const created = dispatched.find((command) => command.type === "project.create");
      expect(created).toMatchObject({
        type: "project.create",
        title: "brand-new-project",
        workspaceRoot: newRoot,
        createWorkspaceRootIfMissing: true,
      });
      const threadCreate = dispatched.find((command) => command.type === "thread.create");
      expect(threadCreate).toMatchObject({ projectId: created!.projectId });
      expect(result.projectId).toBe(created!.projectId);
      expect(result.title).toBe(titleFromPrompt("Fresh workspace work"));
    }),
  );

  it.effect("refuses a new project path outside the home directory", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({ materializeProjectCreates: true });
      const error = yield* harness
        .call("maestro_spawn_thread", {
          prompt: "Nope",
          project: NodePath.join(NodePath.parse(NodeOS.homedir()).root, "outside"),
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "MaestroProjectNotFoundError" });
    }),
  );

  it.effect("refuses to spawn into the Maestro project", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        projects: [
          project,
          {
            ...project,
            id: MAESTRO_PROJECT_ID,
            title: "Maestro",
            workspaceRoot: "/workspace/maestro",
          },
        ],
      });
      const error = yield* harness
        .call("maestro_spawn_thread", { prompt: "Delegate", project: MAESTRO_PROJECT_ID })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "MaestroProjectTargetError" });
      expect(yield* Ref.get(harness.commands)).toEqual([]);
    }),
  );

  it.effect("caps spawns per turn", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      for (let index = 0; index < MAX_SPAWNS_PER_TURN; index += 1) {
        yield* harness.call("maestro_spawn_thread", {
          prompt: `Task ${index}`,
          project: PROJECT_ID,
        });
      }
      const error = yield* harness
        .call("maestro_spawn_thread", { prompt: "One too many", project: PROJECT_ID })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "MaestroSpawnCapError", limit: MAX_SPAWNS_PER_TURN });
    }),
  );

  it.effect("refuses to steer its own thread", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("maestro_send_thread", { threadId: THREAD_ID, message: "Loop" })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "MaestroSelfSteeringError", threadId: THREAD_ID });
    }),
  );

  it.effect("queues a follow-up to a running thread without interrupting it", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shell: makeShell({ latestTurn, session: null }),
      });
      const result = yield* harness.call("maestro_send_thread", {
        threadId: TARGET_ID,
        message: "Also update the docs",
        mode: "queue",
      });
      expect(result).toEqual({ threadId: TARGET_ID, mode: "queue", threadWasRunning: true });
      expect((yield* Ref.get(harness.commands)).map((command) => command.type)).toEqual([
        "thread.turn.start",
      ]);
    }),
  );

  it.effect("interrupts before a steering message when asked", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shell: makeShell({ latestTurn, session: null }),
      });
      const result = yield* harness.call("maestro_send_thread", {
        threadId: TARGET_ID,
        message: "Try a different approach",
        mode: "interrupt",
      });
      expect(result.mode).toBe("interrupt");
      expect((yield* Ref.get(harness.commands)).map((command) => command.type)).toEqual([
        "thread.turn.interrupt",
        "thread.turn.start",
      ]);
    }),
  );

  it.effect("reads a compact thread with message heads and activities", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("maestro_read_thread", { threadId: TARGET_ID, limit: 5 });
      expect(result.threadId).toBe(TARGET_ID);
      expect(result.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
      expect(result.activities).toEqual([
        {
          kind: "tool.call",
          summary: "Ran the tests",
          tone: "tool",
          createdAt: "2026-08-20T00:00:03.000Z",
        },
      ]);
    }),
  );

  it.effect("times a wait out without hanging", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shell: makeShell({ latestTurn, session: null }),
      });
      const fiber = yield* harness
        .call("maestro_wait_thread", {
          threadId: TARGET_ID,
          timeoutMs: 10,
        })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 millis");
      const result = yield* Fiber.join(fiber);
      expect(result).toMatchObject({ threadId: TARGET_ID, timedOut: true });
    }),
  );

  it.effect("returns the latest assistant message once a thread is idle", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        shell: makeShell({ latestTurn: null, session: null, latestUserMessageAt: null }),
      });
      const result = yield* harness.call("maestro_wait_thread", { threadId: TARGET_ID });
      expect(result).toMatchObject({
        timedOut: false,
        latestAssistantMessage: "I fixed it.",
      });
    }),
  );

  it.effect("rejects a path outside the allowed roots", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("maestro_read_file", { path: "/etc/passwd" })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "MaestroFileAccessDeniedError" });
    }),
  );

  it.effect("rejects traversal back into a secrets directory", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("maestro_read_file", { path: secretPath })
        .pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "MaestroFileAccessDeniedError" });
    }),
  );

  it.effect("reads a regular file under the state directory", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness.call("maestro_read_file", { path: readablePath });
      expect(result).toEqual({ path: readablePath, contents: "hello maestro", bytes: 13 });
    }),
  );

  it.effect("lists threads and finds projects", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const threads = yield* harness.call("maestro_list_threads", {});
      expect(threads.threads.map((thread) => thread.threadId)).toContain(TARGET_ID);
      const projects = yield* harness.call("maestro_find_projects", { query: "project" });
      expect(projects.projects).toEqual([
        {
          projectId: PROJECT_ID,
          title: "Project",
          workspaceRoot: "/workspace/project",
          defaultModel: null,
          defaultProviderInstanceId: null,
        },
      ]);
    }),
  );

  it.effect("hides the Maestro project and its threads from discovery", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness({
        projects: [
          project,
          {
            ...project,
            id: MAESTRO_PROJECT_ID,
            title: "Maestro",
            workspaceRoot: "/workspace/maestro",
          },
        ],
      });
      const projects = yield* harness.call("maestro_find_projects", {});
      expect(projects.projects.map((entry) => entry.projectId)).toEqual([PROJECT_ID]);
      const threads = yield* harness.call("maestro_list_threads", {});
      expect(threads.threads.map((thread) => thread.threadId)).toContain(TARGET_ID);
      expect(threads.threads.map((thread) => thread.threadId)).not.toContain(THREAD_ID);
    }),
  );
});
