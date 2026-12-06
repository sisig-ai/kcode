import {
  OrchestratorMcpFailure,
  type RemoteCoordinatorReport,
  type RemoteCoordinatorReportsWaitInput,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";

import { MaestroThreadReports } from "../../../maestro/MaestroThreadReports.ts";
import { RemoteCoordinatorOutbox } from "../../../maestro/RemoteCoordinatorOutbox.ts";
import { ThreadManagementService } from "../../../orchestration-v2/ThreadManagementService.ts";
import { fencingLinkOrigin } from "../../linkOrigin.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { MaestroSendToolkit, type MaestroSendInput } from "./tools.ts";

/** A fenced link sees only reports about threads it started, the same rule its other calls follow. */
const visibleReports = Effect.fnUntraced(function* (
  scope: McpInvocationContext.McpInvocationScope,
  reports: ReadonlyArray<RemoteCoordinatorReport>,
) {
  const fence = fencingLinkOrigin({ scope, caller: undefined });
  if (fence === undefined) return reports;
  const threads = yield* ThreadManagementService;
  const visible: Array<RemoteCoordinatorReport> = [];
  for (const report of reports) {
    const thread = yield* threads
      .getThreadShell(report.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (thread !== null && thread.linkOrigin?.sessionId === fence.sessionId) visible.push(report);
  }
  return visible;
});

export const layer = McpToolAccess.toLayer(MaestroSendToolkit, {
  kcode_maestro_send: McpToolAccess.actsAsCaller((input: MaestroSendInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const reports = yield* MaestroThreadReports;
      const outcome =
        scope.thread === undefined
          ? ({ status: "not_owned" } as const)
          : yield* reports.sendToMaestro(scope.thread.threadId, input.message);
      if (outcome.status === "not_owned") {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message:
            "This turn does not report to Maestro: Maestro did not create this thread or send the message that started this turn.",
        });
      }
      if (outcome.status === "unreachable") {
        return yield* new OrchestratorMcpFailure({
          code: "orchestration_error",
          message: `Maestro's machine (environment ${outcome.environmentId}) is not connected right now, so the message was not delivered. Try again later.`,
        });
      }
      return { delivery: "sent" as const };
    }),
  ),
  kcode_coordinator_reports_wait: McpToolAccess.reads((input: RemoteCoordinatorReportsWaitInput) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      if (scope.client?.linked !== true) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: "Only a linked KCode environment collects the reports queued here.",
        });
      }
      const outbox = yield* RemoteCoordinatorOutbox;
      const page = yield* outbox.waitAfter(
        input.originEnvironmentId,
        input.after ?? 0,
        input.timeoutMs ?? 25_000,
      );
      return {
        reports: yield* visibleReports(scope, page.reports),
        cursor: page.cursor,
      };
    }),
  ),
});
