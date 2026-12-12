const RRF_K = 60;
// Measured on the bundled model: clear paraphrases score >= 0.31 cosine, unrelated same-domain docs median ~0.10.
const SEMANTIC_FLOOR = 0.18;

export function fuse(
  lexical: readonly string[],
  semantic: readonly { id: string; score: number }[],
  limit: number,
): Array<{ id: string; score: number }> {
  if (!Number.isFinite(limit) || limit <= 0) return [];
  const capped = Math.floor(limit);

  const lexicalRank = new Map<string, number>();
  for (const id of lexical) {
    if (!lexicalRank.has(id)) lexicalRank.set(id, lexicalRank.size + 1);
  }

  const semanticSorted = semantic
    .filter((hit) => Number.isFinite(hit.score) && hit.score >= SEMANTIC_FLOOR)
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const semanticRank = new Map<string, number>();
  for (const hit of semanticSorted) {
    if (!semanticRank.has(hit.id)) semanticRank.set(hit.id, semanticRank.size + 1);
  }

  const semanticCosineById = new Map<string, number>();
  for (const hit of semanticSorted) {
    if (!semanticCosineById.has(hit.id)) semanticCosineById.set(hit.id, hit.score);
  }

  const rrfScore = (id: string): number => {
    const lexical = lexicalRank.get(id);
    const semantic = semanticRank.get(id);
    return (
      (lexical === undefined ? 0 : 1 / (RRF_K + lexical)) +
      (semantic === undefined ? 0 : 1 / (RRF_K + semantic))
    );
  };

  // Comparable across calls: lexical rank 1 anchors at 1 (no cosine beats it), a semantic-only
  // rank-1 hit scores its cosine, and RRF decay keeps deeper ranks below those anchors.
  const relevanceScore = (id: string): number => {
    const lexical = lexicalRank.get(id);
    const semantic = semanticRank.get(id);
    const cosine = semanticCosineById.get(id) ?? 0;
    return (
      (lexical === undefined ? 0 : (RRF_K + 1) / (RRF_K + lexical)) +
      (semantic === undefined ? 0 : (cosine * (RRF_K + 1)) / (RRF_K + semantic))
    );
  };

  // The first lexical hit stays first (exact-key protection); every other hit ranks by summed RRF.
  const ids = new Set<string>([...lexicalRank.keys(), ...semanticRank.keys()]);
  const pinned = lexicalRank.size === 0 ? undefined : lexical[0];
  const rest = [...ids].filter((id) => id !== pinned);
  rest.sort(
    (left, right) =>
      rrfScore(right) - rrfScore(left) ||
      Number(lexicalRank.has(right)) - Number(lexicalRank.has(left)) ||
      (lexicalRank.get(left) ?? Number.POSITIVE_INFINITY) -
        (lexicalRank.get(right) ?? Number.POSITIVE_INFINITY) ||
      (semanticRank.get(left) ?? Number.POSITIVE_INFINITY) -
        (semanticRank.get(right) ?? Number.POSITIVE_INFINITY) ||
      (left < right ? -1 : left > right ? 1 : 0),
  );
  const ordered = pinned === undefined ? rest : [pinned, ...rest];
  // Scores stay strictly decreasing along the fused order, so a score sort preserves this order.
  let previous = Number.POSITIVE_INFINITY;
  return ordered.slice(0, capped).map((id) => {
    const relevance = relevanceScore(id);
    const score = relevance < previous ? relevance : previous * (1 - 1e-6);
    previous = score;
    return { id, score };
  });
}
