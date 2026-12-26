export interface PreviewFindCounter {
  readonly active: number;
  readonly matches: number;
}

export function mergePreviewFindResult(
  previous: PreviewFindCounter | null,
  event: { readonly activeMatchOrdinal: number; readonly matches: number },
): PreviewFindCounter {
  // Chromium reports -1 for a field an update leaves unchanged; server results are never negative.
  return {
    active: event.activeMatchOrdinal >= 0 ? event.activeMatchOrdinal : (previous?.active ?? 0),
    matches: event.matches >= 0 ? event.matches : (previous?.matches ?? 0),
  };
}

export function previewFindCountLabel(query: string, result: PreviewFindCounter | null): string {
  if (query.length === 0 || result === null) return "";
  return `${result.matches === 0 ? 0 : result.active}/${result.matches}`;
}
