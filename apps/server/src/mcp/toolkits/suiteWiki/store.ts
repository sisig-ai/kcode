/**
 * What the wiki tools need from a Suite's storage: `SuiteWiki` for a Suite that lives here, and
 * `SuiteMirror` for a member thread whose Suite lives on a linked machine.
 */
import { OrchestratorMcpFailure, type Suite, type SuiteId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import {
  homeSemanticHits,
  mirrorSemanticHits,
  type SemanticHit,
} from "../../../search/suiteSearch.ts";
import { mergedWikiHits, wikiMirrorPassages } from "../../../search/suiteWikiSearch.ts";
import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import {
  boundIndexPages,
  categoryCounts,
  conflictsOf,
  indexLineOf,
  type AgentWikiSnapshot,
} from "../../../wiki/agentView.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertOwnSuiteRef, suiteFailure, suiteForCall } from "../suite/access.ts";
import type {
  SuiteTag,
  SuiteWikiIndexPage,
  SuiteWikiIndexResult,
  SuiteWikiReadResult,
  SuiteWikiSearchResult,
} from "./tools.ts";

export interface SuiteWikiStore {
  readonly index: (
    category?: string,
  ) => Effect.Effect<SuiteWikiIndexResult, OrchestratorMcpFailure>;
  readonly read: (slug: string) => Effect.Effect<SuiteWikiReadResult, OrchestratorMcpFailure>;
  readonly search: (
    query: string,
  ) => Effect.Effect<SuiteWikiSearchResult, OrchestratorMcpFailure, SqlClient.SqlClient>;
}

/** The refusal a linked machine gives while it has no copy of the Suite's wiki. */
export const WIKI_NOT_SHARED =
  "This machine has no copy of the Suite's wiki yet, so nothing was read. The Suite's own machine sends it when it is connected and runs a KCode version that shares the wiki. Use suite_recall, suite_memory_read and the Artifacts meanwhile.";

export type WikiNoun = "Suite" | "project";

export const wikiOffNote = (noun: WikiNoun): string =>
  noun === "Suite"
    ? "The wiki is off for this Suite. Use suite_recall, suite_memory_read and the Artifacts instead."
    : "The wiki is off for this project. Use project_recall, project_memory_read and the Artifacts instead.";

export const wikiOffReason = (noun: WikiNoun): string => `The wiki is off for this ${noun}.`;

const WIKI_OFF_NOTE = wikiOffNote("Suite");
const NO_WIKI_ON_NOTE =
  "No Suite has a wiki turned on. Use maestro_recall for what Maestro itself remembers.";
const WIKI_OFF_REASON = wikiOffReason("Suite");

const MISSING_SUITE_REF = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: "Pass suite: the Suite's slug, e.g. project-kcode.",
});
const NO_COMPILED_PAGES_NOTE =
  "No pages are compiled yet; only the generated standing-orders page is listed.";

const NO_SUITE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a Suite.",
});

export const WIKI_NOT_SHARED_FAILURE = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: WIKI_NOT_SHARED,
});

const invalidReasons = new Set([
  "No wiki page with that name.",
  "That Suite no longer exists.",
  "That project no longer exists.",
]);

export const wikiFailure = (error: SuiteWiki.SuiteWikiError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code: invalidReasons.has(error.reason) ? "invalid_request" : "orchestration_error",
    message: error.reason,
  });

type SnapshotPage = AgentWikiSnapshot["pages"][number];

export const summaryOfPage = (page: SnapshotPage): SuiteWikiIndexResult["pages"][number] => ({
  pageId: page.pageId,
  slug: page.slug,
  title: page.title,
  category: page.category,
  summary: page.summary,
  revision: page.revision,
  updatedAt: page.updatedAt,
  sourceCount: page.sourceCount,
  generated: page.generated,
});

/** The three answers over a snapshot, shared by the local search and a mirrored copy. */
export const indexOfSnapshot = (
  snapshot: AgentWikiSnapshot,
  category?: string,
  noun: WikiNoun = "Suite",
): SuiteWikiIndexResult => {
  if (!snapshot.enabled) {
    return {
      enabled: false,
      compiledThrough: null,
      pendingClaims: 0,
      openConflicts: 0,
      categories: categoryCounts([]),
      pages: [],
      omittedPages: 0,
      note: wikiOffNote(noun),
    };
  }
  const listed =
    category === undefined
      ? snapshot.pages
      : snapshot.pages.filter((page) => page.category === category);
  const bounded = boundIndexPages(listed);
  const notHere = snapshot.omittedPages ?? 0;
  const notes = [
    ...(snapshot.pages.some((page) => !page.generated) ? [] : [NO_COMPILED_PAGES_NOTE]),
    ...(bounded.note === undefined ? [] : [bounded.note]),
    ...(notHere === 0
      ? []
      : [`${notHere} ${notHere === 1 ? "page is" : "pages are"} not on this machine.`]),
  ];
  return {
    enabled: true,
    compiledThrough: snapshot.compiledThrough,
    pendingClaims: snapshot.pendingClaims,
    openConflicts: snapshot.openConflicts,
    categories: [...snapshot.categories],
    pages: bounded.pages.map(summaryOfPage),
    omittedPages: bounded.omittedPages,
    ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
  };
};

export const readResultOfPage = (
  page: AgentWikiSnapshot["pages"][number],
): SuiteWikiReadResult => ({
  pageId: page.pageId,
  slug: page.slug,
  title: page.title,
  category: page.category,
  summary: page.summary,
  revision: page.revision,
  updatedAt: page.updatedAt,
  sourceCount: page.sourceCount,
  generated: page.generated,
  body: page.body,
  compiledThrough: page.compiledThrough,
  citations: [...page.citations],
  conflicts: conflictsOf(page.body),
  linksTo: [...page.linksTo],
  linkedFrom: [...page.linkedFrom],
});

export const readOfSnapshot = Effect.fn("readOfSnapshot")(function* (
  snapshot: AgentWikiSnapshot,
  slug: string,
  noun: WikiNoun = "Suite",
) {
  if (!snapshot.enabled) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: wikiOffReason(noun),
    });
  }
  const page = snapshot.pages.find((candidate) => candidate.slug === slug);
  if (page === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "No wiki page with that name.",
    });
  }
  return readResultOfPage(page);
});

const WIKI_SEARCH_LIMIT = 20;

const searchOfSnapshot = (
  snapshot: AgentWikiSnapshot,
  query: string,
  suite?: SuiteTag,
  semantic: ReadonlyArray<SemanticHit> = [],
): SuiteWikiSearchResult => {
  if (!snapshot.enabled) {
    return { enabled: false, results: [], note: WIKI_OFF_NOTE };
  }
  const hits = mergedWikiHits(snapshot.pages, query, semantic).map((entry) => entry.hit);
  return {
    enabled: true,
    results: suite === undefined ? hits : hits.map((hit) => ({ ...hit, suite })),
  };
};

export const wikiStoreOfCaller = Effect.fn("suite.wikiStoreOfCaller")(function* (ref?: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  const suites = yield* SuiteService.SuiteService;
  const mirrors = yield* SuiteMirror.SuiteMirror;
  const wiki = yield* SuiteWiki.SuiteWiki;

  const localStore = (suiteId: SuiteId, wikiEnabled?: boolean, tag?: SuiteTag): SuiteWikiStore => ({
    index: Effect.fn("SuiteWikiStore.index")(function* (category: string | undefined) {
      const index = yield* wiki.index(suiteId).pipe(Effect.mapError(wikiFailure));
      if (!index.enabled) {
        return {
          enabled: false,
          compiledThrough: null,
          pendingClaims: 0,
          openConflicts: 0,
          categories: categoryCounts([]),
          pages: [],
          omittedPages: 0,
          note: WIKI_OFF_NOTE,
        } satisfies SuiteWikiIndexResult;
      }
      const listed =
        category === undefined
          ? index.pages
          : index.pages.filter((page) => page.category === category);
      const bounded = boundIndexPages(listed);
      const notes = [
        ...(index.pages.some((page) => !page.generated) ? [] : [NO_COMPILED_PAGES_NOTE]),
        ...(bounded.note === undefined ? [] : [bounded.note]),
      ];
      return {
        enabled: true,
        compiledThrough: index.compiledThrough,
        pendingClaims: index.pendingClaims,
        openConflicts: index.openConflicts,
        categories: categoryCounts(index.pages),
        pages:
          tag === undefined
            ? [...bounded.pages]
            : bounded.pages.map((page) => ({ ...page, suite: tag })),
        omittedPages: bounded.omittedPages,
        ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
      } satisfies SuiteWikiIndexResult;
    }),
    read: Effect.fn("SuiteWikiStore.read")(function* (slug: string) {
      // The Suite object the caller already resolved carries the flag; only a Suite read
      // another way still needs the index call to learn it.
      if (wikiEnabled === undefined) {
        const index = yield* wiki.index(suiteId).pipe(Effect.mapError(wikiFailure));
        if (!index.enabled) {
          return yield* new OrchestratorMcpFailure({
            code: "invalid_request",
            message: WIKI_OFF_REASON,
          });
        }
      } else if (!wikiEnabled) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: WIKI_OFF_REASON,
        });
      }
      const page = yield* wiki.readPage(suiteId, slug).pipe(Effect.mapError(wikiFailure));
      return readResultOfPage(page);
    }),
    search: Effect.fn("SuiteWikiStore.search")(function* (query: string) {
      const snapshot = yield* wiki.agentSnapshot(suiteId).pipe(Effect.mapError(wikiFailure));
      if (!snapshot.enabled) return searchOfSnapshot(snapshot, query, tag);
      const semantic = yield* homeSemanticHits({
        query,
        domain: "wiki",
        suiteId,
        limit: WIKI_SEARCH_LIMIT,
      });
      return searchOfSnapshot(snapshot, query, tag, semantic);
    }),
  });

  const wikiEnabledSuites = Effect.fnUntraced(function* () {
    const listed = yield* suites.list.pipe(Effect.mapError(suiteFailure));
    return listed.filter((suite) => suite.archivedAt === null && suite.wiki?.enabled === true);
  });

  const maestroStore: SuiteWikiStore = {
    index: Effect.fn("SuiteWikiStore.maestroIndex")(function* (category: string | undefined) {
      const enabledSuites = yield* wikiEnabledSuites();
      if (enabledSuites.length === 0) {
        return {
          enabled: false,
          compiledThrough: null,
          pendingClaims: 0,
          openConflicts: 0,
          categories: categoryCounts([]),
          pages: [],
          omittedPages: 0,
          suites: [],
          note: NO_WIKI_ON_NOTE,
        } satisfies SuiteWikiIndexResult;
      }
      const suiteRows: Array<NonNullable<SuiteWikiIndexResult["suites"]>[number]> = [];
      const taggedPages: Array<SuiteWikiIndexPage> = [];
      const countedPages: Array<SuiteWikiIndexPage> = [];
      let pendingClaims = 0;
      let openConflicts = 0;
      let compiledThrough: string | null = null;
      for (const suite of enabledSuites) {
        const index = yield* wiki.index(suite.id).pipe(Effect.mapError(wikiFailure));
        const compiled = index.pages.filter((page) => !page.generated);
        suiteRows.push({
          slug: suite.slug,
          title: suite.title,
          pageCount: compiled.length,
          compiledThrough: index.compiledThrough,
          pendingClaims: index.pendingClaims,
          openConflicts: index.openConflicts,
        });
        pendingClaims += index.pendingClaims;
        openConflicts += index.openConflicts;
        if (
          index.compiledThrough !== null &&
          (compiledThrough === null || index.compiledThrough > compiledThrough)
        ) {
          compiledThrough = index.compiledThrough;
        }
        countedPages.push(...compiled);
        const tag = { slug: suite.slug, title: suite.title };
        taggedPages.push(
          ...(category === undefined
            ? compiled
            : compiled.filter((page) => page.category === category)
          ).map((page) => ({ ...page, suite: tag })),
        );
      }
      const bounded = boundIndexPages(taggedPages, undefined, (page) =>
        page.suite === undefined ? indexLineOf(page) : `${page.suite.slug}: ${indexLineOf(page)}`,
      );
      const notes = [
        ...(taggedPages.length === 0 ? ["No pages are compiled yet in any Suite."] : []),
        ...(bounded.omittedPages === 0
          ? []
          : [
              `${bounded.omittedPages} ${bounded.omittedPages === 1 ? "page is" : "pages are"} left out; pass suite (and category) to narrow it.`,
            ]),
      ];
      return {
        enabled: true,
        compiledThrough,
        pendingClaims,
        openConflicts,
        categories: categoryCounts(countedPages),
        pages: [...bounded.pages],
        omittedPages: bounded.omittedPages,
        suites: suiteRows,
        ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
      } satisfies SuiteWikiIndexResult;
    }),
    read: Effect.fn("SuiteWikiStore.maestroRead")(function* (_slug: string) {
      return yield* MISSING_SUITE_REF;
    }),
    search: Effect.fn("SuiteWikiStore.maestroSearch")(function* (query: string) {
      const enabledSuites = yield* wikiEnabledSuites();
      if (enabledSuites.length === 0) {
        return {
          enabled: false,
          results: [],
          note: NO_WIKI_ON_NOTE,
        } satisfies SuiteWikiSearchResult;
      }
      const scored: Array<{
        readonly hit: SuiteWikiSearchResult["results"][number];
        readonly score: number;
      }> = [];
      for (const suite of enabledSuites) {
        if ((suite.wiki?.pageCount ?? 0) === 0) continue;
        const snapshot = yield* wiki.agentSnapshot(suite.id).pipe(Effect.mapError(wikiFailure));
        if (!snapshot.enabled) continue;
        const tag = { slug: suite.slug, title: suite.title };
        const semantic = yield* homeSemanticHits({
          query,
          domain: "wiki",
          suiteId: suite.id,
          limit: WIKI_SEARCH_LIMIT,
        });
        for (const entry of mergedWikiHits(snapshot.pages, query, semantic)) {
          scored.push({ hit: { ...entry.hit, suite: tag }, score: entry.score });
        }
      }
      scored.sort((left, right) => {
        if (right.score !== left.score) return right.score - left.score;
        if (right.hit.updatedAt !== left.hit.updatedAt) {
          return right.hit.updatedAt.localeCompare(left.hit.updatedAt);
        }
        if (left.hit.slug !== right.hit.slug) return left.hit.slug.localeCompare(right.hit.slug);
        return (left.hit.suite?.slug ?? "").localeCompare(right.hit.suite?.slug ?? "");
      });
      return {
        enabled: true,
        results: scored.slice(0, 20).map((entry) => entry.hit),
      } satisfies SuiteWikiSearchResult;
    }),
  };

  if (threadId !== undefined) {
    const home: Option.Option<{ readonly suite: Suite; readonly agent: boolean }> = yield* suites
      .suiteOfThread({ threadId })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(home)) {
      const { suite } = home.value;
      yield* assertOwnSuiteRef(ref, suite.id);
      return { store: localStore(suite.id, suite.wiki?.enabled) };
    }

    // The Suite lives on another machine: answer from the wiki copy its own machine sends here,
    // and refuse while no copy has arrived yet.
    const mirrored = yield* mirrors
      .suiteOfThread(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<SuiteMirror.SuiteMirrorHome>()));
    if (Option.isSome(mirrored)) {
      const mirror = mirrored.value;
      yield* assertOwnSuiteRef(ref, mirror.suiteId);
      const copyOf = Effect.fn("SuiteWikiStore.mirroredCopy")(function* () {
        const copy = yield* mirrors.readWiki(mirror);
        if (Option.isNone(copy)) return yield* WIKI_NOT_SHARED_FAILURE;
        return copy.value;
      });
      return {
        store: {
          index: Effect.fn("SuiteWikiStore.mirroredIndex")(function* (
            category: string | undefined,
          ) {
            return indexOfSnapshot(yield* copyOf(), category);
          }),
          read: Effect.fn("SuiteWikiStore.mirroredRead")(function* (slug: string) {
            return yield* readOfSnapshot(yield* copyOf(), slug);
          }),
          search: Effect.fn("SuiteWikiStore.mirroredSearch")(function* (query: string) {
            const snapshot = yield* copyOf();
            if (!snapshot.enabled) return searchOfSnapshot(snapshot, query);
            const semantic = yield* mirrorSemanticHits({
              query,
              passages: wikiMirrorPassages(snapshot.pages),
              limit: WIKI_SEARCH_LIMIT,
            });
            return searchOfSnapshot(snapshot, query, undefined, semantic);
          }),
        } satisfies SuiteWikiStore,
      };
    }

    // Maestro is in no Suite: with a ref it reads that one Suite's wiki, without one it
    // covers every Suite stored on this machine. Suites homed on another machine are not
    // covered here; only what SuiteService lists on this machine is read.
    if (scope.maestro === true) {
      if (ref !== undefined) {
        const suite = yield* suites.resolveSuite(ref).pipe(
          Effect.mapError(
            () =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `No Suite matches "${ref}".`,
              }),
          ),
        );
        return {
          store: localStore(suite.id, suite.wiki?.enabled, {
            slug: suite.slug,
            title: suite.title,
          }),
        };
      }
      return { store: maestroStore };
    }

    return yield* NO_SUITE;
  }

  // An outside control client has no thread: it names the Suite and reads its wiki.
  if (!McpInvocationContext.externalControlClient(scope)) return yield* NO_SUITE;
  const { suite } = yield* suiteForCall(ref);
  return { store: localStore(suite.id, suite.wiki?.enabled) };
});
