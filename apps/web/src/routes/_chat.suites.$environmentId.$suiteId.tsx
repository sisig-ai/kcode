import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute, notFound } from "@tanstack/react-router";
import * as Schema from "effect/Schema";

import { SuiteView } from "../components/suites/SuiteView";

const isEnvironmentId = Schema.is(EnvironmentId);
const isSuiteId = Schema.is(SuiteId);

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId")({
  beforeLoad: ({ params }) => {
    if (!isEnvironmentId(params.environmentId) || !isSuiteId(params.suiteId)) {
      throw notFound();
    }
  },
  component: function SuiteRoute() {
    const params = Route.useParams();
    return (
      <SuiteView
        environmentId={EnvironmentId.make(params.environmentId)}
        suiteId={SuiteId.make(params.suiteId)}
      />
    );
  },
});
