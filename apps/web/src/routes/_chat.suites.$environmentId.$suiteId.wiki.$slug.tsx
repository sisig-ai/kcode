import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute, notFound } from "@tanstack/react-router";

import { SuiteWikiView } from "../components/suites/wiki/SuiteWikiView";

const isSlug = (value: string) =>
  value.length > 0 && value.length <= 64 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value);

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId/wiki/$slug")({
  beforeLoad: ({ params }) => {
    if (!isSlug(params.slug)) throw notFound();
  },
  component: function SuiteWikiPageRoute() {
    const params = Route.useParams();
    const search = Route.useSearch();
    return (
      <SuiteWikiView
        environmentId={EnvironmentId.make(params.environmentId)}
        suiteId={SuiteId.make(params.suiteId)}
        slug={params.slug}
        runId={search.run ?? null}
      />
    );
  },
});
