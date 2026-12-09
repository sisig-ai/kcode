import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute, notFound, Outlet } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

const isEnvironmentId = Schema.is(EnvironmentId);
const isSuiteId = Schema.is(SuiteId);

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId")({
  beforeLoad: ({ params }) => {
    if (!isEnvironmentId(params.environmentId) || !isSuiteId(params.suiteId)) {
      throw notFound();
    }
  },
  component: Outlet,
});
