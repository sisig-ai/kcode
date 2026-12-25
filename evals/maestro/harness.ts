/**
 * Runs one real Maestro or Suite agent turn against an isolated KCode server, on the provider logins
 * already on this machine. The server is the real stack from `apps/server`; nothing here
 * reimplements it.
 */
// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-date, effecttsgo/global-timers -- Child processes and ports use Node's clocks.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  CommandId,
  EnvironmentHttpApi,
  ORCHESTRATION_PROTOCOL_HEADER,
  ORCHESTRATION_PROTOCOL_VERSION,
  ORCHESTRATION_PROTOCOL_VERSION_TEXT,
  ORCHESTRATION_V2_WS_METHODS,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  WS_METHODS,
  WsRpcGroup,
  type AuthMcpClientAccess,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { HttpApiClient } from "effect/http-api";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";

import type { MaestroProjectFixture, MaestroThreadFixture } from "./cases.ts";
import { threadIdsInOutputs, toolCallsFromItems, type RecordedActivityItem } from "./grade.ts";

export interface ModelSelection {
  readonly instanceId: ProviderInstanceId;
  readonly model: string;
}

export interface TurnResult {
  readonly code: number;
  readonly status: string | null;
  readonly reply: string | null;
  readonly runId: string | null;
  readonly error: string | null;
  readonly stderr: string;
  readonly durationMs: number;
}

export interface TurnRecording {
  readonly items: ReadonlyArray<RecordedActivityItem>;
  /** Threads the coordinator launched, stopped before the sample returns. */
  readonly extraThreadIds: ReadonlyArray<string>;
}

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");
const SERVER_ENTRY = "apps/server/src/bin.ts";
const REPLAY_SELECTION = {
  instanceId: ProviderInstanceId.make("devReplay"),
  model: "multi-turn",
} as const;

/** The dev server's logins live in the host environment; its KCode state must not. */
export function cleanEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("KCODE_") || key.startsWith("VITE_")) delete env[key];
  }
  env.KCODE_AUTO_BOOTSTRAP_PROJECT_FROM_CWD = "0";
  return env;
}

export async function makeBaseDirectory(): Promise<string> {
  const base = await NodeFS.promises.mkdtemp(NodePath.join(NodeOS.tmpdir(), "kcode-maestro-eval-"));
  await NodeFS.promises.mkdir(NodePath.join(base, "userdata"), { recursive: true });
  return base;
}

export async function writeSettings(base: string, model: ModelSelection): Promise<void> {
  await NodeFS.promises.writeFile(
    NodePath.join(base, "userdata", "settings.json"),
    JSON.stringify(
      {
        defaultModelSelection: model,
        providerInstances: { [model.instanceId]: { driver: model.instanceId, enabled: true } },
        advisor: { enabled: false, modelSelection: null, maxUses: 3 },
      },
      null,
      2,
    ),
  );
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close(() => reject(new Error("Could not reserve a loopback port.")));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

interface RunningServer {
  readonly base: string;
  readonly port: number;
  readonly child: NodeChildProcess.ChildProcess;
  readonly logPath: string;
  readonly stop: () => Promise<void>;
}

export async function startServer(input: {
  readonly base: string;
  readonly env: NodeJS.ProcessEnv;
  /** Names this server in its descriptor, as the machine a user asks for by name. */
  readonly label?: string;
}): Promise<RunningServer> {
  const port = await freePort();
  const logPath = NodePath.join(input.base, "server.log");
  const log = NodeFS.openSync(logPath, "a");
  const child = NodeChildProcess.spawn(
    process.execPath,
    [
      SERVER_ENTRY,
      "serve",
      "--base-dir",
      input.base,
      "--port",
      String(port),
      "--host",
      "127.0.0.1",
      // A dev URL registers the free Replay agent, so fixture threads never call a paid model.
      "--dev-url",
      `http://127.0.0.1:${port}`,
    ],
    {
      cwd: REPO_ROOT,
      env:
        input.label === undefined
          ? input.env
          : { ...input.env, KCODE_ENVIRONMENT_LABEL: input.label },
      stdio: ["ignore", log, log],
    },
  );

  const runtimePath = NodePath.join(input.base, "userdata", "server-runtime.json");
  const deadline = Date.now() + 90_000;
  let exited: number | null = null;
  child.once("exit", (code) => {
    exited = code ?? -1;
  });
  while (Date.now() < deadline) {
    if (NodeFS.existsSync(runtimePath)) {
      const runtime = JSON.parse(NodeFS.readFileSync(runtimePath, "utf8")) as {
        readonly port?: number;
      };
      if (runtime.port === port) break;
    }
    if (exited !== null) {
      throw new Error(`The server exited before listening.\n${tail(logPath)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  if (!NodeFS.existsSync(runtimePath)) {
    child.kill("SIGTERM");
    throw new Error(`The server did not start in time.\n${tail(logPath)}`);
  }

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    const stopped = await waitForExit(child, 10_000);
    if (!stopped) {
      child.kill("SIGKILL");
      await waitForExit(child, 5_000);
    }
    NodeFS.closeSync(log);
  };
  return { base: input.base, port, child, logPath, stop };
}

function waitForExit(child: NodeChildProcess.ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

function tail(path: string, lines = 40): string {
  try {
    return NodeFS.readFileSync(path, "utf8").split("\n").slice(-lines).join("\n");
  } catch {
    return "";
  }
}

interface CliResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export function runCli(input: {
  readonly base: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs?: number;
}): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(
      process.execPath,
      [SERVER_ENTRY, ...input.args, "--base-dir", input.base],
      { cwd: REPO_ROOT, env: input.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer =
      input.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, input.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", (error) => {
      if (timer !== undefined) clearTimeout(timer);
      reject(error);
    });
    child.on("exit", (code) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({
        code: timedOut ? 124 : (code ?? 1),
        stdout: timedOut ? `${stdout}\nThe command timed out.` : stdout,
        stderr: timedOut ? `${stderr}\nThe command timed out.` : stderr,
      });
    });
  });
}

export async function issueToken(base: string, env: NodeJS.ProcessEnv): Promise<string> {
  const issued = await runCli({
    base,
    args: ["auth", "session", "issue", "--token-only"],
    env,
  });
  if (issued.code !== 0) {
    throw new Error(`Could not issue a session token.\n${issued.stderr}`);
  }
  return issued.stdout.trim();
}

async function issueWebSocketTicket(port: number, token: string): Promise<string> {
  const { ticket } = await Effect.runPromise(
    HttpClient.execute(
      HttpClientRequest.post(`http://127.0.0.1:${port}/api/auth/websocket-ticket`).pipe(
        HttpClientRequest.bearerToken(token),
      ),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(HttpClientResponse.schemaBodyJson(Schema.Struct({ ticket: Schema.String }))),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
  return ticket;
}

/** The machine's id and label, as another environment's link lists them. */
export async function describeEnvironment(input: {
  readonly port: number;
}): Promise<{ readonly environmentId: string; readonly label: string }> {
  return Effect.runPromise(
    HttpClient.execute(
      HttpClientRequest.get(`http://127.0.0.1:${input.port}/.well-known/kcode/environment`),
    ).pipe(
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(
          Schema.Struct({ environmentId: Schema.String, label: Schema.String }),
        ),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
}

/** A pairing code the other machine accepts for one link session at `access`. */
export async function issuePeerPairingCode(input: {
  readonly port: number;
  readonly token: string;
  readonly access: AuthMcpClientAccess;
}): Promise<string> {
  const { credential } = await Effect.runPromise(
    HttpClientRequest.post(`http://127.0.0.1:${input.port}/api/auth/pairing-token`).pipe(
      HttpClientRequest.bearerToken(input.token),
      HttpClientRequest.bodyJson({ access: input.access, purpose: "peer-link" }),
      Effect.flatMap(HttpClient.execute),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
      Effect.flatMap(
        HttpClientResponse.schemaBodyJson(Schema.Struct({ credential: Schema.String })),
      ),
      Effect.provide(FetchHttpClient.layer),
    ),
  );
  return credential;
}

/** Links this machine to `url`, the way `kcode environment link` does it. */
export async function linkEnvironment(input: {
  readonly base: string;
  readonly env: NodeJS.ProcessEnv;
  readonly url: string;
  readonly pairingCode: string;
  readonly access: AuthMcpClientAccess;
}): Promise<void> {
  const linked = await runCli({
    base: input.base,
    args: [
      "environment",
      "link",
      input.url,
      "--pairing-code",
      input.pairingCode,
      "--access",
      input.access,
    ],
    env: input.env,
  });
  if (linked.code !== 0) {
    throw new Error(`Could not link ${input.url}.\n${linked.stderr || linked.stdout}`);
  }
}

interface CoordinatorRpc {
  readonly ensure: (input: {
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<{ readonly threadId: string; readonly projectId: string }>;
  readonly createSuite: (input: {
    readonly title: string;
    readonly goal: string;
    readonly modelSelection: ModelSelection;
  }) => Effect.Effect<{ readonly id: string; readonly coordinatorThreadId: string }>;
  readonly forceStop: (input: { readonly threadId: ThreadId }) => Effect.Effect<unknown>;
  readonly writeProjectMemory: (input: {
    readonly projectId: ProjectId;
    readonly key: string;
    readonly text: string;
    readonly kind?: "preference" | "project" | "thread" | "fact";
  }) => Effect.Effect<unknown>;
}

async function withCoordinatorRpc<T>(
  input: { readonly port: number; readonly token: string },
  run: (client: CoordinatorRpc) => Effect.Effect<T>,
): Promise<T> {
  const ticket = await issueWebSocketTicket(input.port, input.token);
  return Effect.runPromise(
    Effect.gen(function* () {
      const protocol = yield* Layer.build(
        RpcClient.layerProtocolSocket().pipe(
          Layer.provide(
            Socket.layerWebSocket(
              `ws://127.0.0.1:${input.port}/ws?orchestrationProtocol=${ORCHESTRATION_PROTOCOL_VERSION}&wsTicket=${encodeURIComponent(ticket)}`,
            ),
          ),
          Layer.provide(RpcSerialization.layerJson),
          Layer.provide(NodeWS.layerWebSocketConstructor),
        ),
      );
      const real = yield* RpcClient.make(WsRpcGroup).pipe(Effect.provideContext(protocol));
      const client: CoordinatorRpc = {
        ensure: (payload) => real["maestro.ensure"](payload).pipe(Effect.orDie),
        createSuite: (payload) => real["suites.create"](payload).pipe(Effect.orDie),
        // Stopping is best effort: a thread that already finished may refuse, and the server's
        // shutdown tears down anything still running.
        forceStop: (payload) =>
          real[ORCHESTRATION_V2_WS_METHODS.forceStopThread](payload).pipe(
            Effect.catchCause(() => Effect.void),
          ),
        writeProjectMemory: (payload) =>
          real[WS_METHODS.projectKnowledgeWriteMemory](payload).pipe(Effect.orDie),
      };
      return yield* run(client);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
}

export async function ensureMaestro(input: {
  readonly port: number;
  readonly token: string;
  readonly model: ModelSelection;
}): Promise<{ readonly threadId: string; readonly projectId: string }> {
  return withCoordinatorRpc(input, (client) => client.ensure({ modelSelection: input.model }));
}

/** Creates a Suite through the real RPC, so the chat it returns is a real Suite agent. */
export async function ensureSuite(input: {
  readonly port: number;
  readonly token: string;
  readonly model: ModelSelection;
  readonly title: string;
  readonly goal: string;
}): Promise<{ readonly suiteId: string; readonly threadId: string }> {
  const suite = await withCoordinatorRpc(input, (client) =>
    client.createSuite({ title: input.title, goal: input.goal, modelSelection: input.model }),
  );
  return { suiteId: suite.id, threadId: suite.coordinatorThreadId };
}

const workspaceSlug = (title: string) => title.replaceAll(/[^a-zA-Z0-9._-]/gu, "-");

export async function seedProject(input: {
  readonly base: string;
  readonly port: number;
  readonly token: string;
  readonly env: NodeJS.ProcessEnv;
  readonly fixture: MaestroProjectFixture;
}): Promise<string> {
  const workspace = NodePath.join(input.base, "workspaces", workspaceSlug(input.fixture.title));
  for (const [file, content] of Object.entries(input.fixture.files)) {
    const path = NodePath.join(workspace, file);
    await NodeFS.promises.mkdir(NodePath.dirname(path), { recursive: true });
    await NodeFS.promises.writeFile(path, content);
  }
  await NodeFS.promises.mkdir(workspace, { recursive: true });
  const git = (args: readonly string[]) =>
    NodeChildProcess.execFileSync("git", [...args], {
      cwd: workspace,
      env: input.env,
      stdio: "pipe",
    });
  git(["init", "--quiet", "--initial-branch=main"]);
  git(["add", "--all"]);
  git([
    "-c",
    "user.name=Maestro Eval",
    "-c",
    "user.email=maestro-eval@example.invalid",
    "commit",
    "--quiet",
    "--message",
    "Initial commit",
  ]);

  const projectId = ProjectId.make(NodeCrypto.randomUUID());
  const created = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(EnvironmentHttpApi, {
        baseUrl: `http://127.0.0.1:${input.port}`,
      });
      return yield* client.projects.mutate({
        headers: { authorization: `Bearer ${input.token}` },
        payload: {
          type: "project.create",
          commandId: CommandId.make(NodeCrypto.randomUUID()),
          projectId,
          title: input.fixture.title,
          workspaceRoot: workspace,
          defaultModelSelection: REPLAY_SELECTION,
        },
      });
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  for (const memory of input.fixture.memory ?? []) {
    await withCoordinatorRpc({ port: input.port, token: input.token }, (client) =>
      client.writeProjectMemory({
        projectId: ProjectId.make(created.id),
        key: memory.key,
        text: memory.text,
        ...(memory.kind === undefined ? {} : { kind: memory.kind }),
      }),
    );
  }
  return created.id;
}

export async function seedThread(input: {
  readonly base: string;
  readonly projectId: string;
  readonly fixture: MaestroThreadFixture;
  readonly env: NodeJS.ProcessEnv;
}): Promise<string> {
  const [first = "Start", ...rest] = input.fixture.messages;
  const replay = ["--provider", REPLAY_SELECTION.instanceId, "--model", REPLAY_SELECTION.model];
  let started: CliResult | undefined;
  for (let attempt = 0; attempt < 60; attempt++) {
    started = await runCli({
      base: input.base,
      args: [
        "thread",
        "start",
        input.projectId,
        first,
        "--title",
        input.fixture.title,
        ...replay,
        "--wait",
        "--json",
      ],
      env: input.env,
      timeoutMs: 120_000,
    });
    if (started.code === 0) break;
    // Until its first ACP probe finishes, the Replay provider advertises only a placeholder.
    if (!started.stderr.includes("is not advertised by provider devReplay")) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  if (started === undefined || started.code !== 0) {
    throw new Error(
      `Could not seed fixture thread '${input.fixture.title}'.\n${started?.stderr ?? ""}`,
    );
  }
  const launched = JSON.parse(started.stdout) as { readonly threadId?: string };
  if (launched.threadId === undefined) {
    throw new Error(`Fixture thread start printed no threadId: ${started.stdout}`);
  }
  for (const message of rest) {
    const sent = await runCli({
      base: input.base,
      args: ["thread", "send", launched.threadId, message, "--wait", "--json"],
      env: input.env,
      timeoutMs: 120_000,
    });
    if (sent.code !== 0) {
      throw new Error(
        `Could not add a message to fixture thread '${input.fixture.title}'.\n${sent.stderr}`,
      );
    }
  }
  return launched.threadId;
}

export async function sendTurn(input: {
  readonly base: string;
  readonly threadId: string;
  readonly prompt: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeoutMs: number;
}): Promise<TurnResult> {
  const startedAt = Date.now();
  const sent = await runCli({
    base: input.base,
    args: ["thread", "send", input.threadId, input.prompt, "--wait", "--json"],
    env: input.env,
    timeoutMs: input.timeoutMs,
  });
  let parsed: {
    readonly status?: unknown;
    readonly reply?: unknown;
    readonly runId?: unknown;
    readonly error?: unknown;
  } = {};
  try {
    parsed = JSON.parse(sent.stdout) as typeof parsed;
  } catch {
    // A failed CLI can print no JSON; the stderr and exit code carry the reason.
  }
  return {
    code: sent.code,
    status: typeof parsed.status === "string" ? parsed.status : null,
    reply: typeof parsed.reply === "string" ? parsed.reply : null,
    runId: typeof parsed.runId === "string" ? parsed.runId : null,
    error:
      typeof parsed.error === "string"
        ? parsed.error
        : sent.code === 0
          ? null
          : sent.stderr.trim() || null,
    stderr: sent.stderr,
    durationMs: Date.now() - startedAt,
  };
}

function turnItemText(item: OrchestrationV2TurnItem): string | null {
  switch (item.type) {
    case "user_message":
    case "assistant_message":
    case "reasoning":
      return item.text;
    case "proposed_plan":
      return item.markdown;
    case "error":
      return item.failure.message;
    default:
      return null;
  }
}

function recordedItem(row: OrchestrationV2ProjectedTurnItem): RecordedActivityItem {
  const item = row.item;
  return {
    position: row.position,
    type: item.type,
    title: item.type === "dynamic_tool" ? item.toolName : null,
    text: turnItemText(item),
    ...(item.type === "dynamic_tool"
      ? { toolName: item.toolName, input: item.input, output: item.output }
      : {}),
  };
}

async function readTranscriptItems(input: {
  readonly port: number;
  readonly token: string;
  readonly threadId: string;
}): Promise<ReadonlyArray<RecordedActivityItem>> {
  const transcript = await Effect.runPromise(
    Effect.gen(function* () {
      const client = yield* HttpApiClient.make(EnvironmentHttpApi, {
        baseUrl: `http://127.0.0.1:${input.port}`,
      });
      return yield* client.orchestration.threadTranscript({
        headers: {
          authorization: `Bearer ${input.token}`,
          [ORCHESTRATION_PROTOCOL_HEADER]: ORCHESTRATION_PROTOCOL_VERSION_TEXT,
        },
        params: { threadId: ThreadId.make(input.threadId) },
      });
    }).pipe(Effect.provide(FetchHttpClient.layer)),
  );
  return transcript.items.map(recordedItem);
}

/** What the user said in a thread, oldest first, as the linked machine recorded it. */
export async function readUserMessages(input: {
  readonly port: number;
  readonly token: string;
  readonly threadId: string;
}): Promise<ReadonlyArray<string>> {
  const items = await readTranscriptItems(input);
  return items.flatMap((item) =>
    item.type === "user_message" && item.text !== null ? [item.text] : [],
  );
}

/**
 * Reads the turn's transcript over the server's HTTP API, then stops any thread it launched
 * so a paid child cannot keep working after the case settles.
 */
export async function readTurnRecording(input: {
  readonly port: number;
  readonly token: string;
  readonly threadId: string;
  readonly fixtureThreadIds: ReadonlyArray<string>;
}): Promise<TurnRecording> {
  const items = await readTranscriptItems(input);
  const known = new Set([input.threadId, ...input.fixtureThreadIds]);
  const extraThreadIds = threadIdsInOutputs(toolCallsFromItems(items)).filter(
    (threadId) => !known.has(threadId),
  );
  if (extraThreadIds.length > 0) {
    await withCoordinatorRpc(input, (client) =>
      Effect.forEach(
        extraThreadIds,
        (threadId) => client.forceStop({ threadId: ThreadId.make(threadId) }),
        { discard: true },
      ),
    );
  }
  return { items, extraThreadIds };
}

export async function removeBaseDirectory(base: string): Promise<void> {
  await NodeFS.promises.rm(base, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
    // A provider process may still hold a file briefly; an orphaned temp dir is harmless.
  });
}
