// oxlint-disable effecttsgo/node-builtin-import -- a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2ThreadShell,
  ThreadId,
  MAESTRO_PROJECT_ID,
  SUITES_PROJECT_ID,
  SuiteId,
} from "@kcode/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { McpSchema } from "effect/ai";

import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import { runToolBatch } from "../../McpToolBatch.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly linked?: boolean;
  /** The linked environment's thread this client calls for, from its sender headers. */
  readonly senderThread?: OrchestrationV2LinkedSender;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  /** Where Settings saves Maestro's default model for threads it launches. */
  readonly maestroLaunchModel?: ModelSelection | null;
  /** Where Settings saves a Suite agent's default model for threads it launches. */
  readonly suiteLaunchModel?: ModelSelection | null;
  /** The caller's Suite, whose new members this records. */
  readonly suites?: {
    readonly suiteId: SuiteId;
    readonly members: Array<{
      readonly threadId: ThreadId;
      readonly environmentId?: string;
      readonly title: string;
      readonly source: string;
    }>;
  };
  readonly overrideScripts?: readonly ProjectScript[];
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  /** The member a linked launch registers on this machine, in the order it is recorded. */
  readonly mirrorMembers?: Array<{
    readonly threadId: ThreadId;
    readonly homeEnvironmentId: string;
    readonly suiteId: string;
    readonly suiteTitle: string;
  }>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  /** The Suite the calling thread belongs to, as `/mcp` reads it. */
  readonly suite?: {
    readonly suiteId: SuiteId;
    readonly agent: boolean;
    readonly title: string;
    readonly directTurn?: true;
  };
  /** Where a call that leaves this environment went, and with what. */
  readonly forwarded?: Array<{
    readonly tool: string;
    readonly params: Record<string, unknown>;
  }>;
  /** What `kcode_project_list` returns. */
  readonly projectsPage?: ReadonlyArray<ProjectRecord>;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model: input.overrideModel === undefined ? modelSelection : null,
  };
  const layerDependencies = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: () => Effect.succeed(input.providers ?? []),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.maestroLaunchModel === undefined
        ? {}
        : { maestroLaunchModelSelection: input.maestroLaunchModel }),
      ...(input.suiteLaunchModel === undefined
        ? {}
        : { suiteLaunchModelSelection: input.suiteLaunchModel }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                defaultModelSelection: input.overrideModel,
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              ...(input.senderThread === undefined ? {} : { senderThread: input.senderThread }),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
      ...(input.suite === undefined ? {} : { suite: input.suite }),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (threadId === input.callerThread?.id) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs: [],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      listPage: () =>
        Effect.succeed({
          projects: [...(input.projectsPage ?? [])],
          nextCursor: null,
        }),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)(
      input.forwarded === undefined
        ? {}
        : {
            call: (_scope, tool, _environmentId, params) => {
              input.forwarded?.push({
                tool: tool.name,
                params: params as Record<string, unknown>,
              });
              return Effect.succeed({
                threadId: ThreadId.make("thread:forwarded"),
                projectId,
                modelSelection,
                runId: null,
                status: null,
              } as never);
            },
          },
    ),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    ...(input.suites === undefined
      ? []
      : [
          Layer.mock(SuiteService.SuiteService)({
            suiteOfThread: ({ threadId }) =>
              Effect.succeedSome({
                suite: { id: input.suites?.suiteId } as never,
                agent: threadId === input.callerThread?.id,
              }),
            addThread: (added) => {
              input.suites?.members.push(added);
              return Effect.succeed({} as never);
            },
          }),
        ]),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
    ...(input.mirrorMembers === undefined
      ? []
      : [
          Layer.mock(SuiteMirror.SuiteMirror)({
            kanban: {} as never,
            join: (member) => {
              input.mirrorMembers?.push({
                threadId: member.threadId,
                homeEnvironmentId: member.homeEnvironmentId,
                suiteId: member.suiteId,
                suiteTitle: member.suiteTitle,
              });
              return Effect.void;
            },
          }),
        ]),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "kcode-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("kcode_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](kcode-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://kcode.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://kcode.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

it.effect("a linked environment's launch carries its sender and role", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      linked: true,
      senderThread: {
        environmentId: EnvironmentId.make("environment-a"),
        threadId: ThreadId.make("thread:maestro-a"),
        title: "Maestro",
        agentRole: "maestro",
      },
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("kcode_thread_launch", { projectId, title: "Fix", message: "Fix the bug" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(result.at(-1)?.result).toMatchObject({ projectId });
    expect(launched[0]?.initialMessage).toMatchObject({
      text: "Fix the bug",
      linkedSender: {
        environmentId: "environment-a",
        threadId: "thread:maestro-a",
        title: "Maestro",
        agentRole: "maestro",
      },
    });
    expect(launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
  }),
);

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("kcode_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      callerThread: {
        id: ThreadId.make("thread:bot"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        toolOverrides,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:bot",
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("kcode_thread_launch", { projectId, title: "Worker", modelSelection })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
  }),
);

it.effect("a Maestro launch uses the Maestro launch model unless it names one", () =>
  Effect.gen(function* () {
    const callerModelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    };
    const maestroLaunchModelSelection: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    const launch = Effect.fn("test.maestroLaunch")(function* (params: {
      readonly maestroLaunchModel: ModelSelection | null;
      readonly modelSelection?: ModelSelection;
    }) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        maestroLaunchModel: params.maestroLaunchModel,
        callerThread: {
          id: ThreadId.make("thread:maestro"),
          projectId: MAESTRO_PROJECT_ID,
          modelSelection: callerModelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          providerInstanceId: callerModelSelection.instanceId,
          activeRunId: "run:maestro",
          archivedAt: null,
          deletedAt: null,
        } as unknown as OrchestrationV2ThreadShell,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("kcode_thread_launch", {
          projectId,
          title: "Worker",
          ...(params.modelSelection === undefined ? {} : { modelSelection: params.modelSelection }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { launched, projectId };
    });

    const fromSetting = yield* launch({ maestroLaunchModel: maestroLaunchModelSelection });
    expect(fromSetting.launched[0]?.modelSelection).toEqual(maestroLaunchModelSelection);

    const explicit = yield* launch({
      maestroLaunchModel: maestroLaunchModelSelection,
      modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-opus" },
    });
    expect(explicit.launched[0]?.modelSelection).toEqual({
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    });

    const inherited = yield* launch({ maestroLaunchModel: null });
    expect(inherited.launched[0]?.modelSelection).toEqual(callerModelSelection);
  }),
);

it.effect(
  "a Suite launch uses the Suite launch model unless it names one, and joins the Suite",
  () =>
    Effect.gen(function* () {
      const callerModelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus",
      };
      const suiteLaunchModelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      };
      const suiteId = SuiteId.make("suite:launch");
      const launch = Effect.fn("test.suiteLaunch")(function* (params: {
        readonly suiteLaunchModel: ModelSelection | null;
        readonly modelSelection?: ModelSelection;
      }) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const members: NonNullable<Parameters<typeof clientLaunchHarness>[0]["suites"]>["members"] =
          [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling: "full-access",
          launched,
          suiteLaunchModel: params.suiteLaunchModel,
          suites: { suiteId, members },
          callerThread: {
            id: ThreadId.make("thread:suite-agent"),
            projectId: SUITES_PROJECT_ID,
            modelSelection: callerModelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            providerInstanceId: callerModelSelection.instanceId,
            activeRunId: "run:suite-agent",
            archivedAt: null,
            deletedAt: null,
          } as unknown as OrchestrationV2ThreadShell,
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        yield* toolkit
          .handle("kcode_thread_launch", {
            projectId,
            title: "Worker",
            ...(params.modelSelection === undefined
              ? {}
              : { modelSelection: params.modelSelection }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { launched, members, projectId };
      });

      const fromSetting = yield* launch({ suiteLaunchModel: suiteLaunchModelSelection });
      expect(fromSetting.launched[0]?.modelSelection).toEqual(suiteLaunchModelSelection);
      expect(fromSetting.members).toEqual([
        {
          suiteId,
          threadId: fromSetting.launched[0]?.threadId,
          title: "Worker",
          source: "launched",
        },
      ]);

      const explicit = yield* launch({
        suiteLaunchModel: suiteLaunchModelSelection,
        modelSelection: callerModelSelection,
      });
      expect(explicit.launched[0]?.modelSelection).toEqual(callerModelSelection);
      expect(explicit.members).toHaveLength(1);

      const inherited = yield* launch({ suiteLaunchModel: null });
      expect(inherited.launched[0]?.modelSelection).toEqual(callerModelSelection);
    }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("kcode_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect("only a full-access client may pick the agent's own mode at launch", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const launchAs = (runtimeModeCeiling: "approval-required" | "full-access") =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
          providers: [
            {
              instanceId: agent,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "default", label: "Default" },
                          { id: "yolo", label: "YOLO" },
                        ],
                        currentValue: "default",
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("kcode_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              options: [{ id: "_t3/session-mode", value: "yolo" }],
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required");
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const fullAccess = yield* launchAs("full-access");
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([
      [{ id: "_t3/session-mode", value: "yolo" }],
    ]);
  }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("kcode_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect(
  "a batched launch retried with the same clientRequestId sends the same command and thread",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const invoke = (name: string, args: Record<string, unknown>) =>
        name === "kcode_thread_launch"
          ? toolkit
              .handle("kcode_thread_launch", {
                title: String(args["title"]),
                projectId,
                message: String(args["message"]),
                clientRequestId: String(args["clientRequestId"]),
              })
              .pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((collected) => collected.at(-1)?.result),
                Effect.map(
                  (result) =>
                    new McpSchema.CallToolResult({
                      content: [{ type: "text", text: JSON.stringify(result) }],
                    }),
                ),
                Effect.provide(dependencies),
                Effect.mapError(
                  () => new McpSchema.InternalError({ message: "kcode_thread_launch failed" }),
                ),
              )
          : Effect.die(`unexpected batched tool ${name}`);
      const batch = (clientRequestId: string) =>
        runToolBatch(
          {
            calls: [
              {
                name: "kcode_thread_launch",
                arguments: { title: "Fix", message: "Fix the bug", clientRequestId },
              },
            ],
          },
          {
            normalize: (name) => name,
            isKnown: (name) => name === "kcode_thread_launch",
            isEnabled: () => true,
            isReadOnly: () => false,
          },
          invoke,
        ).pipe(
          Effect.map((result) => {
            expect(result.content).toHaveLength(1);
            const first = result.content[0]!;
            if (first.type !== "text") throw new Error("expected a text batch result");
            const parsed = JSON.parse(first.text) as {
              results: Array<{ status: string; result?: unknown }>;
            };
            return {
              results: parsed.results.map((item) => ({
                status: item.status,
                result:
                  typeof item.result === "string"
                    ? (JSON.parse(item.result) as { threadId: string })
                    : (item.result as { threadId: string } | undefined),
              })),
            };
          }),
        );

      const first = yield* batch("batch-fix-1");
      const retry = yield* batch("batch-fix-1");
      // The retry reaches the same handler with the same key, so it derives the
      // same command and thread ids and the launch service replays the first.
      expect(first.results[0]?.status).toBe("ok");
      expect(retry.results[0]).toMatchObject({ status: "ok" });
      expect(retry.results[0]?.result?.threadId).toBe(first.results[0]?.result?.threadId);
      expect(new Set(launched.map((input) => input.threadId)).size).toBe(1);
      expect(new Set(launched.map((input) => input.commandId)).size).toBe(1);

      const other = yield* batch("batch-fix-2");
      expect(other.results[0]?.status).toBe("ok");
      expect(other.results[0]?.result?.threadId).not.toBe(first.results[0]?.result?.threadId);
      expect(new Set(launched.map((input) => input.threadId)).size).toBe(2);
    }),
);

// Direct and batched launches run the same real handler in the same scope, so the
// batch item mirrors the direct outcome, refusal message included.
it.effect("a batched launch matches a direct launch for Suite and Maestro callers", () =>
  Effect.gen(function* () {
    const parity = Effect.fn("test.launchParity")(function* (input: {
      readonly key: string;
      readonly callerThread: OrchestrationV2ThreadShell;
      readonly suite?: {
        readonly suiteId: SuiteId;
        readonly agent: boolean;
        readonly title: string;
        readonly directTurn?: true;
      };
    }) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const members: NonNullable<Parameters<typeof clientLaunchHarness>[0]["suites"]>["members"] =
        [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        callerThread: input.callerThread,
        ...(input.suite === undefined
          ? {}
          : { suite: input.suite, suites: { suiteId: input.suite.suiteId, members } }),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const callDirect = (clientRequestId: string) =>
        toolkit
          .handle("kcode_thread_launch", {
            projectId,
            title: "Worker",
            message: "Fix the bug",
            clientRequestId,
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
      const invoke = (name: string, args: Record<string, unknown>) =>
        name === "kcode_thread_launch"
          ? toolkit
              .handle("kcode_thread_launch", {
                projectId,
                title: String(args["title"]),
                message: String(args["message"]),
                clientRequestId: String(args["clientRequestId"]),
              })
              .pipe(
                Stream.unwrap,
                Stream.runCollect,
                Effect.map((collected) => {
                  const result = collected.at(-1)?.result as
                    | { readonly code?: string; readonly message?: string }
                    | undefined;
                  const failed = result?.code !== undefined;
                  return new McpSchema.CallToolResult({
                    ...(failed ? { isError: true as const } : {}),
                    structuredContent: failed
                      ? { message: result?.message ?? "kcode_thread_launch failed" }
                      : result,
                    content: [{ type: "text", text: JSON.stringify(result) }],
                  });
                }),
                Effect.provide(dependencies),
                Effect.mapError(
                  (error) =>
                    new McpSchema.InternalError({
                      message:
                        typeof error === "object" &&
                        error !== null &&
                        "message" in error &&
                        typeof (error as { readonly message: unknown }).message === "string"
                          ? (error as { readonly message: string }).message
                          : "kcode_thread_launch failed",
                    }),
                ),
              )
          : Effect.die(`unexpected batched tool ${name}`);
      const direct = (yield* callDirect(`${input.key}-direct`)) as
        | { readonly threadId?: string; readonly code?: string; readonly message?: string }
        | undefined;
      const directOk = direct?.code === undefined && direct?.threadId !== undefined;
      const beforeBatch = launched.length;
      const batchResult = yield* runToolBatch(
        {
          calls: [
            {
              name: "kcode_thread_launch",
              arguments: {
                projectId,
                title: "Worker",
                message: "Fix the bug",
                clientRequestId: `${input.key}-batch`,
              },
            },
          ],
        },
        {
          normalize: (name) => name,
          isKnown: (name) => name === "kcode_thread_launch",
          isEnabled: () => true,
          isReadOnly: () => false,
        },
        invoke,
      );
      const first = batchResult.content[0]!;
      if (first.type !== "text") throw new Error("expected a text batch result");
      const item = (
        JSON.parse(first.text) as {
          readonly results: ReadonlyArray<{
            readonly status: string;
            readonly error?: string;
          }>;
        }
      ).results[0]!;
      expect(item.status, input.key).toBe(directOk ? "ok" : "error");
      if (directOk) {
        expect(launched.length, input.key).toBe(beforeBatch + 1);
      } else {
        expect(item.error, input.key).toBe(direct?.message);
        expect(launched.length, input.key).toBe(beforeBatch);
      }
      return { directOk, batchStatus: item.status };
    });

    const suiteId = SuiteId.make("suite:parity");
    const suiteCaller = (id: string): OrchestrationV2ThreadShell => ({
      ...liveThreadShell(ThreadId.make(id)),
      projectId: SUITES_PROJECT_ID,
    });
    // (a) A Suite agent on a background turn: suite agent without directTurn.
    yield* parity({
      key: "suite-background",
      callerThread: suiteCaller("thread:suite-parity-background"),
      suite: { suiteId, agent: true, title: "Parity" },
    });
    // (b) A Suite agent on a direct user turn.
    yield* parity({
      key: "suite-direct",
      callerThread: suiteCaller("thread:suite-parity-direct"),
      suite: { suiteId, agent: true, title: "Parity", directTurn: true },
    });
    yield* parity({
      key: "maestro",
      callerThread: {
        ...liveThreadShell(ThreadId.make("thread:maestro-parity")),
        projectId: MAESTRO_PROJECT_ID,
      },
    });
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "kcode-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("kcode_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imports = Layer.mock(ThreadImportService.ThreadImportService)({
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId,
          created: true,
          runId: null,
        });
      },
    });
    const imported = yield* toolkit
      .handle("kcode_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-alias",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
        worktreePath: alias,
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(dependencies, imports, Layer.mock(HandoffImport.HandoffImport)({})),
        ),
      );
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "kcode/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("kcode_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("kcode/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "kcode/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    for (const source of ["setting", "kcode.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kcode-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "kcode.json")
        yield* fileSystem.writeFileString(
          `${repo}/kcode.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("kcode_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy.type),
        source,
      ).toEqual(["worktree", "root"]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "kcode-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("kcode_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("kcode_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection,
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(HandoffImport.HandoffImport)({}),
          ),
        ),
      );
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("kcode_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("kcode_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect("a forwarded launch carries KCode's Suite, never the one its caller named", () => {
  const named = {
    homeEnvironmentId: EnvironmentId.make("environment-elsewhere"),
    suiteId: SuiteId.make("suite:elsewhere"),
    suiteTitle: "Elsewhere",
  };
  const launchAs = Effect.fn("test.forwardedLaunch")(function* (suite?: {
    readonly suiteId: SuiteId;
    readonly agent: boolean;
    readonly title: string;
  }) {
    const forwarded: NonNullable<Parameters<typeof clientLaunchHarness>[0]["forwarded"]> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      forwarded,
      ...(suite === undefined
        ? {}
        : {
            callerThread: liveThreadShell(ThreadId.make("thread:suite-agent")),
            suite,
          }),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("kcode_thread_launch", {
        environmentId: EnvironmentId.make("environment-box"),
        projectId,
        title: "Worker",
        modelSelection,
        suite: named,
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    return forwarded.at(-1)?.params;
  });

  return Effect.gen(function* () {
    // An ordinary caller's own `suite` never leaves this environment.
    const ordinary = yield* launchAs();
    expect(ordinary).toBeDefined();
    expect(ordinary).not.toHaveProperty("suite");

    // A Suite agent's own Suite replaces whatever it named, always.
    const agent = yield* launchAs({
      suiteId: SuiteId.make("suite:own"),
      agent: true,
      title: "Own",
    });
    expect(agent?.suite).toEqual({
      homeEnvironmentId: "environment",
      suiteId: "suite:own",
      suiteTitle: "Own",
    });
  });
});

it.effect(
  "a linked launch records the new thread in its Suite before it starts, and nothing else does",
  () => {
    const launchAs = Effect.fn("test.launchAs")(function* (linked: boolean) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const mirrorMembers: NonNullable<Parameters<typeof clientLaunchHarness>[0]["mirrorMembers"]> =
        [];
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        mirrorMembers,
        ...(linked ? { linked: true } : {}),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const suiteId = SuiteId.make("suite:remote");
      yield* toolkit
        .handle("kcode_thread_launch", {
          projectId,
          title: "Worker",
          modelSelection,
          suite: {
            homeEnvironmentId: EnvironmentId.make("environment-home"),
            suiteId,
            suiteTitle: "Alpha",
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { launched, mirrorMembers, suiteId };
    });

    return Effect.gen(function* () {
      const overALink = yield* launchAs(true);
      expect(overALink.mirrorMembers).toEqual([
        {
          threadId: overALink.launched[0]?.threadId,
          homeEnvironmentId: "environment-home",
          suiteId: overALink.suiteId,
          suiteTitle: "Alpha",
        },
      ]);

      // An ordinary caller cannot name a Suite of its own: the field is only a link's to send.
      const here = yield* launchAs(false);
      expect(here.mirrorMembers).toEqual([]);
    });
  },
);

it.effect("kcode_project_list hides Maestro and Suites from an outside control client only", () => {
  const record = (id: string) =>
    ({
      id,
      title: id,
      workspaceRoot: `/projects/${id}`,
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      deletedAt: null,
    }) as unknown as ProjectRecord;
  const projectsPage = [
    record(MAESTRO_PROJECT_ID),
    record(SUITES_PROJECT_ID),
    record("project:normal"),
  ];
  const list = (callerThread?: OrchestrationV2ThreadShell) =>
    Effect.gen(function* () {
      const { dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        projectsPage,
        ...(callerThread === undefined ? {} : { callerThread }),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit.handle("kcode_project_list", {}).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map((chunks) => chunks.at(-1)?.result),
        Effect.provide(dependencies),
      );
      return (result as { readonly projects: ReadonlyArray<{ readonly id: string }> }).projects.map(
        (project) => project.id,
      );
    });

  return Effect.gen(function* () {
    expect(yield* list()).toEqual(["project:normal"]);
    const callerThread = {
      id: ThreadId.make("thread:caller"),
      projectId: ProjectId.make("project:caller"),
      modelSelection: {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus",
      },
      runtimeMode: "full-access",
      interactionMode: "default",
      providerInstanceId: ProviderInstanceId.make("claudeAgent"),
      activeRunId: "run:caller",
      archivedAt: null,
      deletedAt: null,
    } as unknown as OrchestrationV2ThreadShell;
    expect(yield* list(callerThread)).toEqual([
      MAESTRO_PROJECT_ID,
      SUITES_PROJECT_ID,
      "project:normal",
    ]);
  });
});

it.effect("a project read reports the automatic pull that Settings applies", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      defaultAutoPull: true,
      launched: [],
    });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        // The record keeps its legacy `autoPull: false`; Settings decides whether pulls run.
        getById: (id) =>
          Effect.succeedSome({
            ...deletedProject(id),
            deletedAt: null,
          } as unknown as ProjectRecord),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const result = yield* toolkit
      .handle("kcode_project_read", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(result.at(-1)?.result).toMatchObject({ id: harness.projectId, autoPull: true });
  }),
);
