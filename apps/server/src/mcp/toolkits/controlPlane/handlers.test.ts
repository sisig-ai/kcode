import {
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  MessageId,
  type ModelSelection,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeSqliteClient from "@kcode/shared/nodeSqliteClient";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as MaestroService from "../../../maestro/MaestroService.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import { runMigrations } from "../../../persistence/Migrations.ts";
import * as ControlPlane from "../../../controlPlane/ControlPlane.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ControlPlaneHandlers from "./handlers.ts";
import { ControlPlaneToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:control-plane-test");
const modelSelection: ModelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
};

const externalScope = (
  access: "full-access" | "read-only" = "full-access",
  authority?: "delegated" | "unattended",
): McpInvocationContext.McpInvocationScope => ({
  environmentId,
  requestNamespace: "client:control-plane",
  thread: undefined,
  client: {
    sessionId: "control-plane",
    label: "Grok Bot",
    access,
    ...(authority === undefined ? {} : { authority }),
  },
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
});

const makeHarness = (scope: McpInvocationContext.McpInvocationScope) => {
  const sent: Array<{
    readonly scope: McpInvocationContext.McpInvocationScope;
    readonly input: { readonly threadId: ThreadId; readonly message: string };
  }> = [];
  const reads: Array<{ readonly threadId: ThreadId }> = [];
  const database = NodeSqliteClient.layer({ filename: ":memory:" });
  // A lease is adopted when the layer is built, so the schema is there before it.
  const migrations = Layer.effectDiscard(runMigrations()).pipe(Layer.provide(database));
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provide(Layer.merge(database, migrations)),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
  );
  const suiteService = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(controlPlane),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-control-plane-test",
        stateDir: "/tmp/kcode-control-plane-test/userdata",
      } as never),
    ),
    Layer.provide(ServerSettings.layerTest({ defaultModelSelection: modelSelection })),
    Layer.provide(
      Layer.mock(ProjectService.ProjectService)({
        getById: (projectId: ProjectId) =>
          Effect.succeed(
            projectId === SUITES_PROJECT_ID
              ? Option.some({ id: projectId, title: "Suites", deletedAt: null } as never)
              : Option.none(),
          ),
        create: (input: { readonly projectId: ProjectId; readonly title: string }) =>
          Effect.succeed({ id: input.projectId, title: input.title } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(ThreadManagementService.ThreadManagementService)({
        dispatch: () => Effect.succeed({ sequence: 1 } as never),
        getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] } as never),
      }),
    ),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) as never }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
        getEnvironmentId: Effect.succeed(environmentId),
      }),
    ),
    Layer.provide(NodeServices.layer),
  );
  const dependencies = Layer.mergeAll(
    suiteService,
    Layer.succeed(McpInvocationContext.McpInvocationContext, scope),
    Layer.mock(ThreadManagementService.ThreadManagementService)({
      dispatch: () => Effect.succeed({ sequence: 1 } as never),
      getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] } as never),
    }),
    Layer.mock(MaestroService.MaestroService)({
      workspaceRoot: "",
      latestThreadId: Effect.succeedNone,
      ensure: () =>
        Effect.succeed({
          projectId: MAESTRO_PROJECT_ID,
          threadId: ThreadId.make("thread:maestro"),
        }),
    }),
    Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
      getEnvironmentId: Effect.succeed(environmentId),
    }),
    Layer.mock(OrchestratorMcpService.OrchestratorMcpService)({
      sendToThread: (callScope, input) =>
        Effect.sync(() => {
          sent.push({ scope: callScope, input });
          return {
            threadId: input.threadId,
            messageId: MessageId.make("message:sent"),
            runId: RunId.make("run:sent"),
            status: "queued",
            delivery: "queued",
          } as never;
        }),
      readThread: (_callScope, input) =>
        Effect.sync(() => {
          reads.push({ threadId: input.threadId });
          return { thread: { threadId: input.threadId }, items: [] } as never;
        }),
      waitForThread: (_callScope, input) =>
        Effect.succeed({
          threadId: input.threadId,
          runId: null,
          status: "idle",
          timedOut: true,
        } as never),
    }),
    Layer.mock(PeerForwarding.PeerForwarding)({
      links: () =>
        Effect.fail(
          new OrchestratorMcpFailure({
            code: "capability_denied",
            message: "Linked environments is off on this machine.",
          }),
        ),
    }),
  );
  const toolkit = ControlPlaneToolkit.pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(ControlPlaneHandlers.layer).pipe(
        Layer.provide(dependencies),
      ),
    ),
  );
  const call = (
    name: string,
    params: unknown,
    callScope: McpInvocationContext.McpInvocationScope = scope,
  ) =>
    toolkit.pipe(
      Effect.flatMap((built) => {
        const handle = built.handle as unknown as (
          name: string,
          params: unknown,
        ) => Effect.Effect<Stream.Stream<unknown, never, never>, never, never>;
        return handle(name, params).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((chunks) => (chunks.at(-1) as { result?: unknown } | undefined)?.result),
          Effect.provide(dependencies),
          Effect.provideService(McpInvocationContext.McpInvocationContext, callScope),
        );
      }),
    );
  const run = <A, E>(body: (suites: SuiteService.SuiteService["Service"]) => Effect.Effect<A, E>) =>
    Effect.gen(function* () {
      yield* runMigrations().pipe(Effect.orDie);
      const suites = yield* SuiteService.SuiteService;
      return yield* body(suites);
    }).pipe(Effect.provide(Layer.merge(database, dependencies)), Effect.orDie);
  return { run, call, sent, reads };
};

it.effect("resolves a Suite by slug, old slug and id, and refuses cross-environment refs", () => {
  const harness = makeHarness(externalScope());
  return harness.run((suites) =>
    Effect.gen(function* () {
      const created = yield* suites.create({ title: "Release 3.0" });
      const listed = (yield* harness.call("suite_list", {})) as {
        readonly suites: ReadonlyArray<Record<string, unknown>>;
      };
      expect(listed.suites).toHaveLength(1);
      expect(listed.suites[0]).toMatchObject({ suiteId: created.id, slug: created.slug });

      const bySlug = (yield* harness.call("suite_get", { suite: created.slug })) as {
        readonly suite: Record<string, unknown>;
      };
      expect(bySlug.suite).toMatchObject({ suiteId: created.id });

      const renamed = (yield* harness.call("suite_update", {
        suite: created.slug,
        slug: "release-three",
      })) as Record<string, unknown>;
      expect(renamed).toMatchObject({ suiteId: created.id, slug: "release-three" });

      const byOldSlug = (yield* harness.call("suite_get", { suite: created.slug })) as {
        readonly suite: Record<string, unknown>;
      };
      expect(byOldSlug.suite).toMatchObject({ suiteId: created.id, slug: "release-three" });

      const byId = (yield* harness.call("suite_get", { suite: String(created.id) })) as {
        readonly suite: Record<string, unknown>;
      };
      expect(byId.suite).toMatchObject({ suiteId: created.id });

      expect(yield* harness.call("suite_get", { suite: "other/machine" })).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Cross-environment"),
      });
    }),
  );
});

it.effect("sends to the coordinator with the delegated client's authority", () => {
  const harness = makeHarness(externalScope("full-access", "delegated"));
  return harness.run((suites) =>
    Effect.gen(function* () {
      const created = yield* suites.create({ title: "Operations" });
      yield* harness.call("suite_send", { suite: created.slug, message: "Status?" });
      expect(harness.sent).toHaveLength(1);
      expect(harness.sent[0]?.input).toMatchObject({
        threadId: created.coordinatorThreadId,
        message: "Status?",
      });
      expect(McpInvocationContext.outsideSenderOf(harness.sent[0]!.scope)).toEqual({
        label: "Grok Bot",
        authority: "delegated",
      });
    }),
  );
});

it.effect("refuses a read-only client before it messages a coordinator", () => {
  const harness = makeHarness(externalScope("read-only"));
  return harness.run((suites) =>
    Effect.gen(function* () {
      const created = yield* suites.create({ title: "Operations" });
      expect(
        yield* harness.call("suite_send", { suite: created.slug, message: "Status?" }),
      ).toMatchObject({ code: "capability_denied" });
      expect(harness.sent).toHaveLength(0);
    }),
  );
});

it.effect("reports Maestro's status and the fleet shape", () => {
  const harness = makeHarness(externalScope());
  return harness.run((suites) =>
    Effect.gen(function* () {
      yield* suites.create({ title: "Release 3.0" });
      expect(yield* harness.call("maestro_status", {})).toEqual({
        threadId: null,
        title: null,
        status: null,
        lastActivityAt: null,
      });
      const fleet = (yield* harness.call("kcode_fleet_status", {})) as {
        readonly maestro: Record<string, unknown>;
        readonly suites: ReadonlyArray<Record<string, unknown>>;
        readonly environments: ReadonlyArray<unknown>;
      };
      expect(fleet.maestro).toMatchObject({ threadId: null, status: null, lastActivityAt: null });
      expect(fleet.environments).toEqual([]);
      expect(fleet.suites).toHaveLength(1);
      expect(fleet.suites[0]).toMatchObject({
        slug: expect.any(String),
        needsYou: 0,
        openCommitments: 0,
        status: "idle",
        lastActivityAt: null,
      });
    }),
  );
});
