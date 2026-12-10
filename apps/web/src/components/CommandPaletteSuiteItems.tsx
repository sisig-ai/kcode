import { scopedThreadKey, scopeThreadRef } from "@kcode/client-runtime/environment";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { part, plural, useGT } from "gt-react";
import { FileTextIcon } from "lucide-react";

import { useSuites } from "../state/suites";
import { suiteWikiKey, useSuiteWikiIndexes } from "../state/suiteWikiIndex";
import { openSuite } from "../suiteRoutes";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "./CommandPalette.logic";
import { SuiteMark } from "./suites/suiteIcons";
import { CommandPaletteMetaDot } from "./ThreadCommandSubtitle";

const RECENT_SUITE_LIMIT = 5;

function latestSuiteActivityAt(suite: ScopedSuite): string {
  let latest = "";
  for (const activity of suite.activity) {
    const at = activity.recordedAt ?? activity.dispatchedAt;
    if (at > latest) latest = at;
  }
  return latest;
}

function compareSuitesByActivity(left: ScopedSuite, right: ScopedSuite): number {
  const rightAt = latestSuiteActivityAt(right);
  const leftAt = latestSuiteActivityAt(left);
  return rightAt > leftAt ? 1 : rightAt < leftAt ? -1 : 0;
}

/**
 * Suite and wiki rows for the palette, plus the Suite title of each member thread.
 * This hook runs inside the open palette dialog, so a closed palette loads no wiki indexes.
 * The Suites list is the same one Home passes to `useSuiteWikiIndexes`, so the shared
 * cache keeps the entries Home shows.
 */
export function useCommandPaletteSuiteItems() {
  const gt = useGT();
  const router = useRouter();
  const navigate = useNavigate();
  const suites = useSuites();
  const indexes = useSuiteWikiIndexes(suites);

  const suiteItem = (suite: ScopedSuite): CommandPaletteActionItem => {
    const memberCount = suite.members.length;
    const memberLabel = gt`${plural(
      { count: memberCount },
      {
        one: part`${{ count: memberCount }} thread`,
        other: part`${{ count: memberCount }} threads`,
      },
    )}`;
    const wiki = suite.wiki;
    const description =
      wiki?.enabled === true
        ? `${memberLabel} · ${gt`${plural(
            { count: wiki.pageCount },
            {
              one: part`Wiki · ${{ count: wiki.pageCount }} page`,
              other: part`Wiki · ${{ count: wiki.pageCount }} pages`,
            },
          )}`}`
        : memberLabel;
    return {
      kind: "action",
      value: `suite:${suite.environmentId}:${suite.id}`,
      searchTerms: [suite.title, ...(suite.slug.length > 0 ? [suite.slug] : []), suite.goal],
      title: suite.title,
      description,
      icon: <SuiteMark suite={suite} className="size-4" />,
      run: async () => {
        openSuite(router, suite);
      },
    };
  };

  const activeSuites = suites.filter((suite) => suite.archivedAt === null);
  const suiteSearchItems = activeSuites.map(suiteItem);
  const recentSuiteItems = activeSuites
    .toSorted(compareSuitesByActivity)
    .slice(0, RECENT_SUITE_LIMIT)
    .map(suiteItem);

  const wikiSearchItems = activeSuites.flatMap((suite) => {
    const entry = indexes.get(suiteWikiKey(suite.environmentId, suite.id));
    if (entry?.index === undefined) return [];
    return entry.index.pages.map((page): CommandPaletteActionItem => ({
      kind: "action",
      value: `wiki:${suite.environmentId}:${suite.id}:${page.slug}`,
      searchTerms: [page.title, page.summary, page.category, suite.title],
      title: page.title,
      description: `${suite.title} · ${page.category}`,
      icon: <FileTextIcon className={ITEM_ICON_CLASS} />,
      run: async () => {
        await navigate({
          to: "/suites/$environmentId/$suiteId/wiki/$slug",
          params: {
            environmentId: suite.environmentId,
            suiteId: suite.id,
            slug: page.slug,
          },
        });
      },
    }));
  });

  const suiteTitleByThreadKey = new Map<string, string>();
  for (const suite of suites) {
    for (const member of suite.members) {
      const key = scopedThreadKey(scopeThreadRef(member.environmentId, member.threadId));
      if (!suiteTitleByThreadKey.has(key)) {
        suiteTitleByThreadKey.set(key, suite.title);
      }
    }
  }

  return { suiteSearchItems, wikiSearchItems, recentSuiteItems, suiteTitleByThreadKey };
}

/** Adds a member thread's Suite title to its row terms and description, keeping the project text. */
export function applySuiteThreadContext<TItem extends CommandPaletteActionItem>(
  items: ReadonlyArray<TItem>,
  suiteTitleByThreadKey: ReadonlyMap<string, string>,
): ReadonlyArray<TItem> {
  if (suiteTitleByThreadKey.size === 0) return items;
  return items.map((item) => {
    if (!item.threadRef) return item;
    const suiteTitle = suiteTitleByThreadKey.get(scopedThreadKey(item.threadRef));
    if (suiteTitle === undefined) return item;
    return {
      ...item,
      searchTerms: [...item.searchTerms, suiteTitle],
      ...(item.threadSearch
        ? {
            threadSearch: {
              ...item.threadSearch,
              projectTitle: item.threadSearch.projectTitle
                ? `${item.threadSearch.projectTitle} · ${suiteTitle}`
                : suiteTitle,
            },
          }
        : {}),
      ...(item.description
        ? {
            description: (
              <span className="inline-flex min-w-0 max-w-full items-center gap-1">
                {item.description}
                <CommandPaletteMetaDot />
                <span className="min-w-0 truncate">{suiteTitle}</span>
              </span>
            ),
          }
        : {}),
    };
  });
}
