/**
 * Pure ranking for Suite memory search. The caller has already matched the entries with the same
 * store query `suite_memory_read` sends, so this only orders them: the user's decisions first,
 * then by how many of the query's words an entry holds, then newest first.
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

/** Ranks entries a store query already matched, keeping at most 20 and counting the rest. */
export const rankMemoryEntries = <Entry extends MemorySearchEntry>(
  entries: ReadonlyArray<Entry>,
  query: string,
): MemorySearchResult<Entry> => {
  const words = wordsOf(query);
  const ownerRankOf = (entry: Entry): number => (isOwnerEntry(entry) ? 0 : 1);
  const ranked = entries
    .map((entry) => ({ entry, score: scoreOf(entry, words) }))
    .sort(
      (left, right) =>
        ownerRankOf(left.entry) - ownerRankOf(right.entry) ||
        right.score - left.score ||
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
