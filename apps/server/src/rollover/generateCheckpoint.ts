import * as Effect from "effect/Effect";

import {
  parseDelta,
  validateAndMerge,
  type CheckpointDelta,
  type ContinuityCheckpoint,
  type RolloverDigestMessage,
} from "./checkpoint.ts";

export type CheckpointAskResult =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly problem: string };

export type CheckpointAsk = (prompt: string) => Effect.Effect<CheckpointAskResult>;

export interface GenerateCheckpointInput {
  readonly ask: CheckpointAsk;
  readonly prompt: string;
  readonly messages: ReadonlyArray<RolloverDigestMessage>;
  readonly previousCheckpoint: ContinuityCheckpoint | null;
  readonly localDate: string;
  readonly coveredFrom: number | null;
  readonly coveredTo: number;
}

type MergedReply =
  | {
      readonly ok: true;
      readonly checkpoint: ContinuityCheckpoint;
      readonly userMessages: CheckpointDelta["userMessages"];
    }
  | { readonly ok: false; readonly problem: string; readonly missing: ReadonlyArray<string> };

export type GeneratedCheckpoint =
  | {
      readonly ok: true;
      readonly checkpoint: ContinuityCheckpoint;
      readonly attempts: number;
      readonly rejections: ReadonlyArray<string>;
      readonly userMessages: CheckpointDelta["userMessages"];
    }
  | {
      readonly ok: false;
      readonly attempts: number;
      readonly rejections: ReadonlyArray<string>;
    };

export const generateCheckpoint = Effect.fn("DailyRollover.generateCheckpoint")(function* (
  input: GenerateCheckpointInput,
): Effect.fn.Return<GeneratedCheckpoint> {
  const merge = (replyText: string): MergedReply => {
    const parsed = parseDelta(replyText);
    if (!parsed.ok) return { ok: false, problem: parsed.problem, missing: [] };
    const merged = validateAndMerge({
      delta: parsed.delta,
      messages: input.messages,
      previousCheckpoint: input.previousCheckpoint,
      localDate: input.localDate,
      coveredRuns: { from: input.coveredFrom, to: input.coveredTo },
    });
    if (!merged.ok) {
      return {
        ok: false,
        problem: merged.problem,
        missing: merged.missingMessageIds ?? [],
      };
    }
    return {
      ok: true,
      checkpoint: merged.checkpoint,
      userMessages: parsed.delta.userMessages,
    };
  };

  const first = yield* input.ask(input.prompt);
  if (!first.ok) return { ok: false, attempts: 1, rejections: [first.problem] };
  const firstMerged = merge(first.text);
  if (firstMerged.ok) {
    return {
      ok: true,
      checkpoint: firstMerged.checkpoint,
      attempts: 1,
      rejections: [],
      userMessages: firstMerged.userMessages,
    };
  }
  const missing =
    firstMerged.missing.length === 0
      ? ""
      : ` Missing owner message ids: ${firstMerged.missing.join(", ")}.`;
  const retry = yield* input.ask(
    `${input.prompt}\n\nYour previous reply was rejected: ${firstMerged.problem}${missing} Reply again with exactly one JSON object and no prose.`,
  );
  if (!retry.ok) {
    return { ok: false, attempts: 2, rejections: [firstMerged.problem, retry.problem] };
  }
  const retried = merge(retry.text);
  return retried.ok
    ? {
        ok: true,
        checkpoint: retried.checkpoint,
        attempts: 2,
        rejections: [firstMerged.problem],
        userMessages: retried.userMessages,
      }
    : { ok: false, attempts: 2, rejections: [firstMerged.problem, retried.problem] };
});
