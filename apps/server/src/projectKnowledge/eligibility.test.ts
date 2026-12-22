import { assert, it } from "@effect/vitest";
import {
  MAESTRO_PROJECT_ID,
  ProjectId,
  ServerSettingsError,
  SUITES_PROJECT_ID,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../serverSettings.ts";
import { isKnowledgeProjectId, projectKnowledgeEligible } from "./eligibility.ts";

const ordinary = ProjectId.make("project:ordinary");
const scratch = ProjectId.make("project:scratch");

const layerManagedFolders = (
  scratchProjects: ReadonlySet<ProjectId>,
  unknownProjects: ReadonlySet<ProjectId> = new Set(),
) =>
  Layer.succeed(ManagedProjectFolders.ManagedProjectFolders, {
    scratchRoot: Effect.succeedNone,
    settledScratchRoot: Effect.succeedNone,
    ensureScratchProject: Effect.succeed({ projectId: ordinary }),
    isScratchProject: (projectId) => Effect.succeed(scratchProjects.has(projectId)),
    scratchProjectState: (projectId) =>
      Effect.succeed(
        unknownProjects.has(projectId)
          ? ("unknown" as const)
          : scratchProjects.has(projectId)
            ? ("scratch" as const)
            : ("not-scratch" as const),
      ),
    folderForThread: () => Effect.succeedNone,
    namedProjectsRoot: "/projects",
    createNamedProject: () =>
      Effect.succeed({ projectId: ordinary, workspaceRoot: "/projects/ordinary" }),
  });

const layerTest = (
  options: {
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly scratch?: ReadonlySet<ProjectId>;
    readonly unknown?: ReadonlySet<ProjectId>;
  } = {},
) =>
  Layer.merge(
    ServerSettings.layerTest(options.settings ?? {}),
    layerManagedFolders(options.scratch ?? new Set(), options.unknown ?? new Set()),
  );

const layerFailedSettings = Layer.effect(
  ServerSettings.ServerSettingsService,
  Effect.gen(function* () {
    const service = yield* ServerSettings.ServerSettingsService;
    return ServerSettings.ServerSettingsService.of({
      ...service,
      getSettings: Effect.fail(
        new ServerSettingsError({
          settingsPath: "/settings.json",
          operation: "read-file",
        }),
      ),
    });
  }),
).pipe(Layer.provide(ServerSettings.layerTest()));

it("accepts ordinary projects and rejects coordinator projects", () => {
  assert.isTrue(isKnowledgeProjectId(ordinary));
  assert.isFalse(isKnowledgeProjectId(MAESTRO_PROJECT_ID));
  assert.isFalse(isKnowledgeProjectId(SUITES_PROJECT_ID));
});

it.effect("is eligible for an ordinary project when the setting is on", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* projectKnowledgeEligible(ordinary));
    assert.isFalse(yield* projectKnowledgeEligible(MAESTRO_PROJECT_ID));
    assert.isFalse(yield* projectKnowledgeEligible(SUITES_PROJECT_ID));
  }).pipe(Effect.provide(layerTest())),
);

it.effect("is not eligible for a scratch project", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* projectKnowledgeEligible(scratch));
  }).pipe(Effect.provide(layerTest({ scratch: new Set([scratch]) }))),
);

it.effect(
  "is not eligible while the scratch probe is unknown but stays eligible with no scratch root",
  () =>
    Effect.gen(function* () {
      assert.isFalse(yield* projectKnowledgeEligible(scratch));
      assert.isTrue(yield* projectKnowledgeEligible(ordinary));
    }).pipe(Effect.provide(layerTest({ unknown: new Set([scratch]) }))),
);

it.effect("is not eligible when the setting is off", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* projectKnowledgeEligible(ordinary));
  }).pipe(Effect.provide(layerTest({ settings: { projectKnowledge: { enabled: false } } }))),
);

it.effect("treats a settings read failure as off", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* projectKnowledgeEligible(ordinary));
  }).pipe(Effect.provide(Layer.merge(layerFailedSettings, layerManagedFolders(new Set())))),
);
