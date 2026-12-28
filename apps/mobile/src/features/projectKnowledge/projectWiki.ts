import type {
  ProjectId,
  WikiIndex,
  WikiPageSummary,
  WikiRunSummary,
  WikiSchedule,
} from "@kcode/contracts";

export const WIKI_PAGE_LINK_PREFIX = "kcode-wiki://page";
const STANDING_ORDERS_SLUG = "standing-orders";

const FENCE_OPEN = /^\s*(```|~~~)/u;
const WIKILINK = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu;
const CITATION = /\[\^([A-Za-z0-9_-]+)\]/gu;
const CONFLICT = /^(\s*)>\s*\[!conflict\]\s*$/iu;

export interface WikiCategoryGroup {
  readonly category: string;
  readonly label: string;
  readonly pages: ReadonlyArray<WikiPageSummary>;
}

export interface WikiPageGroups {
  readonly standingOrders: WikiPageSummary | null;
  readonly categories: ReadonlyArray<WikiCategoryGroup>;
}

export interface WikiRunSelection {
  readonly latest: WikiRunSummary | null;
  /** The newest planned run, which is the one Apply and Reject act on. */
  readonly planned: WikiRunSummary | null;
  /** The newest applied ingest run, which is the one Undo can reverse. */
  readonly latestApplied: WikiRunSummary | null;
}

function categoryLabel(category: string): string {
  return category.charAt(0).toUpperCase() + category.slice(1);
}

/** Groups pages the way the wiki catalog lists them: standing orders first, then categories. */
export function groupWikiPages(index: WikiIndex): WikiPageGroups {
  const standingOrders = index.pages.find((page) => page.slug === STANDING_ORDERS_SLUG) ?? null;
  const grouped = new Map<string, Array<WikiPageSummary>>();
  for (const page of index.pages) {
    if (page.slug === STANDING_ORDERS_SLUG) continue;
    const group = grouped.get(page.category);
    if (group === undefined) grouped.set(page.category, [page]);
    else group.push(page);
  }
  const categories = [...index.categories];
  for (const category of grouped.keys()) {
    if (!categories.includes(category)) categories.push(category);
  }
  return {
    standingOrders,
    categories: categories.flatMap((category) => {
      const pages = grouped.get(category) ?? [];
      return pages.length === 0 ? [] : [{ category, label: categoryLabel(category), pages }];
    }),
  };
}

/** True when Undo can reverse this run: an applied ingest run, or an auto run that applied pages and held the rest. */
export function canUndoWikiRun(run: WikiRunSummary): boolean {
  return (
    run.kind === "ingest" &&
    (run.state === "applied" || (run.state === "planned" && (run.counts?.pagesApplied ?? 0) > 0))
  );
}

export interface WikiRunBadges {
  readonly autoApplied: boolean;
  readonly heldCount: number;
  readonly skippedCount: number;
}

/** The run badges to show: Auto-applied for an auto run, pages held for review, and skipped pages. */
export function wikiRunBadges(run: WikiRunSummary): WikiRunBadges {
  const held = run.counts?.pagesHeld ?? 0;
  const skipped = run.counts?.pagesSkipped ?? 0;
  return {
    autoApplied: run.autoApplied === true,
    heldCount: held > 0 ? held : 0,
    skippedCount: skipped > 0 ? skipped : 0,
  };
}

export interface AutoApplyToggleState {
  readonly value: boolean;
  readonly disabled: boolean;
}

/** The Apply automatically row is independent of Compile daily and needs only schedule permission. */
export function autoApplyToggleState(input: {
  readonly schedule: WikiSchedule;
  readonly autoApply: boolean;
  readonly canSetSchedule: boolean;
  readonly enabled: boolean;
  readonly pending: boolean;
}): AutoApplyToggleState {
  return {
    value: input.autoApply,
    disabled: !input.canSetSchedule || !input.enabled || input.pending,
  };
}

/** The setSchedule input for Compile daily (schedule only) or Apply automatically (autoApply only). */
export function wikiScheduleInput(
  projectId: ProjectId,
  schedule: WikiSchedule | undefined,
  autoApply?: boolean,
): {
  readonly projectId: ProjectId;
  readonly schedule?: WikiSchedule;
  readonly autoApply?: boolean;
} {
  return {
    projectId,
    ...(schedule === undefined ? {} : { schedule }),
    ...(autoApply === undefined ? {} : { autoApply }),
  };
}

export interface WikiScheduleState {
  readonly schedule: WikiSchedule;
  readonly autoApply: boolean;
}

/** A Compile daily change keeps the saved auto-apply setting the server returns. */
export function wikiScheduleAfterChange(value: {
  readonly schedule: WikiSchedule;
  readonly autoApply?: boolean;
}): WikiScheduleState {
  return { schedule: value.schedule, autoApply: value.autoApply ?? false };
}

/** An Apply automatically change stores the autoApply value the server returns, absent meaning off. */
export function wikiAutoApplyAfterChange(value: {
  readonly schedule: WikiSchedule;
  readonly autoApply?: boolean;
}): WikiScheduleState {
  return { schedule: value.schedule, autoApply: value.autoApply ?? false };
}

/** The server returns runs newest first. */
export function selectWikiRuns(runs: ReadonlyArray<WikiRunSummary>): WikiRunSelection {
  return {
    latest: runs[0] ?? null,
    planned: runs.find((run) => run.state === "planned") ?? null,
    latestApplied: runs.find(canUndoWikiRun) ?? null,
  };
}

/** Splits markdown into lines, marking which lines sit inside a fenced code block. */
function walkLines(body: string, visit: (line: string, fenced: boolean) => void) {
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    if (fence !== null) {
      if (line.trimStart().startsWith(fence)) fence = null;
      visit(line, true);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1]!;
      visit(line, true);
      continue;
    }
    visit(line, false);
  }
}

/** Citation marker to its 1-based number, in the order the markers first appear in the body. */
export function wikiCitationNumbers(body: string): ReadonlyMap<string, number> {
  const numbers = new Map<string, number>();
  walkLines(body, (line, fenced) => {
    if (fenced) return;
    for (const match of line.matchAll(CITATION)) {
      const marker = match[1]!;
      if (!numbers.has(marker)) numbers.set(marker, numbers.size + 1);
    }
  });
  return numbers;
}

/** Citations ordered like the markers in the body, with any unplaced citation last. */
export function wikiOrderedCitations<T extends { readonly marker: string }>(
  body: string,
  citations: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const numbers = wikiCitationNumbers(body);
  const rank = (marker: string) => numbers.get(marker) ?? Number.MAX_SAFE_INTEGER;
  return [...citations].sort(
    (left, right) =>
      rank(left.marker) - rank(right.marker) || left.marker.localeCompare(right.marker),
  );
}

/**
 * Turns a stored wiki page body into markdown the app's markdown renderer draws: `[[slug]]`
 * becomes a wiki link, a known-slug miss becomes muted text, and `[^s1]` becomes a numbered link.
 * Fenced code is left alone.
 */
export function wikiMarkdownToReaderMarkdown(
  body: string,
  knownSlugs: ReadonlySet<string>,
  basePath = WIKI_PAGE_LINK_PREFIX,
): string {
  const numbers = wikiCitationNumbers(body);
  const out: string[] = [];
  walkLines(body, (line, fenced) => {
    if (fenced) {
      out.push(line);
      return;
    }
    const conflict = CONFLICT.exec(line);
    if (conflict) {
      out.push(`${conflict[1]!}> **Conflict ·**`);
      return;
    }
    const withLinks = line.replace(WIKILINK, (_match, rawSlug: string, rawLabel?: string) => {
      const slug = rawSlug.trim();
      const label = (rawLabel ?? slug).trim();
      if (!knownSlugs.has(slug)) return `_${label}_`;
      return `[${label}](${basePath}/${encodeURIComponent(slug)})`;
    });
    out.push(
      withLinks.replace(CITATION, (_match, marker: string) => {
        const number = numbers.get(marker) ?? 1;
        return `[${number}](#cite-${marker})`;
      }),
    );
  });
  return out.join("\n");
}

const CITATION_HREF_PREFIX = "#cite-";

/** The citation marker of an in-page citation link, or null for any other href. */
export function wikiCitationMarkerFromHref(href: string): string | null {
  if (!href.startsWith(CITATION_HREF_PREFIX)) return null;
  const marker = href.slice(CITATION_HREF_PREFIX.length);
  return marker.length === 0 ? null : marker;
}

/** The target wiki page slug of an internal wiki link, or null for any other href. */
export function wikiPageSlugFromHref(
  href: string,
  basePath = WIKI_PAGE_LINK_PREFIX,
): string | null {
  const prefix = `${basePath}/`;
  if (!href.startsWith(prefix)) return null;
  const encoded = href.slice(prefix.length).split(/[?#]/, 1)[0] ?? "";
  if (encoded.length === 0 || encoded.includes("/")) return null;
  try {
    return decodeURIComponent(encoded);
  } catch {
    return null;
  }
}
