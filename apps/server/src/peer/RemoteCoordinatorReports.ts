/**
 * Reports and messages threads on linked environments queued for this environment's Maestro and
 * Suite agent chats. The link is one way, so this environment polls each linked environment for what
 * was queued for it: under every address a Suite has had, since a member thread keeps addressing the
 * machine that ran its turn, and only the machine that owns the Suite delivers.
 */
import {
  CommandId,
  type EnvironmentId,
  KCODE_COORDINATOR_REPORTS_WAIT_TOOL,
  MessageId,
  type RemoteCoordinatorReport,
  RemoteCoordinatorReportsWaitResult,
  type ThreadId,
  suiteScopeId,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";

import * as ControlPlane from "../controlPlane/ControlPlane.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  FINISHED_STATUS,
  maestroReportTarget,
  suiteReportTarget,
} from "../maestro/MaestroThreadReports.ts";
import * as RemoteCoordinatorOutbox from "../maestro/RemoteCoordinatorOutbox.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../serverActivation.ts";
import * as SuiteService from "../suite/SuiteService.ts";
import * as PeerLinks from "./PeerLinks.ts";
import * as PeerMcpClient from "./PeerMcpClient.ts";

/** How long one wait on a linked environment holds before the follower asks again. */
const WAIT_TIMEOUT_MS = 25_000;
/** How often linked environments are listed, so a new or removed link is followed within 10 seconds; it reads stored links only. */
const LINKS_INTERVAL = Duration.seconds(10);
/**
 * A linked environment that stops answering is retried, backing off to this: one that comes back is
 * read again within 30 seconds, and its threads' explicit sends are refused until then.
 */
const RETRY_MAX_BACKOFF = Duration.seconds(30);

/** How a follower retries a failed wait; tests step it by hand. */
export const CoordinatorRetrySchedule = Context.Reference<Schedule.Schedule<unknown>>(
  "kcode/peer/RemoteCoordinatorReports/RetrySchedule",
  {
    defaultValue: () =>
      Schedule.exponential(Duration.seconds(2)).pipe(
        Schedule.modifyDelay(({ duration }) =>
          Effect.succeed(Duration.min(duration, RETRY_MAX_BACKOFF)),
        ),
      ),
  },
);

/** How a follower waits before re-reading a page it held; tests step it by hand. */
export const CoordinatorHoldDelay = Context.Reference<Effect.Effect<void>>(
  "kcode/peer/RemoteCoordinatorReports/HoldDelay",
  { defaultValue: () => Effect.sleep(Duration.seconds(5)) },
);

/** What delivering one queued row did: it never happens twice, and a held row must not be passed. */
type DeliveryStatus = "delivered" | "skipped" | "hold";

/** One follower: whose outbox is read, and under which address its rows were queued. */
interface Follower {
  /** The machine that queued the rows, which the delivered message names. */
  readonly memberEnvironmentId: EnvironmentId;
  /** The address the rows were queued for, which may be a machine that no longer owns the Suite. */
  readonly address: EnvironmentId;
  /** Whether the rows are read from this machine's own outbox rather than a linked machine's. */
  readonly local: boolean;
}

/**
 * Collects what threads on linked environments queued for this environment's
 * coordinator chats, and delivers it to the chat as the agent's own message.
 */
export class RemoteCoordinatorReports extends Context.Service<
  RemoteCoordinatorReports,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("kcode/peer/RemoteCoordinatorReports") {}

const make = Effect.gen(function* () {
  const retry = yield* CoordinatorRetrySchedule;
  const holdDelay = yield* CoordinatorHoldDelay;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const outbox = yield* RemoteCoordinatorOutbox.RemoteCoordinatorOutbox;
  const controlPlane = yield* ControlPlane.ControlPlane;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const suites = yield* SuiteService.SuiteService;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;

  /**
   * Writes the report as the coordinator chat's own message, unless it is already there. A report's
   * message is written once: this machine may have delivered it before the Suite moved, or the
   * machine that owned the Suite then may have, and per-machine command receipts do not survive the
   * move.
   */
  const post = Effect.fnUntraced(function* (input: {
    readonly memberEnvironmentId: EnvironmentId;
    readonly report: RemoteCoordinatorReport;
    readonly target: ThreadId;
  }) {
    const { report } = input;
    const kind = report.coordinatorRole === "maestro" ? "maestro" : "suite";
    const key = `${input.memberEnvironmentId}:${report.dedupeKey}`;
    const messageId = MessageId.make(`message:remote-coordinator-report:${key}`);
    const seen = yield* projections.getThreadRecords(input.target, ["messages"], {
      messageIds: [messageId, MessageId.make(`message:${kind}-report:${report.dedupeKey}`)],
    });
    if (seen.messages.length > 0) return false;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:remote-coordinator-report:${key}`),
      threadId: input.target,
      messageId,
      text: report.text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      linkedSender: {
        environmentId: input.memberEnvironmentId,
        threadId: report.threadId,
        title: report.threadTitle,
      },
    });
    return true;
  });

  /** Delivers one queued row here, or says why it must wait or belongs to another machine. */
  const deliver = Effect.fn("RemoteCoordinatorReports.deliver")(function* (
    input: Follower & { readonly report: RemoteCoordinatorReport },
  ) {
    const { report } = input;
    if (report.coordinatorRole === "maestro") {
      // Maestro does not move in this phase, so only the machine the row was addressed to takes it.
      if (input.local || input.address !== hereId) return "skipped" satisfies DeliveryStatus;
      const target = yield* maestroReportTarget(report.coordinatorThreadId).pipe(
        Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      );
      if (target === null) {
        yield* Effect.logDebug("no active Maestro chat for a report from a linked environment", {
          memberEnvironmentId: input.memberEnvironmentId,
          threadId: report.threadId,
        });
        return "skipped" satisfies DeliveryStatus;
      }
      yield* post({ memberEnvironmentId: input.memberEnvironmentId, report, target });
      return "delivered" satisfies DeliveryStatus;
    }
    const suite = yield* suites.suiteOfCoordinator(report.coordinatorThreadId).pipe(Effect.orDie);
    if (Option.isNone(suite)) {
      yield* Effect.logDebug("no Suite owns a report from a linked environment", {
        memberEnvironmentId: input.memberEnvironmentId,
        threadId: report.threadId,
      });
      return "skipped" satisfies DeliveryStatus;
    }
    const scopeId = suiteScopeId(suite.value.id);
    const lease = yield* controlPlane.get(scopeId);
    // A sealed Suite is frozen until its move commits or aborts, so the row has to outlive that.
    if (Option.isSome(lease) && lease.value.state === "sealed") {
      yield* Effect.logDebug("holding a report for a Suite sealed by a move", {
        scopeId,
        memberEnvironmentId: input.memberEnvironmentId,
      });
      return "hold" satisfies DeliveryStatus;
    }
    if (!(yield* controlPlane.isOwnedHere(scopeId))) {
      yield* Effect.logDebug("skipping a report for a Suite another machine owns", {
        scopeId,
        memberEnvironmentId: input.memberEnvironmentId,
      });
      return "skipped" satisfies DeliveryStatus;
    }
    const target = yield* suiteReportTarget(report.coordinatorThreadId).pipe(
      Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
      Effect.provideService(SuiteService.SuiteService, suites),
    );
    if (target === null) {
      yield* Effect.logDebug("no active Suite chat for a report from a linked environment", {
        memberEnvironmentId: input.memberEnvironmentId,
        threadId: report.threadId,
      });
      return "skipped" satisfies DeliveryStatus;
    }
    yield* post({ memberEnvironmentId: input.memberEnvironmentId, report, target });
    // The commitment update is idempotent per run and must survive a replay that found the message
    // already written, so it is not gated on the message being fresh.
    if (report.kind === "report") {
      yield* suites
        .noteThreadReport({
          environmentId: input.memberEnvironmentId,
          threadId: report.threadId,
          runId: report.dedupeKey,
          blocked: !report.text.split("\n\n", 1)[0]!.endsWith(`: ${FINISHED_STATUS}`),
          summary: report.text,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("moving a Suite commitment on a linked report failed", { cause }),
          ),
        );
    }
    return "delivered" satisfies DeliveryStatus;
  }, Effect.orDie);

  /** Collects one follower's rows, waiting where they are queued until there are some. */
  const follow = Effect.fn("RemoteCoordinatorReports.follow")(function* (input: Follower) {
    // Durable, so a restart reads on from the last row this machine handled.
    let cursor = yield* controlPlane.readCursor(input.memberEnvironmentId, input.address);
    const read = () =>
      input.local
        ? outbox.waitAfter(input.address, cursor, WAIT_TIMEOUT_MS)
        : peers.call({
            environmentId: input.memberEnvironmentId,
            tool: KCODE_COORDINATOR_REPORTS_WAIT_TOOL,
            arguments: {
              originEnvironmentId: input.address,
              after: cursor,
              timeoutMs: WAIT_TIMEOUT_MS,
            },
            limits: { runtimeMode: "approval-required", interactionMode: "default" },
            success: RemoteCoordinatorReportsWaitResult,
          });
    const attempt = Effect.gen(function* () {
      const page = yield* read();
      let held = false;
      for (const report of page.reports) {
        const status = yield* deliver({ ...input, report });
        if (status === "hold") {
          held = true;
          break;
        }
        // Written per row, so a restart never reads again what this machine already handled.
        yield* controlPlane.writeCursor(input.memberEnvironmentId, input.address, report.id);
        cursor = report.id;
      }
      if (held) yield* holdDelay;
    }).pipe(
      // A bug here is retried like a refused call, never left to stop the follower.
      Effect.catchDefect((defect) =>
        Effect.fail(
          new Cause.UnknownError(defect, "Collecting remote coordinator reports hit a defect."),
        ),
      ),
      Effect.tapError((error) =>
        Effect.logDebug("a linked environment did not hand over its coordinator reports", {
          memberEnvironmentId: input.memberEnvironmentId,
          address: input.address,
          error,
        }),
      ),
      Effect.retry(retry),
    );
    return yield* Effect.forever(attempt);
  });

  /** Every address a Suite here has been reached at, this machine's own included. */
  const addressesOfSuites = Effect.gen(function* () {
    const found = new Set<EnvironmentId>([hereId]);
    for (const lease of yield* controlPlane.list) {
      for (const address of yield* controlPlane.addressesOf(lease.scopeId)) found.add(address);
    }
    return found;
  });

  const watchLinks = Effect.gen(function* () {
    const running = new Map<string, Fiber.Fiber<never, unknown>>();
    const sweep = Effect.gen(function* () {
      const listed = yield* links.names;
      const addresses = yield* addressesOfSuites;
      const wanted = new Map<string, Follower>();
      for (const { environmentId } of listed) {
        for (const address of addresses) {
          // Including the machine's own address: one that lost the Suite queues its member's report
          // under that address, and only the owner can deliver it.
          wanted.set(`${environmentId}|${address}`, {
            memberEnvironmentId: environmentId,
            address,
            local: false,
          });
        }
      }
      // This machine's own outbox too: a member thread here may have reported to an address the
      // Suite has since come back from, and an aborted move leaves rows that never left.
      for (const address of addresses) {
        wanted.set(`${hereId}|${address}`, {
          memberEnvironmentId: hereId,
          address,
          local: true,
        });
      }
      for (const [key, fiber] of running) {
        if (wanted.has(key)) continue;
        running.delete(key);
        yield* Fiber.interrupt(fiber);
      }
      for (const [key, follower] of wanted) {
        if (running.has(key)) continue;
        running.set(
          key,
          yield* follow(follower).pipe(
            Effect.onExit(() => Effect.sync(() => running.delete(key))),
            Effect.forkIn(followers),
          ),
        );
      }
    });
    yield* sweep.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("listing linked environments for their reports failed", { cause }),
      ),
      Effect.repeat(Schedule.spaced(LINKS_INTERVAL)),
    );
  });

  const start: RemoteCoordinatorReports["Service"]["start"] = () =>
    forkParked(watchLinks.pipe(Effect.ignoreCause({ log: true })));

  return RemoteCoordinatorReports.of({ start });
});

export const layer = Layer.effect(RemoteCoordinatorReports, make);
