/**
 * A Suite's slug: a stable, lowercase handle a person or an agent can type instead of an id. A
 * rename keeps the old slug in an alias table, so a link written yesterday still opens the Suite.
 */

import { SUITE_SLUG_MAX_LENGTH } from "@kcode/contracts";

export { SUITE_SLUG_MAX_LENGTH };

/** Slugs a Suite may never take, because the server already uses them as routes or names. */
const RESERVED_SUITE_SLUGS = new Set(["maestro", "suites", "new", "all"]);

/** The result both surfaces must agree on: "Project KCode" becomes "project-kcode". */
export const slugifySuiteTitle = (title: string): string => {
  const words = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .match(/[a-z0-9]+/g);
  let slug = words === null ? "" : words.join("-");
  if (slug.length > SUITE_SLUG_MAX_LENGTH) {
    const cut = slug.slice(0, SUITE_SLUG_MAX_LENGTH);
    const next = slug.at(SUITE_SLUG_MAX_LENGTH);
    const boundary = cut.lastIndexOf("-");
    slug =
      boundary > 0 && next !== undefined && /[a-z0-9]/.test(next) ? cut.slice(0, boundary) : cut;
  }
  slug = slug.replace(/^-+|-+$/g, "");
  if (slug === "") return "suite";
  return RESERVED_SUITE_SLUGS.has(slug) ? `${slug}-suite` : slug;
};

export const isValidSuiteSlug = (slug: string): boolean =>
  slug.length > 0 &&
  slug.length <= SUITE_SLUG_MAX_LENGTH &&
  /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) &&
  !RESERVED_SUITE_SLUGS.has(slug);

/** A title's slug when free, otherwise the first free numbered suffix. */
export const uniqueSuiteSlug = (base: string, taken: (slug: string) => boolean): string => {
  if (!taken(base)) return base;
  for (let suffix = 2; ; suffix += 1) {
    const tail = `-${suffix}`;
    const trimmed = base.slice(0, SUITE_SLUG_MAX_LENGTH - tail.length).replace(/-+$/g, "");
    const candidate = `${trimmed === "" ? "suite" : trimmed}${tail}`;
    if (!taken(candidate)) return candidate;
  }
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True when the reference has the shape of a Suite id, so a lookup may try the id column. */
export const looksLikeSuiteId = (ref: string): boolean => UUID_PATTERN.test(ref.trim());
