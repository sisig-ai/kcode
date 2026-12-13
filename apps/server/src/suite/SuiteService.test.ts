import {
  EnvironmentId,
  MAESTRO_RUNTIME_MODE,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  SUITE_ARTIFACT_MAX_COUNT,
  SUITE_MEMORY_MAX_ENTRIES,
  SUITES_PROJECT_ID,
  SUITES_PROJECT_TITLE,
  SuiteId,
  SuitesSnapshot,
  suiteScopeId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as SuiteService from "./SuiteService.ts";

const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const alternativeSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("claude"),
  model: "claude-opus",
};

const environmentId = EnvironmentId.make("environment");

interface DispatchedCommand {
  readonly type: string;
  readonly threadId?: ThreadId;
  readonly projectId?: ProjectId;
  readonly title?: string | undefined;
  readonly titleRenamed?: boolean | undefined;
  readonly modelSelection?: ModelSelection;
  readonly runtimeMode?: string;
}

interface Harness {
  readonly projects: Array<{
    readonly projectId: ProjectId;
    readonly deletedAt: string | null;
  }>;
  readonly createdProjects: Array<{ readonly projectId: ProjectId; readonly title: string }>;
  readonly dispatched: Array<DispatchedCommand>;
  readonly providers: ReadonlyArray<unknown>;
  /** A Suite whose agent chat was deleted: its rename dispatch fails, the Suite itself does not. */
  readonly threadUpdatesFail: boolean;
}

const makeHarness = (
  options: {
    readonly providers?: ReadonlyArray<unknown>;
    readonly threadUpdatesFail?: boolean;
  } = {},
): Harness => ({
  projects: [],
  createdProjects: [],
  dispatched: [],
  providers: options.providers ?? [],
  threadUpdatesFail: options.threadUpdatesFail === true,
});

const makeLayer = (
  harness: Harness,
  settings: Parameters<typeof ServerSettings.layerTest>[0] = {
    defaultModelSelection: modelSelection,
  },
) => {
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  const environment = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  // A lease is adopted when the layer is built, so the schema is there before it.
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(environment),
  );
  const settingsLayer = ServerSettings.layerTest(settings);
  const serviceLayer = (controlPlaneLayer: typeof controlPlane) =>
    SuiteService.layer.pipe(
      Layer.provide(database),
      Layer.provide(
        Layer.succeed(ServerConfig.ServerConfig, {
          baseDir: "/tmp/kcode-suite-service-test",
          stateDir: "/tmp/kcode-suite-service-test/userdata",
        } as never),
      ),
      Layer.provide(settingsLayer),
      Layer.provide(
        Layer.mock(ProjectService.ProjectService)({
          getById: (projectId: ProjectId) =>
            Effect.sync(() =>
              Option.fromUndefinedOr(
                harness.projects.find((entry) => entry.projectId === projectId),
              ),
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
          dispatch: (command) =>
            command.type === "thread.metadata.update" && harness.threadUpdatesFail
              ? (Effect.fail(
                  new Orchestrator.OrchestratorCommandRejectedError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: new Error("Thread is deleted."),
                  }),
                ) as never)
              : Effect.sync(() => {
                  switch (command.type) {
                    case "thread.create":
                      harness.dispatched.push({
                        type: command.type,
                        threadId: command.threadId,
                        projectId: command.projectId,
                        title: command.title,
                        titleRenamed: command.titleRenamed,
                        modelSelection: command.modelSelection,
                        runtimeMode: command.runtimeMode,
                      });
                      break;
                    case "thread.metadata.update":
                      harness.dispatched.push({
                        type: command.type,
                        threadId: command.threadId,
                        title: command.title,
                      });
                      break;
                  }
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
      Layer.provide(environment),
      Layer.provide(controlPlaneLayer),
      Layer.provide(NodeServices.layer),
    );
  const service = serviceLayer(controlPlane);
  return {
    run: <A, E, R>(
      body: (service: SuiteService.SuiteService["Service"]) => Effect.Effect<A, E, R>,
    ) =>
      Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        return yield* body(suites);
      }).pipe(Effect.provide(Layer.mergeAll(database, service, controlPlane, settingsLayer))),
    /** Seeds rows an older build wrote, then upgrades to the current schema and runs `body`. */
    upgrade: <A, E>(
      seed: Effect.Effect<void, SqlError.SqlError, SqlClient.SqlClient>,
      body: (service: SuiteService.SuiteService["Service"]) => Effect.Effect<A, E>,
      fromMigration = 135,
    ) =>
      Effect.gen(function* () {
        const suites = yield* SuiteService.SuiteService;
        return yield* body(suites);
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            database,
            serviceLayer(
              ControlPlane.layer.pipe(
                Layer.provide(
                  Layer.merge(
                    database,
                    Layer.effectDiscard(
                      Effect.gen(function* () {
                        yield* runMigrations({ toMigrationInclusive: fromMigration });
                        yield* seed;
                        yield* runMigrations();
                      }),
                    ).pipe(Layer.provide(database)),
                  ),
                ),
                Layer.provide(environment),
              ),
            ),
          ),
        ),
      ),
  };
};

const firstDispatched = (harness: Harness): DispatchedCommand => {
  const command = harness.dispatched[0];
  assert.isDefined(command);
  return command;
};

it.effect("creates the Suites project and a coordinator thread titled after the Suite", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Ship the release", goal: "Cut 1.0" });

      assert.equal(suite.title, "Ship the release");
      assert.equal(suite.goal, "Cut 1.0");
      assert.equal(suite.archivedAt, null);
      const sql = yield* SqlClient.SqlClient;
      const createdRow = (yield* sql<{ readonly wikiEnabled: number }>`
          SELECT wiki_enabled AS "wikiEnabled" FROM suites WHERE suite_id = ${suite.id}
        `)[0];
      assert.equal(createdRow?.wikiEnabled, 0);
      assert.deepEqual(suite.members, []);
      assert.deepEqual(suite.artifacts, []);
      assert.equal(suite.memoryCount, 0);
      assert.deepEqual(harness.createdProjects, [
        { projectId: SUITES_PROJECT_ID, title: SUITES_PROJECT_TITLE },
      ]);

      const created = firstDispatched(harness);
      assert.equal(created.type, "thread.create");
      assert.equal(created.projectId, SUITES_PROJECT_ID);
      assert.equal(created.threadId, suite.coordinatorThreadId);
      assert.equal(created.title, "Ship the release");
      assert.equal(created.titleRenamed, true);
      assert.equal(created.runtimeMode, MAESTRO_RUNTIME_MODE);
      assert.deepEqual(created.modelSelection, modelSelection);

      const listed = yield* service.list;
      assert.lengthOf(listed, 1);
      assert.equal(listed[0]?.id, suite.id);
      assert.lengthOf(harness.createdProjects, 1);
    }),
  );
});

it.effect("new Suites inherit wiki_enabled from settings and existing Suites keep theirs", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness, {
    defaultModelSelection: modelSelection,
    wiki: { enableForNewSuites: true },
  });
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const sql = yield* SqlClient.SqlClient;
      const settingsService = yield* ServerSettings.ServerSettingsService;
      const wikiEnabledOf = (suiteId: SuiteId) =>
        sql<{ readonly wikiEnabled: number }>`
          SELECT wiki_enabled AS "wikiEnabled" FROM suites WHERE suite_id = ${suiteId}
        `.pipe(Effect.map((rows) => rows[0]?.wikiEnabled));

      const first = yield* service.create({ title: "Wiki from settings" });
      assert.equal(yield* wikiEnabledOf(first.id), 1);

      yield* settingsService.updateSettings({ wiki: { enableForNewSuites: false } });
      assert.equal(yield* wikiEnabledOf(first.id), 1);

      const second = yield* service.create({ title: "No wiki from settings" });
      assert.equal(yield* wikiEnabledOf(second.id), 0);
      assert.equal(yield* wikiEnabledOf(first.id), 1);
    }),
  );
});

it.effect("prefers the Suite model selection over the general default", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness, {
    defaultModelSelection: modelSelection,
    suiteModelSelection: alternativeSelection,
  });
  return suites.run(
    Effect.fnUntraced(function* (service) {
      yield* service.create({ title: "Uses the suite default" });
      assert.deepEqual(firstDispatched(harness).modelSelection, alternativeSelection);
    }),
  );
});

it.effect("an explicit model selection wins over the Suite setting", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness, {
    defaultModelSelection: modelSelection,
    suiteModelSelection: alternativeSelection,
  });
  const explicit: ModelSelection = {
    instanceId: ProviderInstanceId.make("grok"),
    model: "grok-4",
  };
  return suites.run(
    Effect.fnUntraced(function* (service) {
      yield* service.create({ title: "Explicit", modelSelection: explicit });
      assert.deepEqual(firstDispatched(harness).modelSelection, explicit);
    }),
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
  const suites = makeLayer(harness, { defaultModelSelection: null, suiteModelSelection: null });
  return suites.run(
    Effect.fnUntraced(function* (service) {
      yield* service.create({ title: "Fallback" });
      assert.deepEqual(firstDispatched(harness).modelSelection, {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-5",
      });
    }),
  );
});

it.effect("fails with a plain reason when no provider can run a Suite", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness, { defaultModelSelection: null, suiteModelSelection: null });
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const error = yield* service.create({ title: "Nowhere to run" }).pipe(Effect.flip);
      assert.equal(error._tag, "SuiteInputError");
      if (error._tag === "SuiteInputError") {
        assert.equal(error.reason, "No provider is ready to run a Suite.");
      }
      assert.lengthOf(harness.dispatched, 0);
    }),
  );
});

it.effect("defaults a new Suite to blue and stores an explicit color", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const defaulted = yield* service.create({ title: "Default color" });
      assert.equal(defaulted.color, "blue");

      const colored = yield* service.create({ title: "Colored", color: "amber" });
      assert.equal(colored.color, "amber");
      assert.equal((yield* service.get(colored.id)).color, "amber");
    }),
  );
});

it.effect("updating a Suite's color changes it and leaves it when omitted", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Recolor" });
      const recolored = yield* service.update({ suiteId: suite.id, color: "teal" });
      assert.equal(recolored.color, "teal");

      const renamed = yield* service.update({ suiteId: suite.id, title: "Recolored" });
      assert.equal(renamed.color, "teal");
      assert.equal((yield* service.get(suite.id)).color, "teal");
    }),
  );
});

it.effect("updating a Suite refuses an unknown color", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Refuse color" });
      const error = yield* service
        .update({ suiteId: suite.id, color: "chartreuse" as never })
        .pipe(Effect.flip);
      assert.equal(error._tag, "SuiteInputError");
      assert.equal((yield* service.get(suite.id)).color, "blue");
    }),
  );
});

it.effect("defaults a new Suite to no icon and stores an explicit one", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const defaulted = yield* service.create({ title: "Default icon" });
      assert.equal(defaulted.icon, null);

      const iconed = yield* service.create({ title: "Iconed", icon: "rocket" });
      assert.equal(iconed.icon, "rocket");
      assert.equal((yield* service.get(iconed.id)).icon, "rocket");
    }),
  );
});

it.effect(
  "updating a Suite's icon sets it, leaves it when omitted, and clears it with null",
  () => {
    const harness = makeHarness();
    const suites = makeLayer(harness);
    return suites.run(
      Effect.fnUntraced(function* (service) {
        const suite = yield* service.create({ title: "Reicon" });
        const iconed = yield* service.update({ suiteId: suite.id, icon: "flask-conical" });
        assert.equal(iconed.icon, "flask-conical");

        const renamed = yield* service.update({ suiteId: suite.id, title: "Reiconed" });
        assert.equal(renamed.icon, "flask-conical");

        const cleared = yield* service.update({ suiteId: suite.id, icon: null });
        assert.equal(cleared.icon, null);
        assert.equal((yield* service.get(suite.id)).icon, null);
      }),
    );
  },
);

it.effect("updating a Suite refuses an unknown icon", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Refuse icon", icon: "bug" });
      const error = yield* service
        .update({ suiteId: suite.id, icon: "not-an-icon" as never })
        .pipe(Effect.flip);
      assert.equal(error._tag, "SuiteInputError");
      assert.equal((yield* service.get(suite.id)).icon, "bug");
    }),
  );
});

it.effect("archiving keeps the Suite listed, and unarchiving clears the flag", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Archive me" });
      const archived = yield* service.update({ suiteId: suite.id, archived: true });
      assert.isNotNull(archived.archivedAt);

      const again = yield* service.update({ suiteId: suite.id, archived: true });
      assert.equal(again.archivedAt, archived.archivedAt);

      const listed = yield* service.list;
      assert.lengthOf(listed, 1);
      assert.equal(listed[0]?.archivedAt, archived.archivedAt);

      const unarchived = yield* service.update({ suiteId: suite.id, archived: false });
      assert.equal(unarchived.archivedAt, null);
    }),
  );
});

it.effect("renaming a Suite renames its coordinator thread", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Before" });
      const renamed = yield* service.update({ suiteId: suite.id, title: "After" });

      assert.equal(renamed.title, "After");
      const rename = harness.dispatched[1];
      assert.equal(rename?.type, "thread.metadata.update");
      assert.equal(rename?.threadId, suite.coordinatorThreadId);
      assert.equal(rename?.title, "After");

      yield* service.update({ suiteId: suite.id, title: "After" });
      assert.lengthOf(harness.dispatched, 2);
    }),
  );
});

it.effect("renaming a Suite whose agent chat is gone still saves and publishes", () => {
  const harness = makeHarness({ threadUpdatesFail: true });
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Before" });
      const published = yield* Deferred.make<void>();
      const collector = yield* service.changes.pipe(
        Stream.tap((snapshot) =>
          snapshot.suites.some((entry) => entry.title === "After")
            ? Deferred.succeed(published, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkChild,
      );

      const renamed = yield* service.update({ suiteId: suite.id, title: "After" });
      assert.equal(renamed.title, "After");
      assert.equal((yield* service.get(suite.id)).title, "After");

      yield* Deferred.await(published);
      yield* Fiber.interrupt(collector);
    }),
  );
});

it.effect("assigns a legible slug and counts up on a repeated title", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const first = yield* service.create({ title: "Project KCode" });
      const second = yield* service.create({ title: "Project KCode" });

      assert.equal(first.slug, "project-kcode");
      assert.equal(second.slug, "project-kcode-2");
    }),
  );
});

it.effect("a title change keeps the slug", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Before" });
      const renamed = yield* service.update({ suiteId: suite.id, title: "After" });

      assert.equal(renamed.title, "After");
      assert.equal(renamed.slug, "before");
    }),
  );
});

it.effect("an explicit rename keeps the old slug as an alias, and ids still resolve", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Old Name" });
      const renamed = yield* service.update({ suiteId: suite.id, slug: "new-name" });

      assert.equal(renamed.slug, "new-name");
      assert.equal((yield* service.resolveSuite("new-name")).id, suite.id);
      assert.equal((yield* service.resolveSuite("old-name")).id, suite.id);
      assert.equal((yield* service.resolveSuite(suite.id)).id, suite.id);
      assert.equal((yield* service.resolveSuite(`  ${suite.id.toUpperCase()}  `)).id, suite.id);

      const back = yield* service.update({ suiteId: suite.id, slug: "old-name" });
      assert.equal(back.slug, "old-name");
      assert.equal((yield* service.resolveSuite("new-name")).id, suite.id);
    }),
  );
});

it.effect("refuses a rename to another Suite's slug or alias, and reports an unknown slug", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const first = yield* service.create({ title: "Alpha" });
      const second = yield* service.create({ title: "Beta" });

      const takenSlug = yield* service
        .update({ suiteId: second.id, slug: "alpha" })
        .pipe(Effect.flip);
      assert.equal(takenSlug._tag, "SuiteInputError");

      yield* service.update({ suiteId: first.id, slug: "alpha-renamed" });
      const takenAlias = yield* service
        .update({ suiteId: second.id, slug: "alpha" })
        .pipe(Effect.flip);
      assert.equal(takenAlias._tag, "SuiteInputError");

      const reserved = yield* service
        .update({ suiteId: second.id, slug: "maestro" })
        .pipe(Effect.flip);
      assert.equal(reserved._tag, "SuiteInputError");

      const missing = yield* service.resolveSuite("no-such-suite").pipe(Effect.flip);
      assert.equal(missing._tag, "SuiteNotFoundError");
    }),
  );
});

it.effect("updating a Suite refuses a title or goal outside the contract's limits", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Limits" });

      const emptyTitle = yield* service
        .update({ suiteId: suite.id, title: "  " })
        .pipe(Effect.flip);
      assert.equal(emptyTitle._tag, "SuiteInputError");

      const longTitle = yield* service
        .update({ suiteId: suite.id, title: "x".repeat(81) })
        .pipe(Effect.flip);
      assert.equal(longTitle._tag, "SuiteInputError");

      const longGoal = yield* service
        .update({ suiteId: suite.id, goal: "x".repeat(2001) })
        .pipe(Effect.flip);
      assert.equal(longGoal._tag, "SuiteInputError");

      const trimmed = yield* service.update({ suiteId: suite.id, title: "  Trimmed  " });
      assert.equal(trimmed.title, "Trimmed");
    }),
  );
});

it.effect("a thread belongs to at most one Suite, including remote environment ids", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      const beta = yield* service.create({ title: "Beta" });
      const remoteEnvironment = EnvironmentId.make("environment-linked");
      const threadId = ThreadId.make("thread-local");
      const remoteThreadId = ThreadId.make("thread-remote");

      const withLocal = yield* service.addThread({
        suiteId: alpha.id,
        threadId,
        title: "Local worker",
        source: "launched",
      });
      const localMember = withLocal.members[0];
      assert.isDefined(localMember);
      assert.deepEqual(withLocal.members, [
        {
          environmentId,
          threadId,
          title: "Local worker",
          source: "launched",
          addedAt: localMember.addedAt,
        },
      ]);

      const withRemote = yield* service.addThread({
        suiteId: alpha.id,
        environmentId: remoteEnvironment,
        threadId: remoteThreadId,
        title: "Remote worker",
        source: "launched",
      });
      assert.lengthOf(withRemote.members, 2);
      assert.equal(withRemote.members[1]?.environmentId, remoteEnvironment);

      // The same thread id under two environments is two members.
      const both = yield* service.addThread({
        suiteId: alpha.id,
        environmentId: remoteEnvironment,
        threadId,
        title: "Same id, other machine",
        source: "adopted",
      });
      assert.lengthOf(both.members, 3);

      // Re-adding to the same Suite is a no-op success.
      const repeated = yield* service.addThread({
        suiteId: alpha.id,
        threadId,
        title: "Local worker",
        source: "launched",
      });
      assert.lengthOf(repeated.members, 3);

      const stolen = yield* service
        .addThread({
          suiteId: beta.id,
          threadId,
          title: "Local worker",
          source: "adopted",
        })
        .pipe(Effect.flip);
      assert.equal(stolen._tag, "SuiteInputError");
      if (stolen._tag === "SuiteInputError") {
        assert.include(stolen.reason, "Alpha");
      }

      const coordinator = yield* service
        .addThread({
          suiteId: alpha.id,
          threadId: beta.coordinatorThreadId,
          title: "Beta agent",
          source: "adopted",
        })
        .pipe(Effect.flip);
      assert.equal(coordinator._tag, "SuiteInputError");
      if (coordinator._tag === "SuiteInputError") {
        assert.include(coordinator.reason, "Suite agent");
      }

      const ofMember = yield* service.suiteOfThread({
        environmentId: remoteEnvironment,
        threadId: remoteThreadId,
      });
      assert.isTrue(Option.isSome(ofMember));
      assert.equal(Option.getOrThrow(ofMember).suite.id, alpha.id);
      assert.isFalse(Option.getOrThrow(ofMember).agent);

      const ofCoordinator = yield* service.suiteOfThread({ threadId: beta.coordinatorThreadId });
      assert.isTrue(Option.isSome(ofCoordinator));
      assert.isTrue(Option.getOrThrow(ofCoordinator).agent);

      const outside = yield* service.suiteOfThread({ threadId: ThreadId.make("thread-outside") });
      assert.isTrue(Option.isNone(outside));

      const removed = yield* service.removeThread({
        suiteId: alpha.id,
        environmentId: remoteEnvironment,
        threadId: remoteThreadId,
      });
      assert.isTrue(removed.removed);
      assert.lengthOf(removed.suite.members, 2);

      const removedAgain = yield* service.removeThread({
        suiteId: alpha.id,
        environmentId: remoteEnvironment,
        threadId: remoteThreadId,
      });
      assert.isFalse(removedAgain.removed);

      // A member is removed by its own environment's row, never by another environment's id.
      yield* service.addThread({
        suiteId: alpha.id,
        environmentId: remoteEnvironment,
        threadId: remoteThreadId,
        title: "Remote worker",
        source: "launched",
      });
      const wrongEnvironment = yield* service.removeThread({
        suiteId: alpha.id,
        environmentId,
        threadId: remoteThreadId,
      });
      assert.isFalse(wrongEnvironment.removed);
      const wrongSuite = yield* service.removeThread({
        suiteId: beta.id,
        environmentId: remoteEnvironment,
        threadId: remoteThreadId,
      });
      assert.isFalse(wrongSuite.removed);
      assert.lengthOf((yield* service.get(alpha.id)).members, 3);
    }),
  );
});

it.effect("two adds of one thread race to one Suite with a plain refusal", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const created = yield* Effect.forEach(
        Array.from({ length: 6 }, (_, index) => `Race ${index}`),
        (title) => service.create({ title }),
      );
      const threadId = ThreadId.make("thread:raced");
      const results = yield* Effect.forEach(
        created,
        (suite) =>
          service
            .addThread({ suiteId: suite.id, threadId, title: "Racer", source: "launched" })
            .pipe(Effect.result),
        { concurrency: 6 },
      );

      const failures = results.flatMap((result) => (result._tag === "Failure" ? [result] : []));
      assert.lengthOf(failures, created.length - 1);
      for (const failure of failures) {
        assert.equal(failure.failure._tag, "SuiteInputError");
        if (failure.failure._tag === "SuiteInputError") {
          assert.include(failure.failure.reason, "already in the Suite");
        }
      }
      const members = (yield* service.list).flatMap((suite) =>
        suite.members.filter((member) => member.threadId === threadId),
      );
      assert.lengthOf(members, 1);
    }),
  );
});

it.effect("marks a member settled only on its own environment", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  const remoteEnvironment = EnvironmentId.make("environment-linked");
  const settledThread = ThreadId.make("thread:settled");
  const activeThread = ThreadId.make("thread:active");
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Settled roll call" });
      for (const threadId of [settledThread, activeThread]) {
        yield* service.addThread({
          suiteId: suite.id,
          threadId,
          title: String(threadId),
          source: "launched",
        });
      }
      // The same thread id under a linked environment must not borrow this server's flag.
      yield* service.addThread({
        suiteId: suite.id,
        environmentId: remoteEnvironment,
        threadId: settledThread,
        title: "Remote settled id",
        source: "launched",
      });

      const sql = yield* SqlClient.SqlClient;
      for (const [threadId, settledOverride] of [
        [settledThread, "settled"],
        [activeThread, null],
      ] as const) {
        yield* sql`
          INSERT INTO orchestration_v2_projection_threads (
            thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
            created_at, updated_at, payload_json
          ) VALUES (
            ${threadId}, 'project-1', ${threadId}, 'codex', 'full-access', 'default',
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
            ${JSON.stringify({ settledOverride })}
          )
        `;
      }

      const loaded = yield* service.get(suite.id);
      const memberOf = (owner: EnvironmentId, threadId: ThreadId) =>
        loaded.members.find(
          (member) => member.environmentId === owner && member.threadId === threadId,
        );

      assert.equal(memberOf(environmentId, settledThread)?.settled, true);
      assert.isFalse("settled" in (memberOf(environmentId, activeThread) ?? {}));
      assert.isFalse("settled" in (memberOf(remoteEnvironment, settledThread) ?? {}));
    }),
  );
});

it.effect("a linked member's settled report lands in the snapshot once per change", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  const remoteEnvironment = EnvironmentId.make("environment-linked");
  const remoteThread = ThreadId.make("thread:remote-settled");
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Remote settled" });
      yield* service.addThread({
        suiteId: suite.id,
        environmentId: remoteEnvironment,
        threadId: remoteThread,
        title: "Remote worker",
        source: "launched",
      });

      const seen = yield* Queue.unbounded<SuitesSnapshot>();
      const collector = yield* service.changes.pipe(
        Stream.tap((snapshot) => Queue.offer(seen, snapshot)),
        Stream.runDrain,
        Effect.forkChild,
      );
      const memberOf = (snapshot: SuitesSnapshot) =>
        snapshot.suites
          .find((entry) => entry.id === suite.id)
          ?.members.find(
            (member) =>
              member.environmentId === remoteEnvironment && member.threadId === remoteThread,
          );

      yield* Queue.take(seen);
      yield* service.setRemoteSettledMembers({
        suiteId: suite.id,
        environmentId: remoteEnvironment,
        threadIds: [remoteThread],
      });
      assert.equal(memberOf(yield* Queue.take(seen))?.settled, true);
      assert.equal((yield* service.get(suite.id)).members[0]?.settled, true);

      // The same report again emits nothing: the next snapshot is the cleared one.
      yield* service.setRemoteSettledMembers({
        suiteId: suite.id,
        environmentId: remoteEnvironment,
        threadIds: [remoteThread],
      });
      yield* service.setRemoteSettledMembers({
        suiteId: suite.id,
        environmentId: remoteEnvironment,
        threadIds: [],
      });
      const cleared = memberOf(yield* Queue.take(seen)) ?? {};
      assert.isFalse("settled" in cleared);
      assert.isFalse("settled" in ((yield* service.get(suite.id)).members[0] ?? {}));

      // Clearing again emits nothing either: the next snapshot is the rename's.
      yield* service.setRemoteSettledMembers({
        suiteId: suite.id,
        environmentId: remoteEnvironment,
        threadIds: [],
      });
      yield* service.update({ suiteId: suite.id, title: "Remote settled, renamed" });
      const renamed = yield* Queue.take(seen);
      assert.equal(
        renamed.suites.find((entry) => entry.id === suite.id)?.title,
        "Remote settled, renamed",
      );
      yield* Fiber.interrupt(collector);
    }),
  );
});

it.effect("memory is per Suite, forget is scoped, and a full memory refuses only new keys", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      const beta = yield* service.create({ title: "Beta" });

      const written = yield* service.writeMemory({
        suiteId: alpha.id,
        key: "  Deploy  ",
        text: "Ship on Fridays.",
      });
      assert.equal(written.entry.key, "deploy");
      assert.equal(written.entry.kind, "fact");
      assert.equal(written.entry.updatedByThreadId, null);
      assert.equal(written.total, 1);

      const authored = yield* service.writeMemory({
        suiteId: alpha.id,
        key: "goal-gate",
        text: "The changelog is the gate.",
        kind: "project",
        threadId: alpha.coordinatorThreadId,
      });
      assert.equal(authored.entry.updatedByThreadId, alpha.coordinatorThreadId);
      assert.equal(authored.total, 2);
      const authoredRead = yield* service.readMemories({ suiteId: alpha.id, query: "changelog" });
      assert.equal(authoredRead[0]?.updatedByThreadId, alpha.coordinatorThreadId);

      // A write without a thread clears the author, because the last write wins.
      const anonymousAgain = yield* service.writeMemory({
        suiteId: alpha.id,
        key: "goal-gate",
        text: "The changelog is still the gate.",
      });
      assert.equal(anonymousAgain.entry.updatedByThreadId, null);

      const betaMemories = yield* service.readMemories({ suiteId: beta.id });
      assert.deepEqual(betaMemories, []);

      const forgottenInBeta = yield* service.forgetMemory({ suiteId: beta.id, key: "deploy" });
      assert.isFalse(forgottenInBeta.removed);
      const alphaMemories = yield* service.readMemories({ suiteId: alpha.id, query: "friday" });
      assert.lengthOf(alphaMemories, 1);

      const created = yield* service.create({ title: "Capped" });
      yield* Effect.forEach(
        Array.from({ length: SUITE_MEMORY_MAX_ENTRIES }, (_, index) => index),
        (index) =>
          service.writeMemory({
            suiteId: created.id,
            key: `key-${index}`,
            text: `fact ${index}`,
            kind: index === 0 ? "preference" : "fact",
            updatedAt: `2026-01-01T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
          }),
        { discard: true },
      );
      // Nothing is evicted: a new key is refused, naming the oldest entries that are not preferences.
      const refused = yield* service
        .writeMemory({ suiteId: created.id, key: "one-more", text: "Too many." })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "SuiteInputError");
      assert.equal(
        refused._tag === "SuiteInputError" ? refused.reason : "",
        "Suite memory is full (200 entries). Forget an entry or update an existing key instead. Oldest entries that are not preferences: key-1, key-2, key-3, key-4, key-5.",
      );
      const updated = yield* service.writeMemory({
        suiteId: created.id,
        key: "key-0",
        text: "An update still fits.",
      });
      assert.equal(updated.total, SUITE_MEMORY_MAX_ENTRIES);
      const capped = yield* service.readMemories({ suiteId: created.id });
      assert.lengthOf(capped, SUITE_MEMORY_MAX_ENTRIES);
      assert.isDefined(capped.find((entry) => entry.key === "key-1"));

      const forgotten = yield* service.forgetMemory({ suiteId: created.id, key: "KEY-1" });
      assert.isTrue(forgotten.removed);
      assert.equal(forgotten.total, SUITE_MEMORY_MAX_ENTRIES - 1);
    }),
  );
});

it.effect("the Suite's memory stamp moves on an edit, an undo, and a forget", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      const empty = yield* service.get(alpha.id);

      yield* service.writeMemory({ suiteId: alpha.id, key: "k", text: "First." });
      const written = yield* service.get(alpha.id);
      assert.equal(written.memoryCount, 1);
      assert.notEqual(written.memoryStamp, empty.memoryStamp);

      // Editing an existing key leaves the count alone, so the stamp has to carry the change.
      yield* service.writeMemory({ suiteId: alpha.id, key: "k", text: "Second." });
      const edited = yield* service.get(alpha.id);
      assert.equal(edited.memoryCount, written.memoryCount);
      assert.notEqual(edited.memoryStamp, written.memoryStamp);

      yield* service.undoMemory({ suiteId: alpha.id, key: "k" });
      const undone = yield* service.get(alpha.id);
      assert.equal(undone.memoryCount, edited.memoryCount);
      assert.notEqual(undone.memoryStamp, edited.memoryStamp);

      yield* service.forgetMemory({ suiteId: alpha.id, key: "k" });
      const forgotten = yield* service.get(alpha.id);
      assert.equal(forgotten.memoryCount, 0);
      assert.notEqual(forgotten.memoryStamp, undone.memoryStamp);
    }),
  );
});

it.effect("the memory stamp moves when an undo restores an entry that is not the newest", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      for (const [key, text] of [
        ["a", "A one."],
        ["b", "B one."],
        ["a", "A two."],
        ["b", "B two."],
      ] as const) {
        yield* TestClock.adjust("1 second");
        yield* service.writeMemory({ suiteId: alpha.id, key, text });
      }
      const before = yield* service.get(alpha.id);

      // The newest date stays with "b" and the history ids sum the same after this undo.
      yield* service.undoMemory({ suiteId: alpha.id, key: "a" });
      const after = yield* service.get(alpha.id);
      assert.equal(after.memoryCount, before.memoryCount);
      assert.notEqual(after.memoryStamp, before.memoryStamp);
    }),
  );
});

it.effect("a member thread proposes instead of replacing the Suite agent's preference", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      const member = ThreadId.make("thread:member");
      yield* service.writeMemory({
        suiteId: alpha.id,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
        threadId: alpha.coordinatorThreadId,
      });

      const overwrite = yield* service.writeMemory({
        suiteId: alpha.id,
        key: "merge-policy",
        text: "Merge any day.",
        threadId: member,
      });
      assert.equal(overwrite.proposalFor, "merge-policy");
      assert.equal(overwrite.entry.key, "merge-policy-proposal");
      assert.equal(overwrite.entry.origin, "member");
      const forget = yield* service
        .forgetMemory({ suiteId: alpha.id, key: "merge-policy", threadId: member })
        .pipe(Effect.flip);
      assert.equal(forget._tag, "SuiteInputError");
      const kept = yield* service.readMemories({ suiteId: alpha.id, query: "merge-policy" });
      assert.equal(
        kept.find((entry) => entry.key === "merge-policy")?.text,
        "Never merge on Fridays.",
      );
      assert.equal(kept.find((entry) => entry.key === "merge-policy")?.origin, "owner");

      // A proposal under its own key is fine, and the agent and the user keep full control.
      yield* service.writeMemory({
        suiteId: alpha.id,
        key: "merge-policy-proposal",
        text: "Allow Friday merges for docs.",
        threadId: member,
      });
      yield* service.writeMemory({
        suiteId: alpha.id,
        key: "merge-policy",
        text: "Docs may merge on Fridays.",
        kind: "preference",
        threadId: alpha.coordinatorThreadId,
      });
      assert.isTrue(
        (yield* service.forgetMemory({ suiteId: alpha.id, key: "merge-policy" })).removed,
      );
    }),
  );
});

it.effect("a Suite from before Phase 1 upgrades with every memory and artifact intact", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  const suiteId = SuiteId.make("suite:old");
  const coordinator = ThreadId.make("thread:old-agent");
  return suites.upgrade(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        INSERT INTO suites (suite_id, title, goal, color, coordinator_thread_id, created_at, archived_at)
        VALUES (${suiteId}, 'Project KCode', 'Ship it', 'teal', ${coordinator}, '2026-12-06T00:00:00.000Z', NULL)
      `;
      // An older build could leave more entries than the limit; none may be lost.
      for (let index = 0; index < 205; index += 1) {
        yield* sql`
          INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id)
          VALUES (
            ${suiteId}, ${`key-${index}`}, ${`Fact ${index}.`},
            ${index === 0 ? "preference" : "fact"},
            ${`2026-12-06T00:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`},
            ${index === 0 ? coordinator : null}
          )
        `;
      }
      yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES (${suiteId}, 'plan.md', '# Plan', 3, '2026-12-06T00:00:00.000Z', NULL)
      `;
    }),
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.get(suiteId);
      assert.equal(suite.title, "Project KCode");
      assert.equal(suite.goal, "Ship it");
      assert.equal(suite.instructions, "");
      assert.equal(suite.memoryCount, 205);
      assert.deepEqual(
        suite.artifacts.map(({ name, revision }) => ({ name, revision })),
        [{ name: "plan.md", revision: 3 }],
      );
      assert.lengthOf(yield* service.readMemories({ suiteId }), 205);

      // Existing keys still update and new keys are refused, with nothing evicted.
      yield* service.writeMemory({ suiteId, key: "key-7", text: "Updated after the upgrade." });
      const refused = yield* service
        .writeMemory({ suiteId, key: "brand-new", text: "One more." })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "SuiteInputError");
      assert.lengthOf(yield* service.readMemories({ suiteId }), 205);
      // The old agent's preference is still the owner's decision.
      const overwrite = yield* service
        .writeMemory({
          suiteId,
          key: "key-0",
          text: "Changed.",
          threadId: ThreadId.make("thread:m"),
        })
        .pipe(Effect.flip);
      assert.equal(overwrite._tag, "SuiteInputError");

      const updated = yield* service.update({ suiteId, instructions: "Never merge on Fridays." });
      assert.equal(updated.instructions, "Never merge on Fridays.");
    }),
  );
});

it.effect("artifacts are per Suite, revisable, and refuse stale saves", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      const beta = yield* service.create({ title: "Beta" });

      const first = yield* service.writeArtifact({
        suiteId: alpha.id,
        name: "plan.md",
        content: "# Plan",
      });
      assert.equal(first.revision, 1);
      assert.equal(first.size, 6);
      assert.equal(first.updatedByThreadId, null);

      const second = yield* service.writeArtifact({
        suiteId: alpha.id,
        name: "plan.md",
        content: "# Plan v2",
        threadId: alpha.coordinatorThreadId,
      });
      assert.equal(second.revision, 2);
      assert.equal(second.content, "# Plan v2");
      assert.equal(second.updatedByThreadId, alpha.coordinatorThreadId);

      const conflict = yield* service
        .writeArtifact({
          suiteId: alpha.id,
          name: "plan.md",
          content: "# Stale",
          expectedRevision: 1,
        })
        .pipe(Effect.flip);
      assert.equal(conflict._tag, "SuiteArtifactConflictError");
      if (conflict._tag === "SuiteArtifactConflictError") {
        assert.equal(conflict.currentRevision, 2);
      }

      const matching = yield* service.writeArtifact({
        suiteId: alpha.id,
        name: "plan.md",
        content: "# Plan v3",
        expectedRevision: 2,
      });
      assert.equal(matching.revision, 3);

      const missingWithExpectation = yield* service
        .writeArtifact({
          suiteId: alpha.id,
          name: "notes.md",
          content: "notes",
          expectedRevision: 1,
        })
        .pipe(Effect.flip);
      assert.equal(missingWithExpectation._tag, "SuiteArtifactConflictError");
      if (missingWithExpectation._tag === "SuiteArtifactConflictError") {
        assert.equal(missingWithExpectation.currentRevision, 0);
      }

      const created = yield* service.writeArtifact({
        suiteId: alpha.id,
        name: "notes.md",
        content: "notes",
        expectedRevision: 0,
      });
      assert.equal(created.revision, 1);

      const summaries = yield* service.listArtifacts(alpha.id);
      assert.deepEqual(
        summaries.map((summary) => summary.name),
        ["notes.md", "plan.md"],
      );

      assert.deepEqual(yield* service.listArtifacts(beta.id), []);
      const invisible = yield* service
        .readArtifact({ suiteId: beta.id, name: "plan.md" })
        .pipe(Effect.flip);
      assert.equal(invisible._tag, "SuiteInputError");
      if (invisible._tag === "SuiteInputError") {
        assert.include(invisible.reason, "plan.md");
      }

      const deleted = yield* service.deleteArtifact({ suiteId: alpha.id, name: "notes.md" });
      assert.isTrue(deleted.removed);
      const deletedAgain = yield* service.deleteArtifact({ suiteId: alpha.id, name: "notes.md" });
      assert.isFalse(deletedAgain.removed);
      assert.lengthOf(yield* service.listArtifacts(alpha.id), 1);
    }),
  );
});

it.effect("a delete and a write of one artifact do not interleave", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Racy" });
      yield* service.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });

      const [written, deleted] = yield* Effect.all(
        [
          service
            .writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan v2" })
            .pipe(Effect.result),
          service.deleteArtifact({ suiteId: suite.id, name: "plan.md" }).pipe(Effect.result),
        ],
        { concurrency: 2 },
      );
      assert.equal(written._tag, "Success", "a delete cannot make the save look like a stale name");
      assert.equal(deleted._tag, "Success");

      const listed = yield* service.listArtifacts(suite.id);
      const remaining = listed[0];
      // Whichever ran first, the artifact is either gone or the write re-created it once.
      if (remaining !== undefined) assert.equal(remaining.revision, 1);
    }),
  );
});

it.effect("refuses a new artifact once a Suite is full", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Full" });
      yield* Effect.forEach(
        Array.from({ length: SUITE_ARTIFACT_MAX_COUNT }, (_, index) => index),
        (index) =>
          service.writeArtifact({ suiteId: suite.id, name: `file-${index}.md`, content: "x" }),
        { discard: true },
      );
      const error = yield* service
        .writeArtifact({ suiteId: suite.id, name: "one-more.md", content: "x" })
        .pipe(Effect.flip);
      assert.equal(error._tag, "SuiteInputError");
      if (error._tag === "SuiteInputError") {
        assert.include(error.reason, `${SUITE_ARTIFACT_MAX_COUNT} artifacts`);
      }

      // An existing artifact can still be updated when the Suite is full.
      const updated = yield* service.writeArtifact({
        suiteId: suite.id,
        name: "file-0.md",
        content: "y",
      });
      assert.equal(updated.revision, 2);
    }),
  );
});

it.effect("emits the current snapshot, then a fresh one after each mutation", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Watched" });
      const firstSeen = yield* Deferred.make<void>();
      const collector = yield* service.changes.pipe(
        Stream.tap((snapshot) =>
          snapshot.suites.length === 1
            ? Deferred.succeed(firstSeen, undefined).pipe(Effect.asVoid)
            : Effect.void,
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Deferred.await(firstSeen);
      yield* service.update({ suiteId: suite.id, title: "Renamed" });

      const snapshots = yield* Fiber.join(collector);
      assert.lengthOf(snapshots, 2);
      assert.deepEqual(
        snapshots[0]?.suites.map((entry) => entry.title),
        ["Watched"],
      );
      assert.deepEqual(
        snapshots[1]?.suites.map((entry) => entry.title),
        ["Renamed"],
      );
    }),
  );
});

it.effect("reports a missing Suite instead of inventing one", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const missing = SuiteId.make("suite-missing");
      const error = yield* service.get(missing).pipe(Effect.flip);
      assert.equal(error._tag, "SuiteNotFoundError");

      const coordinator = yield* service.suiteOfCoordinator(ThreadId.make("thread-outside"));
      assert.isTrue(Option.isNone(coordinator));
    }),
  );
});

it.effect(
  "a Suite from before Phase 2 upgrades with every memory, artifact and member intact",
  () => {
    const harness = makeHarness();
    const suites = makeLayer(harness);
    const suiteId = SuiteId.make("suite:phase-1");
    const coordinator = ThreadId.make("thread:phase-1-agent");
    const member = ThreadId.make("thread:phase-1-member");
    return suites.upgrade(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* sql`
        INSERT INTO suites
          (suite_id, title, goal, color, coordinator_thread_id, created_at, archived_at, instructions)
        VALUES (${suiteId}, 'Project KCode', 'Ship it', 'teal', ${coordinator},
                '2026-12-06T00:00:00.000Z', NULL, 'Never merge on Fridays.')
      `;
        yield* sql`
        INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
        VALUES (${suiteId}, ${environmentId}, ${member}, 'Fix the login bug', 'launched',
                '2026-12-06T00:00:00.000Z')
      `;
        yield* sql`
        INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id)
        VALUES
          (${suiteId}, 'merge-policy', 'Never merge on Fridays.', 'preference', '2026-12-06T00:00:00.000Z', ${coordinator}),
          (${suiteId}, 'gate', 'The changelog is the gate.', 'project', '2026-12-06T00:00:01.000Z', ${member}),
          (${suiteId}, 'status-login', 'Login fix merged.', 'thread', '2026-12-06T00:00:02.000Z', ${coordinator})
      `;
        yield* sql`
        INSERT INTO suite_artifacts
          (suite_id, name, content, revision, updated_at, updated_by_thread_id)
        VALUES (${suiteId}, 'plan.md', '# Plan', 3, '2026-12-06T00:00:00.000Z', ${coordinator})
      `;
      }),
      Effect.fnUntraced(function* (service) {
        // Everything the old build kept is still there, unchanged.
        const suite = yield* service.get(suiteId);
        assert.equal(suite.title, "Project KCode");
        assert.equal(suite.goal, "Ship it");
        assert.equal(suite.instructions, "Never merge on Fridays.");
        assert.deepEqual(
          suite.members.map(({ threadId, title }) => ({ threadId, title })),
          [{ threadId: member, title: "Fix the login bug" }],
        );
        assert.deepEqual(
          suite.artifacts.map(({ name, revision }) => ({ name, revision })),
          [{ name: "plan.md", revision: 3 }],
        );
        assert.deepEqual(
          (yield* service.readArtifact({ suiteId, name: "plan.md" })).content,
          "# Plan",
        );
        assert.deepEqual(suite.commitments, []);
        const memories = yield* service.readMemories({ suiteId });
        assert.deepEqual(
          memories
            .map(({ key, text, origin, updatedByThreadId }) => ({
              key,
              text,
              origin,
              updatedByThreadId,
            }))
            .toSorted((left, right) => left.key.localeCompare(right.key)),
          [
            {
              key: "gate",
              text: "The changelog is the gate.",
              origin: "coordinator",
              updatedByThreadId: member,
            },
            {
              key: "merge-policy",
              text: "Never merge on Fridays.",
              origin: "owner",
              updatedByThreadId: coordinator,
            },
            {
              key: "status-login",
              text: "Login fix merged.",
              origin: "coordinator",
              updatedByThreadId: coordinator,
            },
          ],
        );

        // Phase 2 works on the upgraded Suite with no manual step.
        const proposal = yield* service.writeMemory({
          suiteId,
          key: "merge-policy",
          text: "Merge any day.",
          threadId: member,
        });
        assert.equal(proposal.entry.key, "merge-policy-proposal");
        const commitment = yield* service.noteThreadDispatch({
          suiteId,
          environmentId,
          threadId: member,
          message: "Add a regression test for the login bug.",
          kind: "steer",
          reliesOn: ["merge-policy"],
        });
        assert.equal(commitment.state, "open");
        assert.lengthOf((yield* service.get(suiteId)).commitments, 1);
        yield* service.writeMemory({ suiteId, key: "gate", text: "CI is the gate." });
        assert.equal(
          (yield* service.listMemories({ suiteId })).entries.find((entry) => entry.key === "gate")
            ?.versions,
          1,
        );
      }),
      136,
    );
  },
);

it.effect(
  "an entry keeps five older versions for undo, and forget leaves nothing to bring back",
  () => {
    const harness = makeHarness();
    const suites = makeLayer(harness);
    return suites.run(
      Effect.fnUntraced(function* (service) {
        const alpha = yield* service.create({ title: "Alpha" });
        for (let index = 1; index <= 7; index += 1) {
          yield* service.writeMemory({ suiteId: alpha.id, key: "gate", text: `Gate ${index}.` });
        }
        const listed = (yield* service.listMemories({ suiteId: alpha.id })).entries;
        assert.equal(listed[0]?.versions, 5);
        assert.equal(listed[0]?.origin, "owner");

        const undone = yield* service.undoMemory({ suiteId: alpha.id, key: "gate" });
        assert.equal(undone.entry?.text, "Gate 6.");
        // The replaced text is kept, so undo walks back through every version and loses none.
        assert.equal((yield* service.listMemories({ suiteId: alpha.id })).entries[0]?.versions, 5);
        const walked: Array<string | undefined> = [];
        for (let step = 0; step < 5; step += 1) {
          walked.push((yield* service.undoMemory({ suiteId: alpha.id, key: "gate" })).entry?.text);
        }
        assert.deepEqual(walked, ["Gate 5.", "Gate 4.", "Gate 3.", "Gate 2.", "Gate 7."]);

        yield* service.forgetMemory({ suiteId: alpha.id, key: "gate" });
        assert.deepEqual(yield* service.undoMemory({ suiteId: alpha.id, key: "gate" }), {
          entry: null,
        });
        // A linked machine's write made before the forget cannot bring the fact back.
        const late = yield* service
          .writeMemory({
            suiteId: alpha.id,
            key: "gate",
            text: "Gate 6.",
            threadId: ThreadId.make("thread:linked"),
            updatedAt: "1969-01-01T00:00:00.000Z",
          })
          .pipe(Effect.flip);
        assert.equal(late._tag, "SuiteInputError");
        assert.deepEqual(yield* service.readMemories({ suiteId: alpha.id }), []);
        // A new write after the forget is a new fact.
        yield* service.writeMemory({ suiteId: alpha.id, key: "gate", text: "A new gate." });
        assert.equal((yield* service.listMemories({ suiteId: alpha.id })).entries[0]?.versions, 0);
      }),
    );
  },
);

it.effect("pages the memories list and the filter searches every entry, not just the page", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      for (let index = 0; index < 25; index += 1) {
        yield* service.writeMemory({
          suiteId: alpha.id,
          key: `fact-${index}`,
          text: index === 24 ? "The hidden needle." : `Fact ${index}.`,
        });
      }

      const first = yield* service.listMemories({ suiteId: alpha.id, limit: 10 });
      assert.lengthOf(first.entries, 10);
      assert.equal(first.total, 25);
      assert.equal(first.hasMore, true);

      const tail = yield* service.listMemories({ suiteId: alpha.id, limit: 20, offset: 20 });
      assert.lengthOf(tail.entries, 5);
      assert.equal(tail.total, 25);
      assert.equal(tail.hasMore, false);

      // The entry that matches sits past the first page, so a page-scoped filter would miss it.
      const found = yield* service.listMemories({
        suiteId: alpha.id,
        query: "  NEEDLE ",
        limit: 10,
      });
      assert.deepEqual(
        found.entries.map((entry) => entry.key),
        ["fact-24"],
      );
      assert.equal(found.total, 1);
      assert.equal(found.hasMore, false);

      // A caller that passes only the suite id still gets every entry, each with its versions.
      const all = yield* service.listMemories({ suiteId: alpha.id });
      assert.lengthOf(all.entries, 25);
      assert.equal(all.hasMore, false);
      assert.equal(
        all.entries.every((entry) => entry.versions === 0),
        true,
      );
    }),
  );
});

it.effect("commitments open, move with the thread's reports, and close only on evidence", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const alpha = yield* service.create({ title: "Alpha" });
      const member = ThreadId.make("thread:member");
      yield* service.writeMemory({
        suiteId: alpha.id,
        key: "merge-policy",
        text: "Never merge on Fridays.",
        kind: "preference",
        threadId: alpha.coordinatorThreadId,
      });
      const launched = yield* service.noteThreadDispatch({
        suiteId: alpha.id,
        environmentId,
        threadId: member,
        message: "Fix the flaky login test.\nMore detail follows.",
        kind: "launch",
        reliesOn: ["merge-policy"],
      });
      assert.deepInclude(launched, {
        outcome: "Fix the flaky login test.",
        owner: "thread",
        state: "open",
        source: "launch",
        threadId: member,
      });
      yield* service.updateCommitment({
        suiteId: alpha.id,
        commitmentId: launched.id,
        doneWhen: "The login tests pass in CI.",
      });

      // The report moves it to review; a steer moves the same commitment back to work.
      const [reviewed] = yield* service.noteThreadReport({
        environmentId,
        threadId: member,
        runId: "run:1",
        blocked: false,
        summary: "finished. Tests still fail on CI.",
      });
      assert.equal(reviewed?.state, "ready_for_review");
      const steered = yield* service.noteThreadDispatch({
        suiteId: alpha.id,
        environmentId,
        threadId: member,
        message: "The tests still fail; fix them.",
        kind: "steer",
        reliesOn: [],
      });
      assert.equal(steered.id, launched.id);
      assert.equal(steered.state, "open");
      const [blocked] = yield* service.noteThreadReport({
        environmentId,
        threadId: member,
        runId: "run:2",
        blocked: true,
        summary: "blocked. It waits for an approval.",
      });
      assert.equal(blocked?.state, "waiting_user");

      // Correcting a decision it was briefed with flags it.
      yield* service.writeMemory({
        suiteId: alpha.id,
        key: "merge-policy",
        text: "Docs may merge on Fridays.",
      });
      const flagged = (yield* service.get(alpha.id)).commitments[0];
      assert.include(flagged?.flag ?? "", '"merge-policy" was corrected');

      // A report that says the check still fails does not close "tests pass".
      const refused = yield* service
        .closeCommitment({
          suiteId: alpha.id,
          commitmentId: launched.id,
          state: "done",
          resolution: "Done.",
          evidence: "Tests still fail on CI.",
        })
        .pipe(Effect.flip);
      assert.equal(refused._tag, "SuiteInputError");
      const missing = yield* service
        .closeCommitment({
          suiteId: alpha.id,
          commitmentId: launched.id,
          state: "done",
          resolution: "Done.",
        })
        .pipe(Effect.flip);
      assert.equal(missing._tag, "SuiteInputError");
      const closed = yield* service.closeCommitment({
        suiteId: alpha.id,
        commitmentId: launched.id,
        state: "done",
        resolution: "Fixed.",
        evidence: "All 12 login tests passed in CI run 88.",
      });
      assert.equal(closed.state, "done");
      assert.equal(closed.flag, null);
      assert.deepEqual(yield* service.listCommitments({ suiteId: alpha.id }), []);

      // The user can reopen it, and close it without evidence.
      const reopened = yield* service.setCommitmentStateByUser({
        suiteId: alpha.id,
        commitmentId: launched.id,
        state: "open",
      });
      assert.equal(reopened.state, "open");
      assert.equal(reopened.closedAt, null);
      const dropped = yield* service.setCommitmentStateByUser({
        suiteId: alpha.id,
        commitmentId: launched.id,
        state: "dropped",
      });
      assert.equal(dropped.resolution, "Dropped by the user.");
      assert.equal((yield* service.get(alpha.id)).commitments[0]?.state, "dropped");

      // The same user message never opens two commitments.
      const first = yield* service.openCommitment({
        suiteId: alpha.id,
        outcome: "Follow up on Friday.",
        doneWhen: "The follow-up is done.",
        owner: "coordinator",
        source: "user_intent",
        sourceRef: "message:1",
      });
      const again = yield* service.openCommitment({
        suiteId: alpha.id,
        outcome: "Follow up on Friday.",
        doneWhen: "The follow-up is done.",
        owner: "coordinator",
        source: "user_intent",
        sourceRef: "message:1",
      });
      assert.equal(again.id, first.id);
    }),
  );
});

it.effect("a new Suite starts with the default autonomy, authority and attention", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Defaults" });
      assert.deepEqual(suite.autonomy, {
        enabled: true,
        paused: false,
        dailyLimit: 12,
        quietHours: null,
        backgroundModelSelection: null,
        turnsToday: 0,
      });
      assert.equal(suite.authority, "conservative");
      assert.deepEqual(suite.attention, { notifyApprovals: true, notifyFailures: true });
      assert.deepEqual(suite.activity, []);
      assert.deepEqual(suite.needsYou, []);
    }),
  );
});

it.effect("autonomy and attention round-trip, and read the turns the server started", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const sql = yield* SqlClient.SqlClient;
      const suite = yield* service.create({ title: "Autonomous" });
      const quietHours = { start: "22:00", end: "07:00", timeZone: "Asia/Shanghai" };
      const backgroundModelSelection: ModelSelection = {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-opus",
      };
      const updated = yield* service.update({
        suiteId: suite.id,
        autonomy: {
          enabled: false,
          paused: true,
          dailyLimit: 3,
          quietHours,
          backgroundModelSelection,
        },
        attention: { notifyFailures: false },
      });
      assert.deepEqual(updated.autonomy, {
        enabled: false,
        paused: true,
        dailyLimit: 3,
        quietHours,
        backgroundModelSelection,
        turnsToday: 0,
      });
      assert.deepEqual(updated.attention, { notifyApprovals: true, notifyFailures: false });

      // A patch that changes nothing writes nothing and returns the Suite unchanged.
      const same = yield* service.update({ suiteId: suite.id, autonomy: { dailyLimit: 3 } });
      assert.deepEqual(same.autonomy, updated.autonomy);

      const cleared = yield* service.update({
        suiteId: suite.id,
        autonomy: { quietHours: null, backgroundModelSelection: null },
      });
      assert.equal(cleared.autonomy.quietHours, null);
      assert.equal(cleared.autonomy.backgroundModelSelection, null);
      assert.equal(cleared.autonomy.dailyLimit, 3);

      // The wall clock, as the sweep and the server's own "last 24 hours" window read it.
      const now = DateTime.nowUnsafe();
      const nowIso = DateTime.formatIso(now);
      const older = DateTime.formatIso(DateTime.subtract(now, { hours: 25 }));
      yield* sql`
        INSERT INTO suite_background_turns
          (turn_id, suite_id, message_id, reasons_json, catch_up, dispatched_at, outcome, summary,
           checked_json, recorded_at)
        VALUES
          ('turn-new', ${suite.id}, 'message:suite-wake:turn-new', '["commitment","failure"]', 1,
           ${nowIso}, 'needs_user', 'Which branch?', '["CI","threads"]', ${nowIso}),
          ('turn-old', ${suite.id}, 'message:suite-wake:turn-old', '[]', 0, ${older}, 'nothing',
           'Nothing to do.', '[]', ${nowIso})
      `;
      yield* service.refresh;

      const read = yield* service.get(suite.id);
      assert.equal(read.autonomy.turnsToday, 1);
      assert.deepEqual(
        read.activity.map(({ id, reasons, catchUp, outcome, summary, checked }) => ({
          id,
          reasons,
          catchUp,
          outcome,
          summary,
          checked,
        })),
        [
          {
            id: "turn-new",
            reasons: ["commitment", "failure"],
            catchUp: true,
            outcome: "needs_user",
            summary: "Which branch?",
            checked: ["CI", "threads"],
          },
          {
            id: "turn-old",
            reasons: [],
            catchUp: false,
            outcome: "nothing",
            summary: "Nothing to do.",
            checked: [],
          },
        ],
      );
    }),
  );
});

it.effect("a daily limit outside one to forty-eight is refused", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const suite = yield* service.create({ title: "Limits" });
      for (const dailyLimit of [0, 49, 2.5]) {
        const error = yield* service
          .update({ suiteId: suite.id, autonomy: { dailyLimit } })
          .pipe(Effect.flip);
        assert.equal(error._tag, "SuiteInputError");
      }
      assert.equal((yield* service.get(suite.id)).autonomy.dailyLimit, 12);
      const accepted = yield* service.update({ suiteId: suite.id, autonomy: { dailyLimit: 1 } });
      assert.equal(accepted.autonomy.dailyLimit, 1);
    }),
  );
});

it.effect("dismissing a needs-you item removes only a background turn's own item", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const sql = yield* SqlClient.SqlClient;
      const suite = yield* service.create({ title: "Needs me" });
      yield* sql`
        INSERT INTO suite_background_turns
          (turn_id, suite_id, message_id, reasons_json, dispatched_at, outcome, summary)
        VALUES ('turn-1', ${suite.id}, 'message:suite-wake:turn-1', '["question"]',
                '2026-01-01T00:00:00.000Z', 'needs_user', 'Which branch?')
      `;
      yield* sql`
        INSERT INTO suite_needs_you (suite_id, item_id, kind, title, activity_id, since)
        VALUES
          (${suite.id}, 'turn:turn-1', 'needs_user', 'Which branch?', 'turn-1',
           '2026-01-01T00:00:00.000Z'),
          (${suite.id}, 'approval:request-1', 'approval', 'Approve the merge', NULL,
           '2026-01-01T00:00:01.000Z')
      `;
      assert.deepEqual(
        (yield* service.get(suite.id)).needsYou.map(({ id, kind }) => ({ id, kind })),
        [
          { id: "turn:turn-1", kind: "needs_user" },
          { id: "approval:request-1", kind: "approval" },
        ],
      );

      // Anything that resolves on its own cannot be dismissed, so it stays listed.
      const refused = yield* service.dismissNeedsYou({
        suiteId: suite.id,
        itemId: "approval:request-1",
      });
      assert.equal(refused.removed, false);
      assert.equal((yield* service.get(suite.id)).needsYou.length, 2);

      const dismissed = yield* service.dismissNeedsYou({
        suiteId: suite.id,
        itemId: "turn:turn-1",
      });
      assert.equal(dismissed.removed, true);
      assert.deepEqual(
        (yield* service.get(suite.id)).needsYou.map((item) => item.id),
        ["approval:request-1"],
      );
      const [turn] = yield* sql<{ readonly dismissedAt: string | null }>`
        SELECT dismissed_at AS "dismissedAt" FROM suite_background_turns
        WHERE turn_id = 'turn-1'
      `;
      assert.isNotNull(turn?.dismissedAt);
      const again = yield* service.dismissNeedsYou({
        suiteId: suite.id,
        itemId: "turn:turn-1",
      });
      assert.equal(again.removed, false);
    }),
  );
});

it.effect("a standby Suite is read-only until the user takes it back", () => {
  const harness = makeHarness();
  const suites = makeLayer(harness);
  return suites.run(
    Effect.fnUntraced(function* (service) {
      const controlPlane = yield* ControlPlane.ControlPlane;
      const suite = yield* service.create({ title: "Moves away" });
      yield* service.writeMemory({ suiteId: suite.id, key: "tone", text: "Plain" });
      yield* service.writeArtifact({ suiteId: suite.id, name: "plan", content: "Step one" });
      const commitment = yield* service.openCommitment({
        suiteId: suite.id,
        outcome: "Ship it",
        doneWhen: "It is live.",
        owner: "coordinator",
        source: "agent",
      });

      const owner = EnvironmentId.make("env-other");
      yield* controlPlane.installStandby({
        scopeId: suiteScopeId(suite.id),
        epoch: 2,
        ownerEnvironmentId: owner,
      });

      const refused = yield* Effect.all([
        service.update({ suiteId: suite.id, title: "Renamed" }).pipe(Effect.flip),
        service.writeMemory({ suiteId: suite.id, key: "tone", text: "Loud" }).pipe(Effect.flip),
        service
          .writeArtifact({ suiteId: suite.id, name: "plan", content: "Step two" })
          .pipe(Effect.flip),
        service
          .openCommitment({
            suiteId: suite.id,
            outcome: "Another",
            doneWhen: "It is done.",
            owner: "coordinator",
            source: "agent",
          })
          .pipe(Effect.flip),
        service.dismissNeedsYou({ suiteId: suite.id, itemId: "turn:1" }).pipe(Effect.flip),
        service
          .closeCommitment({
            suiteId: suite.id,
            commitmentId: commitment.id,
            state: "dropped",
            resolution: "Not now.",
          })
          .pipe(Effect.flip),
        service
          .removeThread({ suiteId: suite.id, threadId: ThreadId.make("thread:x") })
          .pipe(Effect.flip),
      ]);
      for (const error of refused) {
        assert.instanceOf(error, SuiteService.SuiteReadOnlyError);
        assert.equal(error.ownerEnvironmentId, owner);
        assert.equal(error.message, "This Suite is active on env-other. It is read-only here.");
      }

      // The standby copy stays readable, so a client still shows the Suite.
      assert.equal((yield* service.get(suite.id)).title, "Moves away");
      assert.deepEqual(
        (yield* service.listMemories({ suiteId: suite.id })).entries.map((entry) => entry.key),
        ["tone"],
      );
      assert.deepEqual(
        (yield* service.listArtifacts(suite.id)).map((artifact) => artifact.name),
        ["plan"],
      );

      yield* controlPlane.breakGlass(suiteScopeId(suite.id));
      const updated = yield* service.update({ suiteId: suite.id, title: "Back home" });
      assert.equal(updated.title, "Back home");
    }),
  );
});
