import { isRefusal, judgeRemoval, strictest } from "./contradictions.ts";
import {
  applyEdit,
  duplicateHeadingPaths,
  isMarkerBlock,
  markersIn,
  parseBlocks,
  parseSections,
  sectionOwnContent,
  type SectionEdit,
} from "./markdown.ts";
import { extractFirstJsonObject } from "./prompts.ts";
import { containsSecret } from "./secrets.ts";
import {
  PAGE_BODY_MAX_CHARS,
  PAGE_SUMMARY_MAX_CHARS,
  PAGE_TITLE_MAX_CHARS,
  SLUG_MAX_CHARS,
  SLUG_PATTERN,
  WIKI_CATEGORIES,
  type ClaimMeta,
  type Finding,
} from "./types.ts";

export interface NewPageRef {
  slug: string;
  title: string;
  category: string;
}

export interface PagePlanInput {
  pageId: string | null;
  newPage?: NewPageRef;
  baseRevision: number;
  summary?: string;
  edits: SectionEdit[];
  uses: Array<{ marker: string; claim: string }>;
  unused: Array<{ claim: string; reason: string }>;
}

export interface ParsedPagePlan {
  baseRevision: number;
  summary?: string;
  edits: SectionEdit[];
  uses: Array<{ marker: string; claim: string }>;
  unused: Array<{ claim: string; reason: string }>;
  newPage?: NewPageRef;
}

export interface PendingClaim extends ClaimMeta {
  label: string;
  quote: string;
  text: string;
}

export interface AppliedClaim extends ClaimMeta {
  marker: string;
  quote: string;
  text: string;
}

export type DroppedReason = "unknown_marker" | "no_marker" | "secret";

export interface DroppedParagraph {
  text: string;
  reason: DroppedReason;
}

export interface PagePlanVerificationSuccess {
  ok: true;
  body: string;
  used: Array<{ claimId: string; marker: string }>;
  superseded: Array<{ claimId: string }>;
  earlier: Array<{ claimId: string }>;
  unused: Array<{ claimId: string; reason: string }>;
  droppedParagraphs: DroppedParagraph[];
  findings: Finding[];
}

export interface PagePlanVerificationFailure {
  ok: false;
  reason: "too_many_dropped" | "edit_failed" | "stale_replace" | "duplicate_headings";
  findings: Finding[];
}

export type PagePlanVerification = PagePlanVerificationSuccess | PagePlanVerificationFailure;

export type ParsePagePlanResult =
  | { ok: true; plan: ParsedPagePlan }
  | { ok: false; problem: string };

export type HeldReason = "owner" | "contradiction" | "checks" | "undone" | "waiting";

export function autoHoldReason(
  plan: { findings: ReadonlyArray<Finding>; droppedParagraphs: number },
  context: {
    removedOwnerClaim: boolean;
    leavesOutOwnerClaim: boolean;
    mixesOwnerWithOther: boolean;
    pageHasOwnerClaim: boolean;
    usesUndoneClaim: boolean;
    usesWaitingClaim: boolean;
  },
): HeldReason | null {
  if (
    context.removedOwnerClaim ||
    context.leavesOutOwnerClaim ||
    context.mixesOwnerWithOther ||
    (context.pageHasOwnerClaim &&
      plan.findings.some((finding) => finding.kind === "owner_conflict"))
  ) {
    return "owner";
  }
  if (plan.findings.some((finding) => finding.kind === "contradiction")) {
    return "contradiction";
  }
  if (context.usesUndoneClaim) {
    return "undone";
  }
  if (context.usesWaitingClaim) {
    return "waiting";
  }
  if (plan.findings.length > 0 || plan.droppedParagraphs > 0) {
    return "checks";
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEdit(value: unknown): SectionEdit | string {
  if (!isRecord(value)) return "edit must be an object";
  if (
    value.op !== "add_section" &&
    value.op !== "append_to_section" &&
    value.op !== "replace_section"
  ) {
    return "edit op must be add_section, append_to_section or replace_section";
  }
  if (typeof value.path !== "string" || value.path.trim() === "") {
    return "edit path must be a non-empty string";
  }
  if (typeof value.text !== "string") return "edit text must be a string";
  return { op: value.op, path: value.path.trim(), text: value.text };
}

function parseUses(value: unknown): Array<{ marker: string; claim: string }> | string {
  if (!Array.isArray(value)) return "uses must be an array";
  const uses: Array<{ marker: string; claim: string }> = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.marker !== "string" || typeof entry.claim !== "string") {
      return "each use needs string marker and claim";
    }
    uses.push({ marker: entry.marker, claim: entry.claim });
  }
  return uses;
}

function parseUnused(value: unknown): Array<{ claim: string; reason: string }> | string {
  if (!Array.isArray(value)) return "unused must be an array";
  const unused: Array<{ claim: string; reason: string }> = [];
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.claim !== "string" || typeof entry.reason !== "string") {
      return "each unused entry needs string claim and reason";
    }
    unused.push({ claim: entry.claim, reason: entry.reason });
  }
  return unused;
}

function parseNewPage(value: unknown): NewPageRef | string {
  if (!isRecord(value)) return "newPage must be an object";
  const { slug, title, category } = value;
  if (typeof slug !== "string" || typeof title !== "string" || typeof category !== "string") {
    return "newPage needs string slug, title and category";
  }
  if (!SLUG_PATTERN.test(slug) || slug.length > SLUG_MAX_CHARS) {
    return "newPage slug must be lowercase words joined by hyphens, at most 64 characters";
  }
  if (title.trim() === "" || title.length > PAGE_TITLE_MAX_CHARS) {
    return "newPage title must be 1 to 80 characters";
  }
  if (!(WIKI_CATEGORIES as ReadonlyArray<string>).includes(category)) {
    return "newPage category must be one of the wiki categories";
  }
  return { slug, title, category };
}

export function parsePagePlan(replyText: string): ParsePagePlanResult {
  const raw = extractFirstJsonObject(replyText);
  if (raw === null) return { ok: false, problem: "no JSON object found" };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { ok: false, problem: "reply is not valid JSON" };
  }
  if (!isRecord(value)) return { ok: false, problem: "plan must be a JSON object" };

  const baseRevision = value.baseRevision;
  if (typeof baseRevision !== "number" || !Number.isInteger(baseRevision) || baseRevision < 0) {
    return { ok: false, problem: "baseRevision must be a non-negative integer" };
  }

  if (!Array.isArray(value.edits)) return { ok: false, problem: "plan needs an edits array" };
  const edits: SectionEdit[] = [];
  for (const entry of value.edits) {
    const edit = parseEdit(entry);
    if (typeof edit === "string") return { ok: false, problem: edit };
    edits.push(edit);
  }

  const uses = parseUses(value.uses ?? []);
  if (typeof uses === "string") return { ok: false, problem: uses };
  const unused = parseUnused(value.unused ?? []);
  if (typeof unused === "string") return { ok: false, problem: unused };

  const plan: ParsedPagePlan = { baseRevision, edits, uses, unused };

  if (value.summary !== undefined) {
    if (typeof value.summary !== "string")
      return { ok: false, problem: "summary must be a string" };
    if (value.summary.length > PAGE_SUMMARY_MAX_CHARS) {
      return { ok: false, problem: `summary must be at most ${PAGE_SUMMARY_MAX_CHARS} characters` };
    }
    plan.summary = value.summary;
  }

  if (value.newPage !== undefined) {
    const newPage = parseNewPage(value.newPage);
    if (typeof newPage === "string") return { ok: false, problem: newPage };
    plan.newPage = newPage;
  }

  const editTotal = edits.reduce((total, edit) => total + edit.text.length, 0);
  if (editTotal > PAGE_BODY_MAX_CHARS) {
    return {
      ok: false,
      problem: `edits total ${editTotal} characters, over ${PAGE_BODY_MAX_CHARS}`,
    };
  }

  return { ok: true, plan };
}

interface StagedEdit {
  edit: SectionEdit;
  text: string;
  labels: string[];
}

interface VerifyInput {
  body: string;
  plan: PagePlanInput;
  pending: ReadonlyArray<PendingClaim>;
  applied: ReadonlyArray<AppliedClaim>;
  nextMarkerNumber: number;
  omittedSections?: ReadonlyArray<string>;
}

function unique<T>(values: ReadonlyArray<T>): T[] {
  return [...new Set(values)];
}

function stripRanges(text: string, ranges: ReadonlyArray<{ start: number; end: number }>): string {
  if (ranges.length === 0) return text;
  const lines = text.split("\n");
  return lines
    .filter((_, index) => !ranges.some((range) => index >= range.start && index <= range.end))
    .join("\n");
}

function blocksCarrying(text: string, markers: ReadonlyArray<string>): string[] {
  const wanted = new Set(markers);
  return parseBlocks(text)
    .filter((block) => markersIn(block.text).some((marker) => wanted.has(marker)))
    .map((block) => block.text);
}

function sectionsNamed(body: string, path: string): boolean {
  return parseSections(body).some((section) => section.path === path);
}

function appendEarlier(body: string, blocks: ReadonlyArray<string>): string | null {
  if (blocks.length === 0) return body;
  const text = blocks.join("\n\n");
  const result = sectionsNamed(body, "Earlier")
    ? applyEdit(body, { op: "append_to_section", path: "Earlier", text })
    : applyEdit(body, { op: "add_section", path: "Earlier", text });
  return result.ok ? result.body : null;
}

export function verifyPagePlan(input: VerifyInput): PagePlanVerification {
  const { plan, pending, applied } = input;
  const findings: Finding[] = [];
  const slug = plan.newPage?.slug ?? null;
  const pendingByLabel = new Map(pending.map((claim) => [claim.label, claim]));
  const markerByLabel = new Map<string, string>();
  const existingMarkerNumber = markersIn(input.body).reduce((highest, marker) => {
    const match = /^s(\d+)$/.exec(marker);
    return match === null ? highest : Math.max(highest, Number(match[1]));
  }, 0);
  const omittedSections = new Set(input.omittedSections ?? []);
  let nextMarker = Math.max(input.nextMarkerNumber, existingMarkerNumber + 1);

  const markerFor = (label: string): string => {
    const existing = markerByLabel.get(label);
    if (existing !== undefined) return existing;
    const marker = `s${nextMarker}`;
    nextMarker += 1;
    markerByLabel.set(label, marker);
    return marker;
  };

  const droppedParagraphs: DroppedParagraph[] = [];
  const staged: StagedEdit[] = [];
  let totalNeeding = 0;
  let totalDropped = 0;

  for (const edit of plan.edits) {
    const allBlocks = parseBlocks(edit.text);
    const blocks = allBlocks.filter(isMarkerBlock);
    totalNeeding += blocks.length;
    const ranges: Array<{ start: number; end: number }> = [];
    for (const block of blocks) {
      if (containsSecret(block.text)) {
        ranges.push({ start: block.start, end: block.end });
        totalDropped += 1;
        droppedParagraphs.push({ text: block.text, reason: "secret" });
        findings.push({
          kind: "secret",
          slug,
          detail: "dropped a paragraph that contains a secret",
        });
        continue;
      }
      const ids = markersIn(block.text);
      if (ids.some((id) => !pendingByLabel.has(id))) {
        ranges.push({ start: block.start, end: block.end });
        totalDropped += 1;
        droppedParagraphs.push({ text: block.text, reason: "unknown_marker" });
        continue;
      }
      if (ids.length === 0) {
        ranges.push({ start: block.start, end: block.end });
        totalDropped += 1;
        droppedParagraphs.push({ text: block.text, reason: "no_marker" });
      }
    }
    for (const block of allBlocks) {
      if (isMarkerBlock(block)) continue;
      const ids = markersIn(block.text);
      if (ids.length === 0) continue;
      if (ids.some((id) => !pendingByLabel.has(id))) {
        ranges.push({ start: block.start, end: block.end });
        totalNeeding += 1;
        totalDropped += 1;
        droppedParagraphs.push({ text: block.text, reason: "unknown_marker" });
      }
    }
    let text = stripRanges(edit.text, ranges);
    const labels: string[] = [];
    text = text.replace(/\[\^([A-Za-z0-9_-]+)\]/g, (_match, id: string) => {
      labels.push(id);
      return `[^${markerFor(id)}]`;
    });
    staged.push({ edit, text: text.trim(), labels: unique(labels) });
  }

  if (totalNeeding > 0 && totalDropped / totalNeeding > 0.3) {
    return { ok: false, reason: "too_many_dropped", findings };
  }

  let body = input.body;
  let appliedCount = 0;
  let staleCount = 0;
  const used = new Map<string, string>();
  const rejected = new Set<string>();
  const reject = (labels: ReadonlyArray<string>) => {
    for (const label of labels) rejected.add(label);
  };
  const superseded: Array<{ claimId: string }> = [];
  const earlier: Array<{ claimId: string }> = [];

  const markUsed = (labels: ReadonlyArray<string>) => {
    for (const label of labels) {
      const claim = pendingByLabel.get(label);
      const marker = markerByLabel.get(label);
      if (!claim || marker === undefined) continue;
      used.set(claim.claimId, marker);
    }
  };

  const gapFinding = (path: string, reason: string): Finding => ({
    kind: "gap",
    slug,
    detail: reason === "path_exists" ? `section ${path} already exists` : `missing section ${path}`,
  });

  for (const { edit, text, labels } of staged) {
    if (edit.op === "replace_section" && omittedSections.has(edit.path)) {
      staleCount += 1;
      reject(labels);
      findings.push({
        kind: "stale",
        slug,
        detail: `replace_section refused because section ${edit.path} was omitted from the prompt`,
      });
      continue;
    }
    if (edit.op !== "replace_section") {
      const result = applyEdit(body, { op: edit.op, path: edit.path, text });
      if (!result.ok) {
        reject(labels);
        findings.push(gapFinding(edit.path, result.reason));
        continue;
      }
      body = result.body;
      appliedCount += 1;
      markUsed(labels);
      continue;
    }

    const oldOwn = sectionOwnContent(body, edit.path);
    const removed = applied.filter(
      (claim) => oldOwn.includes(`[^${claim.marker}]`) && !text.includes(`[^${claim.marker}]`),
    );
    const addedClaims = labels
      .map((label) => pendingByLabel.get(label))
      .filter((claim): claim is PendingClaim => claim !== undefined);

    if (removed.length > 0) {
      const verdict = strictest(removed.map((claim) => judgeRemoval(claim, addedClaims)));
      if (isRefusal(verdict)) {
        const removedQuote = removed[0]!.quote;
        const addedQuote = addedClaims[0]?.quote ?? "";
        reject(labels);
        findings.push({
          kind: "owner_conflict",
          slug,
          detail:
            verdict === "refused_owner"
              ? `owner claim kept: "${removedQuote}"; new claim says: "${addedQuote}"`
              : `removal refused: no replacement claim for "${removedQuote}"`,
        });
        continue;
      }
      if (verdict === "conflict_block") {
        const added = addedClaims[0]!;
        const newMarker = markerByLabel.get(added.label)!;
        const conflictText = removed
          .map((claim) =>
            [
              "> [!conflict] Sources disagree",
              `> "${claim.quote}" [^${claim.marker}]`,
              `> "${added.quote}" [^${newMarker}]`,
            ].join("\n"),
          )
          .join("\n\n");
        const result = applyEdit(body, {
          op: "append_to_section",
          path: edit.path,
          text: conflictText,
        });
        if (!result.ok) findings.push(gapFinding(edit.path, result.reason));
        for (const claim of removed) {
          findings.push({
            kind: "contradiction",
            slug,
            detail: `"${claim.quote}" and "${added.quote}" disagree; kept both`,
          });
        }
        if (!result.ok) {
          reject(labels);
          continue;
        }
        body = result.body;
        appliedCount += 1;
        markUsed(labels);
        continue;
      }

      const result = applyEdit(body, { op: "replace_section", path: edit.path, text });
      if (!result.ok) {
        reject(labels);
        findings.push(gapFinding(edit.path, result.reason));
        continue;
      }
      let candidate = result.body;
      if (verdict === "earlier_owner_newer" || verdict === "earlier_owner_override") {
        const moved = blocksCarrying(
          oldOwn,
          removed.map((claim) => claim.marker),
        );
        const withEarlier = appendEarlier(candidate, moved);
        if (withEarlier === null) {
          reject(labels);
          findings.push(gapFinding(edit.path, "missing_path"));
          continue;
        }
        candidate = withEarlier;
      }
      if (
        removed.length > 0 &&
        sectionOwnContent(candidate, edit.path).length < oldOwn.length * 0.7
      ) {
        staleCount += 1;
        reject(labels);
        findings.push({
          kind: "stale",
          slug,
          detail: `replace would shrink section ${edit.path} by more than 30%; proposed text: ${text}`,
        });
        continue;
      }
      body = candidate;
      appliedCount += 1;
      markUsed(labels);
      if (verdict === "same_source_newer") {
        for (const claim of removed) superseded.push({ claimId: claim.claimId });
      } else {
        for (const claim of removed) earlier.push({ claimId: claim.claimId });
      }
      continue;
    }

    const result = applyEdit(body, { op: "replace_section", path: edit.path, text });
    if (!result.ok) {
      reject(labels);
      findings.push(gapFinding(edit.path, result.reason));
      continue;
    }
    body = result.body;
    appliedCount += 1;
    markUsed(labels);
  }

  if (plan.edits.length > 0 && appliedCount === 0) {
    return {
      ok: false,
      reason: staleCount > 0 ? "stale_replace" : "edit_failed",
      findings,
    };
  }

  if (duplicateHeadingPaths(body).length > 0) {
    return { ok: false, reason: "duplicate_headings", findings };
  }

  const unused: Array<{ claimId: string; reason: string }> = [];
  const listed = new Set<string>();
  for (const entry of plan.unused) {
    const claim = pendingByLabel.get(entry.claim);
    if (!claim) continue;
    if (used.has(claim.claimId) || listed.has(claim.claimId) || rejected.has(entry.claim)) continue;
    listed.add(claim.claimId);
    unused.push({ claimId: claim.claimId, reason: entry.reason });
  }
  for (const claim of pending) {
    if (used.has(claim.claimId) || listed.has(claim.claimId) || rejected.has(claim.label)) continue;
    unused.push({ claimId: claim.claimId, reason: "not_used" });
  }

  return {
    ok: true,
    body,
    used: [...used.entries()].map(([claimId, marker]) => ({ claimId, marker })),
    superseded,
    earlier,
    unused,
    droppedParagraphs,
    findings,
  };
}
