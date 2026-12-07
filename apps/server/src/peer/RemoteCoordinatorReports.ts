/**
 * Reports and messages threads on linked environments queued for this
 * environment's Maestro and Suite agent chats. The link is one way, so this
 * environment polls each linked environment for what was queued for it.
 */
import {
  CommandId,
  type EnvironmentId,
  KCODE_COORDINATOR_REPORTS_WAIT_TOOL,
  MessageId,
  type RemoteCoordinatorReport,
  RemoteCoordinatorReportsWaitResult,
} from "@kcode/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Scope from "effect/Scope";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  FINISHED_STATUS,
  maestroReportTarget,
  suiteReportTarget,
} from "../maestro/MaestroThreadReports.ts";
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
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const suites = yield* SuiteService.SuiteService;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );
  // Followers live as long as this service, so shutting down stops them.
  const followers = yield* Scope.Scope;

  /** One queued report, as the coordinator chat's own message. A replayed key writes nothing new. */
  const deliver = Effect.fn("RemoteCoordinatorReports.deliver")(function* (
    environmentId: EnvironmentId,
    report: RemoteCoordinatorReport,
  ) {
    const target =
      report.coordinatorRole === "maestro"
        ? yield* maestroReportTarget(report.coordinatorThreadId).pipe(
            Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
          )
        : yield* suiteReportTarget(report.coordinatorThreadId).pipe(
            Effect.provideService(ProjectionStore.ProjectionStoreV2, projections),
            Effect.provideService(SuiteService.SuiteService, suites),
          );
    if (target === null) {
      yield* Effect.logDebug("no active coordinator chat for a report from a linked environment", {
        environmentId,
        threadId: report.threadId,
      });
      return;
    }
    const key = `${environmentId}:${report.dedupeKey}`;
    const messageId = MessageId.make(`message:remote-coordinator-report:${key}`);
    // A restart replays every queued report, so only a report not delivered yet moves a commitment.
    const delivered =
      (yield* projections.getThreadRecords(target, ["messages"], { messageIds: [messageId] }))
        .messages.length > 0;
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:remote-coordinator-report:${key}`),
      threadId: target,
      messageId,
      text: report.text,
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
      linkedSender: {
        environmentId,
        threadId: report.threadId,
        title: report.threadTitle,
      },
    });
    if (!delivered && report.coordinatorRole === "suite" && report.kind === "report") {
      yield* suites
        .noteThreadReport({
          environmentId,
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
  });

  /** Collects one environment's queued rows, waiting there until there are some. */
  const follow = Effect.fn("RemoteCoordinatorReports.follow")(function* (
    environmentId: EnvironmentId,
  ) {
    // In memory, so a restart reads from the start; a replayed command writes nothing new.
    let cursor = 0;
    const attempt = Effect.gen(function* () {
      const page = yield* peers.call({
        environmentId,
        tool: KCODE_COORDINATOR_REPORTS_WAIT_TOOL,
        arguments: { originEnvironmentId: hereId, after: cursor, timeoutMs: WAIT_TIMEOUT_MS },
        limits: { runtimeMode: "approval-required", interactionMode: "default" },
        success: RemoteCoordinatorReportsWaitResult,
      });
      for (const report of page.reports) {
        yield* deliver(environmentId, report);
      }
      cursor = page.cursor;
    }).pipe(
      // A bug here is retried like a refused call, never left to stop the follower.
      Effect.catchDefect((defect) =>
        Effect.fail(
          new Cause.UnknownError(defect, "Collecting remote coordinator reports hit a defect."),
        ),
      ),
      Effect.tapError((error) =>
        Effect.logDebug("a linked environment did not hand over its coordinator reports", {
          environmentId,
          error,
        }),
      ),
      Effect.retry(retry),
    );
    return yield* Effect.forever(attempt);
  });

  const watchLinks = Effect.gen(function* () {
    const running = new Map<EnvironmentId, Fiber.Fiber<never, unknown>>();
    const sweep = Effect.gen(function* () {
      const listed = yield* links.names;
      const present = new Set(listed.map((link) => link.environmentId));
      for (const [environmentId, fiber] of running) {
        if (present.has(environmentId)) continue;
        running.delete(environmentId);
        yield* Fiber.interrupt(fiber);
      }
      for (const { environmentId } of listed) {
        if (running.has(environmentId)) continue;
        running.set(
          environmentId,
          yield* follow(environmentId).pipe(
            Effect.onExit(() => Effect.sync(() => running.delete(environmentId))),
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
