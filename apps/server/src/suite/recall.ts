/**
 * Pure search across what a Suite remembers: its compiled wiki pages, its memories, its
 * commitments, its artifacts, its archived entries, and its daily checkpoints. Plain word
 * matching with no index, so an owner decision still outranks a newer status line, and wiki
 * pages, already matched and ordered by the wiki search, outrank other memory and Artifacts.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";

/** One memory entry as search sees it. */
export interface RecallMemory {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly origin?: string | undefined;
  readonly updatedAt: string;
}

/** One archived memory entry as search sees it. */
export interface RecallArchive {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly reason: string;
  readonly archivedAt: string;
}

/** One daily checkpoint as search sees it, reduced to the fields recall reads. */
export interface RecallCheckpoint {
  readonly localDate: string;
  readonly direction: string;
  readonly dayOutcomes: ReadonlyArray<string>;
  readonly ledger: ReadonlyArray<{ readonly quote: string; readonly gloss: string }>;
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

/** One wiki page hit, already matched and ordered by the wiki search. */
export interface RecallWiki {
  readonly slug: string;
  readonly title: string;
  readonly excerpt: string;
  readonly updatedAt: string;
  readonly generated?: boolean | undefined;
  /** The Suite the page belongs to, when hits from several Suites are ranked together. */
  readonly suiteSlug?: string | undefined;
  readonly suiteTitle?: string | undefined;
}

export interface RecallWikiCandidate {
  readonly ref: string;
  readonly snippet: string;
  readonly date: string;
  readonly score: number;
}

export interface RecallInput {
  readonly query: string;
  readonly memories: ReadonlyArray<RecallMemory>;
  readonly commitments: ReadonlyArray<RecallCommitment>;
  readonly artifacts: ReadonlyArray<RecallArtifact>;
  readonly wiki?: ReadonlyArray<RecallWiki> | undefined;
  readonly archived?: ReadonlyArray<RecallArchive> | undefined;
  readonly checkpoints?: ReadonlyArray<RecallCheckpoint> | undefined;
  /** How many characters of snippets to return in total. */
  readonly budget?: number | undefined;
}

/** A match, `date` being the day of its `updatedAt` (YYYY-MM-DD). */
export interface RecallHit {
  readonly source: "memory" | "commitment" | "artifact" | "archive" | "checkpoint" | "wiki";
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
const CHECKPOINT_QUOTE_MAX = 300;
const WIKI_HIT_LIMIT = 5;

/** Query words of two or more characters, deduplicated. */
export const wordsOf = (query: string): ReadonlyArray<string> => [
  ...new Set((query.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((word) => word.length >= 2)),
];

const dayOf = (updatedAt: string) => updatedAt.slice(0, 10);

/** What a checkpoint row holds that recall cares about; anything else is ignored. */
const CheckpointForRecall = Schema.Struct({
  direction: Schema.optional(Schema.String),
  dayOutcomes: Schema.optional(
    Schema.Array(Schema.Struct({ text: Schema.optional(Schema.String) })),
  ),
  ledger: Schema.optional(
    Schema.Array(
      Schema.Struct({
        quote: Schema.optional(Schema.String),
        gloss: Schema.optional(Schema.String),
      }),
    ),
  ),
});
const decodeCheckpointForRecall = Schema.decodeUnknownOption(CheckpointForRecall);

/** A stored `checkpoint_json`, or null when it is not JSON this build can read. */
export const checkpointForRecall = (
  localDate: string,
  json: string | null,
): RecallCheckpoint | null => {
  if (json === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  const decoded = decodeCheckpointForRecall(parsed);
  if (Option.isNone(decoded)) return null;
  return {
    localDate,
    direction: decoded.value.direction ?? "",
    dayOutcomes: (decoded.value.dayOutcomes ?? []).flatMap((outcome) =>
      outcome.text === undefined ? [] : [outcome.text],
    ),
    ledger: (decoded.value.ledger ?? []).flatMap((item) =>
      item.quote === undefined ? [] : [{ quote: item.quote, gloss: item.gloss ?? "" }],
    ),
  };
};

type Candidate = {
  readonly hit: RecallHit;
  /** 0 for a decision the user stands behind, 1 for a wiki page, 2 for live memory, 3 for the journal. */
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

const quoteOf = (quote: string): string =>
  quote.length <= CHECKPOINT_QUOTE_MAX ? quote : `${quote.slice(0, CHECKPOINT_QUOTE_MAX - 1)}…`;

/**
 * Wiki hits as recall candidates. Hits arrive matched and ordered, so their place in the list
 * is their score. A generated page repeats owner memory, which already ranks above wiki hits,
 * so it is left out here. A hit tagged with its Suite keeps that tag in its ref and snippet.
 */
export const wikiRecallCandidates = (
  wiki: ReadonlyArray<RecallWiki>,
): ReadonlyArray<RecallWikiCandidate> => {
  const pages = wiki.filter((page) => page.generated !== true).slice(0, WIKI_HIT_LIMIT);
  return pages.map((page, index) => ({
    ref: page.suiteSlug === undefined ? page.slug : `${page.suiteSlug}:${page.slug}`,
    snippet:
      page.suiteTitle === undefined
        ? `${page.title}: ${page.excerpt}`
        : `${page.suiteTitle} / ${page.title}: ${page.excerpt}`,
    date: dayOf(page.updatedAt),
    score: pages.length - index,
  }));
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
      ownerRank: isOwnerEntry(memory) ? 0 : 2,
      score: matched,
    });
  }
  for (const wikiHit of wikiRecallCandidates(input.wiki ?? [])) {
    candidates.push({
      hit: { source: "wiki", ref: wikiHit.ref, date: wikiHit.date, snippet: wikiHit.snippet },
      ownerRank: 1,
      score: wikiHit.score,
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
      ownerRank: 2,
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
      ownerRank: 2,
      score: matched,
    });
  }
  for (const entry of input.archived ?? []) {
    const text = `${entry.key} ${entry.text}`;
    const matched = score(text);
    if (matched === 0) continue;
    candidates.push({
      hit: {
        source: "archive",
        ref: entry.key,
        date: dayOf(entry.archivedAt),
        snippet: `[archived ${entry.kind}] ${entry.key}: ${entry.text}`,
      },
      ownerRank: 3,
      score: matched,
    });
  }
  for (const checkpoint of input.checkpoints ?? []) {
    const push = (text: string, snippet: string) => {
      const matched = score(text);
      if (matched === 0) return;
      candidates.push({
        hit: {
          source: "checkpoint",
          ref: checkpoint.localDate,
          date: checkpoint.localDate,
          snippet,
        },
        ownerRank: 3,
        score: matched,
      });
    };
    push(
      checkpoint.direction,
      `[checkpoint ${checkpoint.localDate}] Direction: ${checkpoint.direction}`,
    );
    for (const outcome of checkpoint.dayOutcomes) {
      push(outcome, `[checkpoint ${checkpoint.localDate}] Outcome: ${outcome}`);
    }
    for (const item of checkpoint.ledger) {
      push(
        `${item.quote} ${item.gloss}`,
        `[checkpoint ${checkpoint.localDate}] "${quoteOf(item.quote)}" - ${item.gloss}`,
      );
    }
  }
  return candidates.sort(
    (left, right) =>
      left.ownerRank - right.ownerRank ||
      right.score - left.score ||
      (left.hit.date < right.hit.date ? 1 : left.hit.date > right.hit.date ? -1 : 0),
  );
};

/**
 * Searches the Suite's wiki pages, memories, commitments, artifacts, archive and checkpoints for
 * `query`, returning whole snippets until `budget` characters are used. Owner decisions come
 * first, then wiki pages in the order the wiki search gave them, then the closest other matches.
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
      note: `Nothing in this Suite's memory, wiki, commitments, artifacts or journal matched "${input.query.trim()}".`,
    };
  }
  // Wiki hits share at most half the budget when a lower-ranked source could still use the rest.
  const wikiBudget = candidates.some((candidate) => candidate.ownerRank > 1)
    ? Math.floor(budget / 2)
    : budget;
  const results: Array<RecallHit> = [];
  let used = 0;
  let wikiUsed = 0;
  for (const candidate of candidates) {
    const length = candidate.hit.snippet.length;
    if (candidate.hit.source === "wiki") {
      if (wikiUsed + length > wikiBudget || used + length > budget) continue;
      wikiUsed += length;
    } else if (used + length > budget) {
      break;
    }
    results.push(candidate.hit);
    used += length;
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
