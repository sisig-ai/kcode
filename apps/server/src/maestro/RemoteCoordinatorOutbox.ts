/**
 * Reports and messages this environment queues for a coordinator thread that lives on a linked
 * environment. The link is one way, so the coordinator polls what was queued for its environment.
 */
import {
  type AgentRole,
  type EnvironmentId,
  RemoteCoordinatorReport,
  type RemoteCoordinatorReportKind,
  type ThreadId,
} from "@kcode/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

const MAX_WAIT_ROWS = 50;
const REPORT_RETENTION_DAYS = 7;
const CONSUMER_ALIVE_WINDOW_MS = 90_000;

const decodeReport = Schema.decodeUnknownSync(RemoteCoordinatorReport);

export interface QueuedRemoteCoordinatorReport {
  readonly originEnvironmentId: EnvironmentId;
  readonly coordinatorThreadId: ThreadId;
  readonly coordinatorRole: AgentRole;
  readonly threadId: ThreadId;
  readonly threadTitle: string;
  readonly kind: RemoteCoordinatorReportKind;
  readonly text: string;
  readonly dedupeKey: string;
}

export interface RemoteCoordinatorReportsPage {
  readonly reports: ReadonlyArray<RemoteCoordinatorReport>;
  readonly cursor: number;
}

export class RemoteCoordinatorOutbox extends Context.Service<
  RemoteCoordinatorOutbox,
  {
    readonly enqueue: (report: QueuedRemoteCoordinatorReport) => Effect.Effect<void>;
    /** Rows after `after` for the origin, waiting for one when there is none yet. */
    readonly waitAfter: (
      originEnvironmentId: EnvironmentId,
      after: number,
      timeoutMs: number,
    ) => Effect.Effect<RemoteCoordinatorReportsPage>;
    /** Whether the origin polled within the last 90 seconds, or is polling now. */
    readonly consumerAlive: (originEnvironmentId: EnvironmentId) => Effect.Effect<boolean>;
  }
>()("kcode/maestro/RemoteCoordinatorOutbox") {}

interface Consumer {
  lastPollAt: number;
  polling: number;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const published = yield* PubSub.unbounded<EnvironmentId>();
  const consumers = new Map<EnvironmentId, Consumer>();

  const consumerOf = (originEnvironmentId: EnvironmentId) => {
    const existing = consumers.get(originEnvironmentId);
    if (existing !== undefined) return existing;
    const created: Consumer = { lastPollAt: 0, polling: 0 };
    consumers.set(originEnvironmentId, created);
    return created;
  };

  const rowsAfter = (originEnvironmentId: EnvironmentId, after: number) =>
    sql<{
      readonly id: number;
      readonly dedupeKey: string;
      readonly coordinatorThreadId: string;
      readonly coordinatorRole: string;
      readonly threadId: string;
      readonly threadTitle: string;
      readonly kind: string;
      readonly text: string;
      readonly createdAt: string;
    }>`
      SELECT id,
             dedupe_key AS "dedupeKey",
             coordinator_thread_id AS "coordinatorThreadId",
             coordinator_role AS "coordinatorRole",
             thread_id AS "threadId",
             thread_title AS "threadTitle",
             kind,
             text,
             created_at AS "createdAt"
      FROM remote_coordinator_reports
      WHERE origin_environment_id = ${originEnvironmentId} AND id > ${after}
      ORDER BY id ASC
      LIMIT ${MAX_WAIT_ROWS}
    `.pipe(
      Effect.map((rows) => rows.map((row) => decodeReport(row))),
      Effect.orDie,
    );

  const page = (reports: ReadonlyArray<RemoteCoordinatorReport>, after: number) => ({
    reports,
    cursor: reports.at(-1)?.id ?? after,
  });

  const enqueue = Effect.fn("RemoteCoordinatorOutbox.enqueue")(function* (
    report: QueuedRemoteCoordinatorReport,
  ) {
    const now = yield* DateTime.now;
    yield* sql`
      DELETE FROM remote_coordinator_reports
      WHERE created_at < ${DateTime.formatIso(DateTime.subtract(now, { days: REPORT_RETENTION_DAYS }))}
    `.pipe(Effect.orDie);
    yield* sql`
      INSERT OR IGNORE INTO remote_coordinator_reports (
        origin_environment_id,
        coordinator_thread_id,
        coordinator_role,
        thread_id,
        thread_title,
        kind,
        text,
        dedupe_key,
        created_at
      ) VALUES (
        ${report.originEnvironmentId},
        ${report.coordinatorThreadId},
        ${report.coordinatorRole},
        ${report.threadId},
        ${report.threadTitle},
        ${report.kind},
        ${report.text},
        ${report.dedupeKey},
        ${DateTime.formatIso(now)}
      )
    `.pipe(Effect.orDie);
    yield* PubSub.publish(published, report.originEnvironmentId);
  });

  const waitAfter = Effect.fn("RemoteCoordinatorOutbox.waitAfter")(function* (
    originEnvironmentId: EnvironmentId,
    after: number,
    timeoutMs: number,
  ) {
    const consumer = consumerOf(originEnvironmentId);
    consumer.polling += 1;
    consumer.lastPollAt = yield* Clock.currentTimeMillis;
    return yield* Effect.gen(function* () {
      const existing = yield* rowsAfter(originEnvironmentId, after);
      if (existing.length > 0) return page(existing, after);
      return yield* Effect.scoped(
        Effect.gen(function* () {
          // Subscribing before the second read keeps an enqueue made in between from being lost.
          const subscription = yield* PubSub.subscribe(published);
          const arrived = yield* rowsAfter(originEnvironmentId, after);
          if (arrived.length > 0) return page(arrived, after);
          yield* Stream.fromSubscription(subscription).pipe(
            Stream.filter((origin) => origin === originEnvironmentId),
            Stream.runHead,
            Effect.timeoutOption(Duration.millis(timeoutMs)),
          );
          return page(yield* rowsAfter(originEnvironmentId, after), after);
        }),
      );
    }).pipe(
      Effect.ensuring(
        Clock.currentTimeMillis.pipe(
          Effect.tap((now) =>
            Effect.sync(() => {
              consumer.polling -= 1;
              consumer.lastPollAt = now;
            }),
          ),
        ),
      ),
    );
  });

  const consumerAlive: RemoteCoordinatorOutbox["Service"]["consumerAlive"] = Effect.fn(
    "RemoteCoordinatorOutbox.consumerAlive",
  )(function* (originEnvironmentId) {
    const consumer = consumers.get(originEnvironmentId);
    if (consumer === undefined) return false;
    if (consumer.polling > 0) return true;
    return (yield* Clock.currentTimeMillis) - consumer.lastPollAt <= CONSUMER_ALIVE_WINDOW_MS;
  });

  return RemoteCoordinatorOutbox.of({ enqueue, waitAfter, consumerAlive });
});

export const layer = Layer.effect(RemoteCoordinatorOutbox, make);
