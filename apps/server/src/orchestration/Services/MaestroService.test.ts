import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MAESTRO_PROJECT_ID,
  ProviderInstanceId,
  ThreadId,
} from "@kcode/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import { OrchestrationCommandReceiptRepositoryLive } from "../../persistence/Layers/OrchestrationCommandReceipts.ts";
import { OrchestrationEventStoreLive } from "../../persistence/Layers/OrchestrationEventStore.ts";
import { SqlitePersistenceMemory } from "../../persistence/Layers/Sqlite.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import { OrchestrationEngineLive } from "../Layers/OrchestrationEngine.ts";
import { OrchestrationProjectionPipelineLive } from "../Layers/ProjectionPipeline.ts";
import { OrchestrationProjectionSnapshotQueryLive } from "../Layers/ProjectionSnapshotQuery.ts";
import * as ThreadBackgroundLiveness from "../ThreadBackgroundLiveness.ts";
import * as ThreadPlanProgress from "../ThreadPlanProgress.ts";
import * as MaestroService from "./MaestroService.ts";
import * as OrchestrationEngine from "./OrchestrationEngine.ts";
import * as ProjectionSnapshotQuery from "./ProjectionSnapshotQuery.ts";

const makeMaestroLayer = () => {
  const serverConfigLayer = ServerConfig.layerTest(process.cwd(), {
    prefix: "kcode-maestro-service-test-",
  });
  const orchestrationLayer = Layer.mergeAll(
    OrchestrationEngineLive.pipe(
      Layer.provide(OrchestrationProjectionSnapshotQueryLive),
      Layer.provide(OrchestrationProjectionPipelineLive),
    ),
    OrchestrationProjectionSnapshotQueryLive,
  ).pipe(
    Layer.provideMerge(ThreadBackgroundLiveness.layer),
    Layer.provide(ThreadPlanProgress.layer),
    Layer.provide(OrchestrationEventStoreLive),
    Layer.provideMerge(OrchestrationCommandReceiptRepositoryLive),
    Layer.provide(RepositoryIdentityResolver.layer),
    Layer.provide(SqlitePersistenceMemory),
    Layer.provideMerge(serverConfigLayer),
    Layer.provideMerge(NodeServices.layer),
  );

  const dependencies = orchestrationLayer.pipe(
    Layer.provideMerge(WorkspacePaths.layer),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(NodeServices.layer),
  );

  return MaestroService.layer.pipe(Layer.provideMerge(dependencies));
};

const layer = makeMaestroLayer();

const readShell = Effect.gen(function* () {
  const projectionSnapshotQuery = yield* ProjectionSnapshotQuery.ProjectionSnapshotQuery;
  return yield* projectionSnapshotQuery.getShellSnapshot();
});

const maestroThreads = Effect.gen(function* () {
  const snapshot = yield* readShell;
  return snapshot.threads.filter((thread) => thread.projectId === MAESTRO_PROJECT_ID);
});

const dispatch = (
  command: Parameters<OrchestrationEngine.OrchestrationEngineService["Service"]["dispatch"]>[0],
) =>
  Effect.gen(function* () {
    const engine = yield* OrchestrationEngine.OrchestrationEngineService;
    return yield* engine.dispatch(command);
  });

describe("MaestroService", () => {
  it.effect("creates the reserved project and one conversation, idempotently", () =>
    Effect.gen(function* () {
      const service = yield* MaestroService.MaestroService;
      const first = yield* service.ensureMaestro();
      const second = yield* service.ensureMaestro();

      expect(first.projectId).toEqual(MAESTRO_PROJECT_ID);
      expect(second.projectId).toEqual(MAESTRO_PROJECT_ID);
      expect(second.threadId).toEqual(first.threadId);

      const snapshot = yield* readShell;
      const projects = snapshot.projects.filter((project) => project.id === MAESTRO_PROJECT_ID);
      expect(projects).toHaveLength(1);
      expect(projects[0]?.title).toEqual("Maestro");
      expect(projects[0]?.workspaceRoot).toEqual(service.workspaceRoot);

      const threads = yield* maestroThreads;
      expect(threads).toHaveLength(1);
      expect(threads[0]?.id).toEqual(first.threadId);
      expect(threads[0]?.title).toEqual("Maestro");
      // Maestro conversations must surface edits as approval cards.
      expect(threads[0]?.runtimeMode).toEqual("approval-required");

      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      expect(yield* fs.exists(service.workspaceRoot)).toBe(true);
      expect(path.basename(service.workspaceRoot)).toEqual("maestro");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("serializes concurrent ensures onto a single conversation", () =>
    Effect.gen(function* () {
      const service = yield* MaestroService.MaestroService;
      const results = yield* Effect.all(
        [service.ensureMaestro(), service.ensureMaestro(), service.ensureMaestro()],
        { concurrency: "unbounded" },
      );

      expect(new Set(results.map((result) => result.threadId)).size).toBe(1);
      expect((yield* readShell).projects.filter((p) => p.id === MAESTRO_PROJECT_ID)).toHaveLength(
        1,
      );
      expect(yield* maestroThreads).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("returns the latest active conversation instead of creating another", () =>
    Effect.gen(function* () {
      const service = yield* MaestroService.MaestroService;
      const first = yield* service.ensureMaestro();

      const latestThreadId = ThreadId.make("maestro-conversation-2");
      yield* dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-maestro-conversation-2"),
        threadId: latestThreadId,
        projectId: MAESTRO_PROJECT_ID,
        title: "Maestro",
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        branch: null,
        worktreePath: null,
        createdAt: "2026-01-02T00:00:00.000Z",
      });

      const ensured = yield* service.ensureMaestro();
      expect(ensured.threadId).toEqual(latestThreadId);
      expect(ensured.threadId).not.toEqual(first.threadId);
      expect(yield* maestroThreads).toHaveLength(2);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("creates a fresh conversation when the previous one was archived", () =>
    Effect.gen(function* () {
      const service = yield* MaestroService.MaestroService;
      const first = yield* service.ensureMaestro();

      yield* dispatch({
        type: "thread.archive",
        commandId: CommandId.make("cmd-maestro-archive"),
        threadId: first.threadId,
      });

      const second = yield* service.ensureMaestro();
      expect(second.projectId).toEqual(MAESTRO_PROJECT_ID);
      expect(second.threadId).not.toEqual(first.threadId);
      expect(yield* maestroThreads).toHaveLength(1);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("uses the requested model selection for a new conversation", () =>
    Effect.gen(function* () {
      const service = yield* MaestroService.MaestroService;
      const modelSelection = {
        instanceId: ProviderInstanceId.make("claude"),
        model: "claude-sonnet-4-5",
      };
      const result = yield* service.ensureMaestro({ modelSelection });

      const threads = yield* maestroThreads;
      const thread = threads.find((candidate) => candidate.id === result.threadId);
      expect(thread?.modelSelection.instanceId).toEqual(modelSelection.instanceId);
      expect(thread?.modelSelection.model).toEqual(modelSelection.model);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("exposes the latest conversation thread id", () =>
    Effect.gen(function* () {
      const service = yield* MaestroService.MaestroService;
      expect(Option.isNone(yield* service.latestThreadId)).toBe(true);
      const result = yield* service.ensureMaestro();
      expect(Option.getOrUndefined(yield* service.latestThreadId)).toEqual(result.threadId);
    }).pipe(Effect.provide(layer)),
  );
});
