#!/usr/bin/env node
// An eval script, not server code: it starts the real Codex text generator from its local login.
import * as NodeUtil from "node:util";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings, ProviderInstanceId } from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { DEFAULT_WIKI_RULES, extractPrompt } from "../../apps/server/src/wiki/prompts.ts";
import { cases } from "./cases.ts";
import { gradeCase, type CaseGrade } from "./grade.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    case: { type: "string", multiple: true },
  },
});
if (!values.out || !values.model) {
  throw new Error("Use --out <directory> --model <codex model> [--case <id>].");
}
const model = values.model;
const outputDirectory = values.out;
for (const id of values.case ?? []) {
  if (!cases.some((entry) => entry.id === id)) throw new Error(`Unknown case id: ${id}.`);
}
const selected = values.case?.length
  ? cases.filter((entry) => values.case!.includes(entry.id))
  : cases;

// The first-build index is the standing-orders page plus two ordinary pages.
const indexMarkdown = [
  "# Index",
  "",
  "- [[standing-orders|Standing orders]]: Every owner decision, verbatim.",
  "- [[deployment|Deployment]]: How this Suite deploys.",
  "- [[cache|Cache]]: How the cache works.",
].join("\n");

const decodeSettings = Schema.decodeEffect(CodexSettings);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

interface Summary {
  readonly id: string;
  readonly grade: CaseGrade | null;
  readonly error: string | null;
}

await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-wiki-eval-" });
    const generation = yield* makeCodexTextGeneration(yield* decodeSettings({}));
    const results: Array<Record<string, unknown>> = [];
    const summaries: Summary[] = [];

    for (const entry of selected) {
      const prompt = extractPrompt({
        units: entry.units.map((unit) => ({
          id: unit.id,
          kind: unit.kind,
          ref: unit.ref,
          path: unit.path,
          text: unit.text,
        })),
        indexMarkdown,
        rules: DEFAULT_WIKI_RULES,
      });
      const generated = yield* generation
        .generateAdvice({
          cwd,
          prompt,
          modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
        })
        .pipe(Effect.result);
      if (Result.isFailure(generated)) {
        const error = generated.failure.message;
        results.push({ id: entry.id, model, passed: false, error });
        summaries.push({ id: entry.id, grade: null, error });
        yield* Effect.log(`${entry.id}: model call failed`);
        continue;
      }
      const grade = gradeCase(entry, generated.success.advice);
      results.push({ id: entry.id, model, ...grade });
      summaries.push({ id: entry.id, grade, error: null });
      yield* Effect.log(`${entry.id}: ${grade.passed ? "passed" : "failed"}`);
    }

    const totalQuotes = summaries.reduce((sum, row) => sum + (row.grade?.quote.total ?? 0), 0);
    const invalidQuotes = summaries.reduce((sum, row) => sum + (row.grade?.quote.invalid ?? 0), 0);
    const invalidRate = totalQuotes === 0 ? 0 : (invalidQuotes / totalQuotes) * 100;
    const lines = [
      "# Suite wiki extract",
      "",
      `Model: ${model}`,
      "",
      "| Case | Passed | Claims | Invalid quotes | Facts missed |",
      "| --- | --- | --- | --- | --- |",
      ...summaries.map((row) => {
        const grade = row.grade;
        const missed =
          grade === null ? "-" : String(grade.recall.filter((fact) => !fact.passed).length);
        return `| ${row.id} | ${grade?.passed ? "yes" : "no"} | ${grade?.claimCount ?? "-"} | ${grade?.quote.invalid ?? "-"} | ${missed} |`;
      }),
      "",
      `Quote validity: ${totalQuotes - invalidQuotes}/${totalQuotes} quotes verify; ${invalidRate.toFixed(1)}% fail. Target is 0.`,
    ];
    const failed = summaries.filter((row) => row.grade?.passed !== true);
    if (failed.length > 0) {
      lines.push("", "## Failures");
      for (const row of failed) {
        if (row.error !== null) {
          lines.push(`- ${row.id}: ${row.error}`);
          continue;
        }
        for (const failure of row.grade?.failures ?? []) lines.push(`- ${row.id}: ${failure}`);
      }
    }

    yield* fs.makeDirectory(outputDirectory, { recursive: true });
    yield* fs.writeFileString(
      path.join(outputDirectory, "results.json"),
      yield* encodeJson(results),
    );
    yield* fs.writeFileString(path.join(outputDirectory, "summary.md"), `${lines.join("\n")}\n`);
    yield* Effect.log(
      `Wrote ${results.length} cases to ${outputDirectory}; ${invalidRate.toFixed(1)}% of quotes failed verifyQuote.`,
    );
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "kcode-wiki-eval-state-" }).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
        ),
      ),
    ),
    Effect.scoped,
  ),
);
