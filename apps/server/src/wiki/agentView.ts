/** Pure reads over a Suite wiki snapshot: conflict blocks, category counts, index bounds, ranked search. */
import type { WikiCitation, WikiPage, WikiPageSummary } from "@kcode/contracts";

import { wordsOf } from "../suite/recall.ts";
import { WIKI_CATEGORIES } from "./types.ts";

export interface AgentCategoryCount {
  readonly category: string;
  readonly count: number;
}

export interface AgentWikiSnapshot {
  readonly enabled: boolean;
  readonly compiledThrough: string | null;
  readonly pendingClaims: number;
  readonly openConflicts: number;
  readonly categories: ReadonlyArray<AgentCategoryCount>;
  readonly pages: ReadonlyArray<WikiPage>;
  /** Pages a bounded copy left out; absent on a full snapshot from this machine. */
  readonly omittedPages?: number | undefined;
}

export interface AgentSearchCitation {
  readonly marker: string;
  readonly quote: string;
  readonly sourceKind: WikiCitation["sourceKind"];
  readonly sourceRef: string;
  readonly sourceOrigin: WikiCitation["sourceOrigin"];
  readonly sourceAt: string;
}

export interface AgentSearchHit {
  readonly slug: string;
  readonly title: string;
  readonly category: string;
  readonly excerpt: string;
  readonly updatedAt: string;
  readonly generated: boolean;
  readonly citations: ReadonlyArray<AgentSearchCitation>;
}

const INDEX_LINE_BUDGET = 8_000;
const SEARCH_HIT_LIMIT = 20;
const EXCERPT_CHARS = 200;
const EXCERPT_BEFORE = 80;

const CONFLICT_HEADER = "> [!conflict]";

/** One block per `> [!conflict]` header, the header and its quoted lines together; the same blocks `SuiteWiki.index` counts. */
export const conflictsOf = (body: string): string[] => {
  const lines = body.split("\n");
  const blocks: string[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!lines[index]!.trimStart().startsWith(CONFLICT_HEADER)) {
      index += 1;
      continue;
    }
    const block = [lines[index]!];
    index += 1;
    while (index < lines.length && lines[index]!.trimStart().startsWith(">")) {
      block.push(lines[index]!);
      index += 1;
    }
    blocks.push(block.join("\n"));
  }
  return blocks;
};

export const categoryCounts = (
  pages: ReadonlyArray<{ readonly category: string }>,
): AgentCategoryCount[] =>
  WIKI_CATEGORIES.map((category) => ({
    category,
    count: pages.filter((page) => page.category === category).length,
  }));

export const indexLineOf = (page: WikiPageSummary): string =>
  `- [[${page.slug}|${page.title}]]: ${page.summary} (updated ${page.updatedAt.slice(0, 10)}, ${page.sourceCount} sources)`;

/** The first pages whose rendered lines fit the budget, plus how many the bound left out. */
export const boundIndexPages = <Page extends WikiPageSummary>(
  pages: ReadonlyArray<Page>,
  budget: number = INDEX_LINE_BUDGET,
  lineOf: (page: Page) => string = indexLineOf,
): {
  readonly pages: ReadonlyArray<Page>;
  readonly omittedPages: number;
  readonly note?: string;
} => {
  const kept: Page[] = [];
  let used = 0;
  for (const page of pages) {
    const line = lineOf(page).length + 1;
    if (kept.length > 0 && used + line > budget) break;
    kept.push(page);
    used += line;
  }
  const omittedPages = pages.length - kept.length;
  const note =
    omittedPages === 0
      ? undefined
      : `${omittedPages} ${omittedPages === 1 ? "page" : "pages"} left out; pass category to narrow it.`;
  return { pages: kept, omittedPages, ...(note === undefined ? {} : { note }) };
};

const includesWord = (text: string, words: ReadonlyArray<string>): boolean => {
  const lower = text.toLowerCase();
  return words.some((word) => lower.includes(word));
};

const scoreOf = (page: WikiPage, words: ReadonlyArray<string>): number => {
  let score = 0;
  for (const word of words) {
    if (page.title.toLowerCase().includes(word)) score += 10;
    if (page.summary.toLowerCase().includes(word)) score += 5;
    if (
      page.citations.some((citation) => includesWord(`${citation.text} ${citation.quote}`, [word]))
    )
      score += 4;
    if (page.body.toLowerCase().includes(word)) score += 1;
  }
  return score;
};

const windowAround = (text: string, index: number): string => {
  const start = Math.max(0, index - EXCERPT_BEFORE);
  const end = Math.min(text.length, start + EXCERPT_CHARS);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
};

const firstMatchIndex = (text: string, words: ReadonlyArray<string>): number => {
  const lower = text.toLowerCase();
  let found = -1;
  for (const word of words) {
    const at = lower.indexOf(word);
    if (at >= 0 && (found === -1 || at < found)) found = at;
  }
  return found;
};

const excerptOf = (page: WikiPage, words: ReadonlyArray<string>): string => {
  const bodyAt = firstMatchIndex(page.body, words);
  if (bodyAt >= 0) return windowAround(page.body, bodyAt);
  const summaryAt = firstMatchIndex(page.summary, words);
  if (summaryAt >= 0) return windowAround(page.summary, summaryAt);
  for (const citation of page.citations) {
    const textAt = firstMatchIndex(citation.text, words);
    if (textAt >= 0) return windowAround(citation.text, textAt);
    const quoteAt = firstMatchIndex(citation.quote, words);
    if (quoteAt >= 0) return windowAround(citation.quote, quoteAt);
  }
  return windowAround(page.title, Math.max(0, firstMatchIndex(page.title, words)));
};

const toSearchCitation = (citation: WikiCitation): AgentSearchCitation => ({
  marker: citation.marker,
  quote: citation.quote,
  sourceKind: citation.sourceKind,
  sourceRef: citation.sourceRef,
  sourceOrigin: citation.sourceOrigin,
  sourceAt: citation.sourceAt,
});

export interface ScoredAgentSearchHit {
  readonly hit: AgentSearchHit;
  readonly score: number;
}

/** Ranked hits with their scores, so hits from several Suites can be ranked together. */
export const searchWikiPagesWithScores = (
  pages: ReadonlyArray<WikiPage>,
  query: string,
  limit: number = SEARCH_HIT_LIMIT,
): ScoredAgentSearchHit[] => {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  return pages
    .map((page) => ({ page, score: scoreOf(page, words) }))
    .filter((entry) => entry.score > 0)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      if (right.page.updatedAt !== left.page.updatedAt) {
        return right.page.updatedAt.localeCompare(left.page.updatedAt);
      }
      return left.page.slug.localeCompare(right.page.slug);
    })
    .slice(0, limit)
    .map(({ page, score }) => ({
      score,
      hit: {
        slug: page.slug,
        title: page.title,
        category: page.category,
        excerpt: excerptOf(page, words),
        updatedAt: page.updatedAt,
        generated: page.generated,
        citations: page.citations
          .filter((citation) => includesWord(`${citation.text} ${citation.quote}`, words))
          .map(toSearchCitation),
      },
    }));
};

/** Ranked hits over compiled pages and their applied claims; title matches weigh most, newest wins a tie. */
export const searchWikiPages = (
  pages: ReadonlyArray<WikiPage>,
  query: string,
  limit: number = SEARCH_HIT_LIMIT,
): AgentSearchHit[] => searchWikiPagesWithScores(pages, query, limit).map((entry) => entry.hit);
