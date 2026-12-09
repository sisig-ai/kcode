import { blocksNeedingMarkers, markersIn, wikilinksIn } from "./markdown.ts";
import { normalizeWhitespace } from "./quotes.ts";
import {
  PAGE_OVERSIZE_CHARS,
  STALE_DAYS,
  STANDING_ORDERS_SLUG,
  type Finding,
  type SourceKind,
} from "./types.ts";

export interface LintPage {
  slug: string;
  body: string;
  updatedAt: string;
}

export interface LintAppliedClaim {
  claimId: string;
  slug: string;
  marker: string;
  quote: string;
  sourceKind: SourceKind;
  sourceRef: string;
  sourceVersion: string;
}

export interface CurrentSource {
  exists: boolean;
  version: string;
  text: string;
}

export interface LintInput {
  pages: ReadonlyArray<LintPage>;
  applied: ReadonlyArray<LintAppliedClaim>;
  currentSource: (kind: SourceKind, ref: string) => CurrentSource;
  now: Date;
}

export type QuoteState = "valid" | "source_changed" | "source_gone";

export interface QuoteStateEntry {
  claimId: string;
  state: QuoteState;
}

export interface LintResult {
  findings: Finding[];
  quoteStates: QuoteStateEntry[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function lintWiki({ pages, applied, currentSource, now }: LintInput): LintResult {
  const findings: Finding[] = [];
  const slugs = new Set(pages.map((page) => page.slug));
  const inboundCount = new Map<string, number>();

  for (const page of pages) {
    const links = wikilinksIn(page.body);
    for (const target of links) {
      if (slugs.has(target) || target === STANDING_ORDERS_SLUG) continue;
      findings.push({
        kind: "broken_link",
        slug: page.slug,
        detail: `links to missing page [[${target}]]`,
      });
      inboundCount.set(target, (inboundCount.get(target) ?? 0) + 1);
    }
    if (page.body.length > PAGE_OVERSIZE_CHARS) {
      findings.push({
        kind: "oversize",
        slug: page.slug,
        detail: `${page.body.length} characters, over ${PAGE_OVERSIZE_CHARS}`,
      });
    }
    const unmarked = blocksNeedingMarkers(page.body).filter(
      (block) => markersIn(block).length === 0,
    ).length;
    if (unmarked > 0) {
      findings.push({
        kind: "unmarked",
        slug: page.slug,
        detail: `${unmarked} blocks without citation markers`,
      });
    }
  }

  for (const [missing, count] of inboundCount) {
    if (count < 2) continue;
    findings.push({
      kind: "gap",
      slug: missing,
      detail: `${count} pages link to missing page [[${missing}]]`,
    });
  }

  for (const page of pages) {
    if (page.slug === "overview") continue;
    const linked = pages.some(
      (other) => other.slug !== page.slug && wikilinksIn(other.body).includes(page.slug),
    );
    if (!linked) {
      findings.push({ kind: "orphan", slug: page.slug, detail: "no other page links here" });
    }
  }

  const quoteStates: QuoteStateEntry[] = [];
  const changedSources = new Map<string, boolean>();
  for (const claim of applied) {
    const source = currentSource(claim.sourceKind, claim.sourceRef);
    const state: QuoteState = !source.exists
      ? "source_gone"
      : !normalizeWhitespace(source.text).includes(normalizeWhitespace(claim.quote))
        ? "source_changed"
        : "valid";
    quoteStates.push({ claimId: claim.claimId, state });
    if (state === "source_gone") {
      findings.push({
        kind: "source_gone",
        slug: claim.slug,
        detail: `source ${claim.sourceKind}:${claim.sourceRef} for claim ${claim.claimId} is gone`,
      });
    } else if (state === "source_changed") {
      findings.push({
        kind: "source_changed",
        slug: claim.slug,
        detail: `quote for claim ${claim.claimId} is no longer in source ${claim.sourceKind}:${claim.sourceRef}`,
      });
    }
    if (source.exists && source.version !== claim.sourceVersion) {
      changedSources.set(claim.slug, true);
    }
  }

  for (const page of pages) {
    if (!changedSources.get(page.slug)) continue;
    const age = now.getTime() - Date.parse(page.updatedAt);
    if (age > STALE_DAYS * DAY_MS) {
      findings.push({
        kind: "stale",
        slug: page.slug,
        detail: `cited sources changed and the page is older than ${STALE_DAYS} days`,
      });
    }
  }

  return { findings, quoteStates };
}
