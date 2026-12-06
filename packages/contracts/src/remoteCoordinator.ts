/** What this environment queues for a coordinator on a linked environment, and its wait tool. */
import { EnvironmentId, NonNegativeInt, ThreadId } from "./baseSchemas.ts";
import { AgentRole } from "./maestro.ts";
import * as Schema from "effect/Schema";

/** Internal: a linked environment collects the reports and messages its coordinator threads queued here. */
export const KCODE_COORDINATOR_REPORTS_WAIT_TOOL = "kcode_coordinator_reports_wait";

export const RemoteCoordinatorReportKind = Schema.Literals(["report", "message"]);
export type RemoteCoordinatorReportKind = typeof RemoteCoordinatorReportKind.Type;

export const RemoteCoordinatorReport = Schema.Struct({
  id: NonNegativeInt,
  dedupeKey: Schema.String,
  coordinatorThreadId: ThreadId,
  coordinatorRole: AgentRole,
  threadId: ThreadId,
  threadTitle: Schema.String,
  kind: RemoteCoordinatorReportKind,
  text: Schema.String,
  createdAt: Schema.String,
});
export type RemoteCoordinatorReport = typeof RemoteCoordinatorReport.Type;

export const RemoteCoordinatorReportsWaitInput = Schema.Struct({
  originEnvironmentId: EnvironmentId,
  /** The cursor the caller read through; the wait returns rows after it. */
  after: Schema.optional(NonNegativeInt),
  timeoutMs: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30_000 }))),
});
export type RemoteCoordinatorReportsWaitInput = typeof RemoteCoordinatorReportsWaitInput.Type;

export const RemoteCoordinatorReportsWaitResult = Schema.Struct({
  reports: Schema.Array(RemoteCoordinatorReport),
  cursor: NonNegativeInt,
});
export type RemoteCoordinatorReportsWaitResult = typeof RemoteCoordinatorReportsWaitResult.Type;
