import type { WikiIndex } from "@kcode/contracts";
import { T, useGT, useMessages } from "gt-react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import ChatMarkdown from "../../ChatMarkdown";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { wikiMarkdownToReaderMarkdown } from "../../suites/wiki/wikiMarkdown";
import type { WikiPageState } from "./useWiki";
import type { WikiSource } from "./wikiSource";

export interface WikiReaderProps {
  readonly source: WikiSource;
  readonly index: WikiIndex;
  readonly pageState: WikiPageState;
  readonly slug: string | null;
  readonly basePath: string;
  readonly knownSlugs: ReadonlySet<string>;
  readonly onOpenSlug: (slug: string) => void;
  readonly onOpenIndex: () => void;
}

export function WikiReader({
  source: _source,
  index,
  pageState,
  slug,
  basePath,
  knownSlugs,
  onOpenSlug,
  onOpenIndex,
}: WikiReaderProps) {
  const gt = useGT();
  const m = useMessages();
  const onWikiLink = (href: string) => {
    const encoded = href.slice(href.lastIndexOf("/") + 1);
    onOpenSlug(decodeURIComponent(encoded));
  };

  if (slug === null) {
    return (
      <article className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4 @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:flex-1 @min-[768px]/wiki:overflow-y-auto">
        <WikiHeading title={gt`Index`} />
        <ChatMarkdown
          text={wikiMarkdownToReaderMarkdown(index.indexMarkdown, knownSlugs, basePath)}
          cwd={undefined}
          wikiLinkPrefix={`${basePath}/`}
          onWikiLink={onWikiLink}
        />
      </article>
    );
  }

  if (pageState.status === "loading") {
    return (
      <p className="px-4 py-4 text-muted-foreground text-xs">
        <T>Loading</T>
      </p>
    );
  }

  if (pageState.status === "error") {
    return (
      <div className="flex flex-col items-start gap-2 px-4 py-4">
        <p className="text-foreground text-sm">
          <T>This page is not available.</T>
        </p>
        <Button size="xs" variant="outline" onClick={onOpenIndex}>
          <T>Open the index</T>
        </Button>
      </div>
    );
  }

  if (pageState.status !== "ready") return null;
  const page = pageState.page;
  const compiled = page.compiledThrough.length > 0 ? page.compiledThrough : page.updatedAt;
  const markdown = wikiMarkdownToReaderMarkdown(page.body, knownSlugs, basePath);
  return (
    <article className="mx-auto flex w-full max-w-3xl flex-col gap-3 px-4 py-4 @min-[768px]/wiki:min-h-0 @min-[768px]/wiki:flex-1 @min-[768px]/wiki:overflow-y-auto">
      <WikiHeading title={page.title} />
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge size="sm" variant="outline">
          <span className="capitalize">{page.category}</span>
        </Badge>
        <Badge size="sm" variant="secondary">
          {gt`rev ${{ revision: page.revision }}`}
        </Badge>
        <span className="text-muted-foreground text-xs">
          {compiled.length === 0
            ? gt`never compiled`
            : gt`compiled ${{ date: formatRelativeTimeLabel(compiled, undefined, m) }}`}
        </span>
        <span className="text-muted-foreground text-xs">
          {gt`${{ count: page.sourceCount }} sources`}
        </span>
      </div>
      {page.summary.length === 0 ? null : (
        <p className="text-muted-foreground text-xs">{page.summary}</p>
      )}
      <ChatMarkdown
        text={markdown}
        cwd={undefined}
        wikiLinkPrefix={`${basePath}/`}
        onWikiLink={onWikiLink}
      />
    </article>
  );
}

function WikiHeading({ title }: { readonly title: string }) {
  return <h2 className="break-words font-semibold text-foreground text-lg">{title}</h2>;
}
