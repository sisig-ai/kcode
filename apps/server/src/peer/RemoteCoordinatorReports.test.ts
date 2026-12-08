import { expect, it } from "@effect/vitest";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  MAESTRO_PROJECT_ID,
  MessageId,
  type OrchestrationV2ServerCommand,
  ProviderDriverKind,
  ProviderInstanceId,
  SUITES_PROJECT_ID,
  SuiteId,
  ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import type * as SqlClient from "effect/sql/SqlClient";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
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
    /** The address the member thread on the box still uses, which may be a machine that moved. */
    readonly originEnvironmentId?: EnvironmentId;
  },
) =>
  Context.get(boxServices, RemoteCoordinatorOutbox.RemoteCoordinatorOutbox).enqueue({
    originEnvironmentId: row.originEnvironmentId ?? laptop.environmentId,
    coordinatorThreadId: row.coordinatorThreadId ?? maestroChat,
    coordinatorRole: row.coordinatorRole ?? "maestro",
    threadId: boxWorker,
    threadTitle: row.threadTitle ?? "Box worker",
    kind: row.kind,
    text: row.text,
    dedupeKey: row.dedupeKey,
  });

/** A Suite row these tests do not read from a database: the id its lease scope is named for. */
const suiteRow = (id: string, archivedAt: string | null = null) => ({
  id: SuiteId.make(id),
  archivedAt,
});

/** A hold delay the test steps: the first hold is offered, then it waits for `release`. */
const steppedHold = Effect.gen(function* () {
  const holding = yield* Deferred.make<void>();
  const release = yield* Deferred.make<void>();
  return {
    holding,
    release,
    delay: Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
  };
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
  suiteCoordinators: ReadonlyMap<
    ThreadId,
    { readonly id: SuiteId; readonly archivedAt: string | null }
  > = new Map(),
  /** How the follower waits before re-reading a page it held; the default never gives up. */
  holdDelay: Effect.Effect<void> = Effect.never,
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
    const shared = yield* Layer.build(
      Layer.mergeAll(
        ControlPlane.layer.pipe(
          Layer.provide(Layer.succeedContext(database)),
          Layer.provide(
            Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
              getEnvironmentId: Effect.succeed(laptop.environmentId),
            }),
          ),
        ),
        RemoteCoordinatorOutbox.layer.pipe(Layer.provide(Layer.succeedContext(database))),
      ).pipe(Layer.fresh),
    );
    const controlPlane = Context.get(shared, ControlPlane.ControlPlane);
    // Each report the follower moves a Suite commitment for, so a replay can be asserted.
    const notedReports = yield* Ref.make<
      ReadonlyArray<Parameters<SuiteService.SuiteServiceShape["noteThreadReport"]>[0]>
    >([]);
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
                    title: "Suite",
                    ...suite,
                  })),
                ) as never,
              noteThreadReport: (input) =>
                Ref.update(notedReports, (all) => [...all, input]).pipe(Effect.as([])) as never,
            }),
          ),
        ),
        Layer.provide(Layer.succeedContext(shared)),
        Layer.provide(Layer.succeedContext(linking)),
        Layer.fresh,
      ),
    ).pipe(
      Effect.provideService(RemoteCoordinatorReports.CoordinatorRetrySchedule, retries),
      Effect.provideService(RemoteCoordinatorReports.CoordinatorHoldDelay, holdDelay),
    );
    return {
      reports: Context.get(reports, RemoteCoordinatorReports.RemoteCoordinatorReports),
      orchestrator,
      projections,
      controlPlane,
      commands,
      notedReports,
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

it.effect("a restart starts from the cursor the last delivery left", () =>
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
      const boxOutbox = Context.get(boxServices, RemoteCoordinatorOutbox.RemoteCoordinatorOutbox);
      // A report a machine like this one delivered before, whose cursor outlived the process.
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:run:earlier",
        text: "Report from thread Box worker: finished earlier.",
      });
      const [earlier] = (yield* boxOutbox.waitAfter(laptop.environmentId, 0, 0)).reports;
      yield* a.controlPlane.writeCursor(box.environmentId, laptop.environmentId, earlier!.id);
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:run:end",
        text: "Report from thread Box worker: finished.",
      });
      const [next] = (yield* boxOutbox.waitAfter(laptop.environmentId, earlier!.id, 0)).reports;

      yield* a.reports.start();

      // Only the row after the stored cursor is read, so the earlier one is never replayed.
      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:run:end`,
      });
      expect(yield* messagesIn(a, maestroChat)).toHaveLength(1);
      expect(yield* a.controlPlane.readCursor(box.environmentId, laptop.environmentId)).toBe(
        next!.id,
      );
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
        new Map([[suiteChat, suiteRow("suite-1")]]),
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
        new Map([[suiteChat, suiteRow("suite-1")]]),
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
          [suiteChat, suiteRow("suite-1", "2026-01-01T00:00:00.000Z")],
          [archivedChat, suiteRow("suite-2")],
          [deletedChat, suiteRow("suite-3")],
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

/** A machine that owned the Suite before it moved here, which member threads still address. */
const movedFrom = EnvironmentId.make("environment-s");

it.effect("collects reports under every address the Suite has had", () =>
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
        new Map([[suiteChat, suiteRow("suite-1")]]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      yield* makeMaestroChat(a.orchestrator);
      // The Suite moved here from env-s at epoch 2, so its member threads still address env-s.
      yield* a.controlPlane.activate({
        scopeId: suiteScopeId("suite-1"),
        epoch: 2,
        previousOwnerEnvironmentId: movedFrom,
      });
      const suiteText = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, {
        originEnvironmentId: movedFrom,
        kind: "report",
        dedupeKey: "worker:suite:end",
        text: suiteText,
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      const maestroText = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished, too.`;
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:run:end",
        text: maestroText,
      });
      yield* a.reports.start();

      // Both the address the Suite moved from and this machine's own are polled.
      const delivered = [yield* Queue.take(a.commands), yield* Queue.take(a.commands)]
        .map((command) => (command.type === "message.dispatch" ? command.messageId : null))
        .toSorted();
      expect(delivered).toEqual(
        [
          `message:remote-coordinator-report:${box.environmentId}:worker:suite:end`,
          `message:remote-coordinator-report:${box.environmentId}:worker:run:end`,
        ].toSorted(),
      );
      expect((yield* messagesIn(a, suiteChat)).map((message) => message.text)).toEqual([suiteText]);
      expect((yield* messagesIn(a, maestroChat)).map((message) => message.text)).toEqual([
        maestroText,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("collects a report a former owner queued under its own address", () =>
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
        new Map([[suiteChat, suiteRow("suite-1")]]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      // The box owned the Suite until it moved here, so its member thread's reports were queued on
      // the box under the box's own address, which only this machine can now deliver.
      yield* a.controlPlane.activate({
        scopeId: suiteScopeId("suite-1"),
        epoch: 2,
        previousOwnerEnvironmentId: box.environmentId,
      });
      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, {
        originEnvironmentId: box.environmentId,
        kind: "report",
        dedupeKey: "worker:suite:end",
        text,
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      yield* a.reports.start();

      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:suite:end`,
        threadId: suiteChat,
        text,
      });
      expect((yield* messagesIn(a, suiteChat)).map((message) => message.text)).toEqual([text]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("skips rows for a Suite owned elsewhere and advances the cursor", () =>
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
        new Map([[suiteChat, suiteRow("suite-1")]]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      yield* makeMaestroChat(a.orchestrator);
      // Another machine owns the Suite now, so it collects what its threads report.
      yield* a.controlPlane.installStandby({
        scopeId: suiteScopeId("suite-1"),
        epoch: 2,
        ownerEnvironmentId: movedFrom,
      });
      const boxOutbox = Context.get(boxServices, RemoteCoordinatorOutbox.RemoteCoordinatorOutbox);
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:suite:end",
        text: "Report from thread Box worker: belongs to the other machine.",
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      const [skipped] = (yield* boxOutbox.waitAfter(laptop.environmentId, 0, 0)).reports;
      // A row this machine owns after it, which the skipped row must not block.
      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, { kind: "report", dedupeKey: "worker:run:end", text });
      yield* a.reports.start();

      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:run:end`,
        threadId: maestroChat,
        text,
      });
      expect(yield* messagesIn(a, suiteChat)).toHaveLength(0);
      expect(
        yield* a.controlPlane.readCursor(box.environmentId, laptop.environmentId),
      ).toBeGreaterThanOrEqual(skipped!.id);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("holds rows for a sealed Suite", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const boxServices = yield* makeBox();
      const b = yield* serveBox(boxServices);
      const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
      const database = yield* SqlitePersistence.layerMemory.pipe(Layer.build);
      const retries = yield* steppedRetries;
      const hold = yield* steppedHold;
      const a = yield* makeLaptop(
        database,
        linking,
        retries.schedule,
        new Map([[suiteChat, suiteRow("suite-1")]]),
        hold.delay,
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      const scopeId = suiteScopeId("suite-1");
      yield* a.controlPlane.ensureLease(scopeId);
      yield* a.controlPlane.beginDrain({
        scopeId,
        transferId: "transfer-1",
        peerEnvironmentId: movedFrom,
        expectEpoch: 1,
      });
      yield* a.controlPlane.seal(scopeId, "transfer-1");
      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: "worker:suite:end",
        text,
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      yield* a.reports.start();

      // The row is not delivered while the Suite is sealed, and is not passed either.
      yield* Deferred.await(hold.holding);
      expect(yield* messagesIn(a, suiteChat)).toHaveLength(0);
      expect(yield* a.controlPlane.readCursor(box.environmentId, laptop.environmentId)).toBe(0);

      // The move aborts, so this machine writes the Suite again and takes the held row.
      yield* a.controlPlane.abort(scopeId, "transfer-1");
      yield* Deferred.succeed(hold.release, undefined);
      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:suite:end`,
        threadId: suiteChat,
        text,
      });
      expect(yield* messagesIn(a, suiteChat)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("does not deliver a report twice after a move", () =>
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
        new Map([[suiteChat, suiteRow("suite-1")]]),
      );
      yield* link(linking, b);
      yield* makeSuiteChat(a.orchestrator);
      yield* makeMaestroChat(a.orchestrator);
      // The machine that owned the Suite before it moved delivered this report to the chat it took.
      const key = `${boxWorker}:run:end`;
      const delivered = MessageId.make(`message:suite-report:${key}`);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make("command:delivered:before-the-move"),
        threadId: suiteChat,
        messageId: delivered,
        text: "The report that arrived before the move.",
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
      yield* enqueueOnBox(boxServices, {
        kind: "report",
        dedupeKey: key,
        text: "The report that arrived before the move.",
        coordinatorRole: "suite",
        coordinatorThreadId: suiteChat,
      });
      // A row behind it, so a second dispatch of the same report would come first.
      const text = `Report from thread [Box worker](kcode-thread://v2/${box.environmentId}/${boxWorker}): finished.`;
      yield* enqueueOnBox(boxServices, { kind: "report", dedupeKey: "worker:next", text });
      yield* a.reports.start();

      expect(yield* Queue.take(a.commands)).toMatchObject({
        type: "message.dispatch",
        messageId: `message:remote-coordinator-report:${box.environmentId}:worker:next`,
      });
      expect((yield* messagesIn(a, suiteChat)).map((message) => message.id)).toEqual([delivered]);
      expect((yield* messagesIn(a, maestroChat)).map((message) => message.text)).toEqual([text]);
      // The message was already there, but the run still moves the Suite's commitment.
      expect((yield* Ref.get(a.notedReports)).map((report) => report.runId)).toEqual([
        `${boxWorker}:run:end`,
      ]);
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);
