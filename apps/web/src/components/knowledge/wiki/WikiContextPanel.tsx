import type { WikiCitation, WikiPage, WikiPageSummary } from "@kcode/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { cn } from "~/lib/utils";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  WIKI_QUOTE_STATE_LABELS,
  WIKI_SOURCE_KIND_LABELS,
  WIKI_SOURCE_ORIGIN_LABELS,
} from "../../suites/wiki/wikiLabels";
import { wikiCitationNumbers, wikiOrderedCitations } from "../../suites/wiki/wikiMarkdown";
import type { WikiSource } from "./wikiSource";

const REPORT_SOURCE_LABEL = msg("Thread report");

export function WikiContextPanel({
  source,
  page,
  pages,
  onOpenSlug,
}: {
  readonly source: WikiSource;
  readonly page: WikiPage;
  readonly pages: ReadonlyArray<WikiPageSummary>;
  readonly onOpenSlug: (slug: string) => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(true);
  const numbers = wikiCitationNumbers(page.body);
  const citations = wikiOrderedCitations(page.body, page.citations);
  const titleFor = (slug: string) =>
    pages.find((candidate) => candidate.slug === slug)?.title ?? slug;

  return (
    <div className="flex flex-col @min-[768px]/wiki:max-h-56 @min-[768px]/wiki:overflow-y-auto @min-[1024px]/wiki:min-h-0 @min-[1024px]/wiki:flex-1 @min-[1024px]/wiki:max-h-none">
      <div className="flex items-center justify-between gap-2 px-3 py-2">
        <h3 className="font-medium text-muted-foreground text-xs">
          <T>Context</T>
        </h3>
        <Button
          size="xs"
          variant="ghost"
          aria-expanded={open}
          aria-label={open ? gt`Hide context` : gt`Show context`}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? <ChevronDownIcon /> : <ChevronRightIcon />}
        </Button>
      </div>
      {open ? (
        <div className="flex flex-col gap-4 px-3 pb-4">
          <section className="flex flex-col gap-1.5">
            <h4 className="font-medium text-foreground text-xs">
              <T>Sources</T>
            </h4>
            {citations.length === 0 ? (
              <p className="text-muted-foreground text-xs">
                <T>No citations yet.</T>
              </p>
            ) : (
              <ol className="flex flex-col gap-2">
                {citations.map((citation) => (
                  <WikiCitationRow
                    key={citation.claimId}
                    citation={citation}
                    number={numbers.get(citation.marker) ?? 1}
                    citationTarget={source.citationTarget}
                  />
                ))}
              </ol>
            )}
          </section>

          <WikiLinkList
            title={<T>Linked from</T>}
            slugs={page.linkedFrom}
            titleFor={titleFor}
            onOpenSlug={onOpenSlug}
          />
          <WikiLinkList
            title={<T>Links to</T>}
            slugs={page.linksTo}
            titleFor={titleFor}
            onOpenSlug={onOpenSlug}
          />
        </div>
      ) : null}
    </div>
  );
}

function WikiCitationRow({
  citation,
  number,
  citationTarget,
}: {
  readonly citation: WikiCitation;
  readonly number: number;
  readonly citationTarget: WikiSource["citationTarget"];
}) {
  const m = useMessages();
  const quoteState = WIKI_QUOTE_STATE_LABELS[citation.quoteState];
  const ref =
    citation.sourceKind === "report"
      ? m(REPORT_SOURCE_LABEL)
      : citation.sourceKind === "artifact" && citation.unit !== null
        ? `${citation.sourceRef} · ${citation.unit}`
        : citation.sourceRef;
  const open = citationTarget(citation);
  const refClassName = "min-w-0 flex-1 break-words rounded-sm font-mono text-2xs text-foreground";
  return (
    <li
      id={`cite-${citation.marker}`}
      className="flex scroll-mt-4 flex-col gap-1.5 rounded-md border border-border/50 p-2"
      data-wiki-citation={citation.marker}
    >
      <div className="flex min-w-0 items-start gap-1.5">
        <span className="mt-px flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-muted-foreground text-2xs tabular-nums">
          {number}
        </span>
        <Badge size="sm" variant="outline" className="shrink-0">
          {m(WIKI_SOURCE_KIND_LABELS[citation.sourceKind])}
        </Badge>
        {open === null ? (
          <span className={refClassName}>{ref}</span>
        ) : (
          <button
            type="button"
            className={cn(
              refClassName,
              "cursor-pointer text-left hover:underline focus-visible:outline-2 focus-visible:outline-ring",
            )}
            onClick={open}
          >
            {ref}
          </button>
        )}
      </div>
      <blockquote className="border-s-2 border-border ps-2 wrap-anywhere text-foreground text-xs leading-relaxed">
        {citation.quote}
      </blockquote>
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge
          size="sm"
          variant={citation.sourceOrigin === "owner" ? "info" : "secondary"}
          data-wiki-owner={citation.sourceOrigin === "owner" ? "" : undefined}
        >
          {m(WIKI_SOURCE_ORIGIN_LABELS[citation.sourceOrigin])}
        </Badge>
        {quoteState === undefined ? null : (
          <Badge size="sm" variant="warning">
            {m(quoteState)}
          </Badge>
        )}
        <span className="text-2xs text-muted-foreground tabular-nums">
          {formatRelativeTimeLabel(citation.sourceAt, undefined, m)}
        </span>
      </div>
    </li>
  );
}

function WikiLinkList({
  title,
  slugs,
  titleFor,
  onOpenSlug,
}: {
  readonly title: ReactNode;
  readonly slugs: ReadonlyArray<string>;
  readonly titleFor: (slug: string) => string;
  readonly onOpenSlug: (slug: string) => void;
}) {
  if (slugs.length === 0) return null;
  return (
    <section className="flex flex-col gap-1">
      <h4 className="font-medium text-foreground text-xs">{title}</h4>
      <ul className="flex flex-col gap-0.5">
        {slugs.map((slug) => (
          <li key={slug}>
            <button
              type="button"
              className="w-full cursor-pointer truncate rounded-md px-1 py-0.5 text-left text-muted-foreground text-xs hover:bg-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
              onClick={() => onOpenSlug(slug)}
            >
              {titleFor(slug)}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
