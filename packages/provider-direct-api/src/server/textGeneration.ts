import { TextGenerationError } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderTextGeneration } from "@kcode/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@kcode/provider-core/server/textGenerationOperations";

import type { DirectApiClient, WireEvent } from "./types.ts";

const SYSTEM_PROMPT = "Reply only with what is asked.";

type DoneEvent = Extract<WireEvent, { readonly type: "done" }>;

interface DirectApiTextGenerationOptions {
  readonly client: DirectApiClient;
  readonly providerLabel: string;
}

export const makeDirectApiTextGeneration = (
  options: DirectApiTextGenerationOptions,
): ProviderTextGeneration => {
  const { client, providerLabel } = options;
  const runJson = Effect.fn("DirectApiTextGeneration.run")(function* <S extends Schema.Top>(
    request: TextGenerationOperations.Request<S>,
  ) {
    const done = yield* client
      .stream({
        model: request.modelSelection.model.trim(),
        system: SYSTEM_PROMPT,
        entries: [{ role: "user", text: request.prompt }],
        currentTurnStart: 0,
        tools: [],
        maxOutputTokens: undefined,
      })
      .pipe(
        Stream.filter((event): event is DoneEvent => event.type === "done"),
        Stream.runLast,
        Effect.mapError(
          (error) =>
            new TextGenerationError({
              operation: request.operation,
              detail: error.detail,
            }),
        ),
      );
    if (Option.isNone(done)) {
      return yield* new TextGenerationError({
        operation: request.operation,
        detail: `${providerLabel} returned no reply.`,
      });
    }
    return yield* TextGenerationOperations.decodeJsonReply(request, providerLabel, done.value.text);
  });

  return TextGenerationOperations.fromRunner(
    "DirectApiTextGeneration",
    TextGenerationOperations.withoutInvestigation(providerLabel, runJson),
  ) satisfies ProviderTextGeneration;
};
