/** True when the open artifact has a newer revision than the draft was based on. */
export function artifactDraftIsStale(
  draftRevision: number | undefined,
  loadedRevision: number | null | undefined,
): boolean {
  return (
    draftRevision !== undefined &&
    loadedRevision !== null &&
    loadedRevision !== undefined &&
    loadedRevision > draftRevision
  );
}
