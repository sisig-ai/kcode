/**
 * What the wiki tools need from a Suite's storage: `SuiteWiki` for a Suite that lives here, and
 * `SuiteMirror` for a member thread whose Suite lives on a linked machine.
 */
import { OrchestratorMcpFailure, type Suite, type SuiteId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as SuiteMirror from "../../../suite/SuiteMirror.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as SuiteWiki from "../../../wiki/SuiteWiki.ts";
import {
  boundIndexPages,
  categoryCounts,
  conflictsOf,
  searchWikiPages,
} from "../../../wiki/agentView.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { assertOwnSuiteRef, suiteForCall } from "../suite/access.ts";
import type { SuiteWikiIndexResult, SuiteWikiReadResult, SuiteWikiSearchResult } from "./tools.ts";

export interface SuiteWikiStore {
  readonly index: (
    category?: string,
  ) => Effect.Effect<SuiteWikiIndexResult, OrchestratorMcpFailure>;
  readonly read: (slug: string) => Effect.Effect<SuiteWikiReadResult, OrchestratorMcpFailure>;
  readonly search: (query: string) => Effect.Effect<SuiteWikiSearchResult, OrchestratorMcpFailure>;
}

/** The refusal a linked machine gives while it has no copy of the Suite's wiki. */
export const WIKI_NOT_SHARED =
  "This machine has no copy of the Suite's wiki yet, so nothing was read. The Suite's own machine sends it when it is connected and runs a KCode version that shares the wiki. Use suite_recall, suite_memory_read and the Artifacts meanwhile.";

const WIKI_OFF_NOTE =
  "The wiki is off for this Suite. Use suite_recall, suite_memory_read and the Artifacts instead.";
const WIKI_OFF_REASON = "The wiki is off for this Suite.";
const NO_COMPILED_PAGES_NOTE =
  "No pages are compiled yet; only the generated standing-orders page is listed.";

const NO_SUITE = new OrchestratorMcpFailure({
  code: "capability_denied",
  message: "This tool is only available to threads in a Suite.",
});

const NOT_SHARED = new OrchestratorMcpFailure({
  code: "invalid_request",
  message: WIKI_NOT_SHARED,
});

const invalidReasons = new Set(["No wiki page with that name.", "That Suite no longer exists."]);

const wikiFailure = (error: SuiteWiki.SuiteWikiError): OrchestratorMcpFailure =>
  new OrchestratorMcpFailure({
    code: invalidReasons.has(error.reason) ? "invalid_request" : "orchestration_error",
    message: error.reason,
  });

export const wikiStoreOfCaller = Effect.fn("suite.wikiStoreOfCaller")(function* (ref?: string) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const threadId = scope.thread?.threadId;
  const suites = yield* SuiteService.SuiteService;
  const mirrors = yield* SuiteMirror.SuiteMirror;
  const wiki = yield* SuiteWiki.SuiteWiki;

  const localStore = (suiteId: SuiteId): SuiteWikiStore => ({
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
        pages: [...bounded.pages],
        omittedPages: bounded.omittedPages,
        ...(notes.length === 0 ? {} : { note: notes.join(" ") }),
      } satisfies SuiteWikiIndexResult;
    }),
    read: Effect.fn("SuiteWikiStore.read")(function* (slug: string) {
      const index = yield* wiki.index(suiteId).pipe(Effect.mapError(wikiFailure));
      if (!index.enabled) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: WIKI_OFF_REASON,
        });
      }
      const page = yield* wiki.readPage(suiteId, slug).pipe(Effect.mapError(wikiFailure));
      return {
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
      } satisfies SuiteWikiReadResult;
    }),
    search: Effect.fn("SuiteWikiStore.search")(function* (query: string) {
      const snapshot = yield* wiki.agentSnapshot(suiteId).pipe(Effect.mapError(wikiFailure));
      if (!snapshot.enabled) {
        return {
          enabled: false,
          results: [],
          note: WIKI_OFF_NOTE,
        } satisfies SuiteWikiSearchResult;
      }
      return {
        enabled: true,
        results: searchWikiPages(snapshot.pages, query),
      } satisfies SuiteWikiSearchResult;
    }),
  });

  if (threadId !== undefined) {
    const home: Option.Option<{ readonly suite: Suite; readonly agent: boolean }> = yield* suites
      .suiteOfThread({ threadId })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isSome(home)) {
      const { suite } = home.value;
      yield* assertOwnSuiteRef(ref, suite.id);
      return { store: localStore(suite.id) };
    }

    // The Suite lives on another machine, and this one has no copy of its wiki yet.
    const mirrored = yield* mirrors
      .suiteOfThread(threadId)
      .pipe(Effect.orElseSucceed(() => Option.none<SuiteMirror.SuiteMirrorHome>()));
    if (Option.isSome(mirrored)) {
      const mirror = mirrored.value;
      yield* assertOwnSuiteRef(ref, mirror.suiteId);
      return {
        store: {
          index: () => Effect.fail(NOT_SHARED),
          read: () => Effect.fail(NOT_SHARED),
          search: () => Effect.fail(NOT_SHARED),
        } satisfies SuiteWikiStore,
      };
    }

    return yield* NO_SUITE;
  }

  // An outside control client has no thread: it names the Suite and reads its wiki.
  if (!McpInvocationContext.externalControlClient(scope)) return yield* NO_SUITE;
  const { suite } = yield* suiteForCall(ref);
  return { store: localStore(suite.id) };
});
