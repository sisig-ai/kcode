import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { SuiteView } from "../components/suites/SuiteView";

interface SuiteSearch {
  readonly artifact?: string | undefined;
}

const optionalArtifact = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 80 ? value : undefined;

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId/")({
  validateSearch: (raw: Record<string, unknown>): SuiteSearch => {
    const artifact = optionalArtifact(raw.artifact);
    return artifact === undefined ? {} : { artifact };
  },
  component: function SuiteRoute() {
    const params = Route.useParams();
    const search = Route.useSearch();
    return (
      <SuiteView
        environmentId={EnvironmentId.make(params.environmentId)}
        suiteId={SuiteId.make(params.suiteId)}
        artifact={search.artifact ?? null}
      />
    );
  },
});
