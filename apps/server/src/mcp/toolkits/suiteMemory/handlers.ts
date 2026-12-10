import * as Effect from "effect/Effect";

import { rankMemoryEntries } from "../../../suite/memorySearch.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { commitmentBriefLines, MEMORY_BRIEF_BUDGET_CHARS, readView } from "../memoryBrief.ts";
import { memoryStoreOfCaller } from "./store.ts";
import {
  SuiteMemoryToolkit,
  type SuiteMemoryForgetInput,
  type SuiteMemoryReadInput,
  type SuiteMemorySearchInput,
  type SuiteMemoryWriteInput,
} from "./tools.ts";

const ARCHIVE_NOTE = "Archived entries and daily checkpoints are searched by suite_recall.";

export const layer = McpToolAccess.toLayer(SuiteMemoryToolkit, {
  suite_memory_read: McpToolAccess.readsAsCallerOrExternal((input: SuiteMemoryReadInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller(input.suite);
      const memory = yield* store.read(input.query);
      const brief = input.query === undefined && input.all !== true;
      const openCommitments =
        brief && store.openCommitments !== undefined
          ? commitmentBriefLines(yield* store.openCommitments)
          : [];
      const reserved = openCommitments.reduce((sum, line) => sum + line.length, 0);
      return {
        suite: memory.suite,
        ...readView(input, memory.entries, MEMORY_BRIEF_BUDGET_CHARS - reserved),
        ...(openCommitments.length === 0 ? {} : { openCommitments: [...openCommitments] }),
      };
    }),
  ),
  suite_memory_search: McpToolAccess.readsAsCallerOrExternal((input: SuiteMemorySearchInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller(input.suite);
      const memory = yield* store.read(input.query);
      const ranked = rankMemoryEntries(memory.entries, input.query);
      const omittedNote =
        ranked.omitted === 0
          ? undefined
          : `${ranked.omitted} more ${ranked.omitted === 1 ? "match is" : "matches are"} left out; search with narrower words.`;
      return {
        entries: [...ranked.entries],
        note: omittedNote === undefined ? ARCHIVE_NOTE : `${omittedNote} ${ARCHIVE_NOTE}`,
      };
    }),
  ),
  suite_memory_write: McpToolAccess.actsAsCallerOrExternal((input: SuiteMemoryWriteInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller(input.suite);
      const { entry, total, proposalFor } = yield* store.write({
        key: input.key,
        text: input.text,
        ...(input.kind === undefined ? {} : { kind: input.kind }),
      });
      return proposalFor === undefined
        ? { entry, total }
        : {
            entry,
            total,
            note: `"${proposalFor}" is the user's decision, so your change was saved as the proposal "${entry.key}" for the Suite agent or the user to accept.`,
          };
    }),
  ),
  suite_memory_forget: McpToolAccess.actsAsCaller((input: SuiteMemoryForgetInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller();
      return yield* store.forget(input.key);
    }),
  ),
});
