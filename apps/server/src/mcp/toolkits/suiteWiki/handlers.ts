import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { wikiStoreOfCaller } from "./store.ts";
import {
  SuiteWikiToolkit,
  type SuiteWikiIndexInput,
  type SuiteWikiReadInput,
  type SuiteWikiSearchInput,
} from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteWikiToolkit, {
  suite_wiki_index: McpToolAccess.readsAsCallerOrExternal((input: SuiteWikiIndexInput) =>
    Effect.gen(function* () {
      const { store } = yield* wikiStoreOfCaller(input.suite);
      return yield* store.index(input.category);
    }),
  ),
  suite_wiki_read: McpToolAccess.readsAsCallerOrExternal((input: SuiteWikiReadInput) =>
    Effect.gen(function* () {
      const { store } = yield* wikiStoreOfCaller(input.suite);
      return yield* store.read(input.slug);
    }),
  ),
  suite_wiki_search: McpToolAccess.readsAsCallerOrExternal((input: SuiteWikiSearchInput) =>
    Effect.gen(function* () {
      const { store } = yield* wikiStoreOfCaller(input.suite);
      return yield* store.search(input.query);
    }),
  ),
});
