import type { EnvironmentThreadShell } from "@kcode/client-runtime/state/shell";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { EnvironmentId, SuiteId, ThreadId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { SuiteWikiIndexEntry } from "../../state/suiteWikiIndex";
import { selectHomeWikiGroups, selectRecentThreads } from "./home.logic";

const environmentId = EnvironmentId.make("environment-home");

function shell(
  id: string,
  updatedAt: string,
  options: {
    readonly archivedAt?: string | null;
    readonly latestRunAt?: string;
  } = {},
): EnvironmentThreadShell {
  return {
    id: ThreadId.make(id),
    archivedAt: options.archivedAt ?? null,
    updatedAt,
    latestUserMessageAt: null,
    ...(options.latestRunAt === undefined
      ? { latestRun: null }
      : {
          latestRun: {
            requestedAt: options.latestRunAt,
            startedAt: null,
            completedAt: null,
          },
        }),
  } as unknown as EnvironmentThreadShell;
}

describe("selectRecentThreads", () => {
  it("orders by latest activity, newest first", () => {
    const older = shell("thread-older", "2026-12-01T00:00:00.000Z");
    const newestRun = shell("thread-run", "2026-12-01T00:00:00.000Z", {
      latestRunAt: "2026-12-09T00:00:00.000Z",
    });
    const middle = shell("thread-middle", "2026-12-05T00:00:00.000Z");

    expect(
      selectRecentThreads([older, newestRun, middle], 8).map((thread) => String(thread.id)),
    ).toEqual(["thread-run", "thread-middle", "thread-older"]);
  });

  it("excludes archived threads and applies the limit", () => {
    const threads = [
      shell("thread-1", "2026-12-09T00:00:00.000Z"),
      shell("thread-2", "2026-12-08T00:00:00.000Z", { archivedAt: "2026-12-10T00:00:00.000Z" }),
      shell("thread-3", "2026-12-07T00:00:00.000Z"),
      shell("thread-4", "2026-12-06T00:00:00.000Z"),
    ];

    expect(selectRecentThreads(threads, 2).map((thread) => String(thread.id))).toEqual([
      "thread-1",
      "thread-3",
    ]);
  });
});

function suite(
  id: string,
  wiki: ScopedSuite["wiki"],
  options: { readonly archivedAt?: string | null } = {},
): ScopedSuite {
  return {
    id: SuiteId.make(id),
    environmentId,
    title: `Suite ${id}`,
    archivedAt: options.archivedAt ?? null,
    ...(wiki === undefined ? {} : { wiki }),
    members: [],
  } as unknown as ScopedSuite;
}

const enabledWiki = (pageCount: number, stamp = "stamp-1") => ({
  enabled: true,
  pageCount,
  lastRunAt: null,
  lastRunState: null,
  stamp,
});

function page(index: number, updatedAt: string) {
  return {
    pageId: `page-${index}`,
    slug: `page-${index}`,
    title: `Page ${index}`,
    category: "decisions",
    summary: `Summary ${index}`,
    revision: 1,
    updatedAt,
    sourceCount: 1,
    generated: false,
  };
}

function readyEntry(pages: ReturnType<typeof page>[], pendingClaims = 0): SuiteWikiIndexEntry {
  return {
    status: "ready",
    stamp: "stamp-1",
    index: {
      enabled: true,
      indexMarkdown: "",
      logMarkdown: "",
      pages,
      categories: [],
      pendingClaims,
      openConflicts: 0,
      compiledThrough: null,
      callsToday: 0,
      callCap: 24,
      activeRunId: null,
    },
  };
}

describe("selectHomeWikiGroups", () => {
  it("keeps only active Suites that have a wiki", () => {
    const groups = selectHomeWikiGroups(
      [
        suite("suite-a", enabledWiki(0)),
        suite("suite-b", undefined),
        suite("suite-c", enabledWiki(3), { archivedAt: "2026-12-01T00:00:00.000Z" }),
      ],
      new Map(),
      null,
    );

    expect(groups.map((group) => String(group.suite.id))).toEqual(["suite-a"]);
    expect(groups[0]?.state).toBe("empty");
  });

  it("filters to the selected Suite", () => {
    const groups = selectHomeWikiGroups(
      [suite("suite-a", enabledWiki(0)), suite("suite-b", enabledWiki(0))],
      new Map(),
      `${environmentId}:suite-b`,
    );

    expect(groups.map((group) => String(group.suite.id))).toEqual(["suite-b"]);
  });

  it("marks a disabled wiki and a pending index", () => {
    const disabled = suite("suite-off", {
      enabled: false,
      pageCount: 4,
      lastRunAt: null,
      lastRunState: null,
      stamp: "stamp-off",
    });
    const loading = suite("suite-loading", enabledWiki(2));

    const groups = selectHomeWikiGroups([disabled, loading], new Map(), null);

    expect(groups.map((group) => group.state)).toEqual(["disabled", "loading"]);
  });

  it("marks a failed index as error", () => {
    const failing = suite("suite-a", enabledWiki(2));
    const indexes = new Map<string, SuiteWikiIndexEntry>([
      [`${environmentId}:suite-a`, { status: "error", stamp: "stamp-1" }],
    ]);

    expect(selectHomeWikiGroups([failing], indexes, null)[0]?.state).toBe("error");
  });

  it("sorts pages newest first, caps at six, and carries the review count", () => {
    const withPages = suite("suite-a", enabledWiki(7));
    const pages = [
      page(1, "2026-12-01T00:00:00.000Z"),
      page(2, "2026-12-08T00:00:00.000Z"),
      page(3, "2026-12-03T00:00:00.000Z"),
      page(4, "2026-12-07T00:00:00.000Z"),
      page(5, "2026-12-02T00:00:00.000Z"),
      page(6, "2026-12-06T00:00:00.000Z"),
      page(7, "2026-12-05T00:00:00.000Z"),
      page(8, "2026-12-04T00:00:00.000Z"),
    ];
    const indexes = new Map<string, SuiteWikiIndexEntry>([
      [`${environmentId}:suite-a`, readyEntry(pages, 3)],
    ]);

    const [group] = selectHomeWikiGroups([withPages], indexes, null);

    expect(group?.state).toBe("ready");
    expect(group?.pages.map((entry) => entry.slug)).toEqual([
      "page-2",
      "page-4",
      "page-6",
      "page-7",
      "page-8",
      "page-3",
    ]);
    expect(group?.totalPageCount).toBe(7);
    expect(group?.pendingClaims).toBe(3);
  });
});
