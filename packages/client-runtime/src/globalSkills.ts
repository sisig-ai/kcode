import type { GlobalSkill } from "@kcode/contracts";
import { scoreQueryMatch } from "@kcode/shared/searchRanking";

export const GLOBAL_SKILL_SLASH_NAMESPACE = "kcode:";

/** `/kcode` and `/kcode:` name the namespace itself, so they list every skill. */
const NAMESPACE_LISTING_SCORE = 50;

type ScoredGlobalSkill = Pick<GlobalSkill, "slug" | "name" | "description">;

function normalizeGlobalSkillQuery(query: string): string {
  const trimmed = query.trim().toLowerCase().replace(/^\/+/, "");
  return trimmed.startsWith(GLOBAL_SKILL_SLASH_NAMESPACE)
    ? trimmed.slice(GLOBAL_SKILL_SLASH_NAMESPACE.length)
    : trimmed;
}

/** Lower is better; `null` when the skill does not match. */
export function scoreGlobalSkillQuery(skill: ScoredGlobalSkill, query: string): number | null {
  const normalizedQuery = normalizeGlobalSkillQuery(query);
  if (normalizedQuery === "") return NAMESPACE_LISTING_SCORE;
  const namesNamespace = GLOBAL_SKILL_SLASH_NAMESPACE.startsWith(normalizedQuery);

  const scores = [
    scoreQueryMatch({
      value: skill.slug.toLowerCase(),
      query: normalizedQuery,
      exactBase: 0,
      prefixBase: 2,
      boundaryBase: 4,
      includesBase: 6,
      fuzzyBase: 100,
      boundaryMarkers: ["-", "_"],
    }),
    scoreQueryMatch({
      value: skill.name.toLowerCase(),
      query: normalizedQuery,
      exactBase: 3,
      prefixBase: 5,
      boundaryBase: 7,
      includesBase: 9,
      fuzzyBase: 110,
    }),
    scoreQueryMatch({
      value: skill.description.toLowerCase(),
      query: normalizedQuery,
      exactBase: 40,
      prefixBase: 42,
      boundaryBase: 44,
      includesBase: 46,
    }),
  ].filter((score): score is number => score !== null);

  if (namesNamespace) scores.push(NAMESPACE_LISTING_SCORE);
  return scores.length > 0 ? Math.min(...scores) : null;
}

export function searchGlobalSkillsForSlashMenu(
  skills: ReadonlyArray<GlobalSkill>,
  query: string,
): GlobalSkill[] {
  return skills
    .filter((skill) => skill.enabled)
    .flatMap((skill) => {
      const score = scoreGlobalSkillQuery(skill, query);
      return score === null ? [] : [{ skill, score }];
    })
    .sort(
      (left, right) => left.score - right.score || left.skill.slug.localeCompare(right.skill.slug),
    )
    .map(({ skill }) => skill);
}
