/**
 * Two full machines in one process: HOME holds the Suite and runs the real sync loop over a real
 * peer link, LINKED holds only the mirror copy and serves the real sync tool over a real socket.
 * Member thread calls run the real Kanban handlers against LINKED's services, so a write crosses
 * LINKED's outbox, the socket, HOME's ops applier and back as acknowledgements in the sync result.
 */
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ModelSelection,
  type Suite,
  type SuiteId,
} from "@kcode/contracts";
import { expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import type * as Schema from "effect/Schema";
import type { AiError, Tool, Toolkit } from "effect/ai";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SuiteKanban from "../kanban/SuiteKanban.ts";
import type { KanbanSyncOp } from "../kanban/kanbanSync.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import { liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import * as SuiteKanbanHandlers from "../mcp/toolkits/suiteKanban/handlers.ts";
import {
  SuiteKanbanToolkit,
  type SuiteKanbanCommentResult,
  type SuiteKanbanLinkResult,
  type SuiteKanbanListResult,
  type SuiteKanbanReadResult,
  type SuiteKanbanUpsertResult,
} from "../mcp/toolkits/suiteKanban/tools.ts";
import * as SuiteSyncHandlers from "../mcp/toolkits/suiteSync/handlers.ts";
import { SuiteSyncToolkit } from "../mcp/toolkits/suiteSync/tools.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
} from "../peer/PeerLinks.testkit.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as SuiteWiki from "../wiki/SuiteWiki.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as SuiteMirror from "./SuiteMirror.ts";
import * as SuiteRemoteSync from "./SuiteRemoteSync.ts";
import * as SuiteService from "./SuiteService.ts";

const homeDescriptor = descriptorOf("environment-home", "Home");
const linkedDescriptor = descriptorOf("environment-linked", "Linked");
const memberThread = ThreadId.make("thread:linked-member");
const memberThread2 = ThreadId.make("thread:linked-member-2");
const standaloneThread = ThreadId.make("thread:standalone");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection: ModelSelection = { instanceId: providerInstanceId, model: "gpt-5.4" };

const layerTestHost = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

interface SyncEvent {
  readonly suiteId: SuiteId;
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly carriedKanban: boolean;
  readonly snapshotRevision: number | null;
  readonly ackedOpIds: ReadonlyArray<string>;
  readonly failedOpIds: ReadonlyArray<string>;
  readonly kanbanRevision: number | null;
}

interface HomeMachine {
  readonly sql: SqlClient.SqlClient;
  readonly suites: SuiteService.SuiteService["Service"];
  readonly kanban: SuiteKanban.SuiteKanban["Service"];
  readonly sync: SuiteRemoteSync.SuiteRemoteSync["Service"];
  /** A fresh sync instance over this machine's services, as a HOME process restart would make. */
  readonly freshSync: Effect.Effect<SuiteRemoteSync.SuiteRemoteSync["Service"], never, Scope.Scope>;
  readonly links: PeerLinks.PeerLinks["Service"];
}

type KanbanToolName =
  | "suite_kanban_list"
  | "suite_kanban_read"
  | "suite_kanban_upsert"
  | "suite_kanban_comment"
  | "suite_kanban_link";

interface LinkedMachine {
  readonly sql: SqlClient.SqlClient;
  readonly suites: SuiteService.SuiteService["Service"];
  readonly syncEvents: Queue.Queue<SyncEvent>;
  readonly kanbanCall: (
    threadId: ThreadId,
    name: KanbanToolName,
    params: Schema.Json,
  ) => Effect.Effect<unknown, AiError.AiError>;
  readonly served: ServedPeer;
}

/** The Suite stack one machine builds on its own database: services, leases, and thread mocks. */
const suiteStack = (database: Layer.Layer<SqlClient.SqlClient>, environmentId: EnvironmentId) => {
  const identity = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(environmentId),
  });
  const projects: Array<{ readonly projectId: ProjectId; readonly deletedAt: string | null }> = [];
  const projectService = Layer.mock(ProjectService.ProjectService)({
    getById: (projectId: ProjectId) =>
      Effect.sync(() =>
        Option.fromUndefinedOr(projects.find((entry) => entry.projectId === projectId)),
      ) as never,
    create: (input: { readonly projectId: ProjectId; readonly title: string }) =>
      Effect.sync(() => {
        projects.push({ projectId: input.projectId, deletedAt: null });
        return { id: input.projectId, title: input.title } as never;
      }),
  });
  const threadService = Layer.mock(ThreadManagementService.ThreadManagementService)({
    dispatch: () => Effect.succeed({ sequence: 0 } as never),
    getThreadShell: (threadId: ThreadId) => Effect.succeed(liveThreadShell(threadId)),
  });
  const settings = ServerSettings.layerTest({ defaultModelSelection: modelSelection });
  const providerRegistry = Layer.mock(ProviderRegistry.ProviderRegistry)({
    getProviders: Effect.succeed([]),
  });
  const controlPlane = ControlPlane.layer.pipe(
    Layer.provideMerge(database),
    Layer.provide(identity),
  );
  const suites = SuiteService.layer.pipe(
    Layer.provide(database),
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        baseDir: "/tmp/kcode-suite-kanban-live-sync-test",
        stateDir: "/tmp/kcode-suite-kanban-live-sync-test/userdata",
      } as never),
    ),
    Layer.provide(settings),
    Layer.provide(projectService),
    Layer.provide(threadService),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(providerRegistry),
    Layer.provide(identity),
    Layer.provide(controlPlane),
    Layer.provide(NodeServices.layer),
  );
  const kanban = SuiteKanban.layer.pipe(
    Layer.provide(database),
    Layer.provide(suites),
    Layer.provide(controlPlane),
  );
  return {
    identity,
    projectService,
    threadService,
    settings,
    providerRegistry,
    controlPlane,
    suites,
    kanban,
  };
};

const makeHomeMachine = Effect.gen(function* () {
  const database = Layer.succeedContext(yield* Layer.build(SqlitePersistence.layerMemory));
  const stack = suiteStack(database, homeDescriptor.environmentId);
  const wiki = SuiteWiki.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        database,
        stack.settings,
        stack.suites,
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadProjection: (() => Effect.succeed(null)) as never,
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: (() => Effect.succeedNone) as never,
        }),
        stack.providerRegistry,
        Layer.mock(TextGeneration.TextGeneration)({
          generateAdvice: (() => Effect.succeed({ advice: "" })) as never,
        }),
        stack.controlPlane,
      ),
    ),
  );
  const forwarding = PeerForwarding.layer.pipe(
    Layer.provide(NodeCrypto.layer),
    Layer.provide(stack.threadService),
  );
  const linking = layerLinkingEnvironment(homeDescriptor, undefined, database);
  const sync = SuiteRemoteSync.layer.pipe(
    Layer.provide(stack.suites),
    Layer.provide(wiki),
    Layer.provide(stack.kanban),
    Layer.provide(stack.controlPlane),
    Layer.provide(stack.identity),
    Layer.provide(database),
    Layer.provide(forwarding),
  );
  const machine = Layer.mergeAll(
    stack.suites,
    wiki,
    stack.kanban,
    stack.controlPlane,
    forwarding,
    sync,
  ).pipe(
    Layer.provideMerge(linking),
    Layer.provideMerge(stack.identity),
    Layer.provideMerge(database),
  );
  const context = yield* Layer.build(machine);
  const freshSync = Layer.build(
    SuiteRemoteSync.layer.pipe(Layer.provideMerge(Layer.succeedContext(context))),
  ).pipe(Effect.map((built) => Context.get(built, SuiteRemoteSync.SuiteRemoteSync)));
  return {
    sql: Context.get(context, SqlClient.SqlClient),
    suites: Context.get(context, SuiteService.SuiteService),
    kanban: Context.get(context, SuiteKanban.SuiteKanban),
    sync: Context.get(context, SuiteRemoteSync.SuiteRemoteSync),
    freshSync,
    links: Context.get(context, PeerLinks.PeerLinks),
  } satisfies HomeMachine;
});

const scopeFor = (threadId: ThreadId): McpInvocationContext.McpInvocationScope => ({
  environmentId: linkedDescriptor.environmentId,
  requestNamespace: `thread:${threadId}`,
  capabilities: new Set(["orchestration"] as const),
  issuedAt: 0,
  thread: {
    threadId,
    providerSessionId: `provider-session:${threadId}`,
    providerInstanceId,
  },
  client: undefined,
});

const makeLinkedMachine = Effect.gen(function* () {
  const database = Layer.succeedContext(yield* Layer.build(SqlitePersistence.layerMemory));
  const syncEvents = yield* Queue.unbounded<SyncEvent>();
  const stack = suiteStack(database, linkedDescriptor.environmentId);
  const mirrorBase = SuiteMirror.layer.pipe(
    Layer.provide(database),
    Layer.provide(stack.threadService),
  );
  // The tap only records each finished real sync call, so the test awaits sync milestones on a
  // queue instead of polling the mirror copy.
  const mirror = Layer.effect(
    SuiteMirror.SuiteMirror,
    Effect.gen(function* () {
      const real = yield* SuiteMirror.SuiteMirror;
      return SuiteMirror.SuiteMirror.of({
        ...real,
        sync: (input, linkSessionId) =>
          real.sync(input, linkSessionId).pipe(
            Effect.tap((result) =>
              Queue.offer(syncEvents, {
                suiteId: input.suiteId,
                threadIds: input.threadIds,
                carriedKanban: input.kanban !== undefined,
                snapshotRevision:
                  input.kanban?.snapshot === undefined ? null : input.kanban.revision,
                ackedOpIds: (input.kanban?.acks ?? []).map((ack) => ack.opId),
                failedOpIds: (input.kanban?.acks ?? [])
                  .filter((ack) => ack.failed !== undefined)
                  .map((ack) => ack.opId),
                kanbanRevision: result.kanbanRevision ?? null,
              } satisfies SyncEvent),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(mirrorBase));
  const machine = Layer.mergeAll(
    stack.suites,
    stack.kanban,
    stack.controlPlane,
    mirror,
    stack.threadService,
    stack.settings,
  ).pipe(Layer.provideMerge(stack.identity), Layer.provideMerge(database));
  const context = yield* Layer.build(machine);
  const kanbanTools: Toolkit.WithHandler<typeof SuiteKanbanToolkit.tools> =
    yield* SuiteKanbanToolkit.pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(SuiteKanbanHandlers.layer)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, scopeFor(memberThread)),
      Effect.provideContext(context),
    );
  const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const tools = McpHttpServer.toolkitRegistration(SuiteSyncToolkit, SuiteSyncHandlers.layer);
  const served = yield* servePeer(linkedDescriptor, tools).pipe(
    Effect.provideContext(Context.merge(context, server)),
  );
  const kanbanCall = (
    threadId: ThreadId,
    name: KanbanToolName,
    params: Schema.Json,
  ): Effect.Effect<unknown, AiError.AiError> =>
    invokeAs(kanbanTools, scopeFor(threadId), name, params).pipe(Effect.provideContext(context));
  return {
    sql: Context.get(context, SqlClient.SqlClient),
    suites: Context.get(context, SuiteService.SuiteService),
    syncEvents,
    kanbanCall,
    served,
  } satisfies LinkedMachine;
});

/** Takes sync events until one satisfies `done`; the milestone, not a timer, ends the wait. */
const waitForSync = (
  linked: LinkedMachine,
  suiteId: SuiteId,
  label: string,
  done: (event: SyncEvent) => boolean,
) =>
  Effect.gen(function* () {
    while (true) {
      const event = yield* Queue.take(linked.syncEvents).pipe(
        Effect.timeoutOption(Duration.seconds(30)),
      );
      if (Option.isNone(event)) return yield* Effect.die(`${label}: no sync call arrived`);
      if (event.value.suiteId === suiteId && done(event.value)) return event.value;
    }
  });

const waitForAcks = (linked: LinkedMachine, suiteId: SuiteId, opIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const acked = new Set<string>();
    while (true) {
      const event = yield* Queue.take(linked.syncEvents).pipe(
        Effect.timeoutOption(Duration.seconds(30)),
      );
      if (Option.isNone(event))
        return yield* Effect.die("no sync call carried the acknowledgements");
      if (event.value.suiteId !== suiteId) continue;
      for (const opId of event.value.ackedOpIds) acked.add(opId);
      if (opIds.every((opId) => acked.has(opId))) return;
    }
  });

const invokeAs = <Tools extends Record<string, Tool.Any>, Name extends keyof Tools & string>(
  built: Toolkit.WithHandler<Tools>,
  scope: McpInvocationContext.McpInvocationScope,
  name: Name,
  params: Schema.Json,
) =>
  built.handle(name, params).pipe(
    Stream.unwrap,
    Stream.runCollect,
    Effect.map((chunks) => chunks.at(-1)?.result),
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
  );

interface Pair {
  readonly home: HomeMachine;
  readonly linked: LinkedMachine;
  readonly suite: Suite;
  readonly syncScope: Scope.Closeable;
}

/** Both machines linked, the Suite created at HOME with member(s) on LINKED, sync board shared. */
const startPair = (options: { readonly secondMember?: boolean } = {}) =>
  Effect.gen(function* () {
    const home = yield* makeHomeMachine;
    const linked = yield* makeLinkedMachine;
    yield* linkTo(home.links, linked.served, "full-access");
    const suite = yield* home.suites.create({ title: "Project KCode" });
    yield* home.suites.addThread({
      suiteId: suite.id,
      environmentId: linkedDescriptor.environmentId,
      threadId: memberThread,
      title: "Remote member",
      source: "launched",
    });
    if (options.secondMember === true) {
      yield* home.suites.addThread({
        suiteId: suite.id,
        environmentId: linkedDescriptor.environmentId,
        threadId: memberThread2,
        title: "Second remote member",
        source: "launched",
      });
    }
    const syncScope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(syncScope, Exit.void));
    yield* Scope.provide(home.sync.start(), syncScope);
    yield* waitForSync(
      linked,
      suite.id,
      "the board is shared on the linked machine",
      (event) => event.carriedKanban && event.threadIds.length > 0,
    );
    return { home, linked, suite, syncScope } satisfies Pair;
  });

interface CardRow {
  readonly id: string;
  readonly cardKey: string;
  readonly title: string;
  readonly status: string;
  readonly position: number;
  readonly createdByThreadId: string | null;
}

interface CommentRow {
  readonly id: string;
  readonly body: string;
  readonly authorRole: string;
  readonly authorThreadId: string | null;
}

interface CountRow {
  readonly count: number;
}

interface RevisionRow {
  readonly revision: number;
}

interface BoardRow {
  readonly homeEnvironmentId: string;
  readonly linkSessionId: string;
  readonly revision: number | null;
}

interface OutboxRow {
  readonly opId: string;
  readonly state: string;
  readonly lastError: string | null;
}

it.live(
  "a linked member thread creates, edits, moves, comments on, links, reads and lists a card and gets the home key within the ack wait",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { home, linked, suite } = yield* startPair();

        const created = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
          title: "First card",
        })) as unknown as SuiteKanbanUpsertResult;
        expect(created).toMatchObject({
          cardKey: "PK-001",
          created: true,
          title: "First card",
          status: "todo",
        });
        expect(created.pending).toBeUndefined();
        const cardId = created.id;

        const renamed = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
          card: "PK-001",
          title: "First card edited",
        })) as unknown as SuiteKanbanUpsertResult;
        expect(renamed).toMatchObject({ cardKey: "PK-001", title: "First card edited" });
        expect(renamed.pending).toBeUndefined();

        const moved = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
          card: "PK-001",
          status: "in_progress",
          position: 0,
        })) as unknown as SuiteKanbanUpsertResult;
        expect(moved).toMatchObject({ cardKey: "PK-001", status: "in_progress" });
        expect(moved.pending).toBeUndefined();

        const commented = (yield* linked.kanbanCall(memberThread, "suite_kanban_comment", {
          card: "PK-001",
          body: "Started work",
        })) as unknown as SuiteKanbanCommentResult;
        expect(commented).toMatchObject({ cardKey: "PK-001", authorRole: "member" });
        expect(commented.pending).toBeUndefined();

        yield* home.suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        const linkedCard = (yield* linked.kanbanCall(memberThread, "suite_kanban_link", {
          card: "PK-001",
          artifact: "plan.md",
          action: "link",
        })) as unknown as SuiteKanbanLinkResult;
        expect(linkedCard).toEqual({ cardKey: "PK-001", artifacts: ["plan.md"] });

        const read = (yield* linked.kanbanCall(memberThread, "suite_kanban_read", {
          card: "PK-001",
        })) as unknown as SuiteKanbanReadResult;
        expect(read).toMatchObject({
          id: cardId,
          cardKey: "PK-001",
          title: "First card edited",
          status: "in_progress",
          position: 0,
          artifacts: ["plan.md"],
        });
        expect(read.pending).toBeUndefined();
        expect(read.comments).toContainEqual(
          expect.objectContaining({
            body: "Started work",
            authorRole: "member",
            authorThreadId: memberThread,
          }),
        );

        const listed = (yield* linked.kanbanCall(
          memberThread,
          "suite_kanban_list",
          {},
        )) as unknown as SuiteKanbanListResult;
        expect(listed.total).toBe(1);
        expect(listed.cards[0]).toMatchObject({
          id: cardId,
          cardKey: "PK-001",
          title: "First card edited",
          status: "in_progress",
        });

        const homeCards = yield* home.sql<CardRow>`
          SELECT id, card_key AS "cardKey", title, status, position,
                 created_by_thread_id AS "createdByThreadId"
          FROM suite_kanban_cards WHERE suite_id = ${suite.id}
        `;
        expect(homeCards).toEqual([
          {
            id: cardId,
            cardKey: "PK-001",
            title: "First card edited",
            status: "in_progress",
            position: 0,
            createdByThreadId: memberThread,
          },
        ]);
        const homeComments = yield* home.sql<CommentRow>`
          SELECT id, body, author_role AS "authorRole", author_thread_id AS "authorThreadId"
          FROM suite_kanban_comments WHERE suite_id = ${suite.id} ORDER BY created_at, rowid
        `;
        expect(homeComments).toEqual([
          expect.objectContaining({
            body: "Started work",
            authorRole: "member",
            authorThreadId: memberThread,
          }),
        ]);
        const homeLinks = yield* home.sql<CountRow>`
          SELECT COUNT(*) AS "count" FROM suite_kanban_card_artifacts
          WHERE suite_id = ${suite.id} AND card_id = ${cardId} AND artifact_name = 'plan.md'
        `;
        expect(homeLinks[0]?.count).toBe(1);

        const homeRead = yield* home.kanban.readCard({ suiteId: suite.id, card: "PK-001" });
        expect(read).toMatchObject({
          id: homeRead.id,
          cardKey: homeRead.cardKey,
          title: homeRead.title,
          status: homeRead.status,
          position: homeRead.position,
        });
        expect(read.artifacts).toEqual([...homeRead.artifacts]);
        expect(read.comments).toEqual(
          homeRead.comments.map((comment) => ({
            id: comment.id,
            body: comment.body,
            authorRole: comment.authorRole,
            authorThreadId: comment.authorThreadId,
            createdAt: comment.createdAt,
          })),
        );
        const homeListed = yield* home.kanban.listCards({ suiteId: suite.id });
        expect(listed.total).toBe(homeListed.total);
        expect(listed.cards.map(({ id, cardKey }) => ({ id, cardKey }))).toEqual(
          homeListed.cards.map(({ id, cardKey }) => ({ id, cardKey })),
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a write made while the home is unreachable is pending, and drains in order on reconnect",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { home, linked, suite, syncScope } = yield* startPair();

        // Closing the sync scope stops HOME's loop for real: no call crosses the link from here.
        yield* Scope.close(syncScope, Exit.void);

        const created = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
          title: "Offline card",
        })) as unknown as SuiteKanbanUpsertResult;
        expect(created).toMatchObject({
          cardKey: null,
          pending: true,
          created: true,
          title: "Offline card",
        });
        const cardId = created.id;
        expect(cardId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

        const commented = (yield* linked.kanbanCall(memberThread, "suite_kanban_comment", {
          card: cardId,
          body: "Written offline",
        })) as unknown as SuiteKanbanCommentResult;
        expect(commented).toMatchObject({ cardKey: null, pending: true, authorRole: "member" });

        yield* home.suites.writeArtifact({ suiteId: suite.id, name: "plan.md", content: "# Plan" });
        const linkedCard = (yield* linked.kanbanCall(memberThread, "suite_kanban_link", {
          card: cardId,
          artifact: "plan.md",
          action: "link",
        })) as unknown as SuiteKanbanLinkResult;
        expect(linkedCard.cardKey).toBeNull();
        expect(linkedCard.pending).toBe(true);
        expect(linkedCard.artifacts).toContain("plan.md");

        const pendingRead = (yield* linked.kanbanCall(memberThread, "suite_kanban_read", {
          card: cardId,
        })) as unknown as SuiteKanbanReadResult;
        expect(pendingRead).toMatchObject({
          id: cardId,
          cardKey: null,
          pending: true,
          title: "Offline card",
        });

        const queued = yield* linked.sql<{ readonly opId: string }>`
          SELECT op_id AS "opId" FROM suite_kanban_outbox
          WHERE suite_id = ${suite.id} ORDER BY created_at, rowid
        `;
        expect(queued).toHaveLength(3);

        const resumedScope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(resumedScope, Exit.void));
        const resumedSync = yield* home.freshSync.pipe(Scope.provide(resumedScope));
        yield* Scope.provide(resumedSync.start(), resumedScope);

        yield* waitForAcks(
          linked,
          suite.id,
          queued.map(({ opId }) => opId),
        );

        const read = (yield* linked.kanbanCall(memberThread, "suite_kanban_read", {
          card: cardId,
        })) as unknown as SuiteKanbanReadResult;
        expect(read).toMatchObject({
          id: cardId,
          cardKey: "PK-001",
          title: "Offline card",
          artifacts: ["plan.md"],
        });
        expect(read.pending).toBeUndefined();
        expect(read.comments).toContainEqual(
          expect.objectContaining({ body: "Written offline", authorRole: "member" }),
        );

        const outbox = yield* linked.sql<CountRow>`
          SELECT COUNT(*) AS "count" FROM suite_kanban_outbox WHERE suite_id = ${suite.id}
        `;
        expect(outbox[0]?.count).toBe(0);

        const homeCards = yield* home.sql<CountRow>`
          SELECT COUNT(*) AS "count" FROM suite_kanban_cards WHERE suite_id = ${suite.id}
        `;
        expect(homeCards[0]?.count).toBe(1);
        const homeComments = yield* home.sql<CountRow>`
          SELECT COUNT(*) AS "count" FROM suite_kanban_comments
          WHERE suite_id = ${suite.id} AND card_id = ${cardId}
        `;
        expect(homeComments[0]?.count).toBe(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

const remoteUuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "a")}`;

it.live("a forged sync caller cannot write another Suite's board", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { home, linked, suite } = yield* startPair();

      const created = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
        title: "Alpha card",
      })) as unknown as SuiteKanbanUpsertResult;
      expect(created.cardKey).toBe("PK-001");

      const suiteB = yield* home.suites.create({ title: "Beta Board" });
      const betaCard = yield* home.kanban.createCard({
        suiteId: suiteB.id,
        title: "Beta card",
        actor: { role: "coordinator", threadId: suiteB.coordinatorThreadId },
      });

      const boards = yield* linked.sql<BoardRow>`
        SELECT home_environment_id AS "homeEnvironmentId", link_session_id AS "linkSessionId", revision
        FROM suite_mirror_kanban_boards WHERE suite_id = ${suite.id}
      `;
      expect(boards).toHaveLength(1);
      const board = boards[0];
      if (board === undefined) return yield* Effect.die("no board row on the linked machine");

      const forgedTarget: KanbanSyncOp = {
        opId: remoteUuid(1),
        kind: "card.update",
        cardId: betaCard.id,
        threadId: memberThread,
        createdAt: "2026-01-01T00:00:01.000Z",
        title: "Forged title",
      };
      const forgedAuthor: KanbanSyncOp = {
        opId: remoteUuid(2),
        kind: "card.update",
        cardId: created.id,
        threadId: ThreadId.make("thread:not-a-member"),
        createdAt: "2026-01-01T00:00:02.000Z",
        title: "Forged by outsider",
      };
      for (const [index, op] of [forgedTarget, forgedAuthor].entries()) {
        yield* linked.sql`
          INSERT INTO suite_kanban_outbox (
            op_id, home_environment_id, suite_id, link_session_id, kind, card_id, thread_id,
            payload_json, created_at
          ) VALUES (
            ${op.opId}, ${board.homeEnvironmentId}, ${suite.id}, ${board.linkSessionId},
            ${op.kind}, ${op.cardId}, ${op.threadId}, ${JSON.stringify(op)},
            ${`2026-01-01T00:00:0${index + 1}.000Z`}
          )
        `;
      }

      // A real member write after the forged rows: its enqueue wakes the held sync call, which
      // offers every pending op oldest first.
      const valid = (yield* linked.kanbanCall(memberThread, "suite_kanban_comment", {
        card: "PK-001",
        body: "Valid after forged",
      })) as unknown as SuiteKanbanCommentResult;
      expect(valid).toMatchObject({ cardKey: "PK-001", authorRole: "member" });
      expect(valid.pending).toBeUndefined();
      // The member thread's own forged op is reported in this comment's note and consumed; the
      // outsider's op belongs to another thread, so its failed row stays for that thread.
      expect(valid.note).toContain(
        `The Suite's own machine refused: No Kanban card "${betaCard.id}" in this Suite.`,
      );

      const outbox = yield* linked.sql<OutboxRow>`
        SELECT op_id AS "opId", state, last_error AS "lastError" FROM suite_kanban_outbox
        WHERE op_id IN (${forgedTarget.opId}, ${forgedAuthor.opId}) ORDER BY created_at, rowid
      `;
      expect(outbox.map(({ opId, state }) => ({ opId, state }))).toEqual([
        { opId: forgedAuthor.opId, state: "failed" },
      ]);
      expect(outbox.every(({ lastError }) => lastError !== null && lastError.length > 0)).toBe(
        true,
      );

      const betaAfter = yield* home.kanban.readCard({ suiteId: suiteB.id, card: betaCard.id });
      expect(betaAfter.title).toBe(betaCard.title);
      expect(betaAfter.status).toBe(betaCard.status);
      expect(betaAfter.updatedAt).toBe(betaCard.updatedAt);

      // Both forged ops were recorded as refusals on home, and neither moved a revision: this
      // Suite's revision counts only its own card create and the valid comment.
      const applied = yield* home.sql<{ readonly opId: string; readonly error: string | null }>`
        SELECT op_id AS "opId", error FROM suite_kanban_applied_ops
        WHERE op_id IN (${forgedTarget.opId}, ${forgedAuthor.opId}) ORDER BY applied_at, rowid
      `;
      expect(applied.map(({ opId }) => opId)).toEqual([forgedTarget.opId, forgedAuthor.opId]);
      expect(applied.every(({ error }) => error !== null && error.length > 0)).toBe(true);
      const revisions = yield* home.sql<RevisionRow>`
        SELECT kanban_revision AS "revision" FROM suites WHERE suite_id = ${suite.id}
      `;
      const betaRevisions = yield* home.sql<RevisionRow>`
        SELECT kanban_revision AS "revision" FROM suites WHERE suite_id = ${suiteB.id}
      `;
      expect(revisions[0]?.revision).toBe(2);
      expect(betaRevisions[0]?.revision).toBe(1);

      const homeRead = yield* home.kanban.readCard({ suiteId: suite.id, card: "PK-001" });
      expect(homeRead.title).toBe("Alpha card");
      expect(homeRead.comments.map(({ body }) => body)).toEqual(["Valid after forged"]);

      const linkedRead = (yield* linked.kanbanCall(memberThread, "suite_kanban_read", {
        card: "PK-001",
      })) as unknown as SuiteKanbanReadResult;
      expect(linkedRead.comments.map(({ body }) => body)).toEqual(["Valid after forged"]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a foreign suite parameter and a standalone thread are refused on the linked machine", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { home, linked } = yield* startPair();
      const other = yield* home.suites.create({ title: "Other Work" });

      const foreign = yield* linked.kanbanCall(memberThread, "suite_kanban_list", {
        suite: other.slug,
      });
      expect(foreign).toMatchObject({
        code: "invalid_request",
        message: "A Suite thread can only use its own Suite; omit suite.",
      });

      const standalone = yield* linked.kanbanCall(standaloneThread, "suite_kanban_list", {});
      expect(standalone).toMatchObject({
        code: "capability_denied",
        message: "This tool is only available to threads in a Suite.",
      });

      const standaloneWrite = yield* linked.kanbanCall(standaloneThread, "suite_kanban_upsert", {
        title: "Nope",
      });
      expect(standaloneWrite).toMatchObject({
        code: "capability_denied",
        message: "This tool is only available to threads in a Suite.",
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "two linked member threads and the home edit one card and every copy converges on the home's state and revision",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { home, linked, suite } = yield* startPair({ secondMember: true });

        const created = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
          title: "Shared card",
        })) as unknown as SuiteKanbanUpsertResult;
        expect(created.cardKey).toBe("PK-001");

        const bySecond = (yield* linked.kanbanCall(memberThread2, "suite_kanban_upsert", {
          card: "PK-001",
          title: "Edited by second member",
        })) as unknown as SuiteKanbanUpsertResult;
        expect(bySecond).toMatchObject({ cardKey: "PK-001", title: "Edited by second member" });
        expect(bySecond.pending).toBeUndefined();

        const moved = (yield* linked.kanbanCall(memberThread, "suite_kanban_upsert", {
          card: "PK-001",
          status: "in_progress",
          position: 0,
        })) as unknown as SuiteKanbanUpsertResult;
        expect(moved).toMatchObject({ cardKey: "PK-001", status: "in_progress" });
        expect(moved.pending).toBeUndefined();

        yield* home.kanban.updateCard({
          suiteId: suite.id,
          card: "PK-001",
          title: "Edited at home",
          status: "blocked",
          actor: { role: "coordinator", threadId: suite.coordinatorThreadId },
        });

        const [homeRevision] = yield* home.sql<RevisionRow>`
          SELECT kanban_revision AS "revision" FROM suites WHERE suite_id = ${suite.id}
        `;
        if (homeRevision === undefined)
          return yield* Effect.die("the Suite row is missing at home");
        yield* waitForSync(
          linked,
          suite.id,
          "the home edit snapshot reaches the linked machine",
          (event) =>
            event.carriedKanban &&
            event.snapshotRevision === homeRevision.revision &&
            event.kanbanRevision === homeRevision.revision,
        );

        const homeRead = yield* home.kanban.readCard({ suiteId: suite.id, card: "PK-001" });
        const linkedRead = (yield* linked.kanbanCall(memberThread2, "suite_kanban_read", {
          card: "PK-001",
        })) as unknown as SuiteKanbanReadResult;
        expect(linkedRead).toMatchObject({
          id: homeRead.id,
          cardKey: homeRead.cardKey,
          title: "Edited at home",
          status: "blocked",
          position: homeRead.position,
        });
        expect(linkedRead.title).toBe(homeRead.title);
        expect(linkedRead.status).toBe(homeRead.status);
        expect(linkedRead.artifacts).toEqual([...homeRead.artifacts]);
        expect(linkedRead.comments).toEqual(
          homeRead.comments.map((comment) => ({
            id: comment.id,
            body: comment.body,
            authorRole: comment.authorRole,
            authorThreadId: comment.authorThreadId,
            createdAt: comment.createdAt,
          })),
        );

        const boards = yield* linked.sql<BoardRow>`
          SELECT home_environment_id AS "homeEnvironmentId", link_session_id AS "linkSessionId", revision
          FROM suite_mirror_kanban_boards WHERE suite_id = ${suite.id}
        `;
        expect(boards[0]?.revision).toBe(homeRevision.revision);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);
