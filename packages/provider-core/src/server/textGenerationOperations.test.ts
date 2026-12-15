import { ProviderInstanceId } from "@kcode/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { expect } from "vite-plus/test";

import { AdviceOutput, decodeJsonReply, fromRunner } from "./textGenerationOperations.ts";

const ThreadTitleOutput = Schema.Struct({ title: Schema.String });

const cleanupPromptSentBy = (options?: { readonly enforcesOutputSchema?: boolean }) => {
  let prompt = "";
  const textGeneration = fromRunner(
    "test",
    (request) => {
      prompt = request.prompt;
      return decodeJsonReply(request, "test", '{"transcription":"Hello world."}');
    },
    options,
  );
  return textGeneration
    .generateTranscriptionPostProcessing({
      cwd: "/",
      prompt: "Clean up the transcript.",
      modelSelection: { instanceId: ProviderInstanceId.make("test"), model: "test" },
    })
    .pipe(
      Effect.map(() => prompt),
      Effect.runPromise,
    );
};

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

describe("generateTranscriptionPostProcessing", () => {
  it("asks prompt-only runners for the JSON reply they decode", async () => {
    expect(await cleanupPromptSentBy()).toContain(
      'Return only a JSON object with a single "transcription"',
    );
  });

  it("does not ask for JSON when the runner enforces the output schema", async () => {
    expect(await cleanupPromptSentBy({ enforcesOutputSchema: true })).toBe(
      "Clean up the transcript.",
    );
  });
});
