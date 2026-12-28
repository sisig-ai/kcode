import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { WikiPageSummary } from "@kcode/contracts";
import { Link, useRouter } from "@tanstack/react-router";
import { plural, part, T, useGT } from "gt-react";
import { BookOpenIcon } from "lucide-react";
import { useState } from "react";

import { useRelativeTimeState } from "../../hooks/useRelativeTimeState";
import { openSuite } from "../../suiteRoutes";
import { retrySuiteWikiIndex, useSuiteWikiIndexes } from "../../state/suiteWikiIndex";
import { useSuites } from "../../state/suites";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { SuiteMark } from "../suites/suiteIcons";
import { homeSuiteKey, selectHomeWikiGroups, type HomeWikiGroup } from "./home.logic";
import { cn } from "../../lib/utils";

function WikiPageRelativeTime({ timestamp }: { readonly timestamp: string }) {
  const state = useRelativeTimeState(timestamp);
  if (state.status !== "relative") return null;
  return <span className="shrink-0">{state.label}</span>;
}

function WikiPageCard({
  suite,
  page,
}: {
  readonly suite: ScopedSuite;
  readonly page: WikiPageSummary;
}) {
  return (
    <Link
      to="/suites/$environmentId/$suiteId/wiki/$slug"
      params={{ environmentId: suite.environmentId, suiteId: suite.id, slug: page.slug }}
      className="flex flex-col gap-1.5 rounded-lg border border-border bg-card p-3 text-start transition-colors outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
    >
      <span className="text-sm font-medium line-clamp-2">{page.title}</span>
      {page.summary.length > 0 ? (
        <span className="text-xs text-muted-foreground line-clamp-2">{page.summary}</span>
      ) : null}
      <span className="mt-auto flex items-center justify-between gap-2 pt-1 text-2xs text-muted-foreground">
        <span className="min-w-0 truncate">{page.category}</span>
        <WikiPageRelativeTime timestamp={page.updatedAt} />
      </span>
    </Link>
  );
}

function WikiGroupSection({ group }: { readonly group: HomeWikiGroup }) {
  const gt = useGT();
  const router = useRouter();
  const { suite } = group;
  const pageCountLabel = gt`${plural(
    { count: group.totalPageCount },
    {
      one: part`${{ count: group.totalPageCount }} page`,
      other: part`${{ count: group.totalPageCount }} pages`,
    },
  )}`;

  return (
    <section className="flex flex-col gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <SuiteMark suite={suite} className="size-3.5" />
        <button
          type="button"
          className="min-w-0 truncate text-sm font-medium outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
          onClick={() => openSuite(router, suite)}
        >
          {suite.title}
        </button>
        <span className="shrink-0 text-xs text-muted-foreground">{pageCountLabel}</span>
        {group.pendingClaims > 0 && suite.wiki?.autoApply !== true ? (
          <Badge variant="warning" size="sm">
            {gt`${{ count: group.pendingClaims }} to review`}
          </Badge>
        ) : null}
        <Link
          to="/suites/$environmentId/$suiteId/wiki"
          params={{ environmentId: suite.environmentId, suiteId: suite.id }}
          className="ms-auto shrink-0 text-xs font-medium text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
        >
          <T>Open Wiki</T>
        </Link>
      </div>
      {group.state === "disabled" ? (
        <p className="text-sm text-muted-foreground">
          <T>Wiki is off for this Suite</T>
        </p>
      ) : group.state === "empty" ? (
        <p className="text-sm text-muted-foreground">
          <T>No pages yet</T>
        </p>
      ) : group.state === "loading" ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-hidden>
          <Skeleton shape="card" className="h-24" />
          <Skeleton shape="card" className="h-24" />
        </div>
      ) : group.state === "error" ? (
        <div className="flex items-center gap-3">
          <p className="text-sm text-muted-foreground">
            <T>Couldn't load this wiki</T>
          </p>
          <Button
            size="sm"
            variant="outline"
            onClick={() => retrySuiteWikiIndex(suite.environmentId, suite.id)}
          >
            <T>Retry</T>
          </Button>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            {group.pages.map((page) => (
              <WikiPageCard key={page.slug} suite={suite} page={page} />
            ))}
          </div>
          {group.totalPageCount > group.pages.length ? (
            <Link
              to="/suites/$environmentId/$suiteId/wiki"
              params={{ environmentId: suite.environmentId, suiteId: suite.id }}
              className="w-max text-xs font-medium text-muted-foreground outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70"
            >
              {gt`View all ${{ count: group.totalPageCount }} pages`}
            </Link>
          ) : null}
        </>
      )}
    </section>
  );
}

export function HomeWiki() {
  const suites = useSuites();
  const indexes = useSuiteWikiIndexes(suites);
  const [selectedSuiteKey, setSelectedSuiteKey] = useState<string | null>(null);

  const wikiSuites = suites.filter(
    (suite) => suite.archivedAt === null && suite.wiki !== undefined,
  );
  const groups = selectHomeWikiGroups(suites, indexes, selectedSuiteKey);

  return (
    <section className="flex flex-col gap-4">
      <h2 className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
        <BookOpenIcon aria-hidden className="size-4" />
        <T>Wiki</T>
      </h2>
      {wikiSuites.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          <T>Suites with a wiki show their pages here.</T>
        </p>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-pressed={selectedSuiteKey === null}
              onClick={() => setSelectedSuiteKey(null)}
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                selectedSuiteKey === null
                  ? "border-border bg-accent font-medium text-foreground"
                  : "border-border bg-card text-muted-foreground hover:bg-accent",
              )}
            >
              <T>All</T>
            </button>
            {wikiSuites.map((suite) => {
              const key = homeSuiteKey(suite);
              const selected = selectedSuiteKey === key;
              return (
                <button
                  key={key}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSelectedSuiteKey(key)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/70",
                    selected
                      ? "border-border bg-accent font-medium text-foreground"
                      : "border-border bg-card text-muted-foreground hover:bg-accent",
                  )}
                >
                  <SuiteMark suite={suite} className="size-3" />
                  <span className="max-w-40 truncate">{suite.title}</span>
                  <span className="text-muted-foreground">{suite.wiki?.pageCount ?? 0}</span>
                </button>
              );
            })}
          </div>
          <div className="flex flex-col gap-8">
            {groups.map((group) => (
              <WikiGroupSection key={homeSuiteKey(group.suite)} group={group} />
            ))}
          </div>
        </>
      )}
    </section>
  );
}
