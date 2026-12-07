import * as Effect from "effect/Effect";

import * as SuiteService from "../../../suite/SuiteService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { suiteFailure, suiteThreadOnly } from "../suite/access.ts";
import {
  SuiteMemoryToolkit,
  type SuiteMemoryForgetInput,
  type SuiteMemoryReadInput,
  type SuiteMemoryWriteInput,
} from "./tools.ts";

export const layer = McpToolAccess.toLayer(SuiteMemoryToolkit, {
  suite_memory_read: McpToolAccess.readsAsCaller((input: SuiteMemoryReadInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      const entries = yield* suites
        .readMemories({
          suiteId: suite.id,
          ...(input.query === undefined ? {} : { query: input.query }),
        })
        .pipe(Effect.mapError(suiteFailure));
      return {
        suite: { title: suite.title, goal: suite.goal },
        entries: [...entries],
      };
    }),
  ),
  suite_memory_write: McpToolAccess.actsAsCaller((input: SuiteMemoryWriteInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteThreadOnly();
      const threadId = (yield* McpInvocationContext.McpInvocationContext).thread?.threadId;
      const suites = yield* SuiteService.SuiteService;
      return yield* suites
        .writeMemory({
          suiteId: suite.id,
          key: input.key,
          text: input.text,
          ...(input.kind === undefined ? {} : { kind: input.kind }),
          ...(threadId === undefined ? {} : { threadId }),
        })
        .pipe(Effect.mapError(suiteFailure));
    }),
  ),
  suite_memory_forget: McpToolAccess.actsAsCaller((input: SuiteMemoryForgetInput) =>
    Effect.gen(function* () {
      const suite = yield* suiteThreadOnly();
      const suites = yield* SuiteService.SuiteService;
      return yield* suites
        .forgetMemory({ suiteId: suite.id, key: input.key })
        .pipe(Effect.mapError(suiteFailure));
    }),
  ),
});
