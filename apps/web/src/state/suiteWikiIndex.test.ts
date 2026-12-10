import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { EnvironmentId, SuiteId } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { wikiIndexRequests, type SuiteWikiIndexEntry } from "./suiteWikiIndex";

const environmentId = EnvironmentId.make("environment-home");

function suite(id: string, wiki: ScopedSuite["wiki"]): ScopedSuite {
  return {
    id: SuiteId.make(id),
    environmentId,
    title: `Suite ${id}`,
    archivedAt: null,
    ...(wiki === undefined ? {} : { wiki }),
    members: [],
  } as unknown as ScopedSuite;
}

const wiki = (enabled: boolean, pageCount: number, stamp = "stamp-1") => ({
  enabled,
  pageCount,
  lastRunAt: null,
  lastRunState: null,
  stamp,
});

const key = (id: string) => `${environmentId}:${id}`;

describe("wikiIndexRequests", () => {
  it("requests an index only for an enabled Suite with pages", () => {
    const requests = wikiIndexRequests(
      [
        suite("suite-pages", wiki(true, 3)),
        suite("suite-off", wiki(false, 3)),
        suite("suite-empty", wiki(true, 0)),
        suite("suite-none", undefined),
      ],
      new Map(),
    );

    expect(requests.map((request) => request.suiteKey)).toEqual([key("suite-pages")]);
    expect(requests[0]?.cacheKey).toBe(`${environmentId}:suite-pages:stamp-1`);
  });

  it("skips a Suite whose current stamp is already in the cache", () => {
    const ready = new Map<string, SuiteWikiIndexEntry>([
      [key("suite-a"), { status: "ready", stamp: "stamp-1", index: {} as never }],
    ]);
    const loading = new Map<string, SuiteWikiIndexEntry>([
      [key("suite-a"), { status: "loading", stamp: "stamp-1" }],
    ]);

    expect(wikiIndexRequests([suite("suite-a", wiki(true, 2))], ready)).toEqual([]);
    expect(wikiIndexRequests([suite("suite-a", wiki(true, 2))], loading)).toEqual([]);
  });

  it("does not re-request a failed stamp", () => {
    const failed = new Map<string, SuiteWikiIndexEntry>([
      [key("suite-a"), { status: "error", stamp: "stamp-1" }],
    ]);

    expect(wikiIndexRequests([suite("suite-a", wiki(true, 2))], failed)).toEqual([]);
  });

  it("requests again when the stamp moves", () => {
    const stale = new Map<string, SuiteWikiIndexEntry>([
      [key("suite-a"), { status: "ready", stamp: "stamp-1", index: {} as never }],
    ]);

    const requests = wikiIndexRequests([suite("suite-a", wiki(true, 2, "stamp-2"))], stale);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.stamp).toBe("stamp-2");
  });
});
