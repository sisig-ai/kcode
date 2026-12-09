#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeUtil from "node:util";
import { ClaudeSettings, CodexSettings, ProviderInstanceId } from "@kcode/contracts";
import type { ProviderTextGeneration } from "@kcode/provider-core/server/textGeneration";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import {
  buildDigest,
  checkpointPrompt,
  type ContinuityCheckpoint,
  type RolloverDigestMessage,
} from "../../apps/server/src/rollover/checkpoint.ts";
import {
  generateCheckpoint,
  type GeneratedCheckpoint,
} from "../../apps/server/src/rollover/generateCheckpoint.ts";
import { makeClaudeTextGeneration } from "../../apps/server/src/textGeneration/ClaudeTextGeneration.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { makeOpenCodeTextGeneration } from "../shared/opencode.ts";
import { dailyRolloverCases, driftCase, type RolloverCase } from "./cases.ts";
import {
  gradeDrift,
  gradeFaithfulness,
  gradeRecall,
  type DayResult,
  type DriftScore,
  type FaithfulnessScore,
  type RecallScore,
} from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    provider: { type: "string", default: "codex" },
    model: { type: "string" },
    case: { type: "string", multiple: true },
    concurrency: { type: "string", default: "3" },
    eval: { type: "string", default: "all" },
    days: { type: "string" },
  },
});

const outputDirectory = values.out;
const provider = values.provider;
const model = values.model;
const evalMode = values.eval ?? "all";
const concurrency = Number(values.concurrency ?? "3");
const daysLimit = values.days === undefined ? null : Number(values.days);

if (
  outputDirectory === undefined ||
  model === undefined ||
  (provider !== "codex" && provider !== "claude" && provider !== "opencode") ||
  (evalMode !== "r1" && evalMode !== "r3" && evalMode !== "all") ||
  !Number.isSafeInteger(concurrency) ||
  concurrency < 1 ||
  (daysLimit !== null && (!Number.isSafeInteger(daysLimit) || daysLimit < 1))
) {
  throw new Error(
    "Use --out <directory> --model <model> [--provider codex|claude|opencode] [--case <id>] [--concurrency <n>] [--eval r1|r3|all] [--days <n>].",
  );
}
for (const id of values.case ?? []) {
  if (!dailyRolloverCases.some((evalCase) => evalCase.id === id)) {
    throw new Error(`Unknown case id: ${id}.`);
  }
}

const selectedCases =
  values.case === undefined || values.case.length === 0
    ? dailyRolloverCases
    : dailyRolloverCases.filter((evalCase) => values.case?.includes(evalCase.id));

const decodeCodexSettings = Schema.decodeEffect(CodexSettings);
const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface CallRow {
  readonly transcript: string;
  readonly day: number;
  readonly ok: boolean;
  readonly attempts: number;
  readonly rejections: ReadonlyArray<string>;
  readonly latencyMs: number;
}

interface CaseRun {
  readonly id: string;
  readonly rows: ReadonlyArray<CallRow>;
  readonly dayResults: ReadonlyArray<DayResult>;
}

const promptFor = (
  evalCase: RolloverCase,
  dayIndex: number,
  previous: ContinuityCheckpoint | null,
): { readonly prompt: string; readonly messages: ReadonlyArray<RolloverDigestMessage> } => {
  const day = evalCase.days[dayIndex];
  if (day === undefined) throw new Error(`Case ${evalCase.id} has no day ${dayIndex + 1}.`);
  const digest = buildDigest({ messages: day.messages, previousCheckpoint: previous });
  const included = new Set(digest.includedMessageIds);
  return {
    prompt: checkpointPrompt({
      digest: digest.text,
      previousCheckpoint: previous,
      localDate: day.localDate,
    }),
    messages: day.messages.filter((message) => included.has(message.messageId)),
  };
};

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-daily-rollover-eval-" });
    const generation: ProviderTextGeneration =
      provider === "codex"
        ? yield* makeCodexTextGeneration(yield* decodeCodexSettings({}))
        : provider === "claude"
          ? yield* makeClaudeTextGeneration(yield* decodeClaudeSettings({}))
          : yield* makeOpenCodeTextGeneration(cwd);
    const modelSelection = { instanceId: ProviderInstanceId.make(provider), model };
    const ask = (prompt: string) =>
      generation.generateAdvice({ cwd, prompt, modelSelection }).pipe(
        Effect.timeout("180 seconds"),
        Effect.map((result) => ({ ok: true as const, text: result.advice })),
        Effect.catchTags({
          TextGenerationError: (error) =>
            Effect.succeed({
              ok: false as const,
              problem: `The model call failed: ${error.detail}`,
            }),
          TimeoutError: () =>
            Effect.succeed({ ok: false as const, problem: "The model call timed out." }),
        }),
      );

    const startedAt = DateTime.formatIso(yield* DateTime.now);
    yield* fs.makeDirectory(outputDirectory, { recursive: true });

    const runCase = Effect.fn("dailyRolloverEval.runCase")(function* (evalCase: RolloverCase) {
      const checkpointDirectory = path.join(outputDirectory, "checkpoints", evalCase.id);
      yield* fs.makeDirectory(checkpointDirectory, { recursive: true });
      const days = daysLimit === null ? evalCase.days : evalCase.days.slice(0, daysLimit);
      const rows: CallRow[] = [];
      const dayResults: DayResult[] = [];
      const carried: { checkpoint: ContinuityCheckpoint | null } = { checkpoint: null };
      for (const day of days) {
        const dayIndex = day.day - 1;
        const previous = carried.checkpoint;
        const { prompt, messages } = promptFor(evalCase, dayIndex, previous);
        const [elapsed, generated]: readonly [Duration.Duration, GeneratedCheckpoint] =
          yield* generateCheckpoint({
            ask,
            prompt,
            messages,
            previousCheckpoint: previous,
            localDate: day.localDate,
            coveredFrom: previous?.coveredRuns.to ?? null,
            coveredTo: day.messages.at(-1)?.runOrdinal ?? 0,
          }).pipe(Effect.timed);
        const latencyMs = Duration.toMillis(elapsed);
        rows.push({
          transcript: evalCase.id,
          day: day.day,
          ok: generated.ok,
          attempts: generated.attempts,
          rejections: generated.rejections,
          latencyMs,
        });
        dayResults.push({
          transcriptId: evalCase.id,
          day: day.day,
          localDate: day.localDate,
          ok: generated.ok,
          attempts: generated.attempts,
          rejections: generated.rejections,
          latencyMs,
          ...(generated.ok
            ? { checkpoint: generated.checkpoint, userMessages: generated.userMessages }
            : {}),
        });
        if (generated.ok) {
          carried.checkpoint = generated.checkpoint;
          yield* fs.writeFileString(
            path.join(checkpointDirectory, `day-${day.day}.json`),
            encodeJson(generated.checkpoint),
          );
        }
        yield* Effect.log(
          `${evalCase.id} day ${day.day}: ${generated.ok ? "ok" : "failed"} in ${latencyMs} ms.`,
        );
      }
      if (carried.checkpoint !== null) {
        yield* fs.writeFileString(
          path.join(checkpointDirectory, "final.json"),
          encodeJson(carried.checkpoint),
        );
      }
      return { id: evalCase.id, rows, dayResults };
    });

    const runnable: RolloverCase[] = [
      ...(evalMode === "r3" ? [] : selectedCases),
      ...(evalMode === "r1" ? [] : [driftCase]),
    ];
    const runs = yield* Effect.forEach(runnable, runCase, { concurrency });
    const r1Runs = runs.filter((run) => run.id !== driftCase.id);
    const driftRun = runs.find((run) => run.id === driftCase.id);

    const complete =
      daysLimit === null ||
      (selectedCases.every((evalCase) => daysLimit >= evalCase.days.length) &&
        (driftRun === undefined || daysLimit >= driftCase.days.length));

    const finalCheckpoints = new Map<string, ContinuityCheckpoint>();
    const lastDays = new Map<string, number>();
    const dayResults: DayResult[] = [];
    for (const run of r1Runs) {
      dayResults.push(...run.dayResults);
      const final = [...run.dayResults].reverse().find((result) => result.ok && result.checkpoint);
      const evalCase = selectedCases.find((candidate) => candidate.id === run.id);
      if (final?.checkpoint !== undefined) finalCheckpoints.set(run.id, final.checkpoint);
      if (evalCase !== undefined) lastDays.set(run.id, evalCase.days.length);
    }

    let recall: RecallScore | null = null;
    let faithfulness: FaithfulnessScore | null = null;
    let drift: DriftScore | null = null;
    if (complete && evalMode !== "r3") {
      recall = gradeRecall({
        items: selectedCases.flatMap((evalCase) => evalCase.items),
        finalCheckpoints,
        lastDays,
      });
      faithfulness = gradeFaithfulness({
        cases: selectedCases.map((evalCase) => ({
          id: evalCase.id,
          items: evalCase.items,
          messages: evalCase.days.flatMap((day) => day.messages),
        })),
        dayResults,
      });
    }
    if (complete && evalMode !== "r1" && driftRun !== undefined) {
      const driftCheckpoints = driftRun.dayResults.flatMap((result) =>
        result.ok && result.checkpoint !== undefined ? [result.checkpoint] : [],
      );
      drift = gradeDrift(driftCheckpoints);
    }

    const finishedAt = DateTime.formatIso(yield* DateTime.now);
    const allRuns: ReadonlyArray<CaseRun> = [
      ...r1Runs,
      ...(driftRun === undefined ? [] : [driftRun]),
    ];
    const allRows = allRuns.flatMap((run) => run.rows);
    const failures = allRows
      .filter((row) => !row.ok)
      .map((row) => ({ transcript: row.transcript, day: row.day, rejections: row.rejections }));

    yield* fs.writeFileString(
      path.join(outputDirectory, "results.jsonl"),
      `${allRows.map((row) => JSON.stringify(row)).join("\n")}\n`,
    );
    if (faithfulness !== null) {
      yield* fs.writeFileString(
        path.join(outputDirectory, "review.jsonl"),
        `${faithfulness.reviewRows.map((row) => JSON.stringify(row)).join("\n")}\n`,
      );
    }

    const summary = {
      eval: evalMode,
      provider,
      model,
      startedAt,
      finishedAt,
      concurrency,
      daysLimit,
      complete,
      cases: runnable.map((evalCase) => evalCase.id),
      calls: {
        total: allRows.length,
        ok: allRows.filter((row) => row.ok).length,
        failed: failures.length,
      },
      failures,
      r1:
        recall === null
          ? null
          : {
              items: recall.total,
              misses: recall.misses,
              prohibitionMisses: recall.prohibitionMisses,
              allowedMisses: recall.allowedMisses,
              pass: recall.pass,
              rows: recall.rows.filter((row) => !row.recalled),
            },
      r2:
        faithfulness === null
          ? null
          : {
              gradedCases: faithfulness.gradedCases,
              caseCount: faithfulness.caseCount,
              quoteViolations: faithfulness.quoteViolations,
              plantedMessages: faithfulness.chatter.plantedMessages,
              chatterMessages: faithfulness.chatter.chatterMessages,
              chatterShare: faithfulness.chatter.share,
              reviewRows: faithfulness.reviewRows.length,
              pass: faithfulness.pass,
            },
      r3:
        drift === null
          ? null
          : {
              carriedChecks: drift.carriedChecks,
              violations: drift.violations,
              pass: drift.pass,
            },
    };
    yield* fs.writeFileString(path.join(outputDirectory, "summary.json"), encodeJson(summary));
    const lines = [
      "# Daily rollover eval",
      "",
      `- Provider: ${provider}`,
      `- Model: ${model}`,
      `- Calls: ${summary.calls.total} (${summary.calls.ok} ok, ${summary.calls.failed} failed)`,
      `- Cases: ${runnable.length}`,
      recall === null
        ? "- R1 recall: not graded"
        : `- R1 recall: ${recall.misses} misses in ${recall.total} (${recall.prohibitionMisses} prohibitions); pass: ${recall.pass}`,
      faithfulness === null
        ? "- R2 faithfulness: not graded"
        : `- R2 faithfulness: ${faithfulness.quoteViolations.length} bad quotes, ${(faithfulness.chatter.share * 100).toFixed(2)}% chatter; pass: ${faithfulness.pass}`,
      drift === null
        ? "- R3 drift: not graded"
        : `- R3 drift: ${drift.carriedChecks} carried checks, ${drift.violations.length} violations; pass: ${drift.pass}`,
      "",
    ];
    yield* fs.writeFileString(path.join(outputDirectory, "summary.md"), lines.join("\n"));
    yield* Effect.log(`Wrote the daily rollover eval to ${outputDirectory}.`);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "kcode-daily-rollover-eval-state-" }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
        ),
      ),
    ),
    Effect.scoped,
  ),
);
