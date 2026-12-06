import {
  MAESTRO_PROJECT_ID,
  MAESTRO_RUNTIME_MODE,
  MAESTRO_THREAD_TITLE,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerConfig from "../config.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as MaestroService from "./MaestroService.ts";

const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

interface Harness {
  readonly projects: Array<{
    readonly projectId: ProjectId;
    readonly deletedAt: string | null;
  }>;
  readonly shells: Array<OrchestrationV2ThreadShell>;
  readonly createdProjects: Array<{ readonly projectId: ProjectId; readonly title: string }>;
  readonly dispatched: Array<{
    readonly type: string;
    readonly title?: string;
    readonly modelSelection?: ModelSelection;
    readonly runtimeMode?: string;
  }>;
  readonly providers: ReadonlyArray<unknown>;
}

const makeHarness = (
  options: {
    readonly deletedMaestro?: boolean;
    readonly existingThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly providers?: ReadonlyArray<unknown>;
  } = {},
): Harness => ({
  projects: options.deletedMaestro
    ? [{ projectId: MAESTRO_PROJECT_ID, deletedAt: "2026-01-01T00:00:00.000Z" }]
    : [],
  shells: [...(options.existingThreads ?? [])],
  createdProjects: [],
  dispatched: [],
  providers: options.providers ?? [],
});

const threadShell = (threadId: ThreadId, projectId: ProjectId): OrchestrationV2ThreadShell =>
  ({
    id: threadId,
    projectId,
    title: MAESTRO_THREAD_TITLE,
    modelSelection,
    runtimeMode: MAESTRO_RUNTIME_MODE,
    interactionMode: "default",
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
    status: "idle",
  }) as never;

const layerTest = (
  harness: Harness,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {
    defaultModelSelection: modelSelection,
  },
) =>
  MaestroService.layer.pipe(
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-maestro-service-test",
        stateDir: "/tmp/kcode-maestro-service-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest(settings)),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (projectId: ProjectId) =>
          Effect.sync(() =>
            Option.fromUndefinedOr(harness.projects.find((entry) => entry.projectId === projectId)),
          ) as never,
        create: (input: { readonly projectId: ProjectId; readonly title: string }) =>
          Effect.sync(() => {
            harness.createdProjects.push({ projectId: input.projectId, title: input.title });
            harness.projects.push({ projectId: input.projectId, deletedAt: null });
            return { id: input.projectId, title: input.title } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        getShellSnapshot: () =>
          Effect.sync(() => ({
            schemaVersion: 1,
            snapshotSequence: 0,
            threads: [...harness.shells],
            archivedThreads: [],
          })) as never,
        dispatch: (command) =>
          Effect.sync(() => {
            if (command.type !== "thread.create") {
              return { sequence: harness.dispatched.length } as never;
            }
            harness.dispatched.push({
              type: command.type,
              title: command.title,
              modelSelection: command.modelSelection,
              runtimeMode: command.runtimeMode,
            });
            harness.shells.push(threadShell(command.threadId, command.projectId));
            return { sequence: harness.dispatched.length } as never;
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed(harness.providers) as never,
      }),
    ),
    Layer.provide(NodeServices.layer),
  );

it.effect("creates the reserved project and one conversation, then reuses both", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const service = yield* MaestroService.MaestroService;
    const first = yield* service.ensure({});
    const second = yield* service.ensure({});
    const latest = yield* service.latestThreadId;

    assert.equal(first.projectId, MAESTRO_PROJECT_ID);
    assert.equal(first.threadId, second.threadId);
    assert.deepEqual(harness.createdProjects, [
      { projectId: MAESTRO_PROJECT_ID, title: "Maestro" },
    ]);
    assert.lengthOf(harness.dispatched, 1);
    assert.equal(harness.dispatched[0]?.type, "thread.create");
    assert.equal(harness.dispatched[0]?.runtimeMode, MAESTRO_RUNTIME_MODE);
    assert.deepEqual(harness.dispatched[0]?.modelSelection, modelSelection);
    assert.deepEqual(latest, Option.some(first.threadId));
  }).pipe(Effect.provide(layerTest(harness)));
});

it.effect("concurrent ensures converge on one conversation", () => {
  const harness = makeHarness();
  return Effect.gen(function* () {
    const service = yield* MaestroService.MaestroService;
    const results = yield* Effect.all([service.ensure({}), service.ensure({})], {
      concurrency: "unbounded",
    });

    assert.equal(results[0]?.threadId, results[1]?.threadId);
    assert.lengthOf(harness.createdProjects, 1);
    assert.lengthOf(harness.dispatched, 1);
  }).pipe(Effect.provide(layerTest(harness)));
});

it.effect("fails loudly when the reserved project was deleted", () => {
  const harness = makeHarness({ deletedMaestro: true });
  return Effect.gen(function* () {
    const service = yield* MaestroService.MaestroService;
    const error = yield* service.ensure({}).pipe(Effect.flip);

    assert.equal(error._tag, "MaestroServiceError");
    assert.include(error.message, "deleted");
    assert.lengthOf(harness.createdProjects, 0);
    assert.lengthOf(harness.dispatched, 0);
  }).pipe(Effect.provide(layerTest(harness)));
});

it.effect("prefers the Maestro model selection over the general default", () => {
  const harness = makeHarness();
  const maestroSelection: ModelSelection = {
    instanceId: ProviderInstanceId.make("claude"),
    model: "claude-opus",
  };
  return Effect.gen(function* () {
    const service = yield* MaestroService.MaestroService;
    yield* service.ensure({});

    assert.deepEqual(harness.dispatched[0]?.modelSelection, maestroSelection);
  }).pipe(
    Effect.provide(
      layerTest(harness, {
        defaultModelSelection: modelSelection,
        maestroModelSelection: maestroSelection,
      }),
    ),
  );
});

it.effect("falls back to the first ready provider when no default model is set", () => {
  const harness = makeHarness({
    providers: [
      { instanceId: ProviderInstanceId.make("codex"), enabled: false, models: [] },
      {
        instanceId: ProviderInstanceId.make("claude"),
        enabled: true,
        installed: true,
        status: "ready",
        models: [{ slug: "claude-sonnet-4-5" }],
      },
    ],
  });
  return Effect.gen(function* () {
    const service = yield* MaestroService.MaestroService;
    yield* service.ensure({});

    assert.deepEqual(harness.dispatched[0]?.modelSelection, {
      instanceId: ProviderInstanceId.make("claude"),
      model: "claude-sonnet-4-5",
    });
  }).pipe(Effect.provide(layerTest(harness, { defaultModelSelection: null })));
});
