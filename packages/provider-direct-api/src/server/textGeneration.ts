import { TextGenerationError } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProviderTextGeneration } from "@kcode/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@kcode/provider-core/server/textGenerationOperations";

import type { DirectApiClient, ModelRequest, ReasoningLimit, WireEvent } from "./types.ts";

const SYSTEM_PROMPT = "Reply only with what is asked.";
const RETRY_PROMPT =
  "Your last reply was empty or cut off. Reply now with only the requested output and keep reasoning short.";
const REASONING_LIMITS: ReadonlyArray<ReasoningLimit | undefined> = [undefined, "low", "off"];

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
    let lastFailure: TextGenerationError | undefined;
    let attempt = 0;
    for (const reasoningLimit of REASONING_LIMITS) {
      const currentAttempt = attempt;
      attempt += 1;
      const modelRequest: ModelRequest = {
        model: request.modelSelection.model.trim(),
        system: currentAttempt === 0 ? SYSTEM_PROMPT : `${SYSTEM_PROMPT} ${RETRY_PROMPT}`,
        entries: [{ role: "user", text: request.prompt }],
        currentTurnStart: 0,
        tools: [],
        maxOutputTokens: undefined,
        ...(reasoningLimit === undefined ? {} : { reasoningLimit }),
      };
      const done = yield* client.stream(modelRequest).pipe(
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
        lastFailure = new TextGenerationError({
          operation: request.operation,
          detail: `${providerLabel} returned no reply.`,
        });
        continue;
      }
      const reply = done.value;
      if (reply.stopReason === "content_filter") {
        return yield* new TextGenerationError({
          operation: request.operation,
          detail: `${providerLabel} stopped the reply because of a content filter.`,
        });
      }
      const cutOffError = new TextGenerationError({
        operation: request.operation,
        detail: `${providerLabel} cut off the reply at the output limit.`,
      });
      if (reply.text.trim().length === 0) {
        lastFailure =
          reply.stopReason === "length"
            ? cutOffError
            : new TextGenerationError({
                operation: request.operation,
                detail: `${providerLabel} returned no reply.`,
              });
        continue;
      }
      const decoded = yield* Effect.result(
        TextGenerationOperations.decodeJsonReply(request, providerLabel, reply.text),
      );
      if (Result.isSuccess(decoded)) return decoded.success;
      lastFailure = reply.stopReason === "length" ? cutOffError : decoded.failure;
    }
    return yield* (
      lastFailure ??
      new TextGenerationError({
        operation: request.operation,
        detail: `${providerLabel} returned no reply.`,
      })
    );
  });

  return TextGenerationOperations.fromRunner(
    "DirectApiTextGeneration",
    TextGenerationOperations.withoutInvestigation(providerLabel, runJson),
  ) satisfies ProviderTextGeneration;
};
