export const deriveKanbanPrefix = (title: string): string => {
  const words = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .match(/[A-Z0-9]+/g);
  if (words === null || words.length === 0) return "SK";
  if (words.length === 1) return words[0]!.slice(0, 3);
  return words
    .map((word) => word[0])
    .join("")
    .slice(0, 6);
};

export const uniqueKanbanPrefix = (base: string, taken: (prefix: string) => boolean): string => {
  if (!taken(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${base}${suffix}`;
    if (!taken(candidate)) return candidate;
  }
};

export const formatKanbanCardKey = (prefix: string, seq: number): string =>
  `${prefix}-${String(seq).padStart(3, "0")}`;
