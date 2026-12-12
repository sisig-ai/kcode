import * as Effect from "effect/Effect";

import { fuseHits, homeSemanticHits, mirrorSemanticHits } from "../../../search/suiteSearch.ts";
import { rankMemoryEntries } from "../../../suite/memorySearch.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import {
  commitmentBriefLines,
  isOwnerEntry,
  MEMORY_BRIEF_BUDGET_CHARS,
  readView,
} from "../memoryBrief.ts";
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
      const memory = yield* store.read();
      const ranked = rankMemoryEntries(memory.entries, input.query);
      const semantic =
        store.homeSuiteId !== undefined
          ? yield* homeSemanticHits({
              query: input.query,
              domain: "memory",
              suiteId: store.homeSuiteId,
              limit: 20,
            })
          : yield* mirrorSemanticHits({
              query: input.query,
              passages: memory.entries.map((entry) => ({
                id: entry.key,
                text: `${entry.key} ${entry.text}`,
              })),
              limit: 20,
            });
      const fused = fuseHits(
        ranked.entries.map((entry) => entry.key),
        semantic,
        ranked.entries.length + semantic.length,
      );
      const byKey = new Map(memory.entries.map((entry) => [entry.key, entry]));
      const ordered = fused.flatMap((hit) => {
        const entry = byKey.get(hit.id);
        return entry === undefined ? [] : [entry];
      });
      // Stable partition: the user's decisions stay ahead of every other hit, as before.
      const entries = [
        ...ordered.filter((entry) => isOwnerEntry(entry)),
        ...ordered.filter((entry) => !isOwnerEntry(entry)),
      ].slice(0, 20);
      const omitted = Math.max(0, fused.length - entries.length) + ranked.omitted;
      const omittedNote =
        omitted === 0
          ? undefined
          : `${omitted} more ${omitted === 1 ? "match is" : "matches are"} left out; search with narrower words.`;
      return {
        entries,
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
