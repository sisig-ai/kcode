import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  type OrchestrationV2ServerCommand,
  ProviderDriverKind,
  ProviderInstanceId,
  SUITES_PROJECT_ID,
  ThreadId,
} from "@kcode/contracts";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as SqlClient from "effect/sql/SqlClient";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as MaestroThreadReports from "../maestro/MaestroThreadReports.ts";
import * as RemoteCoordinatorOutbox from "../maestro/RemoteCoordinatorOutbox.ts";
import { CodexProviderCapabilitiesV2 } from "../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "./PeerLinks.testkit.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as RemoteCoordinatorReports from "./RemoteCoordinatorReports.ts";

// A thread on the box reports to Maestro on the laptop. The box is its real
// /mcp behind real OAuth with its real wait tool reading a real outbox; the
// laptop is its real orchestrator and this follower, which delivers there.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const instanceId = ProviderInstanceId.make("codex");
const modelSelection = { instanceId, model: "gpt-5.1-codex" };
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("These tests start no provider process"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const maestroChat = ThreadId.make("thread:maestro-chat");
const boxWorker = ThreadId.make("thread:box-worker");

type BoxServices =
  | RemoteCoordinatorOutbox.RemoteCoordinatorOutbox
  | MaestroThreadReports.MaestroThreadReports
  | ThreadManagementService.ThreadManagementService;

/** The box's outbox and the services its wait tool reads, on an in-memory database. */
const makeBox = () =>
  Effect.gen(function* () {
    const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
    return yield* Layer.build(
      Layer.mergeAll(
        RemoteCoordinatorOutbox.layer,
        Layer.mock(MaestroThreadReports.MaestroThreadReports)({}),
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          getThreadShell: () => Effect.succeed(null),
        }),
      ).pipe(Layer.provide(Layer.succeedContext(database)), Layer.provide(NodeCrypto.layer)),
    );
  });

/** The box's /mcp with its real wait tool, on an outbox the test fills. */
const serveBox = (boxServices: Context.Context<BoxServices>) =>
  servePeer(
    box,
    McpHttpServer.layerMaestroSendToolkit.pipe(
      Layer.provide(Layer.succeedContext(boxServices)),
      Layer.provide(NodeServices.layer),
      Layer.provide(NodeCrypto.layer),
    ),
  );

const enqueueOnBox = (
  boxServices: Context.Context<BoxServices>,
  row: {
    readonly kind: "report" | "message";
    readonly text: string;
    readonly dedupeKey: string;
    readonly threadTitle?: string;
    readonly coordinatorRole?: "maestro" | "suite";
    readonly coordinatorThreadId?: ThreadId;
  },
) =>
  Context.get(boxServices, RemoteCoordinatorOutbox.RemoteCoordinatorOutbox).enqueue({
    originEnvironmentId: laptop.environmentId,
    coordinatorThreadId: row.coordinatorThreadId ?? maestroChat,
    coordinatorRole: row.coordinatorRole ?? "maestro",
    threadId: boxWorker,
    threadTitle: row.threadTitle ?? "Box worker",
    kind: row.kind,
    text: row.text,
    dedupeKey: row.dedupeKey,
  });

/** A retry schedule the test steps: each failed attempt is offered, then waits for `retry`. */
const steppedRetries = Effect.gen(function* () {
  const failed = yield* Queue.unbounded<void>();
  const retry = yield* Queue.unbounded<void>();
  const schedule = Schedule.forever.pipe(
    Schedule.tap(() => Queue.offer(failed, undefined).pipe(Effect.andThen(Queue.take(retry)))),
  );
  return { failed, retry, schedule };
});

type Linking = Context.Context<Layer.Success<ReturnType<typeof layerLinkingEnvironment>>>;

/** The laptop: a real orchestrator with active coordinator chats, and this follower. */
const makeLaptop = (
  database: Context.Context<SqlClient.SqlClient>,
  linking: Linking,
  retries: Effect.Success<typeof steppedRetries>["schedule"],
  suiteCoordinators: ReadonlyMap<ThreadId, { readonly archivedAt: string | null }> = new Map(),
) =>
  Effect.gen(function* () {
    const base = yield* Layer.build(
      Layer.mergeAll(
        Layer.succeedContext(database),
        ProjectionStore.layer.pipe(
          Layer.provide(NodeCrypto.layerDigest),
          Layer.provide(Layer.succeedContext(database)),
        ),
        ProviderReplayHarness.layerWithRegistry(
          { name: "remote-coordinator-reports" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: Layer.succeedContext(database), runEffectWorker: false },
        ),
      ).pipe(Layer.provide(NodeCrypto.layer)),
    );
    const orchestrator = Context.get(base, Orchestrator.OrchestratorV2);
    const projections = Context.get(base, ProjectionStore.ProjectionStoreV2);
    const commands = yield* Queue.unbounded<OrchestrationV2ServerCommand>();
    // Each command the follower dispatches, offered once it is recorded, so a test asserts the result.
    const recorded: Orchestrator.OrchestratorV2["Service"] = {
      ...orchestrator,
      dispatch: (command) =>
        orchestrator.dispatch(command).pipe(Effect.tap(() => Queue.offer(commands, command))),
    };
    const reports = yield* Layer.build(
      RemoteCoordinatorReports.layer.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.succeed(Orchestrator.OrchestratorV2, recorded),
            Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
            Layer.mock(SuiteService.SuiteService)({
              suiteOfCoordinator: (threadId: ThreadId) =>
                Effect.succeed(
                  Option.map(Option.fromUndefinedOr(suiteCoordinators.get(threadId)), (suite) => ({
                    ...suite,
                  })) as never,
                ),
            }),
          ),
        ),
        Layer.provide(Layer.succeedContext(linking)),
        Layer.fresh,
      ),
    ).pipe(Effect.provideService(RemoteCoordinatorReports.CoordinatorRetrySchedule, retries));
    return {
      reports: Context.get(reports, RemoteCoordinatorReports.RemoteCoordinatorReports),
      orchestrator,
      projections,
      commands,
    };
  });

const makeMaestroChat = (orchestrator: Orchestrator.OrchestratorV2["Service"]) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make("command:create:maestro-chat"),
    threadId: maestroChat,
    projectId: MAESTRO_PROJECT_ID,
    title: "Maestro",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });

const suiteChat = ThreadId.make("thread:suite-chat");

const makeSuiteChat = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  threadId: ThreadId = suiteChat,
) =>
  orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`command:create:${threadId}`),
    threadId,
    projectId: SUITES_PROJECT_ID,
    title: "Ship the release",
    modelSelection,
    runtimeMode: "approval-required",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "system",
    creationSource: "server",
  });

const messagesIn = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, threadId: ThreadId) =>
  laptopEnv.projections
    .getThreadRecords(threadId, ["messages"])
    .pipe(Effect.map(({ messages }) => messages));

const link = (linking: Linking, peer: Effect.Success<ReturnType<typeof servePeer>>) =>
  linkTo(Context.get(linking, PeerLinks.PeerLinks), peer, "full-access");

it.effect("delivers a report the box queued for the laptop's Maestro chat", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, linking, retries.schedule);
      yield* link(linking, b);
      yield* makeMaestroChat(a.orchestrator);

      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, { kind: "report", dedupeKey: "worker:run:end", text });
      yield* a.reports.start();

      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        commandId: `server:remote-coordinator-report:${box.environmentId}:worker:run:end`,
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:run:end`,
        threadId: maestroChat,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        linkedSender: {
          environmentId: box.environmentId,
          threadId: boxWorker,
          title: "Box worker",
        },
        text,
      });
      const [message] = yield* messagesIn(a, maestroChat);
      expect(message).toMatchObject({
        text,
        createdBy: "agent",
        creationSource: "server",
        linkedSender: {
          environmentId: box.environmentId,
          threadId: boxWorker,
          title: "Box worker",
        },
      });
      expect(message?.senderThreadId).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("a restart reads the box's rows again, and the same command writes nothing new", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:run:end",
        text: "Report from thread Box worker: finished.",
      });

      const before = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* makeLaptop(database, linking, retries.schedule);
          yield* link(linking, b);
          yield* makeMaestroChat(a.orchestrator);
          yield* a.reports.start();
          return yield* Queue.take(a.commands);
        }),
      );

      const after = yield* makeLaptop(database, linking, retries.schedule);
      yield* after.reports.start();
      const replayed = yield* Queue.take(after.commands);
      expect(replayed.commandId).toBe(before.commandId);
      expect(replayed.type === "message.dispatch" ? replayed.messageId : undefined).toBe(
        before.type === "message.dispatch" ? before.messageId : undefined,
      );
      expect(yield* messagesIn(after, maestroChat)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("retries while the box is away, then delivers once it answers again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, linking, retries.schedule);
      yield* link(linking, b);
      yield* makeMaestroChat(a.orchestrator);
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:run:end",
        text: "Report from thread Box worker: finished.",
      });
      // Its address now answers as another machine, as when the box is away.
      const reached = yield* Ref.get(b.descriptor);
      yield* Ref.set(b.descriptor, {
        ...reached,
        environmentId: EnvironmentId.make("environment-elsewhere"),
      });
      yield* a.reports.start();
      yield* Queue.take(retries.failed);
      // It answers as itself again, and the follower's next attempt reads the row.
      yield* Ref.set(b.descriptor, reached);
      yield* Queue.offer(retries.retry, undefined);
      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        threadId: maestroChat,
        linkedSender: { environmentId: box.environmentId },
      });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delivers a message the box's thread sent Maestro the same way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(database, linking, retries.schedule);
      yield* link(linking, b);
      yield* makeMaestroChat(a.orchestrator);
      const text = `Message from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): I need the API key.`;
      yield* enqueueOnBox(boxServices, {
        kind: "message",
        dedupeKey: `${boxWorker}:message:uuid`,
        text,
      });
      yield* a.reports.start();
      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        commandId: `server:remote-coordinator-report:${box.environmentId}:${boxWorker}:message:uuid`,
        dispatchMode: { type: "queue_after_active" },
        linkedSender: { environmentId: box.environmentId, threadId: boxWorker },
        text,
      });
      expect(yield* messagesIn(a, maestroChat)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delivers a report the box queued for a Suite agent chat on the laptop", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(
        database,
        linking,
        retries.schedule,
        new Map([[suiteChat, { archivedAt: null }]]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);

      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:run:end",
        text,
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      yield* a.reports.start();

      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        commandId: `server:remote-coordinator-report:${box.environmentId}:worker:run:end`,
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:run:end`,
        threadId: suiteChat,
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
        linkedSender: {
          environmentId: box.environmentId,
          threadId: boxWorker,
          title: "Box worker",
        },
        text,
      });
      const [message] = yield* messagesIn(a, suiteChat);
      expect(message).toMatchObject({
        text,
        createdBy: "agent",
        creationSource: "server",
        linkedSender: {
          environmentId: box.environmentId,
          threadId: boxWorker,
          title: "Box worker",
        },
      });
      expect(message?.senderThreadId).toBeUndefined();
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("delivers a message the box's thread sent its Suite agent the same way", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const a = yield* makeLaptop(
        database,
        linking,
        retries.schedule,
        new Map([[suiteChat, { archivedAt: null }]]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      const text = `Message from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): I need the API key.`;
      yield* enqueueOnBox(boxServices, {
        kind: "message",
        dedupeKey: `${boxWorker}:message:uuid`,
        text,
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      yield* a.reports.start();
      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        commandId: `server:remote-coordinator-report:${box.environmentId}:${boxWorker}:message:uuid`,
        threadId: suiteChat,
        dispatchMode: { type: "queue_after_active" },
        linkedSender: { environmentId: box.environmentId, threadId: boxWorker },
        text,
      });
      expect(yield* messagesIn(a, suiteChat)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("skips a Suite report whose Suite or chat is archived, unknown or deleted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const archivedChat = ThreadId.make("thread:suite-chat-archived");
      const unknownChat = ThreadId.make("thread:suite-chat-unknown");
      const deletedChat = ThreadId.make("thread:suite-chat-deleted");
      const a = yield* makeLaptop(
        database,
        linking,
        retries.schedule,
        new Map([
          [suiteChat, { archivedAt: "2026-01-01T00:00:00.000Z" }],
          [archivedChat, { archivedAt: null }],
          [deletedChat, { archivedAt: null }],
        ]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      yield* makeSuiteChat(a.orchestrator, archivedChat);
      yield* makeSuiteChat(a.orchestrator, unknownChat);
      yield* makeSuiteChat(a.orchestrator, deletedChat);
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive:suite-chat-archived"),
        threadId: archivedChat,
      });
      yield* a.orchestrator.dispatch({
        type: "thread.delete",
        commandId: CommandId.make("command:delete:suite-chat-deleted"),
        threadId: deletedChat,
      });
      yield* makeMaestroChat(a.orchestrator);

      for (const [index, coordinatorThreadId] of [
        suiteChat,
        unknownChat,
        archivedChat,
        deletedChat,
      ].entries()) {
        yield* enqueueOnBox(boxServices, {
          kind: "report",
          dedupeKey: `skipped:${index}`,
          text: "Report from thread Box worker: skipped.",
          coordinatorRole: "suite",
          coordinatorThreadId,
        });
      }
      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, { kind: "report", dedupeKey: "worker:run:end", text });
      yield* a.reports.start();

      // The skipped rows move the cursor on, so the Maestro report after them is delivered.
      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        threadId: maestroChat,
        text,
      });
      expect(yield* messagesIn(a, suiteChat)).toHaveLength(0);
      expect(yield* messagesIn(a, unknownChat)).toHaveLength(0);
      expect(yield* messagesIn(a, archivedChat)).toHaveLength(0);
      expect(yield* messagesIn(a, deletedChat)).toHaveLength(0);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
