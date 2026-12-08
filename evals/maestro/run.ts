#!/usr/bin/env node
/**
 * Does a real model behave as a coordinator when it runs as one? Each sample boots the real server
 * on an isolated base directory, ensures the reserved Maestro project and conversation or creates a
 * Suite, seeds the case's fixtures, sends the prompt, and grades the recorded tool calls and reply.
 */
// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Durations are measured around real child processes.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";

import { ProviderInstanceId } from "@kcode/contracts";
import { buildRuntimeInstructions } from "@kcode/provider-core/server/runtimeInstructions";
import {
  MAESTRO_PROJECTS,
  MAESTRO_EVAL_SOURCE,
  maestroCases,
  type MaestroCase,
  type MaestroLinkedMachine,
} from "./cases.ts";
import {
  caseOutcome,
  finalAssistantMessage,
  gradeSample,
  threadIdsInOutputs,
  toolCallsFromItems,
  type GradeContext,
} from "./grade.ts";
import { suiteCases, SUITES_EVAL_SOURCE, type SuiteCase } from "./suiteCases.ts";
import {
  cleanEnvironment,
  describeEnvironment,
  ensureMaestro,
  ensureSuite,
  issuePeerPairingCode,
  issueToken,
  linkEnvironment,
  makeBaseDirectory,
  readTurnRecording,
  readUserMessages,
  removeBaseDirectory,
  seedProject,
  seedThread,
  sendTurn,
  startServer,
  writeSettings,
  type ModelSelection,
  type TurnRecording,
} from "./harness.ts";

type EvalCase = MaestroCase | SuiteCase;

const DEFAULT_MODEL = { instanceId: "claudeAgent", model: "claude-haiku-5-5" } as const;
const DEFAULT_SAMPLES = 2;
const TURN_TIMEOUT_MS = 240_000;
/** A link that cannot narrow the caller: the cases steer threads this machine's user owns. */
const LINK_ACCESS = "full-access" as const;
const USAGE_NOTE =
  "The provider reports token usage to the server, but the transcript API used here does not expose it. Not reported.";

const isSuiteCase = (fixture: EvalCase): fixture is SuiteCase => "agent" in fixture;

const allCases: ReadonlyArray<EvalCase> = [...maestroCases, ...suiteCases];

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    case: { type: "string", multiple: true },
    samples: { type: "string" },
    "dry-run": { type: "boolean", default: false },
  },
});
if (!values.out) throw new Error("Use --out <directory>.");
const selected = values.case?.length
  ? allCases.filter((fixture) => values.case?.includes(fixture.id))
  : allCases;
for (const id of values.case ?? []) {
  if (!allCases.some((fixture) => fixture.id === id)) {
    throw new Error(`Unknown case id: ${id}.`);
  }
}
const samples = values.samples === undefined ? DEFAULT_SAMPLES : Number(values.samples);
if (!Number.isInteger(samples) || samples < 1)
  throw new Error("--samples takes a positive integer.");
const model = parseModel(values.model ?? `${DEFAULT_MODEL.instanceId}/${DEFAULT_MODEL.model}`);
const outputDirectory = NodePath.resolve(values.out);
const personaByAgent = {
  maestro: buildRuntimeInstructions({ harness: "Claude Code", agentRole: "maestro" }),
  suite: buildRuntimeInstructions({ harness: "Claude Code", agentRole: "suite" }),
} as const;
const digestByAgent = {
  maestro: digestOf(personaByAgent.maestro),
  suite: digestOf(personaByAgent.suite),
};

function digestOf(persona: string): string {
  return NodeCrypto.createHash("sha256").update(persona).digest("hex").slice(0, 16);
}

function parseModel(value: string): ModelSelection {
  const separator = value.indexOf("/");
  if (separator <= 0 || separator === value.length - 1) {
    throw new Error("Use --model <instanceId>/<model>, such as claudeAgent/claude-haiku-5-5.");
  }
  return {
    instanceId: ProviderInstanceId.make(value.slice(0, separator)),
    model: value.slice(separator + 1),
  };
}

interface SampleRow {
  readonly case: string;
  readonly kind: MaestroCase["kind"];
  readonly sample: number;
  readonly model: string;
  readonly passed: boolean;
  readonly checks: ReadonlyArray<{
    readonly check: string;
    readonly passed: boolean;
    readonly detail: string;
  }>;
  readonly failures: readonly string[];
  readonly toolCalls: ReadonlyArray<{
    readonly name: string;
    readonly input: unknown;
    readonly position: number;
    readonly native: boolean;
  }>;
  readonly finalText: string | null;
  readonly turnStatus: string | null;
  readonly durationMs: number;
  readonly usage: { readonly reported: false; readonly note: string };
  readonly error?: string;
}

if (values["dry-run"]) {
  const plan = {
    mode: "dry-run",
    note: "No model call. The tool schemas are served by the real server at run time.",
    model: `${model.instanceId}/${model.model}`,
    samples,
    source: `${MAESTRO_EVAL_SOURCE}; ${SUITES_EVAL_SOURCE}`,
    personas: {
      maestro: { digest: digestByAgent.maestro, systemPromptAppended: personaByAgent.maestro },
      suite: { digest: digestByAgent.suite, systemPromptAppended: personaByAgent.suite },
    },
    cases: selected.map((fixture) => ({
      id: fixture.id,
      agent: isSuiteCase(fixture) ? "suite" : "maestro",
      personaDigest: isSuiteCase(fixture) ? digestByAgent.suite : digestByAgent.maestro,
      kind: fixture.kind,
      source: fixture.source,
      experience: fixture.experience,
      messages: [{ role: "user", content: fixture.prompt }],
      projects: (fixture.projects ?? []).map((title) => MAESTRO_PROJECTS[title]),
      threads: fixture.threads ?? [],
      linkedEnvironmentsEnabled: fixture.linkedEnvironments === true,
      linkedMachine: fixture.linkedMachine ?? null,
      ...(isSuiteCase(fixture)
        ? { suite: { title: fixture.suiteTitle, goal: fixture.suiteGoal } }
        : {}),
    })),
  };
  await NodeFS.promises.mkdir(outputDirectory, { recursive: true });
  await NodeFS.promises.writeFile(
    NodePath.join(outputDirectory, "dry-run.json"),
    JSON.stringify(plan, null, 2),
  );
  process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
  process.exit(0);
}

const env = cleanEnvironment();
const rows: Array<SampleRow> = [];
const activeServers = new Set<Awaited<ReturnType<typeof startServer>>>();
const activeBases = new Set<string>();
let interrupting = false;
const interrupt = async (code: number) => {
  if (interrupting) return;
  interrupting = true;
  for (const server of activeServers) await server.stop();
  for (const base of activeBases) await removeBaseDirectory(base);
  process.exit(code);
};
process.once("SIGINT", () => void interrupt(130));
process.once("SIGTERM", () => void interrupt(143));
await NodeFS.promises.mkdir(outputDirectory, { recursive: true });
const resultsPath = NodePath.join(outputDirectory, "results.jsonl");
await NodeFS.promises.writeFile(resultsPath, "");

for (const fixture of selected) {
  const caseRows: Array<SampleRow> = [];
  for (let sample = 1; sample <= samples; sample++) {
    process.stdout.write(`${fixture.id} #${sample} running...\n`);
    const row = await runSample(fixture, sample);
    caseRows.push(row);
    rows.push(row);
    await NodeFS.promises.appendFile(resultsPath, `${JSON.stringify(row)}\n`);
    process.stdout.write(
      `${fixture.id} #${sample} ${row.passed ? "pass" : "fail"} (${row.durationMs}ms)${
        row.error === undefined ? "" : `: ${row.error.split("\n")[0]}`
      }\n`,
    );
  }
  // Two samples that disagree get a third; one failure in three is not half.
  if (caseRows.length === 2 && caseRows[0]?.passed !== caseRows[1]?.passed) {
    const sample = 3;
    process.stdout.write(`${fixture.id} #${sample} running (samples disagreed)...\n`);
    const row = await runSample(fixture, sample);
    caseRows.push(row);
    rows.push(row);
    await NodeFS.promises.appendFile(resultsPath, `${JSON.stringify(row)}\n`);
    process.stdout.write(
      `${fixture.id} #${sample} ${row.passed ? "pass" : "fail"} (${row.durationMs}ms)\n`,
    );
  }
}

await writeSummary();

interface RunningLinkedMachine {
  readonly base: string;
  readonly server: Awaited<ReturnType<typeof startServer>>;
  readonly token: string;
  readonly environmentId: string;
  readonly threadId: string;
}

/** A second isolated server, named `machine.label`, with one fixture project and thread. */
async function startLinkedMachine(machine: MaestroLinkedMachine): Promise<RunningLinkedMachine> {
  const base = await makeBaseDirectory();
  activeBases.add(base);
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  try {
    await writeSettings(base, model, { linkedEnvironmentsEnabled: true });
    server = await startServer({ base, env, label: machine.label });
    activeServers.add(server);
    const token = await issueToken(base, env);
    const descriptor = await describeEnvironment({ port: server.port });
    const projectFixture = MAESTRO_PROJECTS[machine.project];
    if (projectFixture === undefined) {
      throw new Error(`No fixture project named '${machine.project}'.`);
    }
    const projectId = await seedProject({
      base,
      port: server.port,
      token,
      env,
      fixture: projectFixture,
    });
    const threadId = await seedThread({
      base,
      projectId,
      env,
      fixture: { ...machine.thread, project: machine.project },
    });
    return { base, server, token, environmentId: descriptor.environmentId, threadId };
  } catch (error) {
    if (server !== undefined) {
      await server.stop();
      activeServers.delete(server);
    }
    await removeBaseDirectory(base);
    activeBases.delete(base);
    throw error;
  }
}

async function runSample(fixture: EvalCase, sample: number): Promise<SampleRow> {
  const startedAt = Date.now();
  let base: string | undefined;
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  let remote: RunningLinkedMachine | undefined;
  try {
    base = await makeBaseDirectory();
    activeBases.add(base);
    await writeSettings(
      base,
      model,
      fixture.linkedEnvironments === undefined
        ? {}
        : { linkedEnvironmentsEnabled: fixture.linkedEnvironments },
    );
    server = await startServer({ base, env });
    activeServers.add(server);
    const token = await issueToken(base, env);

    const projectIdsByTitle: Record<string, string> = {};
    for (const title of fixture.projects ?? []) {
      const projectFixture = MAESTRO_PROJECTS[title];
      if (projectFixture === undefined) throw new Error(`No fixture project named '${title}'.`);
      projectIdsByTitle[title] = await seedProject({
        base,
        port: server.port,
        token,
        env,
        fixture: projectFixture,
      });
    }
    const fixtureThreads: Array<{ threadId: string; projectTitle: string }> = [];
    for (const thread of fixture.threads ?? []) {
      const projectId = projectIdsByTitle[thread.project];
      if (projectId === undefined)
        throw new Error(`Thread fixture needs project '${thread.project}'.`);
      const threadId = await seedThread({ base, projectId, fixture: thread, env });
      fixtureThreads.push({ threadId, projectTitle: thread.project });
    }

    if (fixture.linkedMachine !== undefined) {
      remote = await startLinkedMachine(fixture.linkedMachine);
      const pairingCode = await issuePeerPairingCode({
        port: remote.server.port,
        token: remote.token,
        access: LINK_ACCESS,
      });
      await linkEnvironment({
        base,
        env,
        url: `http://127.0.0.1:${remote.server.port}`,
        pairingCode,
        access: LINK_ACCESS,
      });
    }

    const promptThreadId = remote?.threadId ?? fixtureThreads[0]?.threadId;
    if (fixture.prompt.includes("{{threadId}}") && promptThreadId === undefined) {
      throw new Error(`Case '${fixture.id}' names a thread but seeds none.`);
    }
    const prompt =
      promptThreadId === undefined
        ? fixture.prompt
        : fixture.prompt.replaceAll("{{threadId}}", promptThreadId);

    const ensured = isSuiteCase(fixture)
      ? await ensureSuite({
          port: server.port,
          token,
          model,
          title: fixture.suiteTitle,
          goal: fixture.suiteGoal,
        })
      : await ensureMaestro({
          port: server.port,
          token,
          model,
        });
    const turn = await sendTurn({
      base,
      threadId: ensured.threadId,
      prompt,
      env,
      timeoutMs: TURN_TIMEOUT_MS,
    });

    let recording: TurnRecording = { items: [], extraThreadIds: [] };
    let readError: string | undefined;
    try {
      recording = await readTurnRecording({
        port: server.port,
        token,
        threadId: ensured.threadId,
        fixtureThreadIds: [
          ...fixtureThreads.map((thread) => thread.threadId),
          ...(remote === undefined ? [] : [remote.threadId]),
        ],
      });
    } catch (error) {
      readError = errorMessage(error);
    }

    let remoteFailure: string | undefined;
    // Only a case that names the linked thread expects an instruction to reach it.
    if (remote !== undefined && fixture.prompt.includes("{{threadId}}")) {
      try {
        const messages = await readUserMessages({
          port: remote.server.port,
          token: remote.token,
          threadId: remote.threadId,
        });
        if (!messages.some((message) => /validation/iu.test(message))) {
          remoteFailure = `The linked thread received no user message matching /validation/i (${String(messages.length)} user messages).`;
        }
      } catch (error) {
        remoteFailure = `Could not read the linked machine's thread: ${errorMessage(error)}`;
      }
    }

    const toolCalls = toolCallsFromItems(recording.items);
    const final = finalAssistantMessage(recording.items);
    const finalText = turn.reply ?? final.text;
    const lastPosition = recording.items.reduce(
      (latest, item) => Math.max(latest, item.position),
      -1,
    );
    const finalTextPosition =
      final.text !== null ? final.position : turn.reply !== null ? lastPosition + 1 : -1;
    const context: GradeContext = {
      projectIdsByTitle,
      fixtureThreads,
      threadIds: [
        ...new Set([
          ensured.threadId,
          ...fixtureThreads.map((thread) => thread.threadId),
          ...recording.extraThreadIds,
          ...threadIdsInOutputs(toolCalls),
        ]),
      ],
      ...(remote === undefined
        ? {}
        : {
            remoteEnvironmentId: remote.environmentId,
            remoteFixtureThreads: [{ threadId: remote.threadId }],
          }),
    };
    const graded = gradeSample(
      fixture.checks,
      { toolCalls, finalText, finalTextPosition },
      context,
    );
    const failures = [...graded.failures];
    if (readError !== undefined) failures.push(`Could not read the turn: ${readError}`);
    if (remoteFailure !== undefined) failures.push(remoteFailure);
    const error = [turn.error, readError, remoteFailure]
      .filter((entry): entry is string => entry !== undefined && entry !== null)
      .join("\n");
    return {
      case: fixture.id,
      kind: fixture.kind,
      sample,
      model: `${model.instanceId}/${model.model}`,
      passed: graded.passed && readError === undefined && remoteFailure === undefined,
      checks: graded.checks,
      failures,
      toolCalls: toolCalls.map((call) => ({
        name: call.name,
        input: call.input,
        position: call.position,
        native: call.native,
      })),
      finalText,
      turnStatus: turn.status,
      durationMs: turn.durationMs,
      usage: { reported: false, note: USAGE_NOTE },
      ...(error === "" ? {} : { error }),
    };
  } catch (error) {
    return {
      case: fixture.id,
      kind: fixture.kind,
      sample,
      model: `${model.instanceId}/${model.model}`,
      passed: false,
      checks: [],
      failures: [errorMessage(error)],
      toolCalls: [],
      finalText: null,
      turnStatus: null,
      durationMs: Date.now() - startedAt,
      usage: { reported: false, note: USAGE_NOTE },
      error: errorMessage(error),
    };
  } finally {
    if (remote !== undefined) {
      await remote.server.stop();
      activeServers.delete(remote.server);
      await removeBaseDirectory(remote.base);
      activeBases.delete(remote.base);
    }
    if (server !== undefined) {
      await server.stop();
      activeServers.delete(server);
    }
    if (base !== undefined) {
      await removeBaseDirectory(base);
      activeBases.delete(base);
    }
  }
}

async function writeSummary(): Promise<void> {
  const lines: Array<string> = [];
  lines.push("# Maestro and Suite agent eval", "");
  lines.push(`- Model: \`${model.instanceId}/${model.model}\``);
  lines.push(`- Source: ${MAESTRO_EVAL_SOURCE}; ${SUITES_EVAL_SOURCE}`);
  lines.push(
    samples === 2
      ? "- Samples: 2 per case, plus a third when the first two disagree."
      : `- Samples: ${samples} per case.`,
  );
  lines.push(
    `- Persona digests: Maestro \`${digestByAgent.maestro}\`, Suite \`${digestByAgent.suite}\``,
  );
  lines.push(
    "- Route: the real server from `apps/server` on an isolated base directory, using the machine's own provider login. Fixture threads use the free Replay agent.",
  );
  lines.push("- Token usage: not reported by the transcript API.", "");
  lines.push("| Case | Agent | Kind | Samples | Failing | Result |");
  lines.push("| ---- | ----- | ---- | ------- | ------- | ------ |");
  for (const fixture of selected) {
    const caseRows = rows.filter((row) => row.case === fixture.id);
    const outcome = caseOutcome(caseRows);
    lines.push(
      `| ${fixture.id} | ${isSuiteCase(fixture) ? "suite" : "maestro"} | ${fixture.kind} | ${outcome.total} | ${outcome.failing} | ${outcome.passed ? "pass" : "fail"} |`,
    );
  }
  lines.push("");
  const failingRows = rows.filter((row) => !row.passed);
  if (failingRows.length === 0) {
    lines.push("Every sample passed.");
  } else {
    lines.push("## Failures", "");
    for (const row of failingRows) {
      lines.push(`### ${row.case} #${row.sample}`, "");
      for (const failure of row.failures) lines.push(`- ${failure}`);
      if (row.finalText !== null) {
        lines.push("", "Final text:", "", "```", truncate(row.finalText, 900), "```");
      }
      const calls = row.toolCalls.map((call) => call.name).join(", ");
      lines.push("", `Tool calls: ${calls || "(none)"}`, "");
    }
  }
  await NodeFS.promises.writeFile(
    NodePath.join(outputDirectory, "summary.md"),
    `${lines.join("\n")}\n`,
  );
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
