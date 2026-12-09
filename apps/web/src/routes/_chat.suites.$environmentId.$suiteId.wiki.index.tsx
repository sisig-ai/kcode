import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { SuiteWikiView } from "../components/suites/wiki/SuiteWikiView";

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId/wiki/")({
  component: function SuiteWikiRoute() {
    const params = Route.useParams();
    const search = Route.useSearch();
    return (
      <SuiteWikiView
        environmentId={EnvironmentId.make(params.environmentId)}
        suiteId={SuiteId.make(params.suiteId)}
        slug={null}
        runId={search.run ?? null}
      />
    );
  },
});
