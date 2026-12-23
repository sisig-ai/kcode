import type { WikiPagePlanOutcome } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import { markersIn } from "./markdown.ts";
import {
  parsePagePlan,
  verifyPagePlan,
  type AppliedClaim,
  type HeldReason,
  type PendingClaim,
} from "./plan.ts";
import {
  DEFAULT_WIKI_RULES,
  extractPrompt,
  pageContextForPrompt,
  weavePrompt,
  MAX_EXTRACT_UNITS,
  MAX_WEAVE_CLAIMS,
} from "./prompts.ts";
import { WIKI_CATEGORIES, type Finding, type Unit, type WikiCategory } from "./types.ts";
import { splitLargeUnit } from "./units.ts";
import type * as WikiStore from "./WikiStore.ts";

export const MAX_PROMPT_BYTES = 32768;
export const MAX_REPLY_BYTES = 16384;
const RETRY_RESERVED_BYTES = 512;
const PROMPT_BYTE_BUDGET = MAX_PROMPT_BYTES - RETRY_RESERVED_BYTES;
const UTF8 = new TextEncoder();
const utf8Bytes = (text: string): number => UTF8.encode(text).length;

export type PagePlanRecord = {
  slug: string;
  title: string;
  category: string;
  pageId: string | null;
  isNew: boolean;
  baseRevision: number;
  beforeBody: string;
  afterBody: string;
  summary: string;
  used: Array<{ claimId: string; marker: string }>;
  superseded: string[];
  earlier: string[];
  unused: Array<{ claimId: string; reason: string }>;
  findings: Finding[];
  droppedParagraphs: number;
  outcome: WikiPagePlanOutcome;
  problems: string[];
  revisionAfter: number | null;
  heldReason?: HeldReason;
  autoApplied?: boolean;
};

export type PromptContext = {
  readonly pages: ReadonlyArray<WikiStore.WikiPageRow>;
  readonly ownerEntries: ReadonlyArray<{ key: string; text: string }>;
  readonly customInstructions: string;
};

const isCategory = (value: string | null): value is WikiCategory =>
  value !== null && (WIKI_CATEGORIES as ReadonlyArray<string>).includes(value);

const titleFromSlug = (slug: string): string => {
  const words = slug.replace(/-/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
};

const nextMarkerNumberFor = (body: string): number =>
  1 +
  markersIn(body).reduce((highest, marker) => {
    const match = /^s(\d+)$/.exec(marker);
    return match === null ? highest : Math.max(highest, Number(match[1]));
  }, 0);

const tokensOf = (text: string): Set<string> => {
  const tokens = new Set<string>();
  for (const match of text
    .slice(0, 100_000)
    .toLowerCase()
    .matchAll(/[a-z0-9_-]{3,}/g)) {
    tokens.add(match[0]);
  }
  return tokens;
};

const scoreText = (text: string, tokens: ReadonlySet<string>): number => {
  if (tokens.size === 0) return 0;
  let score = 0;
  for (const match of text.toLowerCase().matchAll(/[a-z0-9_-]{3,}/g)) {
    if (tokens.has(match[0])) score += 1;
  }
  return score;
};

const compactIndexForPages = (
  pages: ReadonlyArray<WikiStore.WikiPageRow>,
  queryText: string,
): string => {
  const tokens = tokensOf(queryText);
  const others = pages
    .filter((page) => page.slug !== "standing-orders")
    .map((page, index) => ({
      page,
      index,
      score: scoreText(`${page.slug} ${page.title} ${page.summary}`, tokens),
    }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map((entry) => entry.page);
  const lines = [
    "# Index",
    "- [[standing-orders|Standing orders]]: Every owner decision, verbatim.",
  ];
  for (const page of others.slice(0, 24)) {
    const summary = page.summary.replace(/\s+/g, " ").trim();
    const short = summary.length > 120 ? `${summary.slice(0, 119)}…` : summary;
    const title = page.title.replace(/\s+/g, " ").trim();
    lines.push(`- [[${page.slug}|${title}]]${short === "" ? "" : `: ${short}`}`);
  }
  return lines.join("\n");
};

const toApplied = (row: WikiStore.WikiClaimRow, marker: string): AppliedClaim => ({
  claimId: row.claimId,
  sourceKind: row.sourceKind as AppliedClaim["sourceKind"],
  sourceRef: row.sourceRef,
  sourceVersion: row.sourceVersion,
  sourceOrigin: row.sourceOrigin as AppliedClaim["sourceOrigin"],
  sourceAt: row.sourceAt,
  marker,
  quote: row.quote,
  text: row.text,
});

const toPending = (row: WikiStore.WikiClaimRow, label: string): PendingClaim => ({
  label,
  claimId: row.claimId,
  sourceKind: row.sourceKind as PendingClaim["sourceKind"],
  sourceRef: row.sourceRef,
  sourceVersion: row.sourceVersion,
  sourceOrigin: row.sourceOrigin as PendingClaim["sourceOrigin"],
  sourceAt: row.sourceAt,
  quote: row.quote,
  text: row.text,
});

export function extractBatches(
  units: readonly Unit[],
  maxChars: number,
  context: PromptContext,
): Array<{ units: Unit[]; prompt: string }> {
  const bounded = units.flatMap((unit) => splitLargeUnit(unit));
  const batches: Array<{ units: Unit[]; prompt: string }> = [];
  let current: Unit[] = [];
  let currentChars = 0;

  const promptFor = (batchUnits: Unit[]): string => {
    const query = batchUnits
      .map((unit) => `${unit.sourceKind} ${unit.sourceRef} ${unit.path ?? ""} ${unit.text}`)
      .join("\n");
    return extractPrompt({
      units: batchUnits.map((unit, index) => ({
        id: `u${index + 1}`,
        kind: unit.sourceKind,
        ref: unit.sourceRef,
        path: unit.path,
        text: unit.text,
      })),
      indexMarkdown: compactIndexForPages(context.pages, query),
      rules: DEFAULT_WIKI_RULES,
      customInstructions: context.customInstructions,
    });
  };
  const fitsWhole = (batchUnits: Unit[], prompt: string): boolean =>
    utf8Bytes(prompt) <= PROMPT_BYTE_BUDGET &&
    batchUnits.every((unit) => unit.text === "" || prompt.includes(unit.text));
  const commit = () => {
    if (current.length === 0) return;
    batches.push({ units: current, prompt: promptFor(current) });
    current = [];
    currentChars = 0;
  };

  for (const unit of bounded) {
    const unitChars = unit.text.length;
    const exceedsChars = current.length > 0 && currentChars + unitChars > maxChars;
    const exceedsCount = current.length >= MAX_EXTRACT_UNITS;
    if (exceedsChars || exceedsCount) commit();
    if (current.length > 0) {
      const candidate = [...current, unit];
      const prompt = promptFor(candidate);
      if (!fitsWhole(candidate, prompt)) commit();
    }
    current.push(unit);
    currentChars += unitChars;
  }
  commit();
  return batches;
}

// oxlint-disable-next-line kcode/prefer-effect-fn -- exact generic Effect signature required by the synthesis interface.
export function weavePage<E, R>(input: {
  slug: string;
  claims: readonly WikiStore.WikiClaimRow[];
  existing: WikiStore.WikiPageRow | null;
  applied: readonly WikiStore.WikiClaimRow[];
  context: PromptContext;
  ask: (prompt: string, repair?: string) => Effect.Effect<string | null, E, R>;
}): Effect.Effect<PagePlanRecord, E, R> {
  return Effect.gen(function* () {
    const { slug, claims, existing, context } = input;
    const first = claims[0];
    const title = existing?.title ?? first?.targetTitle ?? titleFromSlug(slug);
    const category =
      existing?.category ??
      (first !== undefined && isCategory(first.targetCategory) ? first.targetCategory : "open");
    const beforeBody = existing?.body ?? "";
    const record: PagePlanRecord = {
      slug,
      title,
      category,
      pageId: existing?.pageId ?? null,
      isNew: existing === null,
      baseRevision: existing?.revision ?? 0,
      beforeBody,
      afterBody: beforeBody,
      summary: existing?.summary ?? "",
      used: [],
      superseded: [],
      earlier: [],
      unused: [],
      findings: [],
      droppedParagraphs: 0,
      outcome: "skipped",
      problems: [],
      revisionAfter: null,
    };
    const appliedSoFar: AppliedClaim[] = input.applied
      .filter((row) => row.marker !== null)
      .map((row) => toApplied(row, row.marker!));
    let body = beforeBody;
    let nextMarkerNumber = nextMarkerNumberFor(body);
    let processedAny = false;

    for (let start = 0; start < claims.length; start += MAX_WEAVE_CLAIMS) {
      const sliceClaims = claims.slice(start, start + MAX_WEAVE_CLAIMS);
      const labelled = sliceClaims.map((row, index) => toPending(row, `c${index + 1}`));
      const pageInput =
        existing === null
          ? body === ""
            ? null
            : { slug, title, category, body, revision: 0 }
          : {
              slug: existing.slug,
              title: existing.title,
              category: existing.category,
              body,
              revision: existing.revision,
            };
      const newPage = existing === null && body === "" ? { slug, title, category } : undefined;
      const queryText = [
        slug,
        title,
        body.slice(0, 4000),
        ...sliceClaims.map((row) => `${row.text} ${row.quote} ${row.targetSlug}`),
      ].join("\n");
      const prompt = weavePrompt({
        page: pageInput,
        ...(newPage === undefined ? {} : { newPage }),
        pending: labelled.map((claim) => ({
          label: claim.label,
          text: claim.text,
          quote: claim.quote,
          sourceKind: claim.sourceKind,
          sourceOrigin: claim.sourceOrigin,
          sourceAt: claim.sourceAt,
        })),
        ownerEntries: context.ownerEntries,
        indexMarkdown: compactIndexForPages(context.pages, queryText),
        rules: DEFAULT_WIKI_RULES,
        customInstructions: context.customInstructions,
      });
      const omittedSections = pageInput === null ? [] : pageContextForPrompt(body).omittedPaths;

      const firstReply = yield* input.ask(prompt);
      if (firstReply === null) break;
      let parsed = parsePagePlan(firstReply);
      if (!parsed.ok) {
        const retryReply = yield* input.ask(prompt, parsed.problem);
        if (retryReply === null) {
          if (!processedAny) record.problems = [parsed.problem];
          break;
        }
        parsed = parsePagePlan(retryReply);
        if (!parsed.ok) {
          record.problems = [parsed.problem];
          break;
        }
      }
      if (parsed.plan.newPage !== undefined && existing !== null) {
        record.problems = ["The page already exists."];
        break;
      }
      if (parsed.plan.summary !== undefined) record.summary = parsed.plan.summary;
      const verification = verifyPagePlan({
        body,
        plan: {
          pageId: record.pageId,
          ...(parsed.plan.newPage === undefined ? {} : { newPage: parsed.plan.newPage }),
          baseRevision: parsed.plan.baseRevision,
          ...(parsed.plan.summary === undefined ? {} : { summary: parsed.plan.summary }),
          edits: parsed.plan.edits,
          uses: parsed.plan.uses,
          unused: parsed.plan.unused,
        },
        pending: labelled,
        applied: appliedSoFar,
        nextMarkerNumber,
        omittedSections,
      });
      if (!verification.ok) {
        record.findings.push(...verification.findings);
        record.problems = [verification.reason];
        break;
      }
      const priorMarkers = record.used.map((used) => used.marker);
      const lostEarlier = priorMarkers.filter(
        (marker) => !verification.body.includes(`[^${marker}]`),
      );
      if (lostEarlier.length > 0) {
        record.findings.push(...verification.findings);
        record.problems = [`An edit removed earlier citations: ${lostEarlier.join(", ")}.`];
        break;
      }
      const priorUsedIds = new Set(record.used.map((used) => used.claimId));
      const sliceUsedIds = new Set(verification.used.map((used) => used.claimId));
      record.findings.push(...verification.findings);
      record.droppedParagraphs += verification.droppedParagraphs.length;
      record.used.push(...verification.used);
      for (const claim of verification.superseded) {
        if (
          !priorUsedIds.has(claim.claimId) &&
          !sliceUsedIds.has(claim.claimId) &&
          !record.superseded.includes(claim.claimId)
        ) {
          record.superseded.push(claim.claimId);
        }
      }
      for (const claim of verification.earlier) {
        if (
          !priorUsedIds.has(claim.claimId) &&
          !sliceUsedIds.has(claim.claimId) &&
          !record.earlier.includes(claim.claimId)
        ) {
          record.earlier.push(claim.claimId);
        }
      }
      for (const entry of verification.unused) {
        if (!record.unused.some((current) => current.claimId === entry.claimId)) {
          record.unused.push(entry);
        }
      }
      body = verification.body;
      record.afterBody = body;
      record.outcome = "pending";
      processedAny = true;
      nextMarkerNumber = nextMarkerNumberFor(body);
      for (const used of verification.used) {
        const row = sliceClaims.find((claim) => claim.claimId === used.claimId);
        if (
          row !== undefined &&
          !appliedSoFar.some(
            (entry) => entry.claimId === row.claimId && entry.marker === used.marker,
          )
        ) {
          appliedSoFar.push(toApplied(row, used.marker));
        }
      }
    }
    return record;
  });
}
