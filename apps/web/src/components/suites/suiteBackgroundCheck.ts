import type { OrchestrationV2Run } from "@kcode/contracts";
import { isSuiteWakeMessageId } from "@kcode/shared/suiteWakeMessage";

/** A queued run has no provider turn yet, so the orchestrator cannot interrupt it. */
const ACTIVE_RUN_STATUSES: ReadonlySet<OrchestrationV2Run["status"]> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** The background check the Suite is running now: the newest wake run a Stop can reach. */
export function activeBackgroundCheckRun<
  R extends Pick<OrchestrationV2Run, "id" | "userMessageId" | "status">,
>(runs: ReadonlyArray<R>): R | null {
  return (
    runs.findLast(
      (run) => isSuiteWakeMessageId(run.userMessageId) && ACTIVE_RUN_STATUSES.has(run.status),
    ) ?? null
  );
}
