/**
 * Candidate selection for Artifact search: names are ranked before any body loads, so a search
 * reads at most the cap of bodies even when the relevant Artifact sits past the first cap names.
 */
import { wordsOf } from "../suite/recall.ts";

/** Must match the semantic floor in `fusion.ts`; below-floor hits never justify a reserved slot. */
const ARTIFACT_SEMANTIC_FLOOR = 0.18;
const ARTIFACT_BODY_READ_CAP = 100;
const DEFAULT_SEMANTIC_RESERVE = 10;

export interface ArtifactCandidateSummary {
  readonly name: string;
  readonly updatedAt: string;
}

export interface ArtifactSemanticCandidate {
  readonly id: string;
  readonly score: number;
}

const distinctWordsIn = (text: string, words: ReadonlyArray<string>): number => {
  const lower = text.toLowerCase();
  return words.filter((word) => lower.includes(word)).length;
};

/**
 * Names matching the query by name alone, best first: more distinct query words in the name,
 * then newest, then name. This is the pre-load slice of the ranking `searchArtifacts` applies
 * once bodies are loaded.
 */
const rankArtifactNames = (
  summaries: ReadonlyArray<ArtifactCandidateSummary>,
  query: string,
): Array<string> => {
  const words = wordsOf(query);
  if (words.length === 0) return [];
  return summaries
    .map((summary) => ({
      name: summary.name,
      updatedAt: summary.updatedAt,
      nameWords: distinctWordsIn(summary.name, words),
    }))
    .filter((entry) => entry.nameWords > 0)
    .sort(
      (left, right) =>
        right.nameWords - left.nameWords ||
        (right.updatedAt < left.updatedAt ? -1 : right.updatedAt > left.updatedAt ? 1 : 0) ||
        left.name.localeCompare(right.name),
    )
    .map((entry) => entry.name);
};

/**
 * At most `cap` names, in priority order: exact name matches holding reserve slots back, then
 * above-floor semantic hits, then remaining lexical and semantic names, then list order as the
 * fallback. Semantic ids with no summary are stale and dropped.
 */
export const selectArtifactCandidateNames = (input: {
  readonly summaries: ReadonlyArray<ArtifactCandidateSummary>;
  readonly query: string;
  readonly semantic: ReadonlyArray<ArtifactSemanticCandidate>;
  readonly cap?: number;
  readonly semanticReserve?: number;
}): Array<string> => {
  const cap =
    input.cap !== undefined && Number.isFinite(input.cap)
      ? Math.max(0, Math.floor(input.cap))
      : ARTIFACT_BODY_READ_CAP;
  if (cap === 0) return [];

  const seenSummary = new Set<string>();
  const summaries: Array<ArtifactCandidateSummary> = [];
  for (const summary of input.summaries) {
    if (seenSummary.has(summary.name)) continue;
    seenSummary.add(summary.name);
    summaries.push(summary);
  }

  const lexical = rankArtifactNames(summaries, input.query);

  const bestById = new Map<string, number>();
  for (const hit of input.semantic) {
    if (!seenSummary.has(hit.id) || !Number.isFinite(hit.score)) continue;
    const best = bestById.get(hit.id);
    if (best === undefined || hit.score > best) bestById.set(hit.id, hit.score);
  }
  const semantic = [...bestById.entries()]
    .filter(([, score]) => score >= ARTIFACT_SEMANTIC_FLOOR)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .map(([id]) => id);

  const reserveRaw =
    input.semanticReserve !== undefined && Number.isFinite(input.semanticReserve)
      ? Math.floor(input.semanticReserve)
      : DEFAULT_SEMANTIC_RESERVE;
  const reserveSlots = Math.min(Math.max(0, reserveRaw), semantic.length, cap);

  const selected: Array<string> = [];
  const chosen = new Set<string>();
  const add = (name: string): boolean => {
    if (chosen.has(name) || selected.length >= cap) return false;
    chosen.add(name);
    selected.push(name);
    return true;
  };

  for (const name of lexical.slice(0, cap - reserveSlots)) add(name);

  let reserved = semantic.filter((id) => chosen.has(id)).length;
  for (const id of semantic) {
    if (reserved >= reserveSlots) break;
    if (add(id)) reserved += 1;
  }

  for (const name of lexical) add(name);
  for (const id of semantic) add(id);
  for (const summary of summaries) add(summary.name);

  return selected;
};
