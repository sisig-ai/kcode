/**
 * Pure search over a Suite's Artifacts: calls a name match best, then a heading match, then body
 * matches by how many of the query's words they hold, newest first on a tie. Reuses the query
 * words `suite_recall` tokenizes with, so both searches split a query the same way.
 */
import { wordsOf } from "./recall.ts";

export interface ArtifactSearchArtifact {
  readonly name: string;
  readonly content: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface ArtifactSearchMatch {
  readonly line: number;
  readonly heading: string | null;
  readonly excerpt: string;
}

export interface ArtifactSearchHit {
  readonly name: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly matches: ReadonlyArray<ArtifactSearchMatch>;
}

export interface ArtifactSearchResult {
  readonly artifacts: ReadonlyArray<ArtifactSearchHit>;
  readonly note?: string;
}

const RESULT_LIMIT = 10;
const MATCH_LIMIT = 3;
const EXCERPT_BUDGET = 6_000;
const EXCERPT_CHARS = 200;
const EXCERPT_BEFORE = 80;

const HEADING = /^\s*(?:#{1,6})\s+(.*?)\s*$/;

const headingTextOf = (line: string): string | null => {
  const matched = HEADING.exec(line);
  if (matched === null) return null;
  const text = matched[1]!.replace(/\s+#+\s*$/, "").trim();
  return text.length === 0 ? null : text;
};

const distinctWordsIn = (text: string, words: ReadonlyArray<string>): number => {
  const lower = text.toLowerCase();
  return words.filter((word) => lower.includes(word)).length;
};

const windowAround = (content: string, anchor: number): string => {
  let start = Math.max(0, anchor - EXCERPT_BEFORE);
  let end = Math.min(content.length, start + EXCERPT_CHARS);
  if (end - start < EXCERPT_CHARS) {
    start = Math.max(0, end - EXCERPT_CHARS);
  }
  return `${start > 0 ? "…" : ""}${content.slice(start, end)}${end < content.length ? "…" : ""}`;
};

interface Ranked {
  readonly hit: ArtifactSearchHit;
  readonly nameWords: number;
  readonly headingWords: number;
  readonly bodyWords: number;
}

const rankArtifact = (
  artifact: ArtifactSearchArtifact,
  words: ReadonlyArray<string>,
): Ranked | null => {
  const nameWords = distinctWordsIn(artifact.name, words);
  const lines = artifact.content.split("\n");
  const headings: Array<string> = [];
  const matches: Array<ArtifactSearchMatch> = [];
  let heading: string | null = null;
  let lineStart = 0;
  for (const [index, line] of lines.entries()) {
    const lineHeading = headingTextOf(line);
    if (lineHeading !== null) {
      heading = lineHeading;
      headings.push(lineHeading);
    }
    const lower = line.toLowerCase();
    let anchor = -1;
    for (const word of words) {
      const at = lower.indexOf(word);
      if (at >= 0 && (anchor < 0 || at < anchor)) anchor = at;
    }
    if (anchor >= 0 && matches.length < MATCH_LIMIT) {
      matches.push({
        line: index + 1,
        heading,
        excerpt: windowAround(artifact.content, lineStart + anchor),
      });
    }
    lineStart += line.length + 1;
  }
  const headingWords = distinctWordsIn(headings.join("\n"), words);
  const bodyWords = distinctWordsIn(artifact.content, words);
  if (nameWords === 0 && headingWords === 0 && bodyWords === 0) return null;
  return {
    hit: {
      name: artifact.name,
      revision: artifact.revision,
      updatedAt: artifact.updatedAt,
      matches: nameWords > 0 && bodyWords === 0 ? [] : matches,
    },
    nameWords,
    headingWords,
    bodyWords,
  };
};

/**
 * Searches Artifacts by name and full markdown content. A name-only match keeps no excerpts. At
 * most 10 Artifacts and about 6,000 characters of excerpts come back; what a cap left out is in
 * the note.
 */
export const searchArtifacts = (
  artifacts: ReadonlyArray<ArtifactSearchArtifact>,
  query: string,
): ArtifactSearchResult => {
  const words = wordsOf(query);
  if (words.length === 0) return { artifacts: [] };
  const ranked = artifacts
    .flatMap((artifact) => {
      const entry = rankArtifact(artifact, words);
      return entry === null ? [] : [entry];
    })
    .sort(
      (left, right) =>
        right.nameWords - left.nameWords ||
        right.headingWords - left.headingWords ||
        right.bodyWords - left.bodyWords ||
        (right.hit.updatedAt < left.hit.updatedAt
          ? -1
          : right.hit.updatedAt > left.hit.updatedAt
            ? 1
            : 0) ||
        left.hit.name.localeCompare(right.hit.name),
    );

  const kept: Array<ArtifactSearchHit> = [];
  let used = 0;
  let omittedArtifacts = 0;
  let droppedMatches = 0;
  for (const entry of ranked) {
    if (kept.length >= RESULT_LIMIT) {
      omittedArtifacts += 1;
      continue;
    }
    const fits: Array<ArtifactSearchMatch> = [];
    for (const match of entry.hit.matches) {
      if (used + match.excerpt.length <= EXCERPT_BUDGET) {
        fits.push(match);
        used += match.excerpt.length;
      } else {
        droppedMatches += 1;
      }
    }
    if (entry.hit.matches.length > 0 && fits.length === 0) {
      omittedArtifacts += 1;
      continue;
    }
    kept.push({ ...entry.hit, matches: fits });
  }

  const notes: Array<string> = [];
  if (omittedArtifacts > 0) {
    notes.push(
      `${omittedArtifacts} more ${omittedArtifacts === 1 ? "artifact is" : "artifacts are"} left out to stay within the search limits; search with narrower words.`,
    );
  }
  if (droppedMatches > 0) {
    notes.push(
      `${droppedMatches} more ${droppedMatches === 1 ? "match is" : "matches are"} left out to stay within about ${EXCERPT_BUDGET} characters of excerpts.`,
    );
  }
  return { artifacts: kept, ...(notes.length === 0 ? {} : { note: notes.join(" ") }) };
};
