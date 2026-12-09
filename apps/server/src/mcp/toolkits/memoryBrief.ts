/**
 * The small, authority-ordered view of a Suite's or Maestro's memory that a coordinator reads by
 * default. Storage keeps every row; only what is handed to a model is cut to this budget.
 */
interface BriefEntry {
  readonly key: string;
  readonly text: string;
  readonly kind: string;
  readonly updatedAt: string;
  readonly origin?: string;
}

/** The user's own decision: an owner entry, or a preference from before entries had an origin. */
export const isOwnerEntry = (entry: {
  readonly kind: string;
  readonly origin?: string | undefined;
}): boolean =>
  entry.origin === undefined ? entry.kind === "preference" : entry.origin === "owner";

const isProposal = (entry: BriefEntry) => entry.key.endsWith("-proposal");

export const MEMORY_BRIEF_BUDGET_CHARS = 6_000;
const MEMORY_PAGE_DEFAULT_LIMIT = 50;

/**
 * The user's decisions lead and are the last to be left out; a member's proposal to change one comes
 * right after, so the coordinator sees it; then project facts; then the rest, newest first.
 */
const authorityOf = (entry: BriefEntry): number =>
  isOwnerEntry(entry) ? 0 : isProposal(entry) ? 1 : entry.kind === "project" ? 2 : 3;

const sortMemoriesByAuthority = <Entry extends BriefEntry>(
  entries: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> =>
  entries.toSorted(
    (left, right) =>
      authorityOf(left) - authorityOf(right) || right.updatedAt.localeCompare(left.updatedAt),
  );

interface BriefCommitment {
  readonly id: string;
  readonly outcome: string;
  readonly state: string;
  readonly dueAt: string | null;
}

/** Open commitments take at most this share of the brief, after the user's decisions. */
const COMMITMENTS_BRIEF_BUDGET_CHARS = 1_500;

/** One line per open commitment, soonest due first, within their share of the brief. */
export const commitmentBriefLines = (
  commitments: ReadonlyArray<BriefCommitment>,
): ReadonlyArray<string> => {
  const lines: Array<string> = [];
  let used = 0;
  const sorted = commitments.toSorted((left, right) =>
    (left.dueAt ?? "9999").localeCompare(right.dueAt ?? "9999"),
  );
  for (const commitment of sorted) {
    const due = commitment.dueAt === null ? "" : `, due ${commitment.dueAt.slice(0, 16)}`;
    const line = `- ${commitment.outcome} (${commitment.state}${due}; id ${commitment.id})`;
    if (used + line.length > COMMITMENTS_BRIEF_BUDGET_CHARS) {
      lines.push(
        `- ${sorted.length - lines.length} more open commitments: call suite_commitment_list.`,
      );
      break;
    }
    used += line.length;
    lines.push(line);
  }
  return lines;
};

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
    // Owner entries are never omitted; the budget only covers the rest of the brief.
    if (!isOwnerEntry(entry) && used + size > budgetChars) continue;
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
  budgetChars: number = MEMORY_BRIEF_BUDGET_CHARS,
): { entries: Array<Entry>; omitted?: number; note?: string } => {
  if (input.query !== undefined) return { entries: [...entries] };
  if (input.all === true) {
    const page = pageMemories(entries, input.offset, input.limit);
    return { entries: [...page.entries], ...(page.note === undefined ? {} : { note: page.note }) };
  }
  const brief = buildMemoryBrief(entries, budgetChars);
  return {
    entries: [...brief.entries],
    ...(brief.note === undefined ? {} : { omitted: brief.omitted, note: brief.note }),
  };
};

/**
 * The brief as plain lines, for text the server adds to a message: the user's decisions, then
 * open commitments, then the other entries. Each entry names its source key and date.
 */
export const renderMemoryBriefText = (
  brief: MemoryBrief<BriefEntry>,
  commitmentLines: ReadonlyArray<string> = [],
): string => {
  const line = (entry: BriefEntry) =>
    `- [${entry.kind}] ${entry.key}: ${entry.text} (${entry.origin === undefined ? "" : `${entry.origin}, `}${entry.updatedAt.slice(0, 10)})`;
  const owner = brief.entries.filter(isOwnerEntry);
  return [
    ...owner.map(line),
    ...(commitmentLines.length === 0 ? [] : ["Open commitments:", ...commitmentLines]),
    ...brief.entries.filter((entry) => !isOwnerEntry(entry)).map(line),
    ...(brief.note === undefined ? [] : [brief.note]),
  ].join("\n");
};
