import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { SuiteKanbanView } from "../components/suites/kanban/SuiteKanbanView";

interface SuiteKanbanSearch {
  readonly card?: string | undefined;
}

const optionalCard = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 64 ? value : undefined;

export const Route = createFileRoute("/_chat/suites/$environmentId/$suiteId/kanban")({
  validateSearch: (raw: Record<string, unknown>): SuiteKanbanSearch => {
    const card = optionalCard(raw.card);
    return card === undefined ? {} : { card };
  },
  component: function SuiteKanbanRoute() {
    const params = Route.useParams();
    const search = Route.useSearch();
    return (
      <SuiteKanbanView
        environmentId={EnvironmentId.make(params.environmentId)}
        suiteId={SuiteId.make(params.suiteId)}
        cardRef={search.card ?? null}
      />
    );
  },
});
