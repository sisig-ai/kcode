/**
 * Pure search across what a Suite remembers: its memories, its commitments, and its artifacts.
 * Plain word matching with no index, so an owner decision still outranks a newer status line.
 */
import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";

/** One memory entry as search sees it. */
export interface RecallMemory {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin?: string | undefined;
  readonly updatedAt: string;
}

/** One commitment as search sees it. */
export interface RecallCommitment {
  readonly id: string;
  readonly outcome: string;
  readonly doneWhen: string;
  readonly resolution: string | null;
  readonly evidence: string | null;
  readonly state: string;
  readonly updatedAt: string;
}

/** One artifact as search sees it. */
export interface RecallArtifact {
  readonly name: string;
  readonly content: string;
  readonly updatedAt: string;
}

export interface RecallInput {
  readonly query: string;
  readonly memories: ReadonlyArray<RecallMemory>;
  readonly commitments: ReadonlyArray<RecallCommitment>;
  readonly artifacts: ReadonlyArray<RecallArtifact>;
  /** How many characters of snippets to return in total. */
  readonly budget?: number | undefined;
}

/** A match, `date` being the day of its `updatedAt` (YYYY-MM-DD). */
export interface RecallHit {
  readonly source: "memory" | "commitment" | "artifact";
  readonly ref: string;
  readonly date: string;
  readonly snippet: string;
  readonly origin?: string | undefined;
}

export interface RecallResult {
  readonly results: ReadonlyArray<RecallHit>;
  readonly note?: string | undefined;
}

const RECALL_DEFAULT_BUDGET = 4000;
const ARTIFACT_WINDOW = 240;

/** Query words of two or more characters, deduplicated. */
const wordsOf = (query: string): ReadonlyArray<string> => [
  ...new Set((query.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length >= 2)),
];

const dayOf = (updatedAt: string) => updatedAt.slice(0, 10);

type Candidate = {
  readonly hit: RecallHit;
  /** 0 for a decision the user stands behind, 1 for everything else. */
  readonly ownerRank: number;
  readonly score: number;
};

const windowAround = (content: string, words: ReadonlyArray<string>): string => {
  if (content.length <= ARTIFACT_WINDOW) return content;
  const lower = content.toLowerCase();
  const found = words.reduce<number>((earliest, word) => {
    const at = lower.indexOf(word);
    return at >= 0 && (earliest < 0 || at < earliest) ? at : earliest;
  }, -1);
  const anchor = found < 0 ? 0 : found;
  // The ellipses count against the window, so a snippet never outgrows the budget it reports.
  const body = ARTIFACT_WINDOW - 2;
  const start = Math.max(0, Math.floor(anchor - body / 3));
  const end = Math.min(content.length, start + body);
  const from = Math.max(0, end - body);
  return `${from > 0 ? "…" : ""}${content.slice(from, end)}${end < content.length ? "…" : ""}`;
};

const commitmentSnippet = (commitment: RecallCommitment): string => {
  const closing = commitment.resolution ?? commitment.evidence;
  return `${commitment.outcome} (${commitment.state}), done when: ${commitment.doneWhen}${
    closing === null || closing.length === 0 ? "" : `; ${closing}`
  }`;
};

const candidatesOf = (
  input: RecallInput,
  words: ReadonlyArray<string>,
): ReadonlyArray<Candidate> => {
  const score = (text: string) => {
    const lower = text.toLowerCase();
    return words.filter((word) => lower.includes(word)).length;
  };
  const candidates: Array<Candidate> = [];
  for (const memory of input.memories) {
    const text = `${memory.key} ${memory.text}`;
    const matched = score(text);
    if (matched === 0) continue;
    candidates.push({
      hit: {
        source: "memory",
        ref: memory.key,
        date: dayOf(memory.updatedAt),
        snippet: `[${memory.kind}] ${memory.key}: ${memory.text}`,
        ...(memory.origin === undefined ? {} : { origin: memory.origin }),
      },
      // A decision the user made outranks a newer status line.
      ownerRank: isOwnerEntry(memory) ? 0 : 1,
      score: matched,
    });
  }
  for (const commitment of input.commitments) {
    const text = [
      commitment.outcome,
      commitment.doneWhen,
      commitment.resolution ?? "",
      commitment.evidence ?? "",
    ].join(" ");
    const matched = score(text);
    if (matched === 0) continue;
    candidates.push({
      hit: {
        source: "commitment",
        ref: commitment.id,
        date: dayOf(commitment.updatedAt),
        snippet: commitmentSnippet(commitment),
      },
      ownerRank: 1,
      score: matched,
    });
  }
  for (const artifact of input.artifacts) {
    const text = `${artifact.name} ${artifact.content}`;
    const matched = score(text);
    if (matched === 0) continue;
    candidates.push({
      hit: {
        source: "artifact",
        ref: artifact.name,
        date: dayOf(artifact.updatedAt),
        snippet: windowAround(artifact.content, words),
      },
      ownerRank: 1,
      score: matched,
    });
  }
  return candidates.sort(
    (left, right) =>
      left.ownerRank - right.ownerRank ||
      right.score - left.score ||
      (left.hit.date < right.hit.date ? 1 : left.hit.date > right.hit.date ? -1 : 0),
  );
};

/**
 * Searches the Suite's memories, commitments and artifacts for `query`, returning whole snippets
 * until `budget` characters are used, newest and most relevant first.
 */
export const recall = (input: RecallInput): RecallResult => {
  const words = wordsOf(input.query);
  const budget = input.budget ?? RECALL_DEFAULT_BUDGET;
  if (words.length === 0) {
    return { results: [], note: "Nothing matched a query with no words in it." };
  }
  const candidates = candidatesOf(input, words);
  if (candidates.length === 0) {
    return {
      results: [],
      note: `Nothing in this Suite's memory, commitments or artifacts matched "${input.query.trim()}".`,
    };
  }
  const results: Array<RecallHit> = [];
  let used = 0;
  for (const candidate of candidates) {
    if (used + candidate.hit.snippet.length > budget) break;
    results.push(candidate.hit);
    used += candidate.hit.snippet.length;
  }
  const left = candidates.length - results.length;
  if (left === 0) return { results };
  return {
    results,
    note: `${left} more ${
      left === 1 ? "match is" : "matches are"
    } left out to stay under ${budget} characters; search with narrower words.`,
  };
};
