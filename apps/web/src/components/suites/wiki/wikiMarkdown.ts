const FENCE_OPEN = /^\s*(```|~~~)/u;
const WIKILINK = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/gu;
const CITATION = /\[\^([A-Za-z0-9_-]+)\]/gu;
const CONFLICT = /^(\s*)>\s*\[!conflict\]\s*$/iu;

/** Splits markdown into lines, marking which lines sit inside a fenced code block. */
function walkLines(body: string, visit: (line: string, fenced: boolean) => void) {
  let fence: string | null = null;
  for (const line of body.split("\n")) {
    if (fence !== null) {
      if (line.trimStart().startsWith(fence)) fence = null;
      visit(line, true);
      continue;
    }
    const open = FENCE_OPEN.exec(line);
    if (open) {
      fence = open[1]!;
      visit(line, true);
      continue;
    }
    visit(line, false);
  }
}

/** Citation marker to its 1-based number, in the order the markers first appear in the body. */
export function wikiCitationNumbers(body: string): ReadonlyMap<string, number> {
  const numbers = new Map<string, number>();
  walkLines(body, (line, fenced) => {
    if (fenced) return;
    for (const match of line.matchAll(CITATION)) {
      const marker = match[1]!;
      if (!numbers.has(marker)) numbers.set(marker, numbers.size + 1);
    }
  });
  return numbers;
}

/** Citations ordered like the chips in the body, with any unplaced citation last. */
export function wikiOrderedCitations<T extends { readonly marker: string }>(
  body: string,
  citations: ReadonlyArray<T>,
): ReadonlyArray<T> {
  const numbers = wikiCitationNumbers(body);
  const rank = (marker: string) => numbers.get(marker) ?? Number.MAX_SAFE_INTEGER;
  return [...citations].sort(
    (left, right) =>
      rank(left.marker) - rank(right.marker) || left.marker.localeCompare(right.marker),
  );
}

/**
 * Turns a stored wiki page body into markdown the app's ChatMarkdown renders: `[[slug]]` becomes
 * a link to the wiki page route, a known-slug miss becomes muted text, `[^s1]` becomes a numbered
 * chip to that source, and a conflict alert gets a written label. Fenced code is left alone.
 */
export function wikiMarkdownToReaderMarkdown(
  body: string,
  knownSlugs: ReadonlySet<string>,
  basePath = "/wiki",
): string {
  const numbers = wikiCitationNumbers(body);
  const out: string[] = [];
  walkLines(body, (line, fenced) => {
    if (fenced) {
      out.push(line);
      return;
    }
    const conflict = CONFLICT.exec(line);
    if (conflict) {
      out.push(`${conflict[1]!}> **Conflict ·**`);
      return;
    }
    const withLinks = line.replace(WIKILINK, (_match, rawSlug: string, rawLabel?: string) => {
      const slug = rawSlug.trim();
      const label = (rawLabel ?? slug).trim();
      if (!knownSlugs.has(slug)) return `_${label}_`;
      return `[${label}](${basePath}/${encodeURIComponent(slug)})`;
    });
    out.push(
      withLinks.replace(CITATION, (_match, marker: string) => {
        const number = numbers.get(marker) ?? 1;
        return `[${number}](#cite-${marker})`;
      }),
    );
  });
  return out.join("\n");
}
