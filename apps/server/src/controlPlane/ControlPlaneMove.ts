/**
 * The target side of a Suite move: the machine taking the Suite drives the source's steps over its
 * link, imports the snapshot, and reports where the move is. The transfer row is the durable
 * intent, so a restart resumes a commit and ends anything earlier, and the force unlock is the
 * human way out when two machines disagree about who owns the Suite.
 */
import {
  type ControlPlaneBlocker,
  type ControlPlaneLease,
  type ControlPlaneMoveDescribe,
  type ControlPlaneMoveToolResult,
  type ControlPlanePeer,
  type ControlPlanePeers,
  type ControlPlanePreflight,
  type ControlPlanePreflightInput,
  type ControlPlaneResolveWaitInput,
  type ControlPlaneScope,
  type ControlPlaneScopeId,
  type ControlPlaneSnapshot,
  type ControlPlaneTransfer,
  type ControlPlaneTransferStatus,
  type ControlPlaneTransplantInput,
  type ControlPlaneTransplantResult,
  ControlPlaneError,
  ControlPlaneMoveToolResult as ControlPlaneMoveToolResultSchema,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  KCODE_CONTROL_PLANE_MOVE_TOOL,
  type OrchestrationV2ThreadHandoff,
  SuiteId,
  ThreadId,
  suiteIdOfScope,
  suiteScopeId,
} from "@kcode/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as ControlPlane from "./ControlPlane.ts";
import * as ControlPlaneChat from "./ControlPlaneChat.ts";
import * as ControlPlaneSource from "./ControlPlaneSource.ts";
import { SuiteSnapshotPayload } from "./SuiteSnapshot.ts";
import * as SuiteSnapshot from "./SuiteSnapshot.ts";

/** How long one call to a linked machine may take before the move treats it as unreachable. */
const PeerTimeout = Context.Reference<Duration.Duration>(
  "kcode/controlPlane/ControlPlaneMove/PeerTimeout",
  { defaultValue: () => Duration.seconds(10) },
);

/**
 * How long one `seal` step waits inside the source for the Suite's chat to go quiet. It stays below
 * `PeerTimeout` so a running turn makes the driver ask again instead of losing the move to a timeout.
 */
export const SealWaitMs = Context.Reference<number>(
  "kcode/controlPlane/ControlPlaneMove/SealWait",
  {
    defaultValue: () => 7_000,
  },
);

const COMMIT_ATTEMPTS = 3;
const COMMIT_RETRY_DELAY = Duration.seconds(2);

/** How long the driver waits before asking the source again about a commit it did not answer. */
const COMMIT_BACKOFF_START = Duration.seconds(5);
const COMMIT_BACKOFF_MAX = Duration.seconds(60);

/** A finished transfer older than this is history, not a move a client should still see. */
const RECENT_TRANSFER = Duration.minutes(10);

const FINISHED_STATUSES = ["done", "failed", "aborted"] as const;

const FORCE_UNLOCKED = "Force unlocked";
const RESTARTED = "Interrupted by a restart";

/** A move is driven by a person's client here, so it carries no narrower agent modes. */
const MOVE_LIMITS: PeerMcpClient.PeerCallLimits = {
  runtimeMode: "full-access",
  interactionMode: "default",
};

/** One step of a move, as it travels to the source over the move tool. */
type MoveStep =
  | { readonly action: "describe" }
  | {
      readonly action: "prepare";
      readonly scopeId: ControlPlaneScopeId;
      readonly transferId: string;
      readonly expectEpoch: number;
    }
  | {
      readonly action: "seal";
      readonly scopeId: ControlPlaneScopeId;
      readonly transferId: string;
      readonly waitMs: number;
    }
  | {
      readonly action: "export" | "abort" | "move_now";
      readonly scopeId: ControlPlaneScopeId;
      readonly transferId: string;
    }
  | {
      readonly action: "commit";
      readonly scopeId: ControlPlaneScopeId;
      readonly transferId: string;
      readonly newEpoch: number;
    }
  | {
      readonly action: "announce";
      readonly scopeId: ControlPlaneScopeId;
      readonly epoch: number;
      readonly ownerEnvironmentId: EnvironmentId;
      readonly state: "active";
    };

/** What this machine can do with a link before any move step is called over it. */
type LinkState =
  | { readonly type: "no_link" }
  | { readonly type: "limited_link" }
  | {
      readonly type: "unreachable";
      readonly message: string;
      /** The stored link is full access; only the peer did not answer over it. */
      readonly fullAccess: boolean;
    }
  | {
      readonly type: "resolved";
      readonly capabilities: ExecutionEnvironmentCapabilities;
    };

/** What one driver run decided about the source's commit. */
type CommitOutcome =
  | { readonly type: "committed" }
  | { readonly type: "refused"; readonly message: string }
  | { readonly type: "unknown" };

export class ControlPlaneMove extends Context.Service<
  ControlPlaneMove,
  {
    /** Every local Suite with its lease, epochs and the move this machine is driving. */
    readonly snapshot: Effect.Effect<ControlPlaneSnapshot>;
    /** The snapshot now, then again on every lease or transfer change. */
    readonly snapshots: Stream.Stream<ControlPlaneSnapshot>;
    /** Every linked machine, what it can do, and the Suites it owns. */
    readonly describePeers: Effect.Effect<ControlPlanePeers>;
    /** Why a move of a Suite onto this machine would fail, named so a client can offer the fix. */
    readonly preflight: (
      input: ControlPlanePreflightInput,
    ) => Effect.Effect<ControlPlanePreflight, ControlPlaneError>;
    /** Starts taking the Suite here and answers the transfer's id; the move runs to completion. */
    readonly transplantHere: (
      input: ControlPlaneTransplantInput,
    ) => Effect.Effect<ControlPlaneTransplantResult, ControlPlaneError>;
    /** A person answers a waiting move: keep the Suite where it is, or stop the turn holding it. */
    readonly resolveWait: (
      input: ControlPlaneResolveWaitInput,
    ) => Effect.Effect<void, ControlPlaneError>;
    /** The human-only escape hatch: keep the Suite here at an epoch above every claim. */
    readonly forceUnlock: (input: {
      readonly scopeId: ControlPlaneScopeId;
    }) => Effect.Effect<ControlPlaneLease, ControlPlaneError>;
  }
>()("kcode/controlPlane/ControlPlaneMove") {}

const moveError = (
  reason: ControlPlaneError["reason"],
  message: string,
  scopeId?: ControlPlaneScopeId,
) => new ControlPlaneError({ reason, message, ...(scopeId === undefined ? {} : { scopeId }) });

interface SuiteRow {
  readonly suiteId: string;
  readonly title: string;
  readonly color: string;
  readonly icon: string | null;
}

interface TransferRow {
  readonly transferId: string;
  readonly scopeId: string;
  readonly sourceEnvironmentId: string;
  readonly expectedEpoch: number;
  readonly status: ControlPlaneTransferStatus;
  readonly error: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const TRANSFER_COLUMNS = `
  transfer_id AS "transferId", scope_id AS "scopeId",
  source_environment_id AS "sourceEnvironmentId", expected_epoch AS "expectedEpoch",
  status, error, created_at AS "createdAt", updated_at AS "updatedAt"
`;

const toTransfer = (row: TransferRow): ControlPlaneTransfer => ({
  transferId: row.transferId,
  scopeId: row.scopeId as ControlPlaneScopeId,
  sourceEnvironmentId: row.sourceEnvironmentId as EnvironmentId,
  status: row.status,
  error: row.error,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const scopeOf = (row: TransferRow) => row.scopeId as ControlPlaneScopeId;
const sourceOf = (row: TransferRow) => row.sourceEnvironmentId as EnvironmentId;

const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSnapshot = Schema.decodeUnknownEffect(SuiteSnapshotPayload);
const isControlPlaneError = Schema.is(ControlPlaneError);

const without = <K, V>(map: ReadonlyMap<K, V>, key: K): Map<K, V> => {
  const next = new Map(map);
  next.delete(key);
  return next;
};

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const chat = yield* ControlPlaneChat.ControlPlaneChat;
  const suites = yield* SuiteSnapshot.SuiteSnapshot;
  const suiteService = yield* SuiteService.SuiteService;
  const source = yield* ControlPlaneSource.ControlPlaneSource;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const random = yield* SecureRandom.SecureRandom;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const here = yield* environment.getEnvironmentId;
  const peerTimeout = yield* PeerTimeout;
  const sealWaitMs = yield* SealWaitMs;
  // Subscribers re-read the snapshot, so only the newest dirty signal matters.
  const transferChanges = yield* PubSub.sliding<void>(1);
  // Drivers outlive the client that asked, so they belong to the layer's scope, not a request's.
  const runtimeScope = yield* Effect.scope;
  const drivers = yield* Ref.make(new Map<string, Fiber.Fiber<void, never>>());

  const notifyTransfer = PubSub.publish(transferChanges, undefined).pipe(Effect.asVoid);
  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // A local store failure is this machine's own problem, so it kills the fiber rather than
  // arriving as a move reason a caller would retry.
  const store = <A>(effect: Effect.Effect<A, SqlError.SqlError>): Effect.Effect<A, never> =>
    Effect.orDie(effect);

  const recentTransfer = (scopeId: ControlPlaneScopeId, recentSince: string) =>
    store(sql<TransferRow>`
      SELECT ${sql.literal(TRANSFER_COLUMNS)}
      FROM control_plane_transfers
      WHERE scope_id = ${scopeId}
        AND (status NOT IN ${sql.in(FINISHED_STATUSES)} OR updated_at >= ${recentSince})
      ORDER BY updated_at DESC, rowid DESC
      LIMIT 1
    `);

  const unfinishedTransfer = (scopeId: ControlPlaneScopeId) =>
    store(sql<TransferRow>`
      SELECT ${sql.literal(TRANSFER_COLUMNS)}
      FROM control_plane_transfers
      WHERE scope_id = ${scopeId}
        AND status NOT IN ${sql.in(FINISHED_STATUSES)}
      ORDER BY updated_at DESC, rowid DESC
      LIMIT 1
    `);

  const transferring = store(sql<TransferRow>`
    SELECT ${sql.literal(TRANSFER_COLUMNS)}
    FROM control_plane_transfers
    WHERE status NOT IN ${sql.in(FINISHED_STATUSES)}
    ORDER BY updated_at
  `);

  const setTransferStatus = Effect.fn("ControlPlaneMove.setTransferStatus")(function* (
    transferId: string,
    status: ControlPlaneTransferStatus,
    error?: string,
  ) {
    const now = yield* nowIso;
    yield* store(sql`
      UPDATE control_plane_transfers
      SET status = ${status}, error = ${error ?? null}, updated_at = ${now}
      WHERE transfer_id = ${transferId}
    `);
    yield* notifyTransfer;
  });

  const snapshot = Effect.gen(function* () {
    const now = yield* DateTime.now;
    const recentSince = DateTime.formatIso(DateTime.subtractDuration(now, RECENT_TRANSFER));
    const rows = yield* store(sql<SuiteRow>`
      SELECT suite_id AS "suiteId", title, color, icon
      FROM suites
      ORDER BY created_at DESC, rowid DESC
    `);
    const scopes: Array<ControlPlaneScope> = [];
    const listed = new Set<string>();
    const addScope = Effect.fnUntraced(function* (
      scopeId: ControlPlaneScopeId,
      suite: SuiteRow | undefined,
    ) {
      // Reading never adopts: a Suite without a lease row is this machine's, active at epoch 1, and
      // `adoptLocalSuites` or Suite create is what writes the row.
      const transfer = (yield* recentTransfer(scopeId, recentSince))[0];
      // A scope with no Suite row is only the move in flight; once that ends, so does the entry.
      if (suite === undefined && transfer === undefined) return;
      const stored = yield* controlPlane.get(scopeId);
      if (Option.isNone(stored) && suite === undefined) return;
      const lease = Option.getOrElse(stored, () =>
        ControlPlane.adoptedLease(scopeId, here, DateTime.formatIso(now)),
      );
      listed.add(scopeId);
      scopes.push({
        scopeId,
        suiteId: suite?.suiteId ?? suiteIdOfScope(scopeId),
        // A Suite on its way here has no row yet, so its name arrives with it.
        title: suite?.title ?? "",
        ...(suite === undefined ? {} : { color: suite.color, icon: suite.icon }),
        lease,
        epochs: yield* controlPlane.epochs(scopeId),
        incomingTransfer: transfer === undefined ? null : toTransfer(transfer),
      });
    });
    for (const row of rows) {
      yield* addScope(suiteScopeId(row.suiteId), row);
    }
    // A move in flight is a scope here before its rows are: the client has to see it to answer.
    for (const lease of yield* controlPlane.list) {
      if (listed.has(lease.scopeId) || suiteIdOfScope(lease.scopeId) === null) continue;
      yield* addScope(lease.scopeId, undefined);
    }
    return {
      environmentId: here,
      scopes,
      // A leased scope names its owner by id, which the other machine's client cannot resolve
      // without asking every peer, so the stored link names travel with the lease.
      machines: yield* links.names.pipe(Effect.orElseSucceed(() => [])),
    };
  }).pipe(Effect.withSpan("ControlPlaneMove.snapshot"));

  const snapshots: Stream.Stream<ControlPlaneSnapshot> = Stream.unwrap(
    Effect.gen(function* () {
      // Subscribed before the first read, so a move that ends now is not read as still running.
      const transfers = yield* PubSub.subscribe(transferChanges);
      const initial = yield* snapshot;
      const changed = Stream.merge(Stream.fromSubscription(transfers), controlPlane.changes).pipe(
        Stream.mapEffect(() => snapshot),
      );
      return Stream.concat(Stream.succeed(initial), changed);
    }),
  );

  /** One step over the link, with the source's own refusal turned into this machine's failure. */
  const step = (
    environmentId: EnvironmentId,
    args: MoveStep,
  ): Effect.Effect<ControlPlaneMoveToolResult, ControlPlaneError> => {
    const scopeId = "scopeId" in args ? args.scopeId : undefined;
    return peers
      .call({
        environmentId,
        tool: KCODE_CONTROL_PLANE_MOVE_TOOL,
        arguments: { ...args, callerEnvironmentId: here },
        limits: MOVE_LIMITS,
        success: ControlPlaneMoveToolResultSchema,
      })
      .pipe(
        Effect.timeoutOption(peerTimeout),
        Effect.flatMap(
          Option.match({
            onNone: () =>
              Effect.fail(
                moveError(
                  "peer_unavailable",
                  `${environmentId} did not answer, so the move stopped.`,
                  scopeId,
                ),
              ),
            onSome: Effect.succeed,
          }),
        ),
        Effect.catchTags({
          OrchestratorMcpFailure: (cause) =>
            Effect.fail(moveError("peer_unavailable", cause.message, scopeId)),
        }),
        Effect.filterOrFail(
          (result: ControlPlaneMoveToolResult) => result.error === undefined,
          (result: ControlPlaneMoveToolResult) =>
            moveError(
              result.error?.reason ?? "peer_unavailable",
              result.error?.message ?? "The move stopped there.",
              scopeId,
            ),
        ),
      );
  };

  const labelOf = (environmentId: EnvironmentId) =>
    links.get(environmentId).pipe(
      Effect.map(
        Option.match({
          onNone: () => String(environmentId),
          onSome: (link) => (link.label === "" ? String(environmentId) : link.label),
        }),
      ),
      Effect.orElseSucceed(() => String(environmentId)),
    );

  /** Whether this machine may drive a move over the link, and what the peer says it can do. */
  const linkStateOf = (environmentId: EnvironmentId): Effect.Effect<LinkState> =>
    links.get(environmentId).pipe(
      Effect.flatMap((link) => {
        if (Option.isNone(link)) return Effect.succeed<LinkState>({ type: "no_link" });
        if (link.value.access !== "full-access") {
          return Effect.succeed<LinkState>({ type: "limited_link" });
        }
        return links.resolve(environmentId).pipe(
          Effect.timeoutOption(peerTimeout),
          Effect.map(
            Option.match({
              onNone: (): LinkState => ({
                type: "unreachable",
                message: `${environmentId} did not answer in time.`,
                fullAccess: true,
              }),
              onSome: (resolved): LinkState => ({
                type: "resolved",
                capabilities: resolved.capabilities,
              }),
            }),
          ),
          Effect.catch((cause) =>
            Effect.succeed<LinkState>({
              type: "unreachable",
              message: cause.message,
              fullAccess: true,
            }),
          ),
        );
      }),
      // The link store itself failed, so what it holds is unknown here.
      Effect.catch((cause) =>
        Effect.succeed<LinkState>({
          type: "unreachable",
          message: cause.message,
          fullAccess: false,
        }),
      ),
    );

  const describeOf = (environmentId: EnvironmentId) =>
    step(environmentId, { action: "describe" }).pipe(
      Effect.map((result) => result.describe ?? null),
    );

  const describePeers: ControlPlaneMove["Service"]["describePeers"] = Effect.gen(function* () {
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    const listed = yield* Effect.forEach(
      names,
      (name): Effect.Effect<ControlPlanePeer> =>
        Effect.gen(function* () {
          const peer: ControlPlanePeer = {
            environmentId: name.environmentId,
            label: name.label,
            reachable: false,
            serverVersion: null,
            controlPlane: false,
            // A link that is not full access is not offered at all, so this stays false with it.
            linkHereFullAccess: false,
            linkBackFullAccess: null,
            scopes: [],
            error: null,
          };
          const state = yield* linkStateOf(name.environmentId);
          if (state.type === "no_link") return peer;
          if (state.type === "limited_link") return peer;
          if (state.type === "unreachable") {
            return { ...peer, linkHereFullAccess: state.fullAccess, error: state.message };
          }
          const reachable = { ...peer, reachable: true, linkHereFullAccess: true };
          if (state.capabilities.controlPlane !== true) return reachable;
          const described = yield* Effect.result(describeOf(name.environmentId));
          if (described._tag === "Failure" || described.success === null) {
            return {
              ...reachable,
              controlPlane: true,
              error:
                described._tag === "Failure"
                  ? described.failure.message
                  : `${name.environmentId} did not say which Suites it owns.`,
            };
          }
          return {
            ...reachable,
            controlPlane: true,
            serverVersion: described.success.serverVersion,
            scopes: described.success.scopes,
            linkBackFullAccess: described.success.fullAccessLinkTo.includes(here),
          };
        }),
      { concurrency: "unbounded" },
    );
    return { peers: listed };
  }).pipe(Effect.withSpan("ControlPlaneMove.describePeers"));

  const memberEnvironmentIds = (suiteId: string) =>
    store(sql<{ readonly environmentId: string }>`
      SELECT DISTINCT environment_id AS "environmentId"
      FROM suite_threads
      WHERE suite_id = ${suiteId}
    `);

  const preflight: ControlPlaneMove["Service"]["preflight"] = Effect.fn(
    "ControlPlaneMove.preflight",
  )(function* (input) {
    const { scopeId, sourceEnvironmentId } = input;
    const blockers: Array<ControlPlaneBlocker> = [];
    const warnings: Array<string> = [];
    const block = (
      code: ControlPlaneBlocker["code"],
      message: string,
      environmentId?: EnvironmentId,
    ) =>
      blockers.push({
        code,
        message,
        ...(environmentId === undefined ? {} : { environmentId }),
      });

    const lease = yield* controlPlane.get(scopeId);
    // A move this machine accepted or started holds the lease until it ends, in either direction.
    if (
      Option.isSome(lease) &&
      (lease.value.state === "draining" ||
        lease.value.state === "sealed" ||
        lease.value.transferId !== null)
    ) {
      block("move_in_progress", "This machine is already moving that Suite.");
    } else if (
      Option.isSome(lease) &&
      lease.value.state === "active" &&
      lease.value.ownerEnvironmentId === here
    ) {
      block("already_owner", "This machine already owns that Suite.");
    }
    if ((yield* unfinishedTransfer(scopeId))[0] !== undefined) {
      block("move_in_progress", "This machine is already taking that Suite.");
    }

    let described: ControlPlaneMoveDescribe | null = null;
    const state = yield* linkStateOf(sourceEnvironmentId);
    if (state.type === "no_link") {
      block(
        "no_link",
        `Link ${sourceEnvironmentId} here with full access before moving its Suite.`,
        sourceEnvironmentId,
      );
    } else if (state.type === "limited_link") {
      block(
        "link_not_full_access",
        `The link to ${sourceEnvironmentId} is not full access, so its Suite cannot move here.`,
        sourceEnvironmentId,
      );
    } else if (state.type === "unreachable") {
      block("peer_unreachable", state.message, sourceEnvironmentId);
    } else if (state.capabilities.controlPlane !== true) {
      block(
        "peer_old_build",
        `${sourceEnvironmentId} runs a build that cannot move Suites. Update it first.`,
        sourceEnvironmentId,
      );
    } else {
      const result = yield* Effect.result(describeOf(sourceEnvironmentId));
      if (result._tag === "Failure" || result.success === null) {
        block(
          "peer_unreachable",
          result._tag === "Failure"
            ? result.failure.message
            : `${sourceEnvironmentId} did not say which Suites it owns.`,
          sourceEnvironmentId,
        );
      } else if (!result.success.fullAccessLinkTo.includes(here)) {
        block(
          "no_link_back",
          `${sourceEnvironmentId} has no full-access link back here, so it could not reach this machine after the move.`,
          sourceEnvironmentId,
        );
      } else {
        described = result.success;
        const remote = described.scopes.find((scope) => scope.scopeId === scopeId);
        if (remote === undefined) {
          block("not_found", `${sourceEnvironmentId} has no such Suite.`, sourceEnvironmentId);
        } else if (remote.lease.state === "draining" || remote.lease.state === "sealed") {
          block(
            "move_in_progress",
            `${sourceEnvironmentId} is already moving that Suite.`,
            sourceEnvironmentId,
          );
        }
      }
    }

    const suiteId = suiteIdOfScope(scopeId);
    const members = suiteId === null ? [] : yield* memberEnvironmentIds(suiteId);
    if (members.length === 0) {
      warnings.push(
        "This machine has no copy of the Suite, so the machines its threads run on were not checked.",
      );
    }
    for (const member of members.map((row) => row.environmentId as EnvironmentId)) {
      if (member === here || member === sourceEnvironmentId) continue;
      const memberState = yield* linkStateOf(member);
      if (memberState.type !== "resolved") {
        block(
          "member_no_link",
          `A thread in this Suite runs on ${member}, which this machine cannot reach over a full-access link.`,
          member,
        );
      } else if (memberState.capabilities.controlPlane !== true) {
        block(
          "member_old_build",
          `${member}, where a thread in this Suite runs, cannot follow a Suite move. Update it first.`,
          member,
        );
      }
    }

    const remote =
      described === null ? undefined : described.scopes.find((scope) => scope.scopeId === scopeId);
    return {
      scopeId,
      sourceEnvironmentId,
      ok: blockers.length === 0,
      blockers,
      warnings,
      // Only the source knows before the move starts, and it says so only while it drains.
      runningTurn: remote?.lease.state === "draining",
    };
  });

  const stopDriver = (scopeId: ControlPlaneScopeId) =>
    Ref.modify(drivers, (current) => {
      const fiber = current.get(scopeId);
      if (fiber === undefined) return [undefined, current] as const;
      return [fiber, without(current, scopeId)] as const;
    }).pipe(
      Effect.flatMap((fiber) => (fiber === undefined ? Effect.void : Fiber.interrupt(fiber))),
      Effect.asVoid,
    );

  const setChatHandoffQuietly = (
    threadId: ThreadId | null,
    next: OrchestrationV2ThreadHandoff | null,
    stepName: string,
    key: string,
  ) =>
    threadId === null
      ? Effect.void
      : chat.setChatHandoff(threadId, next, stepName, key).pipe(Effect.ignoreCause({ log: true }));

  /**
   * The Suite list is read from a published snapshot, and a move changes its rows behind the
   * service's back, so clients would keep a stale list until the next Suite write without this.
   */
  const publishSuites = suiteService.refresh.pipe(Effect.ignoreCause({ log: true }));

  const coordinatorThreadOf = (scopeId: ControlPlaneScopeId) => {
    const suiteId = suiteIdOfScope(scopeId);
    return suiteId === null
      ? Effect.succeed<ThreadId | null>(null)
      : chat.coordinatorThreadOf(SuiteId.make(suiteId)).pipe(Effect.orElseSucceed(() => null));
  };

  /** The commit landed there: this machine takes the Suite over and finishes, whoever got here. */
  const finishCommitted = Effect.fnUntraced(function* (transfer: TransferRow) {
    const scopeId = scopeOf(transfer);
    yield* controlPlane.activate({
      scopeId,
      epoch: transfer.expectedEpoch + 1,
      previousOwnerEnvironmentId: sourceOf(transfer),
    });
    yield* publishSuites;
    yield* setChatHandoffQuietly(
      yield* coordinatorThreadOf(scopeId),
      null,
      "activate",
      transfer.transferId,
    );
    yield* setTransferStatus(transfer.transferId, "done");
  });

  /**
   * Drops the provider sessions this machine had for the chat: they name processes and files here,
   * so the chat's next turn must open a session of its own where the Suite now lives.
   */
  const forgetProviderSessions = Effect.fn("ControlPlaneMove.forgetProviderSessions")(
    function* (threadId: ThreadId) {
      yield* sql`DELETE FROM orchestration_v2_projection_provider_turns WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_provider_threads WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_provider_sessions WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_provider_session_bindings WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM orchestration_v2_projection_run_attempts WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM provider_transcript_entries WHERE thread_id = ${threadId}`;
      yield* sql`DELETE FROM provider_transcripts WHERE thread_id = ${threadId}`;
      const rows = yield* sql<{ readonly payloadJson: string }>`
        SELECT payload_json AS "payloadJson"
        FROM orchestration_v2_projection_threads
        WHERE thread_id = ${threadId}
      `;
      const stored = rows[0]?.payloadJson;
      if (stored === undefined) return;
      const decoded = yield* decodeJson(stored);
      if (decoded === null || typeof decoded !== "object" || Array.isArray(decoded)) return;
      const payloadJson = yield* encodeJson({
        ...(decoded as Record<string, unknown>),
        activeProviderThreadId: null,
      });
      yield* sql`
        UPDATE orchestration_v2_projection_threads
        SET active_provider_thread_id = NULL, payload_json = ${payloadJson}
        WHERE thread_id = ${threadId}
      `;
    },
    (effect) =>
      effect.pipe(
        Effect.mapError(() =>
          moveError("import_failed", "This machine could not clear its own chat sessions."),
        ),
      ),
  );

  /** Ends a move the target could not finish, so the source keeps the Suite. */
  const abortMove = Effect.fnUntraced(function* (transfer: TransferRow, message: string) {
    const aborted = yield* Effect.result(
      step(sourceOf(transfer), {
        action: "abort",
        scopeId: scopeOf(transfer),
        transferId: transfer.transferId,
      }),
    );
    if (aborted._tag === "Failure") {
      yield* Effect.logWarning("control-plane.move-abort-unreached", {
        scopeId: transfer.scopeId,
        transferId: transfer.transferId,
        message: aborted.failure.message,
      });
    }
    yield* setTransferStatus(transfer.transferId, "failed", message);
  });

  const sealUntilFrozen = Effect.fnUntraced(function* (transfer: TransferRow) {
    // Each call waits inside the source, so this loop adds no wait of its own.
    const loop = Effect.fnUntraced(function* (): Effect.fn.Return<
      "sealed" | "aborted",
      ControlPlaneError
    > {
      const sealed = yield* step(sourceOf(transfer), {
        action: "seal",
        scopeId: scopeOf(transfer),
        transferId: transfer.transferId,
        waitMs: sealWaitMs,
      });
      if (sealed.aborted === true) return "aborted";
      if (sealed.sealed === true) return "sealed";
      yield* setTransferStatus(transfer.transferId, "waiting_for_turn");
      return yield* loop();
    });
    return yield* loop();
  });

  const commitMove = Effect.fnUntraced(function* (
    transfer: TransferRow,
  ): Effect.fn.Return<CommitOutcome, never, never> {
    for (let attempt = 1; attempt <= COMMIT_ATTEMPTS; attempt++) {
      const called = yield* Effect.result(
        peers.call({
          environmentId: sourceOf(transfer),
          tool: KCODE_CONTROL_PLANE_MOVE_TOOL,
          arguments: {
            action: "commit",
            callerEnvironmentId: here,
            scopeId: scopeOf(transfer),
            transferId: transfer.transferId,
            newEpoch: transfer.expectedEpoch + 1,
          },
          limits: MOVE_LIMITS,
          success: ControlPlaneMoveToolResultSchema,
        }),
      );
      if (called._tag === "Success") {
        return called.success.error === undefined
          ? { type: "committed" }
          : { type: "refused", message: called.success.error.message };
      }
      // The call may still have committed, so the row stays committing for the startup pass.
      yield* Effect.logWarning("control-plane.move-commit-unreached", {
        scopeId: transfer.scopeId,
        transferId: transfer.transferId,
        attempt,
        message: called.failure.message,
      });
      if (attempt === COMMIT_ATTEMPTS) return { type: "unknown" };
      yield* Effect.sleep(COMMIT_RETRY_DELAY);
    }
    return { type: "unknown" };
  });

  /**
   * A commit whose answer was lost stays `committing`: the move already left the source, so the
   * driver keeps asking with a capped backoff until it hears back rather than waiting for a restart.
   */
  const commitToCompletion = Effect.fnUntraced(function* (
    transfer: TransferRow,
  ): Effect.fn.Return<CommitOutcome, never, never> {
    let backoff = COMMIT_BACKOFF_START;
    for (;;) {
      const outcome = yield* commitMove(transfer);
      if (outcome.type !== "unknown") return outcome;
      yield* Effect.sleep(backoff);
      backoff = Duration.min(Duration.times(backoff, 2), COMMIT_BACKOFF_MAX);
    }
  });

  const driver = Effect.fn("ControlPlaneMove.driver")(function* (transfer: TransferRow) {
    const scopeId = scopeOf(transfer);
    const sourceEnvironmentId = sourceOf(transfer);

    // Everything up to the commit leaves the source the owner, so a failure here is undone there.
    const moved = yield* Effect.result(
      Effect.gen(function* () {
        const prepared = yield* step(sourceEnvironmentId, {
          action: "prepare",
          scopeId,
          transferId: transfer.transferId,
          expectEpoch: transfer.expectedEpoch,
        });
        yield* setTransferStatus(
          transfer.transferId,
          prepared.runningTurn === true ? "waiting_for_turn" : "sealing",
        );

        const frozen = yield* sealUntilFrozen(transfer);
        if (frozen === "aborted") return { type: "aborted" } as const;

        yield* setTransferStatus(transfer.transferId, "exporting");
        const exported = yield* step(sourceEnvironmentId, {
          action: "export",
          scopeId,
          transferId: transfer.transferId,
        });
        const payload = yield* decodeSnapshot(exported.snapshot).pipe(
          Effect.mapError(() =>
            moveError(
              "import_failed",
              "This machine could not read the Suite it was sent.",
              scopeId,
            ),
          ),
        );

        yield* setTransferStatus(transfer.transferId, "importing");
        yield* controlPlane.installStandby({
          scopeId,
          epoch: transfer.expectedEpoch,
          ownerEnvironmentId: sourceEnvironmentId,
        });
        const label = yield* labelOf(sourceEnvironmentId);
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* suites.importSuite(payload, {
                chatHandoff: {
                  state: "departed",
                  handoffId: transfer.transferId,
                  environmentId: sourceEnvironmentId,
                  label,
                  threadId: payload.coordinatorThreadId,
                },
              });
              yield* forgetProviderSessions(payload.coordinatorThreadId);
            }),
          )
          .pipe(
            Effect.mapError((cause) =>
              isControlPlaneError(cause)
                ? cause
                : moveError(
                    "import_failed",
                    cause.message.length > 0
                      ? cause.message
                      : "This machine could not store the Suite it was sent.",
                    scopeId,
                  ),
            ),
          );
        // A machine that never made a Suite has no Suites project, and the chat that arrived names
        // it: without the row here, every turn on this machine fails to resolve the project.
        yield* suiteService.ensureSuitesProject;
        yield* publishSuites;
        return { type: "imported" } as const;
      }),
    );

    if (moved._tag === "Failure") {
      yield* abortMove(transfer, moved.failure.message);
      return;
    }
    if (moved.success.type === "aborted") {
      yield* setTransferStatus(transfer.transferId, "aborted");
      return;
    }

    // Committing is the point of no return: a failure after this call is retried, never undone.
    yield* setTransferStatus(transfer.transferId, "committing");
    const outcome = yield* commitToCompletion(transfer);
    if (outcome.type === "refused") {
      yield* setTransferStatus(transfer.transferId, "failed", outcome.message);
      return;
    }

    yield* finishCommitted(transfer);
  });

  /**
   * Forks a move's work in the layer's scope and tracks it by scope, so a force unlock or a
   * keep-it-here stops it. The entry belongs to this work only while it is the newest one, so a
   * replaced driver cannot clear its successor's entry on the way out.
   */
  const startTracked = Effect.fnUntraced(function* (
    transfer: TransferRow,
    work: Effect.Effect<void, ControlPlaneError>,
  ) {
    const scopeId = scopeOf(transfer);
    // One driver per scope: a replaced one is stopped before the next is forked.
    yield* stopDriver(scopeId);
    const self = yield* Ref.make<Fiber.Fiber<void, never> | null>(null);
    const fiber = yield* Effect.forkIn(
      work.pipe(
        Effect.catchCause((cause) =>
          Effect.logError("control-plane.move-driver-failed", {
            scopeId: transfer.scopeId,
            transferId: transfer.transferId,
            cause,
          }),
        ),
        Effect.ensuring(
          Effect.flatMap(Ref.get(self), (mine) =>
            mine === null
              ? Effect.void
              : Ref.update(drivers, (current) =>
                  current.get(scopeId) === mine ? without(current, scopeId) : current,
                ),
          ),
        ),
      ),
      runtimeScope,
    );
    yield* Ref.set(self, fiber);
    yield* Ref.update(drivers, (current) => new Map(current).set(scopeId, fiber));
  });

  const startDriver = (transfer: TransferRow) => startTracked(transfer, driver(transfer));

  const insertTransfer = Effect.fn("ControlPlaneMove.insertTransfer")(function* (input: {
    readonly transferId: string;
    readonly scopeId: ControlPlaneScopeId;
    readonly sourceEnvironmentId: EnvironmentId;
    readonly expectedEpoch: number;
  }) {
    const at = yield* nowIso;
    yield* store(sql`
        INSERT INTO control_plane_transfers (
          transfer_id, scope_id, source_environment_id, expected_epoch, status, error,
          created_at, updated_at
        ) VALUES (
          ${input.transferId}, ${input.scopeId}, ${input.sourceEnvironmentId},
          ${input.expectedEpoch}, 'preparing', NULL, ${at}, ${at}
        )
      `);
    yield* notifyTransfer;
    return {
      ...input,
      status: "preparing" as const,
      error: null,
      createdAt: at,
      updatedAt: at,
    };
  });

  const transplantHere: ControlPlaneMove["Service"]["transplantHere"] = Effect.fn(
    "ControlPlaneMove.transplantHere",
  )(function* (input) {
    const report = yield* preflight(input);
    if (!report.ok) {
      return yield* moveError(
        "preflight_failed",
        report.blockers.map((blocker) => blocker.message).join(" "),
        input.scopeId,
      );
    }
    const described = yield* describeOf(input.sourceEnvironmentId);
    const remote = described?.scopes.find((scope) => scope.scopeId === input.scopeId);
    if (remote === undefined) {
      return yield* moveError(
        "not_found",
        `${input.sourceEnvironmentId} has no such Suite.`,
        input.scopeId,
      );
    }
    // The source still owns the Suite until it commits, so the scope is its standby here at once;
    // that is also what a client subscribes to while the move runs. The lease comes before the
    // transfer row, so a refused install leaves no `preparing` row to block the next move.
    yield* controlPlane.installStandby({
      scopeId: input.scopeId,
      epoch: remote.lease.epoch,
      ownerEnvironmentId: input.sourceEnvironmentId,
    });
    const transfer = yield* insertTransfer({
      transferId: (yield* random.uuidV4()).replaceAll("-", ""),
      scopeId: input.scopeId,
      sourceEnvironmentId: input.sourceEnvironmentId,
      expectedEpoch: remote.lease.epoch,
    });
    yield* startDriver(transfer);
    return { transferId: transfer.transferId };
  });

  const resolveWait: ControlPlaneMove["Service"]["resolveWait"] = Effect.fn(
    "ControlPlaneMove.resolveWait",
  )(function* (input) {
    const lease = yield* controlPlane.get(input.scopeId);
    if (
      Option.isSome(lease) &&
      lease.value.ownerEnvironmentId === here &&
      lease.value.state === "draining"
    ) {
      // The Suite is still this machine's: a person decided to keep it or to stop the turn.
      const result =
        input.action === "keep_here"
          ? yield* source.abortLocally(input.scopeId)
          : yield* source.moveNowLocally(input.scopeId);
      if (result.error !== undefined) {
        return yield* moveError(result.error.reason, result.error.message, input.scopeId);
      }
      return;
    }

    const transfer = (yield* unfinishedTransfer(input.scopeId))[0];
    if (transfer === undefined) {
      return yield* moveError(
        "not_found",
        `"${input.scopeId}" is not moving onto this machine or off it.`,
        input.scopeId,
      );
    }
    if (input.action === "move_now") {
      const moved = yield* step(sourceOf(transfer), {
        action: "move_now",
        scopeId: input.scopeId,
        transferId: transfer.transferId,
      });
      if (moved.error !== undefined) {
        return yield* moveError(moved.error.reason, moved.error.message, input.scopeId);
      }
      return;
    }

    if (input.action === "keep_here") {
      // The commit already landed there: keeping it here would leave nobody owning the Suite.
      if (transfer.status === "committing") {
        return yield* moveError(
          "move_in_progress",
          `"${input.scopeId}" already moved to this machine and has to finish arriving.`,
          input.scopeId,
        );
      }
      yield* stopDriver(input.scopeId);
      const aborted = yield* Effect.result(
        step(sourceOf(transfer), {
          action: "abort",
          scopeId: input.scopeId,
          transferId: transfer.transferId,
        }),
      );
      if (
        aborted._tag === "Failure" &&
        (aborted.failure.reason === "stale_epoch" || aborted.failure.reason === "transfer_aborted")
      ) {
        // The source answered that the Suite is no longer its sealed one, which means the commit
        // that this machine's driver lost the answer to already landed: finish the move instead.
        yield* finishCommitted(transfer);
        return;
      }
      if (aborted._tag === "Failure") {
        // The source's watchdog takes an unreachable target's move back on its own.
        yield* Effect.logWarning("control-plane.move-keep-here-unreached", {
          scopeId: input.scopeId,
          transferId: transfer.transferId,
          message: aborted.failure.message,
        });
      }
      yield* setTransferStatus(transfer.transferId, "aborted");
    }
  });

  const announceTo = (environmentId: EnvironmentId, scopeId: ControlPlaneScopeId, epoch: number) =>
    step(environmentId, {
      action: "announce",
      scopeId,
      epoch,
      ownerEnvironmentId: here,
      state: "active",
    }).pipe(
      Effect.tapError((cause) =>
        Effect.logDebug("control-plane.announce-unreached", { environmentId, scopeId, cause }),
      ),
      // A peer that is unreachable cannot stand in the way of the claim.
      Effect.orElseSucceed(() => null),
    );

  /**
   * A peer that answered the announcement with its own active claim at this epoch or above is the
   * current owner, and it wins: this machine steps down to it rather than writing a second active
   * copy. A standby claim is not ownership, so it never stands in the way.
   */
  const standingClaim = (
    answers: ReadonlyArray<ControlPlaneMoveToolResult | null>,
    lease: ControlPlaneLease,
  ): ControlPlaneLease | undefined => {
    for (const answer of answers) {
      const claim = answer?.lease;
      if (claim === undefined || answer?.steppedDown === true) continue;
      if (claim.ownerEnvironmentId === here || claim.state === "standby") continue;
      if (claim.epoch >= lease.epoch) return claim;
    }
    return undefined;
  };

  const forceUnlock: ControlPlaneMove["Service"]["forceUnlock"] = Effect.fn(
    "ControlPlaneMove.forceUnlock",
  )(function* (input) {
    // Every machine that can hold a claim has to hear about it, or it keeps writing the Suite. One
    // pass asks each of them what it holds, so the new epoch is above their claims too, and then
    // carries the announcement they have to answer.
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    const reachable = yield* Effect.forEach(
      names,
      (name) =>
        linkStateOf(name.environmentId).pipe(
          Effect.flatMap((state) =>
            state.type === "resolved" && state.capabilities.controlPlane === true
              ? Effect.succeed(name.environmentId)
              : Effect.succeed<EnvironmentId | null>(null),
          ),
        ),
      { concurrency: "unbounded" },
    ).pipe(Effect.map((list) => list.filter((id): id is EnvironmentId => id !== null)));
    const peerEpochs = yield* Effect.forEach(
      reachable,
      (environmentId) =>
        describeOf(environmentId).pipe(
          Effect.map(
            (described) =>
              described?.scopes.find((scope) => scope.scopeId === input.scopeId)?.lease.epoch ?? 0,
          ),
          Effect.orElseSucceed(() => 0),
        ),
      { concurrency: "unbounded" },
    );
    const lease = yield* controlPlane.breakGlass(input.scopeId, Math.max(0, ...peerEpochs));
    yield* stopDriver(input.scopeId);
    for (const transfer of yield* transferring) {
      if (transfer.scopeId !== input.scopeId) continue;
      yield* setTransferStatus(transfer.transferId, "failed", FORCE_UNLOCKED);
    }
    yield* setChatHandoffQuietly(
      yield* coordinatorThreadOf(input.scopeId),
      null,
      "force-unlock",
      `force-unlock:${lease.epoch}`,
    );
    const answers = yield* Effect.forEach(
      reachable,
      (environmentId) => announceTo(environmentId, input.scopeId, lease.epoch),
      { concurrency: "unbounded" },
    );
    const standing = standingClaim(answers, lease);
    if (standing === undefined) return lease;
    const owner = standing.ownerEnvironmentId;
    yield* Effect.logInfo("control-plane.force-unlock-yielded", {
      scopeId: input.scopeId,
      environmentId: owner,
      epoch: standing.epoch,
    });
    yield* controlPlane.observe({
      scopeId: input.scopeId,
      epoch: standing.epoch,
      ownerEnvironmentId: owner,
      state: "active",
      // The peer is still the owner at this epoch, so the tie is its, not this machine's.
      force: true,
    });
    const threadId = yield* coordinatorThreadOf(input.scopeId);
    if (threadId !== null) {
      yield* setChatHandoffQuietly(
        threadId,
        {
          state: "departed",
          handoffId: `force-unlock:${lease.epoch}`,
          environmentId: owner,
          label: yield* labelOf(owner),
          threadId,
        },
        "departed",
        `force-unlock:${lease.epoch}`,
      );
    }
    return (yield* controlPlane.get(input.scopeId)).pipe(Option.getOrElse(() => lease));
  });

  /** A restart can only finish a commit that already left; anything earlier never moved the Suite. */
  const recoverAtStartup = Effect.fn("ControlPlaneMove.recoverAtStartup")(function* () {
    const pending = yield* transferring;
    for (const transfer of pending) {
      if (transfer.status !== "committing") {
        yield* abortMove(transfer, RESTARTED);
        continue;
      }
      const outcome = yield* commitMove(transfer);
      if (outcome.type === "refused") {
        yield* setTransferStatus(transfer.transferId, "failed", outcome.message);
        continue;
      }
      if (outcome.type === "unknown") {
        // The answer is still lost: keep asking in the background instead of holding up the rest
        // of the recovery, and let a force unlock stop it like any other driver.
        yield* startTracked(
          transfer,
          commitToCompletion(transfer).pipe(
            Effect.flatMap((settled) =>
              settled.type === "refused"
                ? setTransferStatus(transfer.transferId, "failed", settled.message)
                : finishCommitted(transfer),
            ),
          ),
        );
        continue;
      }
      yield* finishCommitted(transfer);
    }
  });

  yield* Effect.forkIn(
    recoverAtStartup().pipe(
      Effect.catchCause((cause) =>
        Effect.logError("control-plane.move-recovery-failed", { cause }),
      ),
    ),
    runtimeScope,
  );

  return ControlPlaneMove.of({
    snapshot,
    snapshots,
    describePeers,
    preflight,
    transplantHere,
    resolveWait,
    forceUnlock,
  });
});

export const layer = Layer.effect(ControlPlaneMove, make);
