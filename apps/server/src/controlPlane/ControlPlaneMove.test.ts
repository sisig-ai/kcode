import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  type ControlPlaneLease,
  type ExecutionEnvironmentDescriptor,
  MessageId,
  type OrchestrationV2ServerCommand,
  type Project,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  SUITES_PROJECT_ID,
  SuiteId,
  ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import type * as ProviderAdapter from "@kcode/provider-core/server/ProviderAdapter";
import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ControlPlaneMoveToolkit } from "../mcp/toolkits/controlPlaneMove/tools.ts";
import * as ControlPlaneMoveHandlers from "../mcp/toolkits/controlPlaneMove/handlers.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "../peer/PeerLinks.testkit.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ControlPlane from "./ControlPlane.ts";
import * as ControlPlaneChat from "./ControlPlaneChat.ts";
import * as ControlPlaneMove from "./ControlPlaneMove.ts";
import * as ControlPlaneSource from "./ControlPlaneSource.ts";
import * as SuiteSnapshot from "./SuiteSnapshot.ts";

// Two machines in one process: each has its own database, orchestrator, leases, links and /mcp,
// so a move runs the same steps it would between two hosts, across a real socket.

const alpha = descriptorOf("environment-alpha", "Alpha", { controlPlane: true });
const beta = descriptorOf("environment-beta", "Beta", { controlPlane: true });

const suiteId = SuiteId.make("suite-release");
const scope = suiteScopeId(suiteId);
const chatThread = ThreadId.make("thread:suite-release-chat");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const providerInstanceId = ProviderInstanceId.make("codex");

/** A move never starts a provider turn; the runs these tests hold are prepared and then stopped. */
const adapter = {
  instanceId: providerInstanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("A Suite move starts no provider process"),
} as ProviderAdapter.ProviderAdapter["Service"];

const layerTestHost = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

interface MachineOptions {
  /** Makes this machine's import fail, as a payload it cannot store would. */
  readonly failImport?: boolean;
  /** How long a seal waits inside the source, so a test need not wait the real seven seconds. */
  readonly sealWaitMs?: number;
  /** Answers the move steps here, for a peer whose answer this test writes itself. */
  readonly peers?: Layer.Layer<PeerMcpClient.PeerMcpClient>;
  /** Runs on every seal this machine serves, so a test can count a target's re-asks. */
  readonly onSeal?: Effect.Effect<void>;
}

/** A peer whose move answers the test decides, for the shapes a real machine cannot reach. */
const layerPeersReplying = (
  reply: (input: {
    readonly environmentId: string;
    readonly arguments: Record<string, unknown>;
  }) => unknown,
) =>
  Layer.succeed(PeerMcpClient.PeerMcpClient, {
    call: <S extends Schema.Decoder<unknown>>(input: {
      readonly environmentId: string;
      readonly arguments: Record<string, unknown>;
    }) =>
      Effect.sync(
        () =>
          reply({
            environmentId: input.environmentId,
            arguments: input.arguments,
          }) as unknown as S["Type"],
      ),
  });

/** A snapshot store whose import always fails, as one that cannot store the payload would. */
const layerFailingImport = <E, R>(base: Layer.Layer<SuiteSnapshot.SuiteSnapshot, E, R>) =>
  Layer.effect(
    SuiteSnapshot.SuiteSnapshot,
    Effect.gen(function* () {
      const real = yield* SuiteSnapshot.SuiteSnapshot;
      return SuiteSnapshot.SuiteSnapshot.of({
        exportSuite: real.exportSuite,
        importSuite: (payload) =>
          Effect.fail(
            new SuiteSnapshot.SuiteSnapshotWriteError({
              suiteId: payload.suiteId,
              table: "suites",
              cause: new Error("The import was made to fail."),
            }),
          ),
      });
    }),
  ).pipe(Layer.provide(base));

/** A project store a Suite can be imported into; a real one writes the projection store. */
const layerProjectsTest = Layer.unwrap(
  Effect.gen(function* () {
    const projects = yield* Ref.make(new Map<string, Project>());
    return Layer.mock(ProjectService.ProjectService)({
      getById: (projectId) =>
        Ref.get(projects).pipe(
          Effect.map((created) => Option.fromUndefinedOr(created.get(projectId))),
        ),
      create: (input) =>
        Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const project: Project = {
            id: input.projectId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            defaultModelSelection: input.defaultModelSelection ?? null,
            scripts: input.scripts ?? [],
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          };
          yield* Ref.update(projects, (created) => new Map(created).set(input.projectId, project));
          return project;
        }),
    });
  }),
);

/** One complete environment: its database, orchestrator, Suite state, leases and links. */
const layerMachine = (
  descriptor: ExecutionEnvironmentDescriptor,
  database: Layer.Layer<SqlClient.SqlClient>,
  options: MachineOptions = {},
) => {
  const id = descriptor.environmentId;
  const prefix = `kcode-control-plane-move-${id}-`;
  const identity = Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
    getEnvironmentId: Effect.succeed(id),
  });
  const orchestration = ProviderReplayHarness.layerWithRegistry(
    {
      name: prefix,
      runtimePolicyOverride: {
        cwd: `/tmp/${prefix}`,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  );
  const projections = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  const controlPlane = ControlPlane.layer.pipe(Layer.provide(database), Layer.provide(identity));
  const snapshotsBase = SuiteSnapshot.layer.pipe(
    Layer.provide(orchestration),
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(database),
  );
  const snapshots = options.failImport === true ? layerFailingImport(snapshotsBase) : snapshotsBase;
  const chat = ControlPlaneChat.layer.pipe(
    Layer.provide(orchestration),
    Layer.provide(projections),
  );
  // The links a move is driven over: its own secret store, its own links table in `database`.
  const linking = layerLinkingEnvironment(descriptor, undefined, database);
  // A Suite that arrives from the other machine arrives with its chat, not with its project.
  const threads = Layer.mock(ThreadManagementService.ThreadManagementService)({});
  const projects = layerProjectsTest;
  const suites = SuiteService.layer.pipe(
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot: string) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(projects),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    ),
    Layer.provide(threads),
    Layer.provide(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix })),
    Layer.provide(identity),
    Layer.provide(controlPlane),
  );
  const sourceBase = ControlPlaneSource.layer.pipe(
    Layer.provide(Layer.mergeAll(chat, snapshots, suites, controlPlane, identity)),
  );
  const onSeal = options.onSeal;
  const source =
    onSeal === undefined
      ? sourceBase
      : Layer.effect(
          ControlPlaneSource.ControlPlaneSource,
          Effect.gen(function* () {
            const real = yield* ControlPlaneSource.ControlPlaneSource;
            return ControlPlaneSource.ControlPlaneSource.of({
              ...real,
              seal: (input) => onSeal.pipe(Effect.andThen(real.seal(input))),
            });
          }),
        ).pipe(Layer.provide(sourceBase));
  const move = ControlPlaneMove.layer.pipe(
    Layer.provide(
      options.peers === undefined
        ? Layer.mergeAll(
            chat,
            snapshots,
            source,
            suites,
            controlPlane,
            identity,
            Layer.succeed(ControlPlaneMove.SealWaitMs, options.sealWaitMs ?? 7_000),
          )
        : Layer.mergeAll(
            chat,
            snapshots,
            source,
            suites,
            controlPlane,
            identity,
            Layer.succeed(ControlPlaneMove.SealWaitMs, options.sealWaitMs ?? 7_000),
            options.peers,
          ),
    ),
  );
  // `linking` is built once here, so the links a move is driven over are the ones this machine
  // lists. Everything below shares one database, so a lease write and a projection read agree.
  return Layer.mergeAll(
    orchestration,
    projections,
    controlPlane,
    snapshots,
    chat,
    source,
    move,
    suites,
    projects,
    threads,
  ).pipe(Layer.provideMerge(linking), Layer.provideMerge(identity), Layer.provideMerge(database));
};

const makeMachine = (descriptor: ExecutionEnvironmentDescriptor, options: MachineOptions = {}) =>
  Effect.gen(function* () {
    // Built once, so the links a move is driven over are in the same store as everything else.
    const database = Layer.succeedContext(yield* Layer.build(SqlitePersistence.layerMemory));
    const context = yield* Layer.build(layerMachine(descriptor, database, options));
    const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
    const tools = McpHttpServer.toolkitRegistration(
      ControlPlaneMoveToolkit,
      ControlPlaneMoveHandlers.layer,
    );
    // The served peer answers with this same machine's services, so a move crosses a real socket.
    const served = yield* servePeer(descriptor, tools).pipe(
      Effect.provideContext(Context.merge(context, server)),
    );
    return {
      descriptor,
      context,
      served,
      orchestrator: Context.get(context, Orchestrator.OrchestratorV2),
      controlPlane: Context.get(context, ControlPlane.ControlPlane),
      chat: Context.get(context, ControlPlaneChat.ControlPlaneChat),
      source: Context.get(context, ControlPlaneSource.ControlPlaneSource),
      move: Context.get(context, ControlPlaneMove.ControlPlaneMove),
      suites: Context.get(context, SuiteService.SuiteService),
      projects: Context.get(context, ProjectService.ProjectService),
      links: Context.get(context, PeerLinks.PeerLinks),
      sql: Context.get(context, SqlClient.SqlClient),
    };
  });

type Machine = Effect.Success<ReturnType<typeof makeMachine>>;

const leaseOf = (machine: Machine) =>
  machine.controlPlane.get(scope).pipe(Effect.map(Option.getOrNull));

const requiredLease = (machine: Machine) =>
  leaseOf(machine).pipe(
    Effect.filterOrElse(
      (lease): lease is ControlPlaneLease => lease !== null,
      () => Effect.die("the scope has no lease here"),
    ),
  );

const handoffOf = (machine: Machine) => machine.chat.chatHandoffState(chatThread);

/**
 * The Suite's launch chat, seeded as a user's Suite would have it: one turn, already stopped.
 * `providerSessions` adds what a machine that ran that turn holds locally.
 */
const seedSuite = (machine: Machine, options: { readonly providerSessions?: boolean } = {}) =>
  Effect.gen(function* () {
    yield* machine.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "system",
      creationSource: "server",
      commandId: CommandId.make("command:create-suite-chat"),
      threadId: chatThread,
      projectId: ProjectId.make("project:suites"),
      title: "Ship the release",
      titleRenamed: true,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    yield* machine.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:seed-turn"),
      threadId: chatThread,
      messageId: MessageId.make("message:seed"),
      text: "Plan the release.",
      attachments: [],
      dispatchMode: { type: "defer_start" },
    });
    const projection = yield* machine.orchestrator.getThreadProjection(chatThread);
    const runId = projection.runs[0]?.id;
    if (runId === undefined) return yield* Effect.die("the seed turn did not start");
    // A stopped turn is a finished one: the chat is quiet, so a move need not wait for it.
    yield* machine.orchestrator.dispatch({
      type: "run.interrupt",
      commandId: CommandId.make("command:seed-turn-stop"),
      threadId: chatThread,
      runId,
      reason: "Stopped while seeding.",
      holdQueue: true,
    });
    yield* machine.sql`
      INSERT INTO suites (suite_id, title, goal, coordinator_thread_id, created_at, archived_at, color, icon)
      VALUES (${suiteId}, 'Ship the release', 'Ship it', ${chatThread}, '2026-01-01T00:00:00.000Z', NULL, 'teal', 'rocket')
    `;
    yield* machine.sql`
      INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at)
      VALUES (${suiteId}, ${alpha.environmentId}, 'thread:member', 'Fix the parser', 'launched', '2026-01-02T00:00:00.000Z')
    `;
    yield* machine.sql`
      INSERT INTO suite_memories (suite_id, key, text, kind, updated_at, updated_by_thread_id, origin)
      VALUES (${suiteId}, 'release-day', 'Fridays only', 'preference', '2026-01-02T00:00:00.000Z', ${chatThread}, 'owner')
    `;
    yield* machine.sql`
      INSERT INTO suite_artifacts (suite_id, name, content, revision, updated_at, updated_by_thread_id)
      VALUES (${suiteId}, 'plan.md', '# Plan', 1, '2026-01-02T00:00:00.000Z', ${chatThread})
    `;
    yield* machine.sql`
      INSERT INTO suite_commitments (
        commitment_id, suite_id, outcome, done_when, owner, thread_environment_id, thread_id, run_id,
        state, due_at, retry_at, resolution, evidence, relies_on, flag, source, source_ref,
        created_at, updated_at, closed_at
      ) VALUES (
        'commitment-1', ${suiteId}, 'Parser lands', 'Tests pass', 'agent', ${alpha.environmentId},
        'thread:member', NULL, 'in_progress', NULL, NULL, NULL, NULL, '[]', NULL, 'coordinator',
        NULL, '2026-01-02T00:00:00.000Z', '2026-01-03T00:00:00.000Z', NULL
      )
    `;
    if (options.providerSessions !== true) return;
    // What a machine that ran the chat's turn holds, and must not carry or keep after an import.
    // The thread's own payload is read by the shell, so it carries every field a real one would.
    const providerThread = JSON.stringify({
      id: "provider-thread-1",
      driver: "codex",
      providerInstanceId: "codex",
      providerSessionId: "provider-session-1",
      appThreadId: chatThread,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: 1,
      lastRunOrdinal: 1,
      handoffIds: [],
      forkedFrom: null,
      createdAt: "2026-01-02T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
    yield* machine.sql`
      INSERT INTO orchestration_v2_projection_provider_threads (
        provider_thread_id, thread_id, owner_node_id, provider, provider_session_id, status,
        first_run_ordinal, last_run_ordinal, updated_at, payload_json
      ) VALUES (
        'provider-thread-1', ${chatThread}, NULL, 'codex', 'provider-session-1', 'idle', 1, 1,
        '2026-01-02T00:00:00.000Z', ${providerThread}
      )
    `;
    yield* machine.sql`
      INSERT INTO orchestration_v2_projection_provider_sessions (
        provider_session_id, thread_id, provider, status, model, updated_at, payload_json
      ) VALUES (
        'provider-session-1', ${chatThread}, 'codex', 'idle', 'gpt-5.4',
        '2026-01-02T00:00:00.000Z', '{}'
      )
    `;
    yield* machine.sql`
      INSERT INTO orchestration_v2_projection_provider_turns (
        provider_turn_id, thread_id, provider_thread_id, node_id, run_attempt_id, ordinal, status,
        started_at, completed_at, payload_json
      ) VALUES (
        'provider-turn-1', ${chatThread}, 'provider-thread-1', 'node-1', NULL, 0, 'completed',
        '2026-01-02T00:00:00.000Z', '2026-01-02T00:01:00.000Z', '{}'
      )
    `;
    yield* machine.sql`
      UPDATE orchestration_v2_projection_threads
      SET active_provider_thread_id = 'provider-thread-1',
          payload_json = json_set(payload_json, '$.activeProviderThreadId', 'provider-thread-1')
      WHERE thread_id = ${chatThread}
    `;
    yield* machine.sql`
      INSERT INTO provider_transcripts (
        provider_instance_id, native_thread_id, thread_id, created_at
      ) VALUES (
        ${providerInstanceId}, 'native-provider-thread-1', ${chatThread},
        '2026-01-02T00:00:00.000Z'
      )
    `;
    yield* machine.sql`
      INSERT INTO provider_transcript_entries (
        provider_instance_id, native_thread_id, thread_id, sequence, native_turn_id, payload_json,
        created_at
      ) VALUES (
        ${providerInstanceId}, 'native-provider-thread-1', ${chatThread}, 1, 'turn-1',
        '{"role":"user","text":"Plan the release."}', '2026-01-02T00:00:00.000Z'
      )
    `;
  });

const providerSessionCount = (machine: Machine) =>
  Effect.gen(function* () {
    const [row] = yield* machine.sql<{ readonly count: number }>`
      SELECT
        (SELECT COUNT(*) FROM orchestration_v2_projection_provider_threads WHERE thread_id = ${chatThread})
        + (SELECT COUNT(*) FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ${chatThread})
        + (SELECT COUNT(*) FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${chatThread})
        + (SELECT COUNT(*) FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${chatThread})
        AS count
    `;
    return row?.count ?? 0;
  });

const transcriptCount = (machine: Machine) =>
  Effect.gen(function* () {
    const [row] = yield* machine.sql<{ readonly count: number }>`
      SELECT
        (SELECT COUNT(*) FROM provider_transcripts WHERE thread_id = ${chatThread})
        + (SELECT COUNT(*) FROM provider_transcript_entries WHERE thread_id = ${chatThread})
        AS count
    `;
    return row?.count ?? 0;
  });

const activeProviderThreadIdOf = (machine: Machine) =>
  Effect.gen(function* () {
    const [row] = yield* machine.sql<{ readonly value: string | null }>`
      SELECT active_provider_thread_id AS value
      FROM orchestration_v2_projection_threads
      WHERE thread_id = ${chatThread}
    `;
    return row?.value ?? null;
  });

/** A transfer's row, as the snapshot stream reports it to a client. */
const awaitTransfer = (
  machine: Machine,
  done: (status: string) => boolean,
): Effect.Effect<{ readonly status: string; readonly error: string | null }> =>
  machine.move.snapshots.pipe(
    Stream.map(
      (snapshot) =>
        snapshot.scopes.find((candidate) => candidate.scopeId === scope)?.incomingTransfer ?? null,
    ),
    Stream.filter(
      (transfer): transfer is NonNullable<typeof transfer> =>
        transfer !== null && done(transfer.status),
    ),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const finished = (status: string) =>
  status === "done" || status === "failed" || status === "aborted";

const transplant = (target: Machine, source: Machine) =>
  Effect.gen(function* () {
    yield* target.move.transplantHere({
      scopeId: scope,
      sourceEnvironmentId: source.descriptor.environmentId,
    });
    const transfer = yield* awaitTransfer(target, finished);
    assert.strictEqual(transfer.status, "done", transfer.error ?? "the move stopped");
  });

const messageOn = (machine: Machine, id: string) =>
  machine.orchestrator.dispatch({
    type: "message.dispatch",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:${id}`),
    threadId: chatThread,
    messageId: MessageId.make(id),
    text: "Carry on.",
    attachments: [],
    dispatchMode: { type: "defer_start" } satisfies Extract<
      OrchestrationV2ServerCommand,
      { readonly type: "message.dispatch" }
    >["dispatchMode"],
  });

it.live(
  "a Suite moves to the linked machine and back, with its state, its chat and its leases",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* makeMachine(alpha);
        const b = yield* makeMachine(beta);
        yield* seedSuite(a, { providerSessions: true });
        // Nothing here reads the chat's projection while the local provider rows are present: those
        // payloads are this machine's own business, and nothing in a move parses them.
        assert.isAtLeast(yield* providerSessionCount(a), 4);
        assert.strictEqual(yield* transcriptCount(a), 2);
        assert.strictEqual(yield* activeProviderThreadIdOf(a), "provider-thread-1");
        yield* linkTo(a.links, b.served, "full-access");
        yield* linkTo(b.links, a.served, "full-access");

        // Beta never made a Suite, so it has no Suites project until a move imports one.
        assert.isTrue(Option.isNone(yield* b.projects.getById(SUITES_PROJECT_ID)));

        const peers = yield* b.move.describePeers;
        assert.deepStrictEqual(
          peers.peers.map((peer) => [
            peer.environmentId,
            peer.reachable,
            peer.controlPlane,
            peer.linkHereFullAccess,
            peer.linkBackFullAccess,
            peer.scopes.length,
          ]),
          [[alpha.environmentId, true, true, true, true, 1]],
        );

        const report = yield* b.move.preflight({
          scopeId: scope,
          sourceEnvironmentId: alpha.environmentId,
        });
        assert.deepStrictEqual(report.blockers, []);
        assert.strictEqual(report.ok, true);

        yield* transplant(b, a);

        const target = yield* requiredLease(b);
        assert.strictEqual(target?.state, "active");
        assert.strictEqual(target?.epoch, 2);
        assert.strictEqual(target?.ownerEnvironmentId, beta.environmentId);
        const source = yield* requiredLease(a);
        assert.strictEqual(source?.state, "standby");
        assert.strictEqual(source?.epoch, 2);
        assert.strictEqual(source?.ownerEnvironmentId, beta.environmentId);

        // The chat followed, marked both ways, and the source's copy is read-only.
        const departedOnSource = yield* handoffOf(a);
        assert.strictEqual(departedOnSource?.state, "departed");
        assert.strictEqual(
          departedOnSource?.state === "departed" ? departedOnSource.environmentId : null,
          beta.environmentId,
        );
        assert.strictEqual(departedOnSource?.label, "Beta");
        assert.strictEqual(
          departedOnSource?.state === "departed" ? departedOnSource.threadId : null,
          chatThread,
        );
        assert.strictEqual(yield* handoffOf(b), null);

        // The Suite's own state arrived, ids and all.
        assert.deepStrictEqual(
          (yield* b.suites.listMemories({ suiteId })).entries.map((memory) => [
            memory.key,
            memory.text,
          ]),
          [["release-day", "Fridays only"]],
        );
        assert.strictEqual(
          (yield* b.suites.readArtifact({ suiteId, name: "plan.md" })).content,
          "# Plan",
        );
        assert.deepStrictEqual(
          (yield* b.suites.listCommitments({ suiteId })).map((commitment) => commitment.outcome),
          ["Parser lands"],
        );
        assert.deepStrictEqual(
          (yield* b.orchestrator.getThreadProjection(chatThread)).messages.map(
            (message) => message.id,
          ),
          ["message:seed"],
        );
        // Provider sessions name processes here, so they never travel; the target starts fresh.
        assert.strictEqual(yield* providerSessionCount(b), 0);
        assert.strictEqual(yield* transcriptCount(b), 0);
        assert.strictEqual(yield* activeProviderThreadIdOf(b), null);
        // The chat arrived before the project it names did: the import creates it, so the chat can
        // take a turn here rather than being refused for a project this machine never made.
        assert.isTrue(Option.isSome(yield* b.projects.getById(SUITES_PROJECT_ID)));
        yield* messageOn(b, "message:after-move");
        const movedRun = (yield* b.orchestrator.getThreadProjection(chatThread)).runs.at(-1);
        assert.strictEqual(movedRun?.status, "preparing");
        if (movedRun !== undefined) {
          // A stopped turn is a finished one, so the move back need not wait for it.
          yield* b.orchestrator.dispatch({
            type: "run.interrupt",
            commandId: CommandId.make("command:after-move-stop"),
            threadId: chatThread,
            runId: movedRun.id,
            reason: "Stopped after proving the chat works here.",
            holdQueue: true,
          });
        }

        const refusedUpdate = yield* Effect.flip(
          a.suites.update({ suiteId, title: "Writes here" }),
        );
        assert.strictEqual(refusedUpdate._tag, "SuiteReadOnlyError");
        const refusedMessage = yield* Effect.flip(messageOn(a, "message:after-move"));
        assert.strictEqual(refusedMessage._tag, "OrchestratorThreadMovedError");

        // Back the other way: the same steps, one epoch higher.
        yield* transplant(a, b);
        const back = yield* requiredLease(a);
        assert.strictEqual(back?.state, "active");
        assert.strictEqual(back?.epoch, 3);
        assert.strictEqual(back?.ownerEnvironmentId, alpha.environmentId);
        const demoted = yield* requiredLease(b);
        assert.strictEqual(demoted?.state, "standby");
        assert.strictEqual(demoted?.epoch, 3);
        assert.strictEqual(demoted?.ownerEnvironmentId, alpha.environmentId);
        assert.strictEqual(yield* handoffOf(a), null);
        assert.strictEqual((yield* handoffOf(b))?.state, "departed");
        // This machine's own provider sessions for the chat are dropped on the way back in, so the
        // chat's next turn opens a session here rather than resuming one that no longer exists.
        assert.strictEqual(yield* providerSessionCount(a), 0);
        assert.strictEqual(yield* transcriptCount(a), 0);
        assert.strictEqual(yield* activeProviderThreadIdOf(a), null);
        assert.deepStrictEqual(
          (yield* a.orchestrator.getThreadProjection(chatThread)).messages.map(
            (message) => message.id,
          ),
          ["message:seed", "message:after-move"],
        );
        const refusedOnB = yield* Effect.flip(b.suites.update({ suiteId, title: "Writes here" }));
        assert.strictEqual(refusedOnB._tag, "SuiteReadOnlyError");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move that cannot import aborts on the source and leaves the Suite there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeMachine(alpha);
      const b = yield* makeMachine(beta, { failImport: true });
      yield* seedSuite(a);
      yield* linkTo(a.links, b.served, "full-access");
      yield* linkTo(b.links, a.served, "full-access");

      yield* b.move.transplantHere({ scopeId: scope, sourceEnvironmentId: alpha.environmentId });
      const transfer = yield* awaitTransfer(b, (status) => status === "failed");
      assert.isTrue((transfer.error ?? "").length > 0);

      const source = yield* requiredLease(a);
      assert.strictEqual(source?.state, "active");
      assert.strictEqual(source?.epoch, 1);
      assert.strictEqual(source?.transferId, null);
      assert.strictEqual(yield* handoffOf(a), null);
      // The target holds the source's standby claim: the Suite is the source's until it commits.
      assert.strictEqual((yield* requiredLease(b))?.state, "standby");
      assert.strictEqual((yield* requiredLease(b))?.ownerEnvironmentId, alpha.environmentId);
      // The chat takes messages again where it stayed.
      yield* messageOn(a, "message:still-here");
      const projection = yield* a.orchestrator.getThreadProjection(chatThread);
      assert.strictEqual(projection.runs.at(-1)?.status, "preparing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight names the link it needs and the build that cannot move a Suite", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = yield* makeMachine(beta);
      // A peer that owns the Suite but has no link back, and one on a build without moves.
      const oneWay = yield* makeMachine(alpha);
      const oldBuild = yield* makeMachine(
        descriptorOf("environment-old", "Old", { controlPlane: false }),
      );
      yield* seedSuite(oneWay);
      yield* linkTo(target.links, oneWay.served, "full-access");
      yield* linkTo(target.links, oldBuild.served, "full-access");

      const noLinkBack = yield* target.move.preflight({
        scopeId: scope,
        sourceEnvironmentId: alpha.environmentId,
      });
      assert.strictEqual(noLinkBack.ok, false);
      assert.deepStrictEqual(
        noLinkBack.blockers.map((blocker) => blocker.code),
        ["no_link_back"],
      );

      const oldBuildReport = yield* target.move.preflight({
        scopeId: suiteScopeId("suite-elsewhere"),
        sourceEnvironmentId: oldBuild.descriptor.environmentId,
      });
      assert.deepStrictEqual(
        oldBuildReport.blockers.map((blocker) => blocker.code),
        ["peer_old_build"],
      );

      const refused = yield* Effect.flip(
        target.move.transplantHere({ scopeId: scope, sourceEnvironmentId: alpha.environmentId }),
      );
      assert.strictEqual(refused.reason, "preflight_failed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a force unlock wins the Suite back at a higher epoch and stands the other machine down",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const a = yield* makeMachine(alpha);
        const b = yield* makeMachine(beta);
        yield* seedSuite(a, { providerSessions: true });
        // Nothing here reads the chat's projection while the local provider rows are present: those
        // payloads are this machine's own business, and nothing in a move parses them.
        assert.isAtLeast(yield* providerSessionCount(a), 4);
        assert.strictEqual(yield* transcriptCount(a), 2);
        assert.strictEqual(yield* activeProviderThreadIdOf(a), "provider-thread-1");
        yield* linkTo(a.links, b.served, "full-access");
        yield* linkTo(b.links, a.served, "full-access");
        yield* transplant(b, a);

        // Both machines now hold half a move: the owner sealed it for the target, and the target
        // recorded the intent to take it but stopped before importing anything.
        const stuck = "transfer-stuck";
        yield* b.source.prepare({
          action: "prepare",
          callerEnvironmentId: alpha.environmentId,
          scopeId: scope,
          transferId: stuck,
          expectEpoch: 2,
        });
        yield* b.source.seal({
          action: "seal",
          callerEnvironmentId: alpha.environmentId,
          scopeId: scope,
          transferId: stuck,
          waitMs: 0,
        });
        assert.strictEqual((yield* handoffOf(b))?.state, "departing");
        yield* a.sql`
        INSERT INTO control_plane_transfers (
          transfer_id, scope_id, source_environment_id, expected_epoch, status, error,
          created_at, updated_at
        ) VALUES (
          ${stuck}, ${scope}, ${beta.environmentId}, 2, 'exporting', NULL,
          '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z'
        )
      `;

        const unlocked = yield* a.move.forceUnlock({ scopeId: scope });
        assert.strictEqual(unlocked.state, "active");
        assert.strictEqual(unlocked.ownerEnvironmentId, alpha.environmentId);
        assert.strictEqual(unlocked.epoch, 3);
        const epochs = yield* a.controlPlane.epochs(scope);
        assert.isTrue(epochs.some((epoch) => epoch.epoch === 3 && epoch.forced));
        const [transfer] = yield* a.sql<{ readonly status: string; readonly error: string | null }>`
        SELECT status, error FROM control_plane_transfers WHERE transfer_id = ${stuck}
      `;
        assert.strictEqual(transfer?.status, "failed");
        assert.strictEqual(transfer?.error, "Force unlocked");
        // Whatever the chat held, it is this machine's Suite now.
        assert.strictEqual(yield* handoffOf(a), null);

        // The announce reached the machine that was sealed and handed the Suite over.
        const stoodDown = yield* requiredLease(b);
        assert.strictEqual(stoodDown?.state, "standby");
        assert.strictEqual(stoodDown?.epoch, 3);
        assert.strictEqual(stoodDown?.ownerEnvironmentId, alpha.environmentId);
        const inaccessible = yield* handoffOf(b);
        assert.strictEqual(inaccessible?.state, "departed");
        assert.strictEqual(inaccessible?.environmentId, alpha.environmentId);

        // The move that was in flight cannot finish after the unlock.
        const late = yield* b.source.commit({
          action: "commit",
          callerEnvironmentId: alpha.environmentId,
          scopeId: scope,
          transferId: stuck,
          newEpoch: 4,
        });
        assert.strictEqual(late.error?.reason, "transfer_aborted");
        assert.strictEqual((yield* requiredLease(a))?.ownerEnvironmentId, alpha.environmentId);
        assert.strictEqual((yield* requiredLease(a))?.state, "active");

        // The last machine to take it back keeps it.
        const wonBack = yield* b.move.forceUnlock({ scopeId: scope });
        assert.strictEqual(wonBack.state, "active");
        assert.strictEqual(wonBack.epoch, 4);
        assert.strictEqual(wonBack.ownerEnvironmentId, beta.environmentId);
        const demoted = yield* requiredLease(a);
        assert.strictEqual(demoted?.state, "standby");
        assert.strictEqual(demoted?.epoch, 4);
        assert.strictEqual(demoted?.ownerEnvironmentId, beta.environmentId);
        assert.strictEqual((yield* handoffOf(a))?.environmentId, beta.environmentId);
        assert.strictEqual(yield* handoffOf(b), null);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a running turn holds a move for as long as it takes, and the move finishes after it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const seals = yield* Ref.make(0);
      const askedThreeTimes = yield* Deferred.make<void>();
      // The seal waits far less than the peer call's bound here, so the loop is what keeps the move.
      const a = yield* makeMachine(alpha, {
        onSeal: Ref.modify(seals, (count) => [count + 1, count + 1] as const).pipe(
          Effect.flatMap((count) =>
            count === 3
              ? Deferred.succeed(askedThreeTimes, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
      });
      const b = yield* makeMachine(beta, { sealWaitMs: 300 });
      yield* seedSuite(a);
      yield* messageOn(a, "message:hold-the-move");
      yield* linkTo(a.links, b.served, "full-access");
      yield* linkTo(b.links, a.served, "full-access");

      yield* b.move.transplantHere({ scopeId: scope, sourceEnvironmentId: alpha.environmentId });
      const waiting = yield* awaitTransfer(b, (status) => status === "waiting_for_turn");
      assert.strictEqual(waiting.error, null);
      // The chat still holds the seal, so the driver asks again instead of failing on one call.
      yield* Deferred.await(askedThreeTimes);
      const stillWaiting = (yield* b.move.snapshot).scopes.find(
        (candidate) => candidate.scopeId === scope,
      )?.incomingTransfer;
      assert.strictEqual(stillWaiting?.status, "waiting_for_turn");
      assert.strictEqual((yield* requiredLease(a))?.state, "draining");

      const run = (yield* a.orchestrator.getThreadProjection(chatThread)).runs.at(-1);
      if (run === undefined) return yield* Effect.die("the held turn did not start");
      yield* a.orchestrator.dispatch({
        type: "run.interrupt",
        commandId: CommandId.make("command:hold-the-move-stop"),
        threadId: chatThread,
        runId: run.id,
        reason: "Stopped so the move can finish.",
        holdQueue: true,
      });

      const done = yield* awaitTransfer(b, finished);
      assert.strictEqual(done.status, "done", done.error ?? "the move stopped");
      const moved = yield* requiredLease(b);
      assert.strictEqual(moved?.state, "active");
      assert.strictEqual(moved?.epoch, 2);
      assert.strictEqual((yield* requiredLease(a))?.state, "standby");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a force unlock yields to a peer that still owns the Suite at the new epoch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeMachine(alpha);
      yield* seedSuite(a);
      // The peer's describe is one move behind and its announce answers that it stands at epoch 1.
      const b = yield* makeMachine(beta, {
        peers: layerPeersReplying(({ arguments: args }) =>
          args.action === "describe"
            ? {
                describe: {
                  environmentId: alpha.environmentId,
                  serverVersion: "1.0.0",
                  scopes: [],
                  fullAccessLinkTo: [beta.environmentId],
                },
              }
            : {
                steppedDown: false,
                lease: {
                  scopeId: scope,
                  epoch: 1,
                  ownerEnvironmentId: alpha.environmentId,
                  state: "active",
                  transferId: null,
                  transferPeerEnvironmentId: null,
                  updatedAt: "2026-01-02T00:00:00.000Z",
                },
              },
        ),
      });
      yield* linkTo(b.links, a.served, "full-access");

      // The tie goes to the machine that still holds the Suite: this one steps down to it.
      const lease = yield* b.move.forceUnlock({ scopeId: scope });
      assert.strictEqual(lease.state, "standby");
      assert.strictEqual(lease.ownerEnvironmentId, alpha.environmentId);
      assert.strictEqual((yield* requiredLease(b))?.ownerEnvironmentId, alpha.environmentId);
      assert.isFalse(yield* b.controlPlane.isOwnedHere(scope));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move that already committed cannot be kept where it was", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeMachine(alpha);
      const b = yield* makeMachine(beta);
      yield* seedSuite(a);
      yield* linkTo(a.links, b.served, "full-access");
      yield* linkTo(b.links, a.served, "full-access");
      yield* b.controlPlane.installStandby({
        scopeId: scope,
        epoch: 1,
        ownerEnvironmentId: alpha.environmentId,
      });
      yield* b.sql`
        INSERT INTO control_plane_transfers (
          transfer_id, scope_id, source_environment_id, expected_epoch, status, error,
          created_at, updated_at
        ) VALUES (
          'transfer-committed', ${scope}, ${alpha.environmentId}, 1, 'committing', NULL,
          '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z'
        )
      `;

      const refused = yield* Effect.flip(
        b.move.resolveWait({ scopeId: scope, action: "keep_here" }),
      );
      assert.strictEqual(refused.reason, "move_in_progress");
      const [transfer] = yield* b.sql<{ readonly status: string }>`
        SELECT status FROM control_plane_transfers WHERE transfer_id = 'transfer-committed'
      `;
      assert.strictEqual(transfer?.status, "committing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("keeping the Suite here finishes a move whose commit already landed there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeMachine(alpha);
      const b = yield* makeMachine(beta);
      yield* seedSuite(a);
      yield* linkTo(a.links, b.served, "full-access");
      yield* linkTo(b.links, a.served, "full-access");
      // The source committed the move, and the copy here never heard back from its driver.
      yield* a.source.prepare({
        action: "prepare",
        callerEnvironmentId: beta.environmentId,
        scopeId: scope,
        transferId: "transfer-landed",
        expectEpoch: 1,
      });
      yield* a.source.seal({
        action: "seal",
        callerEnvironmentId: beta.environmentId,
        scopeId: scope,
        transferId: "transfer-landed",
        waitMs: 0,
      });
      const committed = yield* a.source.commit({
        action: "commit",
        callerEnvironmentId: beta.environmentId,
        scopeId: scope,
        transferId: "transfer-landed",
        newEpoch: 2,
      });
      assert.strictEqual(committed.error, undefined);
      yield* b.controlPlane.installStandby({
        scopeId: scope,
        epoch: 1,
        ownerEnvironmentId: alpha.environmentId,
      });
      yield* b.sql`
        INSERT INTO control_plane_transfers (
          transfer_id, scope_id, source_environment_id, expected_epoch, status, error,
          created_at, updated_at
        ) VALUES (
          'transfer-landed', ${scope}, ${alpha.environmentId}, 1, 'importing', NULL,
          '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z'
        )
      `;

      yield* b.move.resolveWait({ scopeId: scope, action: "keep_here" });
      const moved = yield* requiredLease(b);
      assert.strictEqual(moved?.state, "active");
      assert.strictEqual(moved?.epoch, 2);
      assert.strictEqual(moved?.ownerEnvironmentId, beta.environmentId);
      const [transfer] = yield* b.sql<{ readonly status: string }>`
        SELECT status FROM control_plane_transfers WHERE transfer_id = 'transfer-landed'
      `;
      assert.strictEqual(transfer?.status, "done");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a transplant refused at the standby install writes no transfer row", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeMachine(alpha);
      const b = yield* makeMachine(beta);
      yield* seedSuite(a);
      yield* linkTo(a.links, b.served, "full-access");
      yield* linkTo(b.links, a.served, "full-access");
      // A newer claim here is not replaced by the source's older one.
      yield* b.controlPlane.installStandby({
        scopeId: scope,
        epoch: 5,
        ownerEnvironmentId: beta.environmentId,
      });

      const refused = yield* Effect.flip(
        b.move.transplantHere({ scopeId: scope, sourceEnvironmentId: alpha.environmentId }),
      );
      assert.strictEqual(refused.reason, "stale_epoch");
      const rows = yield* b.sql<{ readonly transferId: string }>`
        SELECT transfer_id AS "transferId" FROM control_plane_transfers WHERE scope_id = ${scope}
      `;
      assert.deepStrictEqual(rows, []);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("preflight refuses a Suite this machine is already moving out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeMachine(alpha);
      const b = yield* makeMachine(beta);
      yield* seedSuite(a);
      yield* linkTo(a.links, b.served, "full-access");
      yield* linkTo(b.links, a.served, "full-access");
      // A move out of this machine is in flight, so another one must not start here.
      yield* b.controlPlane.beginDrain({
        scopeId: scope,
        transferId: "transfer-out",
        peerEnvironmentId: alpha.environmentId,
        expectEpoch: 1,
      });

      const report = yield* b.move.preflight({
        scopeId: scope,
        sourceEnvironmentId: alpha.environmentId,
      });
      assert.deepStrictEqual(
        report.blockers.map((blocker) => blocker.code),
        ["move_in_progress"],
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
