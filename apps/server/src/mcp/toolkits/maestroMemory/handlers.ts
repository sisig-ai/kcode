import { MAESTRO_PROJECT_ID, OrchestratorMcpFailure } from "@kcode/contracts";
import * as Effect from "effect/Effect";

import {
  MaestroMemory,
  type MaestroMemoryInputError,
  type MaestroMemoryStoreError,
} from "../../../maestro/MaestroMemory.ts";
import * as MaestroConsolidation from "../../../consolidation/MaestroConsolidation.ts";
import { searchMaestro } from "../../../search/maestroSearch.ts";
import { searchSuite } from "../../../search/suiteSearch.ts";
import { searchThreadsForCaller } from "../../../search/threadSearch.ts";
import { type RecallWiki } from "../../../suite/recall.ts";
import * as SuiteService from "../../../suite/SuiteService.ts";
import * as ThreadAccess from "../../threadAccess.ts";
import { readView } from "../memoryBrief.ts";
import { suiteFailure } from "../suite/access.ts";
import { wikiStoreOfCaller } from "../suiteWiki/store.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  MaestroMemoryToolkit,
  type MaestroMemoryForgetInput,
  type MaestroMemoryReadInput,
  type MaestroMemoryWriteInput,
  type MaestroRecallInput,
  type MaestroSearchInput,
} from "./tools.ts";

// Memory is Maestro's alone: its tools are useless, and confusing, in a normal project thread.
// An outside control client is the user's own orchestrator, so it reads and writes the same memory.
const maestroThreadOnly = Effect.fnUntraced(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (McpInvocationContext.externalControlClient(scope)) return;
  const caller = yield* ThreadAccess.readCaller();
  if (caller.caller?.projectId !== MAESTRO_PROJECT_ID) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: "This tool is only available to Maestro, in the Maestro project.",
    });
  }
});

const MAESTRO_ONLY_MESSAGE = "This tool is only available to Maestro, in the Maestro project.";

// Cross-Suite search is Maestro's alone in the strict sense: the actual Maestro thread, flagged
// as Maestro for this request. No outside client, no linked caller, no anonymous call.
const maestroSearchOnly = Effect.fnUntraced(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (
    scope.thread === undefined ||
    scope.maestro !== true ||
    McpInvocationContext.externalControlClient(scope) ||
    scope.client?.linked === true
  ) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: MAESTRO_ONLY_MESSAGE,
    });
  }
  const caller = yield* ThreadAccess.readCaller();
  if (caller.caller?.projectId !== MAESTRO_PROJECT_ID) {
    return yield* new OrchestratorMcpFailure({
      code: "capability_denied",
      message: MAESTRO_ONLY_MESSAGE,
    });
  }
  return scope;
});

const memoryFailure = (error: MaestroMemoryInputError | MaestroMemoryStoreError) =>
  new OrchestratorMcpFailure({
    code: error._tag === "MaestroMemoryInputError" ? "invalid_request" : "orchestration_error",
    message: error.message,
  });

const recallFailure = (
  error: MaestroConsolidation.MaestroConsolidationError | MaestroMemoryStoreError,
) =>
  error._tag === "MaestroMemoryStoreError"
    ? memoryFailure(error)
    : new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message });

export const layer = McpToolAccess.toLayer(MaestroMemoryToolkit, {
  maestro_memory_read: McpToolAccess.readsAsCallerOrExternal((input: MaestroMemoryReadInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const memory = yield* MaestroMemory;
      const entries = yield* memory
        .read(input.query === undefined ? {} : { query: input.query })
        .pipe(Effect.mapError(memoryFailure));
      return { ...readView(input, entries), total: entries.length };
    }),
  ),
  maestro_memory_write: McpToolAccess.actsAsCallerOrExternal((input: MaestroMemoryWriteInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const memory = yield* MaestroMemory;
      return yield* memory
        .write({
          key: input.key,
          text: input.text,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
        })
        .pipe(Effect.mapError(memoryFailure));
    }),
  ),
  maestro_memory_forget: McpToolAccess.actsAsCaller((input: MaestroMemoryForgetInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const memory = yield* MaestroMemory;
      return yield* memory.forget({ key: input.key }).pipe(Effect.mapError(memoryFailure));
    }),
  ),
  maestro_recall: McpToolAccess.readsAsCallerOrExternal((input: MaestroRecallInput) =>
    Effect.gen(function* () {
      yield* maestroThreadOnly();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      let wiki: ReadonlyArray<RecallWiki> = [];
      if (scope.thread !== undefined && scope.maestro === true) {
        const { store } = yield* wikiStoreOfCaller();
        const search = yield* store.search(input.query);
        if (search.enabled) {
          wiki = search.results.map((hit) => ({
            slug: hit.slug,
            title: hit.title,
            excerpt: hit.excerpt,
            updatedAt: hit.updatedAt,
            generated: hit.generated,
            ...(hit.suite === undefined
              ? {}
              : { suiteSlug: hit.suite.slug, suiteTitle: hit.suite.title }),
          }));
        }
      }
      const consolidation = yield* MaestroConsolidation.MaestroConsolidation;
      const text = yield* consolidation
        .recall({ query: input.query, wiki })
        .pipe(Effect.mapError(recallFailure));
      return { text };
    }),
  ),
  maestro_search: McpToolAccess.readsAsCaller((input: MaestroSearchInput) =>
    Effect.gen(function* () {
      const scope = yield* maestroSearchOnly();
      const suites = yield* SuiteService.SuiteService;
      const hits = yield* searchMaestro(
        {
          query: input.query,
          ...(input.domains === undefined ? {} : { domains: input.domains }),
          ...(input.suite === undefined ? {} : { suite: input.suite }),
          ...(input.limit === undefined ? {} : { limit: input.limit }),
        },
        {
          listSuites: () => suites.list.pipe(Effect.mapError(suiteFailure)),
          resolveSuite: (ref) =>
            suites.resolveSuite(ref).pipe(
              Effect.mapError((error) =>
                error._tag === "SuiteNotFoundError"
                  ? new OrchestratorMcpFailure({
                      code: "invalid_request",
                      message: `No Suite matches "${ref}".`,
                    })
                  : suiteFailure(error),
              ),
            ),
          searchSuite: (searchInput) => searchSuite(searchInput),
          searchThreads: (searchInput) => searchThreadsForCaller(searchInput),
          threadLink: (hit) => McpInvocationContext.threadLinkFor(scope, hit.threadId, hit.title),
        },
      );
      return { hits };
    }),
  ),
});
