import { resolveThreadActivityTimestamp } from "@kcode/client-runtime/state/thread-sort";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import type { WikiPageSummary } from "@kcode/contracts";

import type { SuiteWikiIndexEntry } from "../../state/suiteWikiIndex";

export const HOME_RECENT_THREAD_LIMIT = 8;
const HOME_WIKI_PAGE_LIMIT = 6;

type RecentThreadShell = Pick<
  EnvironmentThreadShell,
  "archivedAt" | "id" | "latestRun" | "latestUserMessageAt" | "updatedAt"
>;

export function selectRecentThreads<T extends RecentThreadShell>(
  shells: ReadonlyArray<T>,
  limit: number,
): ReadonlyArray<T> {
  const capped = Math.max(0, limit);
  return shells
    .filter((shell) => shell.archivedAt === null)
    .map((shell) => {
      const timestamp = resolveThreadActivityTimestamp(shell);
      return { shell, timestampMs: timestamp === null ? 0 : Date.parse(timestamp) };
    })
    .sort(
      (left, right) =>
        right.timestampMs - left.timestampMs ||
        (left.shell.id < right.shell.id ? -1 : left.shell.id > right.shell.id ? 1 : 0),
    )
    .slice(0, capped)
    .map(({ shell }) => shell);
}

export function homeSuiteKey(suite: Pick<ScopedSuite, "environmentId" | "id">): string {
  return `${suite.environmentId}:${suite.id}`;
}

export type HomeWikiGroupState = "disabled" | "empty" | "loading" | "error" | "ready";

export interface HomeWikiGroup {
  readonly suite: ScopedSuite;
  readonly state: HomeWikiGroupState;
  readonly pages: ReadonlyArray<WikiPageSummary>;
  readonly totalPageCount: number;
  readonly pendingClaims: number;
}

export function selectHomeWikiGroups(
  suites: ReadonlyArray<ScopedSuite>,
  indexes: ReadonlyMap<string, SuiteWikiIndexEntry>,
  selectedSuiteKey: string | null,
): ReadonlyArray<HomeWikiGroup> {
  const groups: Array<HomeWikiGroup> = [];
  for (const suite of suites) {
    if (suite.archivedAt !== null || suite.wiki === undefined) continue;
    const key = homeSuiteKey(suite);
    if (selectedSuiteKey !== null && selectedSuiteKey !== key) continue;
    const wiki = suite.wiki;
    if (!wiki.enabled) {
      groups.push({
        suite,
        state: "disabled",
        pages: [],
        totalPageCount: wiki.pageCount,
        pendingClaims: 0,
      });
      continue;
    }
    if (wiki.pageCount <= 0) {
      groups.push({ suite, state: "empty", pages: [], totalPageCount: 0, pendingClaims: 0 });
      continue;
    }
    const entry = indexes.get(key);
    if (entry === undefined || entry.status === "loading") {
      groups.push({
        suite,
        state: "loading",
        pages: [],
        totalPageCount: wiki.pageCount,
        pendingClaims: 0,
      });
      continue;
    }
    if (entry.status === "error") {
      groups.push({
        suite,
        state: "error",
        pages: [],
        totalPageCount: wiki.pageCount,
        pendingClaims: 0,
      });
      continue;
    }
    const pages = [...entry.index.pages]
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, HOME_WIKI_PAGE_LIMIT);
    groups.push({
      suite,
      state: "ready",
      pages,
      totalPageCount: wiki.pageCount,
      pendingClaims: entry.index.pendingClaims,
    });
  }
  return groups;
}
