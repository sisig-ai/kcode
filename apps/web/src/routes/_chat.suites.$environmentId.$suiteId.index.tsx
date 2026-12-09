import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { SuiteView } from "../components/suites/SuiteView";

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId/")({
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
