/**
 * The small, authority-ordered view of a Suite's or Maestro's memory that a coordinator reads by
 * default. Storage keeps every row; only what is handed to a model is cut to this budget.
 */
interface BriefEntry {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly updatedAt: string;
}

export const MEMORY_BRIEF_BUDGET_CHARS = 6_000;
const MEMORY_PAGE_DEFAULT_LIMIT = 50;

// Preferences are what the user decided, so they lead and are the last to be left out.
const AUTHORITY: Readonly<Record<string, number>> = { preference: 0, project: 1 };

const sortMemoriesByAuthority = <Entry extends BriefEntry>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> =>
  entries.toSorted(
    (left, right) =>
      (AUTHORITY[left.kind] ?? 2) - (AUTHORITY[right.kind] ?? 2) ||
      right.updatedAt.localeCompare(left.updatedAt),
  );

export interface MemoryBrief<Entry> {
  readonly entries: ReadonlyArray<Entry>;
  readonly omitted: number;
  readonly note: string | undefined;
}

export const buildMemoryBrief = <Entry extends BriefEntry>(
  entries: ReadonlyArray<Entry>,
  budgetChars: number = MEMORY_BRIEF_BUDGET_CHARS,
): MemoryBrief<Entry> => {
  const shown: Array<Entry> = [];
  let used = 0;
  for (const entry of sortMemoriesByAuthority(entries)) {
    const size = entry.key.length + entry.text.length;
    if (used + size > budgetChars) continue;
    used += size;
    shown.push(entry);
  }
  const omitted = entries.length - shown.length;
  return {
    entries: shown,
    omitted,
    note:
      omitted === 0
        ? undefined
        : `${omitted} more ${omitted === 1 ? "entry is" : "entries are"} not in this brief. Pass query to search them, or all: true with offset and limit to page through every entry.`,
  };
};

/** Every entry in authority order, one page at a time. */
const pageMemories = <Entry extends BriefEntry>(
  entries: ReadonlyArray<Entry>,
  offset = 0,
  limit = MEMORY_PAGE_DEFAULT_LIMIT,
): { readonly entries: ReadonlyArray<Entry>; readonly note: string | undefined } => {
  const page = sortMemoriesByAuthority(entries).slice(offset, offset + limit);
  const next = offset + page.length;
  return {
    entries: page,
    note:
      next < entries.length
        ? `Entries ${offset + 1}-${next} of ${entries.length}. Pass offset ${next} for the next page.`
        : undefined,
  };
};

/**
 * What a memory read tool returns: a search returns every match, `all` returns one page, and a
 * plain read returns the brief.
 */
export const readView = <Entry extends BriefEntry>(
  input: {
    readonly query?: string | undefined;
    readonly all?: boolean | undefined;
    readonly offset?: number | undefined;
    readonly limit?: number | undefined;
  },
  entries: ReadonlyArray<Entry>,
): { entries: Array<Entry>; omitted?: number; note?: string } => {
  if (input.query !== undefined) return { entries: [...entries] };
  if (input.all === true) {
    const page = pageMemories(entries, input.offset, input.limit);
    return { entries: [...page.entries], ...(page.note === undefined ? {} : { note: page.note }) };
  }
  const brief = buildMemoryBrief(entries);
  return {
    entries: [...brief.entries],
    ...(brief.note === undefined ? {} : { omitted: brief.omitted, note: brief.note }),
  };
};

/** The brief as plain lines, for text the server adds to a message. */
export const renderMemoryBriefText = (brief: MemoryBrief<BriefEntry>): string =>
  [
    ...brief.entries.map((entry) => `- [${entry.kind}] ${entry.key}: ${entry.text}`),
    ...(brief.note === undefined ? [] : [brief.note]),
  ].join("\n");
