import type { EnvironmentId, SuiteId } from "@kcode/contracts";
import type { AnyRouter } from "@tanstack/react-router";

export type SuiteRouteRef = {
  readonly environmentId: EnvironmentId;
  readonly id: SuiteId;
};

/** The Suite view's route; its route file lands with the Suite view. */
const SUITE_ROUTE = "/suites/$environmentId/$suiteId";

function buildSuiteRouteParams(suite: SuiteRouteRef): {
  environmentId: EnvironmentId;
  suiteId: SuiteId;
} {
  return { environmentId: suite.environmentId, suiteId: suite.id };
}

/** The router keeps reserved characters encoded in location.pathname. */
export function isSuiteRoutePathname(pathname: string, suite: SuiteRouteRef): boolean {
  const parts = pathname.replace(/\/$/, "").split("/");
  if (parts.length !== 4 || parts[0] !== "" || parts[1] !== "suites") return false;
  try {
    return (
      decodeURIComponent(parts[2]!) === suite.environmentId &&
      decodeURIComponent(parts[3]!) === suite.id
    );
  } catch {
    return false;
  }
}

export function openSuite(router: AnyRouter, suite: SuiteRouteRef): void {
  void router.navigate({ to: SUITE_ROUTE, params: buildSuiteRouteParams(suite) });
}
