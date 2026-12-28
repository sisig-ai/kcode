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
  PROMPT_BYTE_BUDGET,
  buildWeavePrompt,
  extractPrompt,
  extractPromptBaseBytes,
  extractPromptUnitBytes,
  MAX_EXTRACT_UNITS,
  MAX_PROMPT_BYTES,
  MAX_REPLY_BYTES,
  MAX_WEAVE_CLAIMS,
} from "./prompts.ts";
import { WIKI_CATEGORIES, type Finding, type Unit, type WikiCategory } from "./types.ts";
import { splitLargeUnit } from "./units.ts";
import type * as WikiStore from "./WikiStore.ts";

export { MAX_PROMPT_BYTES, MAX_REPLY_BYTES };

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
  replyFailure?: string;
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

const indexMarkdownForPages = (pages: ReadonlyArray<WikiStore.WikiPageRow>): string => {
  const lines = [
    "# Index",
    "- [[standing-orders|Standing orders]]: Every owner decision, verbatim.",
  ];
  for (const page of pages) {
    if (page.slug === "standing-orders") continue;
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
  const baseBytes = extractPromptBaseBytes({
    rules: DEFAULT_WIKI_RULES,
    customInstructions: context.customInstructions,
  });
  const indexMarkdown = indexMarkdownForPages(context.pages);
  const batches: Array<{ units: Unit[]; prompt: string }> = [];
  let current: Unit[] = [];
  let currentChars = 0;
  let currentBytes = baseBytes;

  const commit = () => {
    if (current.length === 0) return;
    const prompt = extractPrompt({
      units: current.map((unit, index) => ({
        id: `u${index + 1}`,
        kind: unit.sourceKind,
        ref: unit.sourceRef,
        path: unit.path,
        text: unit.text,
      })),
      indexMarkdown,
      rules: DEFAULT_WIKI_RULES,
      customInstructions: context.customInstructions,
    });
    batches.push({ units: current, prompt });
    current = [];
    currentChars = 0;
    currentBytes = baseBytes;
  };

  for (const unit of bounded) {
    const unitCost = extractPromptUnitBytes({
      id: "u32",
      kind: unit.sourceKind,
      ref: unit.sourceRef,
      path: unit.path,
      text: unit.text,
    });
    const exceedsChars = current.length > 0 && currentChars + unit.text.length > maxChars;
    const exceedsCount = current.length >= MAX_EXTRACT_UNITS;
    const exceedsPrompt = current.length > 0 && currentBytes + unitCost > PROMPT_BYTE_BUDGET;
    if (exceedsChars || exceedsCount || exceedsPrompt) commit();
    if (baseBytes + unitCost > PROMPT_BYTE_BUDGET) {
      throw new Error("A source unit does not fit whole in an extract prompt.");
    }
    current.push(unit);
    currentChars += unit.text.length;
    currentBytes += unitCost;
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
  ask: (
    prompt: string,
    repair?: string,
  ) => Effect.Effect<string | { readonly rejected: string } | null, E, R>;
  tolerateDropped?: boolean;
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
    const indexMarkdown = indexMarkdownForPages(context.pages);

    for (let start = 0; start < claims.length;) {
      const candidateClaims = claims.slice(start, start + MAX_WEAVE_CLAIMS);
      const candidateLabelled = candidateClaims.map((row, index) =>
        toPending(row, `c${index + 1}`),
      );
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
      const planned = buildWeavePrompt({
        page: pageInput,
        ...(newPage === undefined ? {} : { newPage }),
        pending: candidateLabelled.map((claim) => ({
          label: claim.label,
          text: claim.text,
          quote: claim.quote,
          sourceKind: claim.sourceKind,
          sourceOrigin: claim.sourceOrigin,
          sourceAt: claim.sourceAt,
        })),
        ownerEntries: context.ownerEntries,
        indexMarkdown,
        rules: DEFAULT_WIKI_RULES,
        customInstructions: context.customInstructions,
      });
      const claimCount = planned.claimCount;
      if (claimCount === 0) {
        record.problems = ["The first pending claim does not fit in a weave prompt."];
        break;
      }
      const sliceClaims = candidateClaims.slice(0, claimCount);
      const labelled = candidateLabelled.slice(0, claimCount);
      const omittedSections = planned.omittedPaths;

      const firstReply = yield* input.ask(planned.prompt);
      if (firstReply === null) break;
      let parsed =
        typeof firstReply === "string"
          ? parsePagePlan(firstReply)
          : { ok: false as const, problem: firstReply.rejected };
      if (!parsed.ok) {
        const retryReply = yield* input.ask(planned.prompt, parsed.problem);
        if (retryReply === null) {
          if (!processedAny) record.problems = [parsed.problem];
          break;
        }
        parsed =
          typeof retryReply === "string"
            ? parsePagePlan(retryReply)
            : { ok: false as const, problem: retryReply.rejected };
        if (!parsed.ok) {
          record.problems = [parsed.problem];
          record.replyFailure = parsed.problem;
          break;
        }
      }
      if (parsed.plan.newPage !== undefined && existing !== null) {
        record.problems = ["The page already exists."];
        break;
      }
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
        ...(input.tolerateDropped === true ? { tolerateDropped: true } : {}),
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
      if (parsed.plan.summary !== undefined) record.summary = parsed.plan.summary;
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
      start += claimCount;
    }
    return record;
  });
}
