import { STANDING_ORDERS_SLUG } from "./types.ts";

export interface IndexPage {
  slug: string;
  title: string;
  category: string;
  summary: string;
  updatedAt: string;
  sourceCount: number;
}

export interface RenderIndexInput {
  pages: ReadonlyArray<IndexPage>;
  categories: ReadonlyArray<string>;
  compiledThrough: string | null;
  pendingClaims: number;
  openConflicts: number;
}

export interface LogRun {
  kind: string;
  state: string;
  createdAt: string;
  summary: string | null;
  localDate: string;
}

export interface StandingOrderEntry {
  key: string;
  text: string;
  updatedAt: string;
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function dateOnly(value: string): string {
  return value.slice(0, 10);
}

function renderPageLine(page: IndexPage): string {
  return `- [[${page.slug}|${page.title}]]: ${page.summary} (updated ${dateOnly(page.updatedAt)}, ${page.sourceCount} sources)`;
}

export function renderIndex({
  pages,
  categories,
  compiledThrough,
  pendingClaims,
  openConflicts,
}: RenderIndexInput): string {
  const compiled = compiledThrough === null ? "never" : dateOnly(compiledThrough);
  const lines: string[] = [
    "# Index",
    "",
    `Compiled through ${compiled}; ${pendingClaims} claims waiting.`,
    `Open conflicts: ${openConflicts}.`,
    "",
    `- [[${STANDING_ORDERS_SLUG}|Standing orders]]: Every owner decision, verbatim.`,
  ];

  const listed = pages.filter((page) => page.slug !== STANDING_ORDERS_SLUG);
  const known = new Set<string>(categories);
  const renderCategory = (category: string, heading: string) => {
    const group = listed
      .filter((page) => page.category === category)
      .sort((left, right) => left.title.localeCompare(right.title));
    if (group.length === 0) return;
    lines.push("", `## ${heading}`, ...group.map(renderPageLine));
  };

  for (const category of categories) renderCategory(category, titleCase(category));

  const unknown = listed.filter((page) => !known.has(page.category));
  if (unknown.length > 0) {
    lines.push(
      "",
      "## Other",
      ...unknown.sort((left, right) => left.title.localeCompare(right.title)).map(renderPageLine),
    );
  }

  return lines.join("\n");
}

export function renderLog(runs: ReadonlyArray<LogRun>): string {
  const lines: string[] = ["# Log", ""];
  for (const run of runs) {
    lines.push(`## [${dateOnly(run.localDate)}] ${run.kind} | ${run.summary ?? run.state}`, "");
  }
  return lines.join("\n");
}

export function renderStandingOrders(entries: ReadonlyArray<StandingOrderEntry>): string {
  const lines: string[] = [
    "# Standing orders",
    "",
    "Every decision the owner recorded in Suite memory, verbatim. Generated; never edited by a model.",
    "",
  ];
  const sorted = [...entries].sort((left, right) => left.key.localeCompare(right.key));
  for (const entry of sorted) {
    const quoted = entry.text
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
    lines.push(`## ${entry.key}`, "", quoted, "", `_Recorded ${dateOnly(entry.updatedAt)}._`, "");
  }
  return lines.join("\n");
}
