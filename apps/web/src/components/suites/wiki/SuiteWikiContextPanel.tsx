import type {
  EnvironmentId,
  SuiteId,
  WikiCitation,
  WikiPage,
  WikiPageSummary,
} from "@kcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { useState, type ReactNode } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import {
  WIKI_QUOTE_STATE_LABELS,
  WIKI_SOURCE_KIND_LABELS,
  WIKI_SOURCE_ORIGIN_LABELS,
} from "./wikiLabels";
import { wikiCitationNumbers, wikiOrderedCitations } from "./wikiMarkdown";

const REPORT_SOURCE_LABEL = msg("Thread report");

export function SuiteWikiContextPanel({
  page,
  pages,
  onOpenSlug,
  environmentId,
  suiteId,
}: {
  readonly page: WikiPage;
  readonly pages: ReadonlyArray<WikiPageSummary>;
  readonly onOpenSlug: (slug: string) => void;
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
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
        <h3 className="font-medium text-muted-foreground text-xs uppercase tracking-wide">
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
                    environmentId={environmentId}
                    suiteId={suiteId}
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
  environmentId,
  suiteId,
}: {
  readonly citation: WikiCitation;
  readonly number: number;
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
}) {
  const m = useMessages();
  const navigate = useNavigate();
  const quoteState = WIKI_QUOTE_STATE_LABELS[citation.quoteState];
  const ref =
    citation.sourceKind === "report"
      ? m(REPORT_SOURCE_LABEL)
      : citation.sourceKind === "artifact" && citation.unit !== null
        ? `${citation.sourceRef} · ${citation.unit}`
        : citation.sourceRef;
  return (
    <li
      id={`cite-${citation.marker}`}
      className="flex scroll-mt-4 flex-col gap-1 rounded-md border border-border/50 p-2"
      data-wiki-citation={citation.marker}
    >
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-muted font-medium text-muted-foreground text-2xs tabular-nums">
          {number}
        </span>
        <Badge size="sm" variant="outline">
          {m(WIKI_SOURCE_KIND_LABELS[citation.sourceKind])}
        </Badge>
        <Badge
          size="sm"
          variant={citation.sourceOrigin === "owner" ? "default" : "secondary"}
          data-wiki-owner={citation.sourceOrigin === "owner" ? "" : undefined}
        >
          {m(WIKI_SOURCE_ORIGIN_LABELS[citation.sourceOrigin])}
        </Badge>
        {quoteState === undefined ? null : (
          <Badge size="sm" variant="warning">
            {m(quoteState)}
          </Badge>
        )}
      </div>
      <blockquote className="border-s-2 border-border/70 ps-2 text-foreground text-xs italic">
        {citation.quote}
      </blockquote>
      {citation.sourceKind === "kanban" ? (
        <button
          type="button"
          className="w-fit cursor-pointer break-words rounded-md px-1 py-0.5 text-left text-muted-foreground text-xs hover:bg-accent/60 hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() =>
            void navigate({
              to: "/suites/$environmentId/$suiteId/kanban",
              params: { environmentId, suiteId },
              search: { card: citation.sourceRef },
            })
          }
        >
          {ref}
        </button>
      ) : (
        <p className="break-words text-muted-foreground text-xs">{ref}</p>
      )}
      <p className="text-muted-foreground text-xs opacity-70">
        {formatRelativeTimeLabel(citation.sourceAt, undefined, m)}
      </p>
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
