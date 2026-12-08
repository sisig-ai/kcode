/**
 * The source side of a Suite move: the machine that owns the Suite answers the target's steps
 * (`describe`, `prepare`, `seal`, `export`, `commit`, `abort`, `move_now`, `announce`). The commit
 * is the only point the Suite changes hands, so every earlier answer leaves this machine the owner,
 * and a watchdog drops a move whose target stopped asking.
 */
import {
  ControlPlaneError,
  type ControlPlaneMoveToolInput,
  type ControlPlaneMoveToolResult,
  type ControlPlanePeerScope,
  type ControlPlaneScopeId,
  type EnvironmentId,
  type PeerLink,
  SuiteId,
  ThreadId,
  compareLeases,
  suiteIdOfScope,
  suiteScopeId,
} from "@kcode/contracts";
import packageJson from "../../package.json" with { type: "json" };
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as ControlPlane from "./ControlPlane.ts";
import * as ControlPlaneChat from "./ControlPlaneChat.ts";
import * as SuiteSnapshot from "./SuiteSnapshot.ts";

/** How often the watch for abandoned moves runs. */
export const WatchdogInterval = Context.Reference<Duration.Duration>(
  "kcode/controlPlane/ControlPlaneSource/WatchdogInterval",
  { defaultValue: () => Duration.seconds(15) },
);

/** How long a move may go without contact before this machine takes the Suite back. */
export const TransferContactTimeout = Context.Reference<Duration.Duration>(
  "kcode/controlPlane/ControlPlaneSource/TransferContactTimeout",
  { defaultValue: () => Duration.seconds(120) },
);

/** The most one step of a seal waits before it reads the chat again. */
const SEAL_POLL = Duration.seconds(1);

/** One tool action's input, by its action name. */
type MoveInput<Action extends ControlPlaneMoveToolInput["action"]> = Extract<
  ControlPlaneMoveToolInput,
  { readonly action: Action }
>;

/**
 * What one pass at sealing found: the chat went quiet, the move ended, a turn still holds it, or the
 * exclusive gate took the rest of the wait.
 */
type SealAttempt = "sealed" | "aborted" | "busy" | "exhausted";

const failure = (error: ControlPlaneError): ControlPlaneMoveToolResult => ({
  error: { reason: error.reason, message: error.message },
});

/** Every step answers its own failure in the result, so no move error crosses the tool call. */
const inResult = <A, R>(
  effect: Effect.Effect<A, ControlPlaneError, R>,
): Effect.Effect<A | ControlPlaneMoveToolResult, never, R> =>
  Effect.catchTags(effect, {
    ControlPlaneError: (error) => Effect.succeed(failure(error)),
  });

const unreadableChat = (scopeId: ControlPlaneScopeId) =>
  new ControlPlaneError({
    reason: "preflight_failed",
    message: "This machine could not read or stop the Suite's chat.",
    scopeId,
  });

export class ControlPlaneSource extends Context.Service<
  ControlPlaneSource,
  {
    /** Every local Suite with its lease, and this machine's full-access links, for a target. */
    readonly describe: () => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Accepts the move and starts draining; a turn on the chat keeps running until seal waits it out. */
    readonly prepare: (input: MoveInput<"prepare">) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Waits up to `waitMs` for the chat to go quiet, freezes it, and seals the lease. */
    readonly seal: (input: MoveInput<"seal">) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** The frozen Suite's rows, once the lease is sealed for this transfer. */
    readonly exportSnapshot: (
      input: MoveInput<"export">,
    ) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Hands the Suite to the target: the one commit point. */
    readonly commit: (input: MoveInput<"commit">) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Ends the move and leaves the Suite here, with its chat released. */
    readonly abort: (input: MoveInput<"abort">) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Stops the turn a waiting move is waiting for. */
    readonly moveNow: (input: MoveInput<"move_now">) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Takes the lease a peer announces, so a target that moved the Suite wins here. */
    readonly announce: (input: MoveInput<"announce">) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** A person keeps the Suite here: ends the move this machine accepted. */
    readonly abortLocally: (
      scopeId: ControlPlaneScopeId,
    ) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** A person stops the turn a move waits for, from this machine. */
    readonly moveNowLocally: (
      scopeId: ControlPlaneScopeId,
    ) => Effect.Effect<ControlPlaneMoveToolResult>;
    /** Takes back every move whose target stopped talking to this machine. */
    readonly runWatchdogOnce: () => Effect.Effect<void>;
  }
>()("kcode/controlPlane/ControlPlaneSource") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const chat = yield* ControlPlaneChat.ControlPlaneChat;
  const snapshots = yield* SuiteSnapshot.SuiteSnapshot;
  const suiteService = yield* SuiteService.SuiteService;
  const links = yield* PeerLinks.PeerLinks;
  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const here = yield* environment.getEnvironmentId;
  const watchdogInterval = yield* WatchdogInterval;
  const transferTimeout = yield* TransferContactTimeout;

  /**
   * The Suite list is read from a published snapshot, so the source republished it after a move
   * changed which machine holds the Suite; a failure to publish is not the move's.
   */
  const publishSuites = suiteService.refresh.pipe(Effect.ignoreCause({ log: true }));

  /** The stored link, or none when this machine has none or cannot read it. */
  const linkOf = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    return yield* links
      .get(environmentId)
      .pipe(
        Effect.catch((cause) =>
          Effect.logDebug("control-plane.link-read-failed", { environmentId, cause }).pipe(
            Effect.as(Option.none<PeerLink>()),
          ),
        ),
      );
  });

  const linkLabel = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const link = yield* linkOf(environmentId);
    return Option.isSome(link) && link.value.label !== ""
      ? link.value.label
      : String(environmentId);
  });

  /** A link this machine may drive a move over: full access, and not expired. */
  const fullAccessLinkTo = Effect.fnUntraced(function* (environmentId: EnvironmentId) {
    const link = yield* linkOf(environmentId);
    if (Option.isNone(link) || link.value.access !== "full-access") return false;
    return DateTime.isGreaterThan(link.value.expiresAt, yield* DateTime.now);
  });

  const scopeSuiteId = (scopeId: ControlPlaneScopeId): SuiteId | null => {
    const suiteId = suiteIdOfScope(scopeId);
    return suiteId === null ? null : SuiteId.make(suiteId);
  };

  /** The Suite's launch chat, the only part of the Suite a move freezes. */
  const chatOf = Effect.fnUntraced(function* (scopeId: ControlPlaneScopeId) {
    const suiteId = scopeSuiteId(scopeId);
    if (suiteId === null) {
      return yield* new ControlPlaneError({
        reason: "not_found",
        message: `"${scopeId}" is not a Suite.`,
        scopeId,
      });
    }
    const threadId = yield* chat
      .coordinatorThreadOf(suiteId)
      .pipe(Effect.mapError(() => unreadableChat(scopeId)));
    if (threadId === null) {
      return yield* new ControlPlaneError({
        reason: "not_found",
        message: `The Suite behind "${scopeId}" is not in this environment.`,
        scopeId,
      });
    }
    return threadId;
  });

  const activityOf = (scopeId: ControlPlaneScopeId, threadId: ThreadId) =>
    chat.chatActivity(threadId).pipe(
      Effect.mapError(() => unreadableChat(scopeId)),
      Effect.map((activity) => activity.activeRunIds.length + activity.queuedRunIds.length > 0),
    );

  const leaseOf = Effect.fnUntraced(function* (scopeId: ControlPlaneScopeId) {
    const lease = yield* controlPlane.get(scopeId);
    if (Option.isNone(lease)) {
      return yield* new ControlPlaneError({
        reason: "unknown_transfer",
        message: `"${scopeId}" has no lease on this machine.`,
        scopeId,
      });
    }
    return lease.value;
  });

  /**
   * A peer whose move lost to a newer owner must learn that, so a standby lease here fails every
   * move step. A standby the caller itself just created (its own commit, retried) is not newer.
   */
  const fenced = Effect.fnUntraced(function* (
    scopeId: ControlPlaneScopeId,
    claim?: { readonly epoch: number; readonly ownerEnvironmentId: EnvironmentId },
  ) {
    const lease = yield* controlPlane.get(scopeId);
    if (Option.isNone(lease) || lease.value.state !== "standby") return undefined;
    if (claim !== undefined && compareLeases(lease.value, claim) <= 0) return undefined;
    return {
      lease: lease.value,
      error: {
        reason: "stale_epoch" as const,
        message: `"${scopeId}" is owned by ${lease.value.ownerEnvironmentId} at epoch ${lease.value.epoch}.`,
      },
    } satisfies ControlPlaneMoveToolResult;
  });

  const describe: ControlPlaneSource["Service"]["describe"] = Effect.fn(
    "ControlPlaneSource.describe",
  )(function* () {
    const now = DateTime.formatIso(yield* DateTime.now);
    const rows = yield* sql<{
      readonly suiteId: string;
      readonly title: string;
      readonly color: string;
      readonly icon: string | null;
    }>`
        SELECT suite_id AS "suiteId", title, color, icon
        FROM suites
        ORDER BY created_at DESC, rowid DESC
      `.pipe(Effect.orDie);
    const scopes: Array<ControlPlanePeerScope> = [];
    for (const row of rows) {
      const scopeId = suiteScopeId(row.suiteId);
      // A read never adopts a lease: a Suite with no row yet is this machine's, active at epoch 1.
      const lease = yield* controlPlane.get(scopeId);
      scopes.push({
        scopeId,
        suiteId: row.suiteId,
        title: row.title,
        color: row.color,
        icon: row.icon,
        lease: Option.getOrElse(lease, () => ControlPlane.adoptedLease(scopeId, here, now)),
      });
    }
    const names = yield* links.names.pipe(Effect.orElseSucceed(() => []));
    const fullAccess: Array<EnvironmentId> = [];
    for (const name of names) {
      if (yield* fullAccessLinkTo(name.environmentId)) fullAccess.push(name.environmentId);
    }
    return {
      describe: {
        environmentId: here,
        serverVersion: packageJson.version,
        scopes,
        fullAccessLinkTo: fullAccess,
      },
    };
  }, inResult);

  /**
   * A move belongs to the peer that prepared it, and only that peer may drive its steps on. The
   * caller's id comes from the request body, because a peer's MCP session carries none yet; phase 2
   * puts the authenticated peer there and this becomes a real identity check.
   */
  const notThisMovesPeer = Effect.fnUntraced(function* (
    scopeId: ControlPlaneScopeId,
    transferId: string,
    callerEnvironmentId: EnvironmentId,
  ): Effect.fn.Return<ControlPlaneMoveToolResult | undefined, ControlPlaneError> {
    const lease = yield* leaseOf(scopeId);
    // Each step reports its own mismatch for a transfer that already ended.
    if (lease.transferId !== transferId) return undefined;
    const peer = lease.transferPeerEnvironmentId;
    if (peer === null || peer === callerEnvironmentId) return undefined;
    return failure(
      new ControlPlaneError({
        reason: "unknown_transfer",
        message: `"${scopeId}" is moving for ${peer}, not ${callerEnvironmentId}.`,
        scopeId,
      }),
    );
  });

  const prepare: ControlPlaneSource["Service"]["prepare"] = Effect.fn("ControlPlaneSource.prepare")(
    function* (input) {
      const stale = yield* fenced(input.scopeId, {
        epoch: input.expectEpoch,
        ownerEnvironmentId: here,
      });
      if (stale !== undefined) return stale;
      // A move needs both links: the target takes the Suite, and this machine must still reach it
      // afterwards, so the two full-access requirements hold in both directions.
      if (!(yield* fullAccessLinkTo(input.callerEnvironmentId))) {
        return failure(
          new ControlPlaneError({
            reason: "preflight_failed",
            message: `The link from this machine to ${input.callerEnvironmentId} is not full access, so a Suite cannot move there.`,
            scopeId: input.scopeId,
          }),
        );
      }
      const threadId = yield* chatOf(input.scopeId);
      yield* controlPlane.beginDrain({
        scopeId: input.scopeId,
        transferId: input.transferId,
        peerEnvironmentId: input.callerEnvironmentId,
        expectEpoch: input.expectEpoch,
      });
      const runningTurn = yield* activityOf(input.scopeId, threadId);
      return { lease: yield* leaseOf(input.scopeId), runningTurn };
    },
    inResult,
  );

  /**
   * One pass: seal the chat only when it is quiet, and only while this transfer still holds it.
   * It runs inside `seal`'s span, once per poll, so it takes no span of its own.
   */
  const sealOnce = Effect.fnUntraced(function* (
    input: MoveInput<"seal">,
    threadId: ThreadId,
    label: string,
    remainingMs: number,
  ): Effect.fn.Return<SealAttempt, ControlPlaneError> {
    const lease = yield* leaseOf(input.scopeId);
    if (lease.transferId !== input.transferId) return "aborted";
    if (lease.state === "sealed") return "sealed";
    if (lease.state !== "draining") return "aborted";
    if (yield* activityOf(input.scopeId, threadId)) {
      // Keeping contact fresh is what stops the watchdog taking the Suite back mid-wait.
      const touched = yield* Effect.result(
        controlPlane.touchTransfer(input.scopeId, input.transferId),
      );
      return touched._tag === "Failure" ? "aborted" : "busy";
    }
    const gated = controlPlane.withGate(
      input.scopeId,
      "exclusive",
    )(
      Effect.gen(function* () {
        // A message can arrive between the read above and the gate, so read the chat again under it.
        if (yield* activityOf(input.scopeId, threadId)) return "busy" as const;
        const marked = yield* chat
          .setChatHandoff(
            threadId,
            {
              state: "departing",
              handoffId: input.transferId,
              environmentId: input.callerEnvironmentId,
              label,
            },
            "departing",
            input.transferId,
          )
          .pipe(Effect.option);
        // The chat refused because a run started meanwhile: keep waiting, as for any running turn.
        if (Option.isNone(marked)) return "busy" as const;
        const sealed = yield* Effect.result(controlPlane.seal(input.scopeId, input.transferId));
        if (sealed._tag === "Success") return "sealed" as const;
        // The move ended (aborted or committed) while this ran, so the chat never left.
        yield* chat
          .setChatHandoff(threadId, null, "departing-released", input.transferId)
          .pipe(Effect.ignoreCause({ log: true }));
        return "aborted" as const;
      }),
    );
    // A slow shared holder must not keep the seal past its own wait, so the exclusive gate is taken
    // with what is left of it (a zero wait still gets one poll step, so an idle Suite seals); giving
    // up on it is just another busy pass, and the touch keeps the watchdog seeing contact.
    const budget = Math.max(remainingMs, Duration.toMillis(SEAL_POLL));
    const attempt = yield* gated.pipe(Effect.timeoutOption(Duration.millis(budget)));
    if (Option.isSome(attempt)) return attempt.value;
    const touched = yield* Effect.result(
      controlPlane.touchTransfer(input.scopeId, input.transferId),
    );
    return touched._tag === "Failure" ? "aborted" : "exhausted";
  });

  const seal: ControlPlaneSource["Service"]["seal"] = Effect.fn("ControlPlaneSource.seal")(
    function* (input) {
      const stale = yield* fenced(input.scopeId);
      if (stale !== undefined) return stale;
      const wrongPeer = yield* notThisMovesPeer(
        input.scopeId,
        input.transferId,
        input.callerEnvironmentId,
      );
      if (wrongPeer !== undefined) return wrongPeer;
      const threadId = yield* chatOf(input.scopeId);
      const label = yield* linkLabel(input.callerEnvironmentId);
      const touched = yield* Effect.result(
        controlPlane.touchTransfer(input.scopeId, input.transferId),
      );
      if (touched._tag === "Failure") {
        // A lease that is active again was aborted; a standby one was caught by the fence above.
        return touched.failure.reason === "unknown_transfer"
          ? { aborted: true }
          : failure(touched.failure);
      }
      const current = yield* leaseOf(input.scopeId);
      if (current.state === "sealed" && current.transferId === input.transferId) {
        return { sealed: true, runningTurn: false, lease: current };
      }
      // The poll loop is the body of `seal` itself, so it adds no span per iteration.
      const loop = Effect.fnUntraced(function* (
        remainingMs: number,
      ): Effect.fn.Return<ControlPlaneMoveToolResult, ControlPlaneError> {
        const attempt = yield* sealOnce(input, threadId, label, remainingMs);
        if (attempt === "sealed") {
          return { sealed: true, runningTurn: false, lease: yield* leaseOf(input.scopeId) };
        }
        if (attempt === "aborted") return { aborted: true };
        if (attempt === "exhausted" || remainingMs <= 0) {
          return { sealed: false, runningTurn: true, lease: yield* leaseOf(input.scopeId) };
        }
        const step = Math.min(Duration.toMillis(SEAL_POLL), remainingMs);
        yield* Effect.sleep(Duration.millis(step));
        return yield* loop(remainingMs - step);
      });
      return yield* loop(input.waitMs);
    },
    inResult,
  );

  const exportSnapshot: ControlPlaneSource["Service"]["exportSnapshot"] = Effect.fn(
    "ControlPlaneSource.export",
  )(function* (input) {
    const stale = yield* fenced(input.scopeId);
    if (stale !== undefined) return stale;
    const wrongPeer = yield* notThisMovesPeer(
      input.scopeId,
      input.transferId,
      input.callerEnvironmentId,
    );
    if (wrongPeer !== undefined) return wrongPeer;
    const lease = yield* leaseOf(input.scopeId);
    if (lease.transferId !== input.transferId) {
      return failure(
        new ControlPlaneError({
          reason: "unknown_transfer",
          message: `"${input.scopeId}" has no move in flight for transfer ${input.transferId}.`,
          scopeId: input.scopeId,
        }),
      );
    }
    if (lease.state === "active") {
      return failure(
        new ControlPlaneError({
          reason: "transfer_aborted",
          message: `The move of "${input.scopeId}" was called off on this machine.`,
          scopeId: input.scopeId,
        }),
      );
    }
    if (lease.state !== "sealed") {
      return failure(
        new ControlPlaneError({
          reason: "unknown_transfer",
          message: `"${input.scopeId}" is not sealed for transfer ${input.transferId} yet.`,
          scopeId: input.scopeId,
        }),
      );
    }
    const suiteId = scopeSuiteId(input.scopeId);
    if (suiteId === null) {
      return failure(
        new ControlPlaneError({
          reason: "not_found",
          message: `"${input.scopeId}" is not a Suite.`,
          scopeId: input.scopeId,
        }),
      );
    }
    yield* controlPlane.touchTransfer(input.scopeId, input.transferId);
    const snapshot = yield* snapshots.exportSuite(suiteId).pipe(
      Effect.mapError(
        (cause) =>
          new ControlPlaneError({
            reason: cause._tag === "SuiteSnapshotMissingError" ? "not_found" : "import_failed",
            message:
              cause._tag === "SuiteSnapshotMissingError"
                ? "That Suite is not in this environment."
                : "This machine could not read the Suite for its move.",
            scopeId: input.scopeId,
          }),
      ),
    );
    return { snapshot, lease: yield* leaseOf(input.scopeId) };
  }, inResult);

  const commit: ControlPlaneSource["Service"]["commit"] = Effect.fn("ControlPlaneSource.commit")(
    function* (input) {
      const stale = yield* fenced(input.scopeId, {
        epoch: input.newEpoch,
        ownerEnvironmentId: input.callerEnvironmentId,
      });
      if (stale !== undefined) return stale;
      const wrongPeer = yield* notThisMovesPeer(
        input.scopeId,
        input.transferId,
        input.callerEnvironmentId,
      );
      if (wrongPeer !== undefined) return wrongPeer;
      yield* controlPlane.commitOut({
        scopeId: input.scopeId,
        transferId: input.transferId,
        newEpoch: input.newEpoch,
        newOwnerEnvironmentId: input.callerEnvironmentId,
      });
      // The Suite is the target's now, so a chat that will not take the mark only leaves the record
      // less clear; it must not fail a move that already committed.
      const suiteId = scopeSuiteId(input.scopeId);
      const threadId =
        suiteId === null
          ? null
          : yield* chat.coordinatorThreadOf(suiteId).pipe(Effect.orElseSucceed(() => null));
      if (threadId !== null) {
        const label = yield* linkLabel(input.callerEnvironmentId);
        yield* chat
          .setChatHandoff(
            threadId,
            {
              state: "departed",
              handoffId: input.transferId,
              environmentId: input.callerEnvironmentId,
              label,
              threadId,
            },
            "departed",
            input.transferId,
          )
          .pipe(Effect.ignoreCause({ log: true }));
      }
      yield* publishSuites;
      return { lease: yield* leaseOf(input.scopeId) };
    },
    inResult,
  );

  /** Releases the chat a move froze, when it is still at this transfer's `departing`. */
  const releaseDeparting = Effect.fnUntraced(
    function* (scopeId: ControlPlaneScopeId, transferId: string) {
      const suiteId = scopeSuiteId(scopeId);
      if (suiteId === null) return;
      const threadId = yield* chat.coordinatorThreadOf(suiteId);
      if (threadId === null) return;
      const current = yield* chat.chatHandoffState(threadId);
      if (current?.state !== "departing" || current.handoffId !== transferId) return;
      yield* chat.setChatHandoff(threadId, null, "abort", transferId);
    },
    // The chat is a record of the move, not the move: a failure here must not hide its outcome.
    (effect) => effect.pipe(Effect.ignoreCause({ log: true })),
  );

  const abort: ControlPlaneSource["Service"]["abort"] = Effect.fn("ControlPlaneSource.abort")(
    function* (input) {
      const stale = yield* fenced(input.scopeId);
      if (stale !== undefined) return stale;
      const wrongPeer = yield* notThisMovesPeer(
        input.scopeId,
        input.transferId,
        input.callerEnvironmentId,
      );
      if (wrongPeer !== undefined) return wrongPeer;
      const aborted = yield* Effect.result(controlPlane.abort(input.scopeId, input.transferId));
      yield* releaseDeparting(input.scopeId, input.transferId);
      yield* publishSuites;
      if (aborted._tag === "Failure") return failure(aborted.failure);
      return { aborted: true, lease: yield* leaseOf(input.scopeId) };
    },
    inResult,
  );

  const stopChatOf = (scopeId: ControlPlaneScopeId, key: string) =>
    chatOf(scopeId).pipe(
      Effect.flatMap((threadId) =>
        chat.stopChat(threadId, key).pipe(Effect.mapError(() => unreadableChat(scopeId))),
      ),
    );

  const moveNow: ControlPlaneSource["Service"]["moveNow"] = Effect.fn("ControlPlaneSource.moveNow")(
    function* (input) {
      const stale = yield* fenced(input.scopeId);
      if (stale !== undefined) return stale;
      const wrongPeer = yield* notThisMovesPeer(
        input.scopeId,
        input.transferId,
        input.callerEnvironmentId,
      );
      if (wrongPeer !== undefined) return wrongPeer;
      const lease = yield* leaseOf(input.scopeId);
      if (lease.transferId !== input.transferId) {
        return failure(
          new ControlPlaneError({
            reason: "unknown_transfer",
            message: `"${input.scopeId}" has no move in flight for transfer ${input.transferId}.`,
            scopeId: input.scopeId,
          }),
        );
      }
      // A sealed move already has a quiet chat; stopping again would reach nothing.
      if (lease.state === "sealed") return { lease };
      if (lease.state !== "draining") {
        return failure(
          new ControlPlaneError({
            reason: "unknown_transfer",
            message: `"${input.scopeId}" is not waiting on a turn for transfer ${input.transferId}.`,
            scopeId: input.scopeId,
          }),
        );
      }
      yield* stopChatOf(input.scopeId, input.transferId);
      return { lease: yield* leaseOf(input.scopeId) };
    },
    inResult,
  );

  const announce: ControlPlaneSource["Service"]["announce"] = Effect.fn(
    "ControlPlaneSource.announce",
  )(function* (input) {
    const { steppedDown } = yield* controlPlane.observe({
      scopeId: input.scopeId,
      epoch: input.epoch,
      ownerEnvironmentId: input.ownerEnvironmentId,
      state: input.state,
    });
    if (steppedDown) {
      const suiteId = scopeSuiteId(input.scopeId);
      const threadId =
        suiteId === null
          ? null
          : yield* chat.coordinatorThreadOf(suiteId).pipe(Effect.orElseSucceed(() => null));
      if (threadId !== null) {
        const label = yield* linkLabel(input.ownerEnvironmentId);
        const current = yield* chat
          .chatHandoffState(threadId)
          .pipe(Effect.orElseSucceed(() => null));
        // Whatever the chat held before, it belongs to the machine the lease now names.
        yield* chat
          .setChatHandoff(
            threadId,
            {
              state: "departed",
              handoffId: current?.handoffId ?? `announce:${input.epoch}`,
              environmentId: input.ownerEnvironmentId,
              label,
              threadId,
            },
            "departed",
            `announce:${input.epoch}:${input.ownerEnvironmentId}`,
          )
          .pipe(Effect.ignoreCause({ log: true }));
      }
      yield* publishSuites;
    }
    return { steppedDown, lease: yield* leaseOf(input.scopeId) };
  }, inResult);

  const abortLocally: ControlPlaneSource["Service"]["abortLocally"] = Effect.fn(
    "ControlPlaneSource.abortLocally",
  )(function* (scopeId) {
    const lease = yield* leaseOf(scopeId);
    if (lease.transferId === null || (lease.state !== "draining" && lease.state !== "sealed")) {
      return { lease };
    }
    yield* controlPlane.abort(scopeId, lease.transferId);
    yield* releaseDeparting(scopeId, lease.transferId);
    return { aborted: true, lease: yield* leaseOf(scopeId) };
  }, inResult);

  const moveNowLocally: ControlPlaneSource["Service"]["moveNowLocally"] = Effect.fn(
    "ControlPlaneSource.moveNowLocally",
  )(function* (scopeId) {
    const lease = yield* leaseOf(scopeId);
    if (lease.state !== "draining" || lease.transferId === null) return { lease };
    yield* stopChatOf(scopeId, lease.transferId);
    return { lease: yield* leaseOf(scopeId) };
  }, inResult);

  const runWatchdogOnce: ControlPlaneSource["Service"]["runWatchdogOnce"] = Effect.fn(
    "ControlPlaneSource.runWatchdogOnce",
  )(function* () {
    const staleBefore = DateTime.formatIso(
      DateTime.subtractDuration(yield* DateTime.now, transferTimeout),
    );
    const rows = yield* sql<{ readonly scopeId: string; readonly transferId: string }>`
      SELECT scope_id AS "scopeId", transfer_id AS "transferId"
      FROM control_plane_leases
      WHERE state IN ('draining', 'sealed')
        AND transfer_contact_at IS NOT NULL
        AND transfer_contact_at < ${staleBefore}
    `.pipe(Effect.orDie);
    for (const row of rows) {
      const scopeId = row.scopeId as ControlPlaneScopeId;
      const reverted = yield* Effect.result(controlPlane.abort(scopeId, row.transferId));
      if (reverted._tag !== "Success") continue;
      yield* Effect.logInfo("control-plane.move-abandoned", {
        scopeId,
        transferId: row.transferId,
      });
      yield* releaseDeparting(scopeId, row.transferId);
    }
  });

  yield* Effect.forkScoped(
    Effect.forever(
      Effect.sleep(watchdogInterval).pipe(
        Effect.andThen(runWatchdogOnce),
        Effect.ignoreCause({ log: true }),
      ),
    ),
  );

  return ControlPlaneSource.of({
    describe,
    prepare,
    seal,
    exportSnapshot,
    commit,
    abort,
    moveNow,
    announce,
    abortLocally,
    moveNowLocally,
    runWatchdogOnce,
  });
});

export const layer = Layer.effect(ControlPlaneSource, make);
