/** The refusal Maestro and Suite memory give a new key once they hold their entry limit. */
export const memoryFullReason = (
  label: "Suite" | "Maestro",
  limit: number,
  entries: ReadonlyArray<{
    readonly key: string;
    readonly kind: string;
    readonly updatedAt: string;
  }>,
): string => {
  const oldest = entries
    .filter((entry) => entry.kind !== "preference")
    .toSorted((left, right) => left.updatedAt.localeCompare(right.updatedAt))
    .slice(0, 5)
    .map((entry) => entry.key);
  const candidates =
    oldest.length === 0 ? "" : ` Oldest entries that are not preferences: ${oldest.join(", ")}.`;
  return `${label} memory is full (${limit} entries). Forget an entry or update an existing key instead.${candidates}`;
};
