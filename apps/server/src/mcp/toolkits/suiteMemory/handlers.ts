import * as Effect from "effect/Effect";

import * as McpToolAccess from "../../McpToolAccess.ts";
import { readView } from "../memoryBrief.ts";
import { memoryStoreOfCaller } from "./store.ts";
import {
  SuiteMemoryToolkit,
  type SuiteMemoryForgetInput,
  type SuiteMemoryReadInput,
  type SuiteMemoryWriteInput,
} from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteMemoryToolkit, {
  suite_memory_read: McpToolAccess.readsAsCaller((input: SuiteMemoryReadInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller();
      const memory = yield* store.read(input.query);
      return { suite: memory.suite, ...readView(input, memory.entries) };
    }),
  ),
  suite_memory_write: McpToolAccess.actsAsCaller((input: SuiteMemoryWriteInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller();
      return yield* store.write({
        key: input.key,
        text: input.text,
        ...(input.kind === undefined ? {} : { kind: input.kind }),
      });
    }),
  ),
  suite_memory_forget: McpToolAccess.actsAsCaller((input: SuiteMemoryForgetInput) =>
    Effect.gen(function* () {
      const { store } = yield* memoryStoreOfCaller();
      return yield* store.forget(input.key);
    }),
  ),
});
