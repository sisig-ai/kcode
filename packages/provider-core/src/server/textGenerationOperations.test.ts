import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AdviceOutput, decodeJsonReply } from "./textGenerationOperations.ts";

const ThreadTitleOutput = Schema.Struct({ title: Schema.String });

describe("decodeJsonReply", () => {
  it.effect("keeps a checkpoint-shaped reply as the advice text", () => {
    const raw = '{"date":"2026-12-09","items":[{"id":"1","text":"ship it"}]}';
    return Effect.gen(function* () {
      const result = yield* decodeJsonReply(
        { operation: "generateAdvice", outputSchema: AdviceOutput },
        "OpenCode",
        raw,
      );
      assert.deepStrictEqual(result, { advice: raw });
    });
  });

  it.effect("still decodes a proper advice object", () => {
    return Effect.gen(function* () {
      const result = yield* decodeJsonReply(
        { operation: "generateAdvice", outputSchema: AdviceOutput },
        "OpenCode",
        '{"advice":"x"}',
      );
      assert.deepStrictEqual(result, { advice: "x" });
    });
  });

  it.effect("fails other operations on invalid structured output", () => {
    return Effect.gen(function* () {
      const error = yield* decodeJsonReply(
        { operation: "generateThreadTitle", outputSchema: ThreadTitleOutput },
        "OpenCode",
        '{"title":123}',
      ).pipe(Effect.flip);
      assert.equal(error.detail, "OpenCode returned invalid structured output.");
    });
  });
});
