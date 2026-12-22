import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  MAESTRO_PROJECT_ID,
  MAESTRO_RUNTIME_MODE,
  SUITES_PROJECT_ID,
  SuiteId,
  type ManagedPolicySummary,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
} from "@kcode/contracts";
import type { ProviderInstance } from "@kcode/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as GlobalSkillService from "../globalSkills/GlobalSkillService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";

const projectId = ProjectId.make("project:runtime-policy");
const scratchProjectId = ProjectId.make("project:scratch-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
  readonly projectId?: ProjectId;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId: input.projectId ?? projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = (onLookup?: () => void) =>
  Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread(input) {
        onLookup?.();
        return Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace);
      },
      submodules: () => Effect.succeed([]),
      list: () => Effect.succeed({ folders: [] }),
      scan: () =>
        Effect.succeed({
          workspaceRoot: "/project-root",
          isGitRepository: false,
          codeWorkspaceFile: null,
          folders: [],
        }),
    }),
  );

function seededProjectStoreLayer(
  trackedFolders: ReadonlyArray<{ readonly name: string; readonly path: string }> = [],
) {
  const database = SqlitePersistence.layerMemory;
  const store = ProjectStore.layer.pipe(Layer.provide(database));
  return Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      // Maestro and Suites ensure their coordinator projects in the same store in production.
      const seeded = [
        {
          projectId,
          title: "Project",
          workspaceRoot: "/project-root",
          trackedFolders: [...trackedFolders],
        },
        {
          projectId: MAESTRO_PROJECT_ID,
          title: "Maestro",
          workspaceRoot: "/maestro",
          trackedFolders: [],
        },
        {
          projectId: SUITES_PROJECT_ID,
          title: "Suites",
          workspaceRoot: "/suites",
          trackedFolders: [],
        },
        {
          projectId: scratchProjectId,
          title: "Scratch",
          workspaceRoot: "/scratch",
          trackedFolders: [],
        },
      ];
      yield* Effect.forEach(
        seeded,
        (project, index) =>
          projects.apply({
            sequence: index + 1,
            eventId: EventId.make(`event:runtime-policy:project:${project.projectId}`),
            type: "project.created",
            aggregateKind: "project",
            aggregateId: project.projectId,
            occurredAt: "2026-06-21T00:00:00.000Z",
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            payload: {
              projectId: project.projectId,
              title: project.title,
              workspaceRoot: project.workspaceRoot,
              defaultModelSelection: null,
              scripts: [],
              trackedFolders: project.trackedFolders,
              createdAt: "2026-06-21T00:00:00.000Z",
              updatedAt: "2026-06-21T00:00:00.000Z",
            },
          }),
        { discard: true },
      );
      return projects;
    }),
  ).pipe(Layer.provide(store), Layer.provideMerge(database), Layer.orDie);
}

const scratchProjectIds = new Set<ProjectId>();
const layerManagedFoldersTest = Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
  scratchRoot: Effect.succeedNone,
  settledScratchRoot: Effect.succeedNone,
  ensureScratchProject: Effect.die("unused ensureScratchProject"),
  isScratchProject: (projectId) => Effect.succeed(scratchProjectIds.has(projectId)),
  scratchProjectState: (projectId) =>
    Effect.succeed(scratchProjectIds.has(projectId) ? "scratch" : "not-scratch"),
  folderForThread: () => Effect.succeedNone,
  namedProjectsRoot: "/projects",
  createNamedProject: () => Effect.die("unused createNamedProject"),
});
const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly workspaceFolders?: Layer.Layer<WorkspaceFolders.WorkspaceFolders>;
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone),
    Layer.provide(options?.workspaceFolders ?? layerWorkspaceFoldersTest()),
    Layer.provide(layerManagedFoldersTest),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(seededProjectStoreLayer(options?.trackedFolders)),
  );

const layerTest = layerWithPolicy();

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderDb = seededProjectStoreLayer([{ name: "api", path: "/tracked/api" }]);
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(layerTaskFolderDb),
  Layer.provide(NodeServices.layer),
);
const layerRealGitDriver = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
const layerTaskFolderPolicy = layerWithPolicy(undefined, {
  trackedFolders: [{ name: "api", path: "/tracked/api" }],
  workspaceFolders: WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTaskFolderStore, layerRealGitDriver, layerTaskFolderDb)),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
}).pipe(Layer.provideMerge(layerTaskFolderStore));

it.effect("resolves the checkpoint root without walking the workspace until turn start", () => {
  let lookups = 0;
  const workspaceFolders = layerWorkspaceFoldersTest(() => {
    lookups++;
  });
  return Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
    assert.equal(lookups, 0);
    assert.equal(checkpoint.cwd, "/project-root");
    assert.isUndefined(checkpoint.workspace);
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.equal(lookups, 1);
    assert.equal(turn.cwd, checkpoint.cwd);
    assert.deepEqual(turn.workspace, trackedWorkspace);
  }).pipe(Effect.provide(layerWithPolicy(undefined, { workspaceFolders })));
});

it.effect(
  "hands a turn its checkout's forge variables, kept secret until an adapter reads them",
  () => {
    const checkouts: Array<string> = [];
    const agentEnvironment = Layer.succeed(
      AgentSourceControlEnvironment.AgentSourceControlEnvironment,
      AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
        forCheckout: (cwd) =>
          Effect.sync(() => {
            checkouts.push(cwd);
            return { GH_TOKEN: Redacted.make("work-token") };
          }),
      }),
    );
    return Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
      assert.isUndefined(checkpoint.environment);
      const turn = yield* policy.resolve({ thread, modelSelection });
      assert.deepEqual(checkouts, ["/project-root"]);
      assert.notInclude(JSON.stringify(turn), "work-token");
      assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(turn), { GH_TOKEN: "work-token" });
    }).pipe(Effect.provide(layerWithPolicy(undefined, { agentEnvironment })));
  },
);

it.effect("leaves a provider instance's own GitHub token in charge of its agents", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.isUndefined(turn.environment);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
            forCheckout: Effect.fn("test.forCheckout")(function* () {
              return yield* Effect.succeed({ GH_TOKEN: Redacted.make("work-token") });
            }),
          }),
        ),
        settings: {
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: "codex",
              environment: [{ name: "GH_TOKEN", value: "instance-token", sensitive: true }],
            },
          },
        },
      }),
    ),
  ),
);

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );

  it.effect("pins a Maestro thread to full access with the maestro agent role", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({
          now,
          worktreePath: null,
          // Old Maestro conversations are stored as approval-required.
          runtimeMode: "approval-required",
          projectId: MAESTRO_PROJECT_ID,
        }),
        modelSelection,
      });

      assert.equal(resolved.runtimeMode, MAESTRO_RUNTIME_MODE);
      assert.equal(resolved.agentRole, "maestro");

      const storedFullAccess = yield* policy.resolve({
        thread: makeThread({
          now,
          worktreePath: null,
          runtimeMode: "full-access",
          projectId: MAESTRO_PROJECT_ID,
        }),
        modelSelection,
      });
      assert.equal(storedFullAccess.runtimeMode, MAESTRO_RUNTIME_MODE);

      const ordinary = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection,
      });
      assert.isUndefined(ordinary.agentRole);
      assert.isTrue(ordinary.projectKnowledge);

      scratchProjectIds.add(scratchProjectId);
      const scratch = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null, projectId: scratchProjectId }),
        modelSelection,
      });
      scratchProjectIds.delete(scratchProjectId);
      assert.isUndefined(scratch.projectKnowledge);

      const maestro = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null, projectId: MAESTRO_PROJECT_ID }),
        modelSelection,
      });
      assert.isTrue(maestro.projectKnowledge);

      const suite = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null, projectId: SUITES_PROJECT_ID }),
        modelSelection,
      });
      assert.isUndefined(suite.projectKnowledge);
    }),
  );

  it.effect("pins a Suites thread to full access with the suite agent role", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({
          now,
          worktreePath: null,
          runtimeMode: "approval-required",
          projectId: SUITES_PROJECT_ID,
        }),
        modelSelection,
      });

      assert.equal(resolved.runtimeMode, MAESTRO_RUNTIME_MODE);
      assert.equal(resolved.agentRole, "suite");
      // A Suite agent's own standing text is not Maestro's settings.
      assert.isUndefined(resolved.maestroInstructions);
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

const suiteGoal = { text: "Cut 1.0", instructions: "" };
const layerSuiteInstructions = Layer.merge(
  layerWithPolicy(),
  // A Suite row is an optional lookup, so this test provides it beside the policy, not inside it.
  Layer.mock(SuiteService.SuiteService)({
    suiteOfCoordinator: (threadId: ThreadId) =>
      Effect.succeedSome({
        id: SuiteId.make("suite:runtime-policy"),
        title: "Ship the release",
        goal: threadId === ThreadId.make("thread:runtime-policy") ? suiteGoal.text : "",
        instructions: suiteGoal.instructions,
      } as never),
  }),
);

it.layer(layerSuiteInstructions)("RuntimePolicyV2 for a Suite agent", (it) => {
  it.effect("gives the Suite agent its Suite's title and goal as standing text", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null, projectId: SUITES_PROJECT_ID }),
        modelSelection,
      });

      assert.equal(resolved.agentRole, "suite");
      assert.equal(
        resolved.maestroInstructions,
        "<suite>\nTitle: Ship the release\nGoal: Cut 1.0\n</suite>",
      );

      // A Suite with no goal yet tells its agent to ask the user for one.
      suiteGoal.text = "";
      const withoutGoal = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null, projectId: SUITES_PROJECT_ID }),
        modelSelection,
      });
      assert.equal(
        withoutGoal.maestroInstructions,
        "<suite>\nTitle: Ship the release\nGoal: No goal written yet. Ask the user for it, then save it with suite_goal_update.\n</suite>",
      );

      // The user's standing instructions ride in the same block, after the goal.
      suiteGoal.text = "Cut 1.0";
      suiteGoal.instructions = "Never merge on Fridays.";
      const withInstructions = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null, projectId: SUITES_PROJECT_ID }),
        modelSelection,
      });
      assert.equal(
        withInstructions.maestroInstructions,
        "<suite>\nTitle: Ship the release\nGoal: Cut 1.0\nInstructions from the user (follow them unless they conflict with the rules above):\nNever merge on Fridays.\n</suite>",
      );
      suiteGoal.instructions = "";
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");

      // Maestro has no mode choice, and its adapters keep it chat-only whatever the ceiling.
      const maestro = yield* policy.resolve({
        thread: makeThread({
          now,
          worktreePath: "/work",
          runtimeMode: "full-access",
          projectId: MAESTRO_PROJECT_ID,
        }),
        modelSelection,
      });
      assert.equal(maestro.runtimeMode, MAESTRO_RUNTIME_MODE);

      // A Suite agent has no mode choice either, and its adapters keep it chat-only.
      const suite = yield* policy.resolve({
        thread: makeThread({
          now,
          worktreePath: "/work",
          runtimeMode: "full-access",
          projectId: SUITES_PROJECT_ID,
        }),
        modelSelection,
      });
      assert.equal(suite.runtimeMode, MAESTRO_RUNTIME_MODE);
      assert.equal(suite.agentRole, "suite");
    }),
  );
});

const agentInstructions = { content: "Always answer in French.", replaceGlobal: true };
const layerAgentInstructions = Layer.merge(
  layerWithPolicy(),
  Layer.mock(GlobalSkillService.GlobalSkillService)({
    agentInstructions: () =>
      Effect.succeed({ ...agentInstructions, updatedAt: "2026-12-08T00:00:00.000Z" }),
  } as never),
);

it.layer(layerAgentInstructions)("RuntimePolicyV2 with Agent Instructions", (it) => {
  it.effect(
    "gives every thread the user's Agent Instructions, ordinary and coordinator alike",
    () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const resolve = (projectId: ProjectId) =>
          policy.resolve({
            thread: makeThread({ now, worktreePath: null, projectId }),
            modelSelection,
          });

        const ordinary = yield* resolve(projectId);
        assert.equal(ordinary.agentInstructions, "Always answer in French.");
        assert.isTrue(ordinary.replaceGlobalAgentInstructions);
        assert.isUndefined(ordinary.agentRole);

        const maestro = yield* resolve(MAESTRO_PROJECT_ID);
        assert.equal(maestro.agentInstructions, "Always answer in French.");
        assert.isTrue(maestro.replaceGlobalAgentInstructions);

        const suite = yield* resolve(SUITES_PROJECT_ID);
        assert.equal(suite.agentInstructions, "Always answer in French.");

        // Read per resolve, so an edit reaches the next turn or session without a restart.
        agentInstructions.content = "  \n ";
        agentInstructions.replaceGlobal = false;
        const edited = yield* resolve(projectId);
        assert.isUndefined(edited.agentInstructions);
        assert.isUndefined(edited.replaceGlobalAgentInstructions);
      }),
  );
});

it.layer(layerSuiteInstructions)("RuntimePolicyV2 with empty Agent Instructions", (it) => {
  it.effect("omits both fields at their defaults", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolved = yield* policy.resolve({
        thread: makeThread({ now, worktreePath: null }),
        modelSelection,
      });

      assert.isUndefined(resolved.agentInstructions);
      assert.isUndefined(resolved.replaceGlobalAgentInstructions);
    }),
  );
});

it.layer(layerWithPolicy(undefined, { settings: { projectKnowledge: { enabled: false } } }))(
  "RuntimePolicyV2 with project knowledge off",
  (it) => {
    it.effect("omits project knowledge for an ordinary project", () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const resolved = yield* policy.resolve({
          thread: makeThread({ now, worktreePath: null }),
          modelSelection,
        });

        assert.isUndefined(resolved.projectKnowledge);
      }),
    );

    it.effect("omits project knowledge for Maestro", () =>
      Effect.gen(function* () {
        const policy = yield* RuntimePolicy.RuntimePolicyV2;
        const now = yield* DateTime.now;
        const resolved = yield* policy.resolve({
          thread: makeThread({ now, worktreePath: null, projectId: MAESTRO_PROJECT_ID }),
          modelSelection,
        });

        assert.isUndefined(resolved.projectKnowledge);
      }),
    );
  },
);
