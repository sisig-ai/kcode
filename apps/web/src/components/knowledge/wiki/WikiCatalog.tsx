import type {
  WikiFinding,
  WikiFindingKind,
  WikiIndex,
  WikiRunSummary,
  WikiSearchHit,
} from "@kcode/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { Input } from "../../ui/input";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import {
  WIKI_FINDING_KIND_LABELS,
  WIKI_RUN_AUTO_APPLIED_LABEL,
  WIKI_RUN_KIND_LABELS,
  WIKI_RUN_PAGES_HELD_LABEL,
  WIKI_RUN_PAGES_SKIPPED_LABEL,
  WIKI_RUN_STATE_LABELS,
  wikiRunSummaryText,
} from "../../suites/wiki/wikiLabels";
import { Knowledge } from "../KnowledgeSlots";
import type { WikiSource } from "./wikiSource";

const SEARCH_DEBOUNCE_MS = 200;

const CONFLICT_MARKER_LABEL = msg("Conflict");
const STALE_MARKER_LABEL = msg("Stale");

const RUN_STATE_VARIANTS = {
  claimed: "info",
  planned: "warning",
  applied: "success",
  noop: "outline",
  failed: "error",
  rejected: "outline",
  undone: "outline",
} as const;

function categoryLabel(category: string) {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

export interface WikiCatalogProps {
  readonly source: WikiSource;
  readonly index: WikiIndex;
  readonly runs: ReadonlyArray<WikiRunSummary>;
  readonly lintFindings: ReadonlyArray<WikiFinding>;
  readonly selectedSlug: string | null;
  readonly onOpenSlug: (slug: string) => void;
  readonly onOpenRun: (runId: string) => void;
}

export function WikiCatalog({
  source,
  index,
  runs,
  lintFindings,
  selectedSlug,
  onOpenSlug,
  onOpenRun,
}: WikiCatalogProps) {
  const gt = useGT();
  const m = useMessages();
  const search = source.commands.search;
  const scopeKey = source.scopeKey;
  const [query, setQuery] = useState("");
  const [answer, setAnswer] = useState<{
    readonly needle: string;
    readonly hits: ReadonlyArray<WikiSearchHit> | null;
  } | null>(null);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- waits for a pause in typing, then asks the server which pages match
  useEffect(() => {
    const needle = query.trim();
    if (needle.length === 0) return;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void search(needle).then((result) => {
        if (cancelled) return;
        setAnswer({
          needle,
          hits: result._tag === "Success" ? result.value.hits : null,
        });
      });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the query or wiki scope changes which pages are searched
  }, [query, scopeKey, search]);

  const standingOrders = index.pages.find((page) => page.slug === "standing-orders");
  const grouped = new Map<string, Array<(typeof index.pages)[number]>>();
  for (const page of index.pages) {
    if (page.slug === "standing-orders") continue;
    const group = grouped.get(page.category);
    if (group === undefined) grouped.set(page.category, [page]);
    else group.push(page);
  }
  const categories = [...index.categories];
  for (const category of grouped.keys()) {
    if (!categories.includes(category)) categories.push(category);
  }

  const trimmedQuery = query.trim();
  const currentAnswer = trimmedQuery.length > 0 && answer?.needle === trimmedQuery ? answer : null;
  const visibleHits =
    trimmedQuery.length === 0
      ? null
      : currentAnswer !== null
        ? currentAnswer.hits
        : answer !== null && answer.hits !== null
          ? answer.hits
          : null;
  const showNoMatches =
    currentAnswer !== null && currentAnswer.hits !== null && currentAnswer.hits.length === 0;
  const searchHits = showNoMatches ? (
    <p className="border-b border-border/50 px-3 py-3 text-muted-foreground text-xs">
      <T>No matches</T>
    </p>
  ) : visibleHits === null || visibleHits.length === 0 ? null : (
    <ul className="flex flex-col gap-0.5 border-b border-border/50 px-2 py-2">
      {visibleHits.map((hit) => (
        <li key={hit.slug}>
          <Knowledge.Row onClick={() => onOpenSlug(hit.slug)}>
            <SharedTooltipTrigger
              render={<Knowledge.RowTitle className="min-w-0" />}
              label={hit.title}
            >
              {hit.title}
            </SharedTooltipTrigger>
            <span className="line-clamp-2 text-muted-foreground text-xs">{hit.snippet}</span>
          </Knowledge.Row>
        </li>
      ))}
    </ul>
  );

  const pageMarkers = new Map<string, { conflict: boolean; stale: boolean }>();
  const findingCounts = new Map<WikiFindingKind, number>();
  for (const finding of lintFindings) {
    findingCounts.set(finding.kind, (findingCounts.get(finding.kind) ?? 0) + 1);
    if (finding.slug === null) continue;
    const marker = pageMarkers.get(finding.slug) ?? { conflict: false, stale: false };
    if (finding.kind === "stale") marker.stale = true;
    else if (finding.kind === "owner_conflict" || finding.kind === "contradiction") {
      marker.conflict = true;
    }
    pageMarkers.set(finding.slug, marker);
  }

  return (
    <div className="flex flex-col @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:flex-1 @min-[768px]/wiki:overflow-y-auto">
      <div className="flex flex-col gap-1 px-2 py-2">
        <Input
          size="sm"
          value={query}
          placeholder={gt`Search the wiki`}
          aria-label={gt`Search the wiki`}
          onChange={(event) => {
            const value = event.target.value;
            setQuery(value);
            if (value.trim().length === 0) setAnswer(null);
          }}
        />
      </div>
      {searchHits ?? (
        <nav aria-label={gt`Wiki catalog`} className="flex flex-col gap-3 px-2 py-2">
          {standingOrders === undefined ? null : (
            <WikiCatalogPage
              page={standingOrders}
              selected={selectedSlug === standingOrders.slug}
              markers={pageMarkers.get(standingOrders.slug)}
              onOpen={() => onOpenSlug(standingOrders.slug)}
            />
          )}
          {categories.map((category) => {
            const pages = grouped.get(category) ?? [];
            if (pages.length === 0) return null;
            return (
              <section key={category} className="flex flex-col gap-0.5">
                <Knowledge.Heading
                  count={pages.length}
                  className="sticky top-0 z-10 -mx-2 bg-background px-4 surface-grain"
                >
                  {categoryLabel(category)}
                </Knowledge.Heading>
                <ul className="flex flex-col gap-0.5">
                  {pages.map((page) => (
                    <li key={page.slug}>
                      <WikiCatalogPage
                        page={page}
                        selected={selectedSlug === page.slug}
                        markers={pageMarkers.get(page.slug)}
                        onOpen={() => onOpenSlug(page.slug)}
                      />
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {index.pages.length === 1 && standingOrders !== undefined ? (
            <p className="px-2 text-muted-foreground text-xs">
              <T>No pages yet.</T>
            </p>
          ) : null}
        </nav>
      )}

      <section className="flex flex-col gap-1 border-t border-border/50 px-2 py-2">
        <h3 className="px-2 font-medium text-muted-foreground text-xs">
          <T>Activity</T>
        </h3>
        {runs.length === 0 ? (
          <p className="px-2 text-muted-foreground text-xs">
            <T>No runs yet.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {runs.map((run) => {
              const summary = wikiRunSummaryText(run, m) ?? run.summary;
              const held = run.counts?.pagesHeld ?? 0;
              const skipped = run.counts?.pagesSkipped ?? 0;
              return (
                <li key={run.runId}>
                  <button
                    type="button"
                    className="flex w-full cursor-pointer flex-col gap-1 rounded-md px-2 py-1.5 text-left hover:bg-accent/60 focus-visible:outline-2 focus-visible:outline-ring"
                    onClick={() => onOpenRun(run.runId)}
                  >
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span className="min-w-0 flex-1 truncate text-foreground text-xs">
                        {m(WIKI_RUN_KIND_LABELS[run.kind])}
                      </span>
                      {run.autoApplied ? (
                        <Badge size="sm" variant="success">
                          {m(WIKI_RUN_AUTO_APPLIED_LABEL)}
                        </Badge>
                      ) : null}
                      {held > 0 ? (
                        <Badge size="sm" variant="warning">
                          {m(WIKI_RUN_PAGES_HELD_LABEL({ count: held }))}
                        </Badge>
                      ) : null}
                      {skipped > 0 ? (
                        <Badge size="sm" variant="outline">
                          {m(WIKI_RUN_PAGES_SKIPPED_LABEL({ count: skipped }))}
                        </Badge>
                      ) : null}
                      <Badge size="sm" variant={RUN_STATE_VARIANTS[run.state]}>
                        {m(WIKI_RUN_STATE_LABELS[run.state])}
                      </Badge>
                    </span>
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-muted-foreground text-xs">
                      <span>{formatRelativeTimeLabel(run.createdAt, undefined, m)}</span>
                      {summary === null ? null : <span className="truncate">{summary}</span>}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-1 border-t border-border/50 px-2 py-2">
        <h3 className="px-2 font-medium text-muted-foreground text-xs">
          <T>Health</T>
        </h3>
        {findingCounts.size === 0 ? (
          <p className="px-2 text-muted-foreground text-xs">
            <T>No problems found.</T>
          </p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {[...findingCounts.entries()].map(([kind, count]) => (
              <li
                key={kind}
                className="flex items-center justify-between gap-2 px-2 py-0.5 text-xs"
              >
                <span className="min-w-0 truncate text-foreground">
                  {m(WIKI_FINDING_KIND_LABELS[kind])}
                </span>
                <span className="shrink-0 tabular-nums text-muted-foreground">{count}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

function WikiCatalogPage({
  page,
  selected,
  markers,
  onOpen,
}: {
  readonly page: { readonly slug: string; readonly title: string; readonly summary: string };
  readonly selected: boolean;
  readonly markers: { readonly conflict: boolean; readonly stale: boolean } | undefined;
  readonly onOpen: () => void;
}) {
  const m = useMessages();
  return (
    <Knowledge.Row
      data-wiki-page={page.slug}
      aria-current={selected ? "page" : undefined}
      onClick={onOpen}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <SharedTooltipTrigger
          render={<Knowledge.RowTitle className="min-w-0 flex-1" />}
          label={page.title}
        >
          {page.title}
        </SharedTooltipTrigger>
        {markers?.conflict === true ? (
          <Badge size="sm" variant="warning" className="shrink-0">
            {m(CONFLICT_MARKER_LABEL)}
          </Badge>
        ) : null}
        {markers?.stale === true ? (
          <Badge size="sm" variant="warning" className="shrink-0">
            {m(STALE_MARKER_LABEL)}
          </Badge>
        ) : null}
      </span>
      {page.summary.length === 0 ? null : (
        <SharedTooltipTrigger
          render={<span className="min-w-0 truncate text-muted-foreground text-xs" />}
          label={page.summary}
        >
          {page.summary}
        </SharedTooltipTrigger>
      )}
    </Knowledge.Row>
  );
}
