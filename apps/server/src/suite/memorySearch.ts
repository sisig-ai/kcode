/**
 * Pure matching and ranking for Suite memory search. The caller reads every entry through the
 * store, so this matches by distinct query words and orders the matches: the user's decisions
 * first, then by how many of the query's words an entry holds, then a full-phrase match, then
 * newest first.
 */
import { isOwnerEntry } from "../mcp/toolkits/memoryBrief.ts";
import { wordsOf } from "./recall.ts";

export interface MemorySearchEntry {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly updatedAt: string;
  readonly origin?: string | undefined;
}

export interface MemorySearchResult<Entry> {
  readonly entries: ReadonlyArray<Entry>;
  readonly omitted: number;
}

const RESULT_LIMIT = 20;

const scoreOf = (entry: MemorySearchEntry, words: ReadonlyArray<string>): number => {
  const lower = `${entry.key} ${entry.text}`.toLowerCase();
  return words.filter((word) => lower.includes(word)).length;
};

/** Matches entries by query word and ranks them, keeping at most 20 and counting the rest. */
export const rankMemoryEntries = <Entry extends MemorySearchEntry>(
  entries: ReadonlyArray<Entry>,
  query: string,
): MemorySearchResult<Entry> => {
  const words = wordsOf(query);
  const phrase = query.trim().toLowerCase().replaceAll(/\s+/g, " ");
  const ownerRankOf = (entry: Entry): number => (isOwnerEntry(entry) ? 0 : 1);
  const ranked = entries
    .map((entry) => ({
      entry,
      score: scoreOf(entry, words),
      phraseMatch: phrase !== "" && `${entry.key} ${entry.text}`.toLowerCase().includes(phrase),
    }))
    .filter(({ score }) => score > 0)
    .sort(
      (left, right) =>
        ownerRankOf(left.entry) - ownerRankOf(right.entry) ||
        right.score - left.score ||
        Number(right.phraseMatch) - Number(left.phraseMatch) ||
        (right.entry.updatedAt < left.entry.updatedAt
          ? -1
          : right.entry.updatedAt > left.entry.updatedAt
            ? 1
            : 0) ||
        left.entry.key.localeCompare(right.entry.key),
    )
    .map(({ entry }) => entry);
  return {
    entries: ranked.slice(0, RESULT_LIMIT),
    omitted: Math.max(0, ranked.length - RESULT_LIMIT),
  };
};
