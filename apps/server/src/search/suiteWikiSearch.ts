/**
 * Wiki search merging over one snapshot's pages: lexical hits (with their claim citations)
 * merged with semantic hits over the same pages. Semantic ids no page holds are dropped, so a
 * disabled or stale page can never surface through this merge.
 */
import type { WikiCitation, WikiPage } from "@kcode/contracts";

import {
  searchWikiPagesWithScores,
  type AgentSearchCitation,
  type AgentSearchHit,
} from "../wiki/agentView.ts";
import { passagesOf } from "./indexText.ts";
import { fuseHits, windowAround, type SemanticHit } from "./suiteSearchShared.ts";

const WIKI_SEARCH_LIMIT = 20;
/** Body chunks are at most 700 characters in the index, so a chunk citation can sit this far past its start. */
const CHUNK_CHARS = 700;

const CLAIM_PREFIX = "claim:";

const toSearchCitation = (citation: WikiCitation): AgentSearchCitation => ({
  marker: citation.marker,
  quote: citation.quote,
  sourceKind: citation.sourceKind,
  sourceRef: citation.sourceRef,
  sourceOrigin: citation.sourceOrigin,
  sourceAt: citation.sourceAt,
});

/** Body position of a claim's text, falling back to its source quote; -1 when neither is in the body. */
const positionOf = (page: WikiPage, citation: WikiCitation): number => {
  const textAt = citation.text === "" ? -1 : page.body.indexOf(citation.text);
  if (textAt >= 0) return textAt;
  return citation.quote === "" ? -1 : page.body.indexOf(citation.quote);
};

/**
 * Citations inside the chunk starting at `offset`. Offset 0 is a real chunk (the first body
 * chunk and the `head` passage both start there), so it is never treated as "no position".
 */
const citationsNearOffset = (page: WikiPage, offset: number): Array<WikiCitation> =>
  page.citations.filter((citation) => {
    const at = positionOf(page, citation);
    return at >= 0 && at >= offset - 200 && at <= offset + CHUNK_CHARS;
  });

/** The claim a `claim:<claimId>` passage key names, by claim id or marker. */
const citationForPassageKey = (
  page: WikiPage,
  passageKey: string | undefined,
): WikiCitation | undefined => {
  if (passageKey === undefined || !passageKey.startsWith(CLAIM_PREFIX)) return undefined;
  const ref = passageKey.slice(CLAIM_PREFIX.length);
  return (
    page.citations.find((citation) => citation.claimId === ref) ??
    page.citations.find((citation) => citation.marker === ref)
  );
};

/** Excerpt anchored on a claim: its body window when the body holds it, else the claim text itself. */
const excerptForCitation = (page: WikiPage, citation: WikiCitation): string => {
  const at = positionOf(page, citation);
  if (at >= 0) return windowAround(page.body, at);
  return windowAround(citation.text !== "" ? citation.text : citation.quote, 0);
};

const dedupCitations = (
  primary: WikiCitation | undefined,
  rest: ReadonlyArray<WikiCitation>,
): Array<WikiCitation> => {
  const seen = new Set<string>();
  const out: Array<WikiCitation> = [];
  for (const citation of primary === undefined ? rest : [primary, ...rest]) {
    if (seen.has(citation.marker)) continue;
    seen.add(citation.marker);
    out.push(citation);
  }
  return out;
};

/**
 * Mirror passages for one snapshot, mirroring the home index: a `head` passage, body `chunk:<n>`
 * passages at their body offsets, and one `claim:<claimId>` passage per citation carrying its
 * body position. Duplicate claims on a page are embedded once.
 */
export const wikiMirrorPassages = (
  pages: ReadonlyArray<WikiPage>,
): Array<{
  readonly id: string;
  readonly text: string;
  readonly offset: number;
  readonly passageKey: string;
}> => {
  const passages: Array<{
    id: string;
    text: string;
    offset: number;
    passageKey: string;
  }> = [];
  for (const page of pages) {
    const head = `${page.title}\n${page.summary}`.trim();
    if (head.length > 0)
      passages.push({ id: page.slug, text: head, offset: 0, passageKey: "head" });
    for (const chunk of passagesOf("chunk", page.body, null, null)) {
      passages.push({
        id: page.slug,
        text: chunk.text,
        offset: chunk.offset,
        passageKey: chunk.key,
      });
    }
    const seenClaims = new Set<string>();
    for (const citation of page.citations) {
      if (seenClaims.has(citation.claimId)) continue;
      seenClaims.add(citation.claimId);
      const text = `${citation.text} ${citation.quote}`.trim();
      if (text === "") continue;
      const at = positionOf(page, citation);
      passages.push({
        id: page.slug,
        text,
        offset: at >= 0 ? at : 0,
        passageKey: `${CLAIM_PREFIX}${citation.claimId}`,
      });
    }
  }
  return passages;
};

export const mergedWikiHits = (
  pages: ReadonlyArray<WikiPage>,
  query: string,
  semantic: ReadonlyArray<SemanticHit>,
  limit: number = WIKI_SEARCH_LIMIT,
): Array<{ readonly hit: AgentSearchHit; readonly score: number }> => {
  const lexical = searchWikiPagesWithScores(pages, query, limit);
  if (semantic.length === 0) {
    return lexical.map((entry) => ({ hit: entry.hit, score: entry.score }));
  }
  const lexicalBySlug = new Map(lexical.map((entry) => [entry.hit.slug, entry.hit]));
  const pageBySlug = new Map(pages.map((page) => [page.slug, page]));
  const semanticBySlug = new Map<string, SemanticHit>();
  for (const hit of semantic) {
    const current = semanticBySlug.get(hit.id);
    if (current === undefined || hit.score > current.score) semanticBySlug.set(hit.id, hit);
  }
  const fused = fuseHits(
    lexical.map((entry) => entry.hit.slug),
    semantic,
    lexical.length + semantic.length,
  );
  const out: Array<{ hit: AgentSearchHit; score: number }> = [];
  for (const hit of fused) {
    const page = pageBySlug.get(hit.id);
    if (page === undefined) continue;
    const semanticHit = semanticBySlug.get(hit.id);
    const claim = citationForPassageKey(page, semanticHit?.passageKey);
    const lexicalHit = lexicalBySlug.get(hit.id);
    if (lexicalHit !== undefined) {
      // Lexical citations stay intact; a semantic claim passage only adds its own citation.
      const missing =
        claim !== undefined && !lexicalHit.citations.some((c) => c.marker === claim.marker)
          ? [toSearchCitation(claim)]
          : [];
      out.push({
        hit:
          missing.length === 0
            ? lexicalHit
            : { ...lexicalHit, citations: [...lexicalHit.citations, ...missing] },
        score: hit.score,
      });
      continue;
    }
    const offset = semanticHit?.offset ?? 0;
    const near = semanticHit?.passageKey === "head" ? [] : citationsNearOffset(page, offset);
    const citations = dedupCitations(claim, near);
    const anchor = claim ?? (semanticHit?.passageKey === "head" ? undefined : citations[0]);
    out.push({
      hit: {
        slug: page.slug,
        title: page.title,
        category: page.category,
        excerpt:
          anchor !== undefined
            ? excerptForCitation(page, anchor)
            : offset > 0
              ? windowAround(page.body, offset)
              : page.summary !== ""
                ? page.summary.slice(0, 200)
                : windowAround(page.body, 0),
        updatedAt: page.updatedAt,
        generated: page.generated,
        citations: citations.map(toSearchCitation),
      },
      score: hit.score,
    });
  }
  return out.slice(0, limit);
};
