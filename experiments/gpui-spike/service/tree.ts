#!/usr/bin/env node
// GPUI spike tree harness (PK-011): <exe> --dark|--light [--actions [--effort]] | --fixture-only [--actions [--effort]]
// Three disposable servers seed the Suite tree; --actions adds full-access links, a table seed, and the actions.ts oracle.
// --effort seeds gpuiReplay in preflight (dynamic service/effort.ts import) and sends SPIKE_EFFORT=1 to the child.
// Credentials stay in env only and are scrubbed; cleanup stops captured pids and removes disposable roots.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeStringDecoder from "node:string_decoder";

import {
  assertDisposableTempRoot,
  asRecord,
  bearer,
  checkCli,
  connectExchangedClient,
  createContext,
  delay,
  extractJson,
  failedRequired,
  fetchJson,
  freePort,
  logLine,
  record,
  redact,
  rememberSecret,
  stopAllChildren,
  stopChild,
  stringField,
  trackChild,
  withTimeout,
  type CaptureResult,
  type ClientHolder,
  type HarnessContext,
  type ServerHandle,
} from "./run.ts";
import {
  ActionEventQueue,
  ActionMarkerRelease,
  parseActionLine,
  runActionsOracle,
  ACTION_STAGES,
  type ActionStage,
} from "./actions.ts";

// constants

const REPLAY_INSTANCE = "devReplay";
const REPLAY_MODEL = "multi-turn";
const REPLAY_MODEL_SELECTION = { instanceId: REPLAY_INSTANCE, model: REPLAY_MODEL } as const;
const THREAD_TIMEOUT_MS = 240_000;
const WS_REQUEST_TIMEOUT_MS = 20_000;
const WS_OPEN_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 2_000;
const CHILD_TIMEOUT_MS = 900_000;
const OFFLINE_RELAY_PROBE_TIMEOUT_MS = 3_000;
const MAX_STREAMED_LINE_CHARS = 1_000_000;
const READY_LINE = "TREE_STREAM_READY";
const FOLLOWUP_TEXT = "pk011-linked-followup";
const COORDINATOR_NEEDLE = "pk011-coordinator-needle";
const LOCAL_NEEDLE = "pk011-local-needle";
const LINKED_NEEDLE = "pk011-linked-needle";
const MAESTRO_NEEDLE = "pk011-maestro-needle";
const LOCAL_LONG_LINE_COUNT = 110;
const NONTERMINAL_RUN_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);

const USAGE = `usage:
  node service/tree.ts <absolute GPUI executable> --dark|--light [--actions [--effort]]
                                        seed three disposable servers, validate the tree
                                        fixture over WS, then spawn the binary with
                                        --poc-tree-smoke and that one appearance flag;
                                        --actions swaps the tree steps for the PK-012
                                        action driver (SPIKE_ACTIONS=1) and its WS oracle;
                                        --effort requires --actions, seeds gpuiReplay in
                                        preflight, and sets SPIKE_EFFORT=1 for the child
  node service/tree.ts --fixture-only [--actions [--effort]]
                                        seed and validate only; never launches the app
  node service/tree.ts --help`;

/** Standard client scopes, spelled out so an actions app grant always carries access:write. */
const ACTION_APP_SCOPES = [
  "orchestration:read",
  "orchestration:operate",
  "settings:write",
  "providers:manage",
  "environment:maintain",
  "preview:operate",
  "diagnostics:read",
  "terminal:read",
  "terminal:operate",
  "source-control:write",
  "filesystem:read",
  "filesystem:write",
  "relay:read",
  "access:read",
  "access:write",
  "relay:write",
] as const;
const ACTION_REQUIRED_MODELS = ["approval", "question", "bench-stream", "multi-turn"] as const;

// small helpers

function plainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(recordValue: Record<string, unknown>, key: string): string | undefined {
  const value = recordValue[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function listValue(recordValue: Record<string, unknown>, key: string): Array<unknown> {
  const value = recordValue[key];
  return Array.isArray(value) ? value : [];
}

function errorText(error: unknown): string {
  return redact(error instanceof Error ? error.message : String(error));
}

function newId(): string {
  return NodeCrypto.randomUUID();
}

/** Long local seed: needle first line, filler paragraphs past any viewport.
 * Blank lines are required; single newlines are soft breaks that collapse paragraphs.
 * --actions appends a 3-column GFM table with one long wrappable cell. */
function longLocalMessage(withTable: boolean): string {
  const lines = [`${LOCAL_NEEDLE} long-scroll seed`];
  for (let index = 2; index <= LOCAL_LONG_LINE_COUNT; index += 1) {
    lines.push(`pk011 local filler line ${String(index).padStart(3, "0")}`);
  }
  const base = lines.join("\n\n");
  if (!withTable) return base;
  const cell =
    `pk012 wrappable table cell ${"that keeps wrapping across the measured transcript width ".repeat(3)}`.trim();
  return [
    base,
    "",
    "| pk012 column alpha | pk012 column beta | pk012 column gamma |",
    "| --- | --- | --- |",
    `| ${cell} | short cell | short cell |`,
  ].join("\n");
}

// minimal Effect-RPC-over-WebSocket client (same wire rules as service/run.ts:
// Ping/Pong, Chunk Ack + Interrupt after the first value, Exit/Defect rejects)

interface WsLike {
  readyState: number;
  binaryType?: string;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void;
}

class TreeWsClient {
  readonly label: string;
  private ws: WsLike | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly chunkWaiters = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  private readonly closedPromise: Promise<void>;
  private resolveClosed: () => void = () => undefined;
  private openResolve: (() => void) | null = null;
  closed = false;

  constructor(label: string) {
    this.label = label;
    this.closedPromise = new Promise<void>((resolve) => {
      this.resolveClosed = resolve;
    });
  }

  get isOpen(): boolean {
    return this.ws !== null && this.ws.readyState === 1 && !this.closed;
  }

  async connect(socketUrl: string): Promise<void> {
    const WebSocketCtor = (globalThis as { WebSocket?: unknown }).WebSocket as
      | (new (url: string) => WsLike)
      | undefined;
    if (WebSocketCtor === undefined)
      throw new Error("global WebSocket unavailable (need Node >= 22)");
    const ws = new WebSocketCtor(socketUrl);
    try {
      ws.binaryType = "arraybuffer";
    } catch {
      // text-only socket implementations have no binaryType knob
    }
    this.ws = ws;
    const opened = new Promise<void>((resolve) => {
      this.openResolve = resolve;
    });
    ws.addEventListener("open", (() => {
      this.openResolve?.();
    }) as never);
    ws.addEventListener("message", ((event: { data?: unknown }) => {
      this.onMessage(event.data);
    }) as never);
    ws.addEventListener("close", (() => {
      this.closed = true;
      for (const entry of this.pending.values()) {
        entry.reject(new Error(`${this.label} socket closed with requests pending`));
      }
      this.pending.clear();
      this.rejectAllChunkWaiters(new Error(`${this.label} socket closed`));
      this.resolveClosed();
    }) as never);
    ws.addEventListener("error", (() => undefined) as never);
    const result = await Promise.race([
      opened.then(() => "open" as const),
      delay(WS_OPEN_TIMEOUT_MS).then(() => "timeout" as const),
      this.closedPromise.then(() => "closed" as const),
    ]);
    if (result !== "open") {
      try {
        ws.close();
      } catch {
        // already gone
      }
      throw new Error(`${this.label} websocket did not open (${result})`);
    }
  }

  private sendFrame(frame: Record<string, unknown>): void {
    try {
      this.ws?.send(JSON.stringify(frame));
    } catch {
      // socket closing; pending waiters are rejected by the close handler
    }
  }

  private rejectChunkWaiter(requestId: number, error: Error): void {
    const waiter = this.chunkWaiters.get(requestId);
    if (waiter === undefined) return;
    this.chunkWaiters.delete(requestId);
    clearTimeout(waiter.timer);
    waiter.reject(error);
  }

  private rejectAllChunkWaiters(error: Error): void {
    for (const requestId of this.chunkWaiters.keys()) {
      this.rejectChunkWaiter(requestId, error);
    }
  }

  private onMessage(data: unknown): void {
    let text: string;
    if (typeof data === "string") {
      text = data;
    } else if (data instanceof ArrayBuffer) {
      text = new TextDecoder().decode(data);
    } else if (ArrayBuffer.isView(data)) {
      text = new TextDecoder().decode(data as Uint8Array);
    } else {
      return;
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(text) as unknown;
    } catch {
      return;
    }
    const frames = Array.isArray(decoded) ? decoded : [decoded];
    for (const frame of frames) {
      if (typeof frame === "object" && frame !== null) {
        this.handleFrame(frame as Record<string, unknown>);
      }
    }
  }

  private handleFrame(frame: Record<string, unknown>): void {
    if (frame._tag === "Ping") {
      this.sendFrame({ _tag: "Pong" });
      return;
    }
    const requestId =
      typeof frame.requestId === "string" || typeof frame.requestId === "number"
        ? Number(frame.requestId)
        : NaN;
    if (frame._tag === "Chunk" && Number.isFinite(requestId)) {
      this.sendFrame({ _tag: "Ack", requestId: String(requestId) });
      const values = Array.isArray(frame.values) ? frame.values : [];
      const waiter = this.chunkWaiters.get(requestId);
      if (waiter !== undefined) {
        this.chunkWaiters.delete(requestId);
        clearTimeout(waiter.timer);
        waiter.resolve(values[0] ?? null);
        this.sendFrame({ _tag: "Interrupt", requestId: String(requestId) });
      }
      return;
    }
    if (frame._tag === "Defect") {
      const error = new Error(
        `${this.label} rpc defect: ${redact(JSON.stringify(frame).slice(0, 500))}`,
      );
      for (const entry of this.pending.values()) entry.reject(error);
      this.pending.clear();
      this.rejectAllChunkWaiters(error);
      return;
    }
    if (frame._tag === "ClientProtocolError") {
      const error = new Error(
        `${this.label} rpc protocol error: ${redact(JSON.stringify(frame).slice(0, 500))}`,
      );
      const ids = Array.isArray(frame.requestIds)
        ? frame.requestIds.map((id) => Number(id)).filter((id) => Number.isFinite(id))
        : [];
      if (ids.length === 0) {
        for (const entry of this.pending.values()) entry.reject(error);
        this.pending.clear();
        this.rejectAllChunkWaiters(error);
      } else {
        for (const id of ids) {
          this.pending.get(id)?.reject(error);
          this.pending.delete(id);
          this.rejectChunkWaiter(id, error);
        }
      }
      return;
    }
    if (frame._tag === "Exit" && Number.isFinite(requestId)) {
      const exit = frame.exit as Record<string, unknown> | undefined;
      if (exit?._tag !== "Success") {
        this.rejectChunkWaiter(
          requestId,
          new Error(
            `${this.label} rpc ${requestId} failed: ${redact(JSON.stringify(frame).slice(0, 500))}`,
          ),
        );
      }
      const entry = this.pending.get(requestId);
      if (entry === undefined) return;
      this.pending.delete(requestId);
      if (exit?._tag === "Success") {
        entry.resolve(exit.value ?? null);
      } else {
        entry.reject(
          new Error(
            `${this.label} rpc ${requestId} failed: ${redact(JSON.stringify(frame).slice(0, 500))}`,
          ),
        );
      }
    }
  }

  request(tag: string, payload: unknown, timeoutMillis = WS_REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.ws === null || !this.isOpen) {
      return Promise.reject(new Error(`${this.label} socket is not open`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const sent = this.ws;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`${this.label} rpc ${tag} timed out after ${timeoutMillis}ms`));
        }
      }, timeoutMillis);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        sent.send(JSON.stringify({ _tag: "Request", id: String(id), tag, payload, headers: [] }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  firstChunk(tag: string, payload: unknown, timeoutMillis: number): Promise<unknown> {
    if (this.ws === null || !this.isOpen) {
      return Promise.reject(new Error(`${this.label} socket is not open`));
    }
    const id = this.nextId;
    this.nextId += 1;
    const sent = this.ws;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.chunkWaiters.delete(id)) {
          this.sendFrame({ _tag: "Interrupt", requestId: String(id) });
          reject(new Error(`${this.label} stream ${tag}: no chunk within ${timeoutMillis}ms`));
        }
      }, timeoutMillis);
      this.chunkWaiters.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      try {
        sent.send(JSON.stringify({ _tag: "Request", id: String(id), tag, payload, headers: [] }));
      } catch (error) {
        clearTimeout(timer);
        this.chunkWaiters.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  async probe(): Promise<void> {
    await this.request("server.probe", {});
  }

  async close(timeoutMillis = 5_000): Promise<void> {
    if (this.ws === null || this.closed) return;
    try {
      this.ws.close();
    } catch {
      // already closing
    }
    await Promise.race([this.closedPromise, delay(timeoutMillis)]);
  }
}

// connected client: exchanged holder + this harness's own WS client

interface TreeClient {
  readonly ctx: HarnessContext;
  readonly handle: ServerHandle;
  readonly label: string;
  readonly holder: ClientHolder;
  readonly ws: TreeWsClient;
}

const openClients = new Set<TreeWsClient>();

async function mintTicket(origin: string, token: string): Promise<string> {
  const result = await fetchJson(`${origin}/api/auth/websocket-ticket/rpc`, {
    method: "POST",
    headers: bearer(token),
  });
  if (result.status !== 200) {
    throw new Error(`websocket ticket mint failed with HTTP ${result.status}`);
  }
  const ticket = stringField(asRecord(result.json), "ticket");
  return rememberSecret(ticket);
}

async function connectTreeClient(
  ctx: HarnessContext,
  handle: ServerHandle,
  label: string,
): Promise<TreeClient> {
  const holder = await connectExchangedClient(
    handle.origin,
    await ctx.createPairingCredential(label),
    label,
  );
  const ticket = await mintTicket(handle.origin, holder.token);
  const url = new URL("/ws", handle.origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("clientSurface", "web");
  url.searchParams.set("clientDeviceType", "desktop");
  url.searchParams.set("connectionMethod", "direct");
  url.searchParams.set("orchestrationProtocol", "2");
  const ws = new TreeWsClient(label);
  openClients.add(ws);
  await ws.connect(url.toString());
  await ws.probe();
  const client: TreeClient = { ctx, handle, label, holder, ws };
  logLine(`tree fixture client connected: label=${label} session=${holder.sessionId}`);
  return client;
}

// snapshot reading (local subscribeThread and peer relay share this shape)

interface SnapshotMessage {
  readonly id: string;
  readonly text: string;
}

function snapshotProjection(value: unknown): Record<string, unknown> | null {
  const root = plainRecord(value);
  if (root === null) return null;
  const snapshot = plainRecord(root.snapshot);
  return (
    plainRecord(root.projection) ??
    (snapshot === null ? null : plainRecord(snapshot.projection)) ??
    root
  );
}

function snapshotUserMessages(projection: Record<string, unknown>): Array<SnapshotMessage> {
  const messages: Array<SnapshotMessage> = [];
  for (const entry of listValue(projection, "messages")) {
    const message = plainRecord(entry);
    if (message?.role !== "user") continue;
    const text = message.text;
    if (typeof text !== "string") continue;
    messages.push({ id: stringValue(message, "id") ?? "", text });
  }
  return messages;
}

function snapshotUserMessageWith(
  projection: Record<string, unknown>,
  needle: string,
): SnapshotMessage | null {
  for (const message of snapshotUserMessages(projection)) {
    if (message.text.includes(needle)) return message;
  }
  for (const entry of listValue(projection, "turnItems")) {
    const item = plainRecord(entry);
    if (item?.type !== "user_message") continue;
    const text = item.text;
    if (typeof text === "string" && text.includes(needle)) {
      return { id: stringValue(item, "messageId") ?? "", text };
    }
  }
  return null;
}

function snapshotThreadShell(
  projection: Record<string, unknown>,
): { readonly settled: boolean; readonly projectId: string | null } | null {
  const thread = plainRecord(projection.thread);
  if (thread === null) return null;
  const override = thread.settledOverride;
  return {
    settled: typeof override === "string" ? override === "settled" : thread.settledAt != null,
    projectId: stringValue(thread, "projectId") ?? null,
  };
}

/** True when no run for `messageId` is still in a nonterminal status. */
function snapshotRunsTerminal(projection: Record<string, unknown>, messageId: string): boolean {
  for (const entry of listValue(projection, "runs")) {
    const run = plainRecord(entry);
    if (run?.userMessageId !== messageId) continue;
    const status = stringValue(run, "status") ?? "";
    if (NONTERMINAL_RUN_STATUSES.has(status)) return false;
  }
  return true;
}

async function pollFirstChunk(
  client: TreeClient,
  tag: string,
  payload: unknown,
  accept: (value: unknown) => boolean,
  deadlineMillis: number,
): Promise<unknown> {
  const deadline = Date.now() + deadlineMillis;
  let lastProblem = "no chunk yet";
  for (;;) {
    try {
      const value = await client.ws.firstChunk(tag, payload, WS_REQUEST_TIMEOUT_MS);
      if (accept(value)) return value;
      lastProblem = "chunk did not satisfy the check yet";
    } catch (error) {
      lastProblem = errorText(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`${client.label} ${tag}: timed out (${lastProblem})`);
    }
    await delay(POLL_INTERVAL_MS);
  }
}

async function pollSnapshotWithNeedle(
  client: TreeClient,
  tag: string,
  payload: unknown,
  needle: string,
  deadlineMillis: number,
): Promise<{ readonly projection: Record<string, unknown>; readonly message: SnapshotMessage }> {
  const value = await pollFirstChunk(
    client,
    tag,
    payload,
    (candidate) => {
      const projection = snapshotProjection(candidate);
      return projection !== null && snapshotUserMessageWith(projection, needle) !== null;
    },
    deadlineMillis,
  );
  const projection = snapshotProjection(value);
  if (projection === null) throw new Error(`${client.label} ${tag}: snapshot had no projection`);
  const message = snapshotUserMessageWith(projection, needle);
  if (message === null)
    throw new Error(`${client.label} ${tag}: needle message missing after poll`);
  return { projection, message };
}

/** Waits until the needle user message exists and its run is terminal. */
async function waitForNeedleRunTerminal(
  client: TreeClient,
  threadId: string,
  needle: string,
): Promise<void> {
  const deadline = Date.now() + 180_000;
  let lastProblem = "no terminal run yet";
  for (;;) {
    try {
      const value = await client.ws.firstChunk(
        "orchestration.subscribeThread",
        { threadId, acceptBoundedSnapshot: true },
        WS_REQUEST_TIMEOUT_MS,
      );
      const projection = snapshotProjection(value);
      const message = projection === null ? null : snapshotUserMessageWith(projection, needle);
      if (projection !== null && message !== null && snapshotRunsTerminal(projection, message.id)) {
        return;
      }
      lastProblem = message === null ? "needle message not visible yet" : "run still nonterminal";
    } catch (error) {
      lastProblem = errorText(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`thread ${threadId} needle run did not reach terminal (${lastProblem})`);
    }
    await delay(POLL_INTERVAL_MS);
  }
}

// orchestration commands over WS

async function sendUserMessage(client: TreeClient, threadId: string, text: string): Promise<void> {
  await client.ws.request("orchestration.dispatchCommand", {
    type: "message.dispatch",
    commandId: newId(),
    createdBy: "user",
    creationSource: "web",
    threadId,
    messageId: newId(),
    text,
    attachments: [],
    dispatchMode: { type: "start_immediately" },
  });
}

async function settleThread(client: TreeClient, threadId: string): Promise<void> {
  await client.ws.request("orchestration.dispatchCommand", {
    type: "thread.settle",
    commandId: newId(),
    threadId,
  });
}

async function enableLinkedEnvironments(client: TreeClient): Promise<void> {
  const settings = asRecord(
    await client.ws.request("server.updateSettings", {
      patch: { linkedEnvironmentsEnabled: true },
    }),
  );
  if (settings.linkedEnvironmentsEnabled !== true) {
    throw new Error(
      `${client.label}: linkedEnvironmentsEnabled did not stick after updateSettings`,
    );
  }
  record(
    `linked environments enabled (${client.label})`,
    true,
    "temporary settings only; linkedEnvironmentsEnabled=true",
  );
}

// CLI seeding (Replay), mirroring service/run.ts setupProjectAndThread

async function addProject(ctx: HarnessContext): Promise<string> {
  const added = checkCli(
    await ctx.cli(["project", "add", ctx.projectDir, "--title", "gpui-spike-tree"]),
    "tree project add",
  );
  const match = /Added project\s+(\S+)\s*\(/.exec(added.stdout + added.stderr);
  return match?.[1] ?? ctx.projectDir;
}

async function startReplayThread(
  ctx: HarnessContext,
  projectId: string,
  message: string,
  title: string,
  label: string,
): Promise<string> {
  const deadline = Date.now() + 90_000;
  let lastDetail = "";
  for (;;) {
    const result: CaptureResult = await ctx.cli(
      [
        "thread",
        "start",
        projectId,
        message,
        "--title",
        title,
        "--provider",
        REPLAY_INSTANCE,
        "--model",
        REPLAY_MODEL,
        "--wait",
        "--json",
      ],
      THREAD_TIMEOUT_MS,
    );
    if (result.code === 0) {
      const parsed = asRecord(extractJson(result.stdout));
      const threadId = stringField(parsed, "threadId");
      const status = typeof parsed.status === "string" ? parsed.status : "?";
      const reply = typeof parsed.reply === "string" ? parsed.reply : "";
      const ok = status === "completed" && reply.includes("fixture turn complete");
      record(label, ok, `thread=${threadId} status=${status} fixtureReply=${ok}`);
      if (!ok) throw new Error(`${label}: Replay thread did not complete cleanly`);
      return threadId;
    }
    lastDetail = redact(`${result.stderr}\n${result.stdout}`.trim().slice(0, 800));
    const retryable =
      lastDetail.includes("No model matches") ||
      lastDetail.includes(
        "Model multi-turn is not advertised by provider devReplay. Advertised models: default.",
      );
    if (!retryable || Date.now() > deadline) {
      throw new Error(`thread start failed (code ${result.code}): ${lastDetail}`);
    }
    logLine("thread start: Replay model not advertised yet, retrying");
    await delay(2_000);
  }
}

// suite membership seeding via node:sqlite (host server stopped)

interface SuiteMemberRow {
  readonly suiteId: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
}

function seedSuiteMembers(
  ctx: HarnessContext,
  suiteId: string,
  coordinatorId: string,
  rows: ReadonlyArray<SuiteMemberRow>,
): void {
  assertDisposableTempRoot(ctx.root);
  const dbPath = NodePath.join(ctx.baseDir, "userdata", "statev2.sqlite");
  const stat = NodeFS.lstatSync(dbPath);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error("statev2.sqlite is not a regular file");
  }
  const realRoot = NodeFS.realpathSync(ctx.root);
  const realDb = NodeFS.realpathSync(dbPath);
  if (!realDb.startsWith(`${realRoot}${NodePath.sep}`)) {
    throw new Error("statev2.sqlite resolves outside the disposable root");
  }
  const db = new NodeSqlite.DatabaseSync(dbPath);
  let inTransaction = false;
  try {
    const columns = db.prepare("PRAGMA table_info(suite_threads)").all() as Array<
      Record<string, unknown>
    >;
    const names = new Set(columns.map((column) => String(column.name)));
    for (const required of [
      "suite_id",
      "environment_id",
      "thread_id",
      "title",
      "source",
      "added_at",
    ]) {
      if (!names.has(required)) throw new Error(`suite_threads missing column ${required}`);
    }
    const suiteRow = db
      .prepare("SELECT coordinator_thread_id FROM suites WHERE suite_id = ?")
      .get(suiteId) as Record<string, unknown> | undefined;
    if (suiteRow?.coordinator_thread_id !== coordinatorId) {
      throw new Error("suites row does not name the seeded coordinator");
    }
    const existing = db
      .prepare("SELECT COUNT(*) AS n FROM suite_threads WHERE suite_id = ?")
      .get(suiteId) as Record<string, unknown> | undefined;
    if (Number(existing?.n ?? -1) !== 0) {
      throw new Error("suite_threads already has rows for this suite");
    }
    const insert = db.prepare(
      "INSERT INTO suite_threads (suite_id, environment_id, thread_id, title, source, added_at) VALUES (?, ?, ?, ?, 'adopted', ?)",
    );
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    const base = Date.now();
    rows.forEach((row, index) => {
      const result = insert.run(
        row.suiteId,
        row.environmentId,
        row.threadId,
        row.title,
        new Date(base + index).toISOString(),
      );
      if (result.changes !== 1) throw new Error("suite_threads insert did not land once");
    });
    db.exec("COMMIT");
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // already rolled back by the failed statement
      }
    }
    throw error;
  } finally {
    try {
      db.close();
    } catch {
      // already closed
    }
  }
  record(
    "suite membership seeded via node:sqlite",
    true,
    `rows=${rows.length} while host server stopped on verified disposable statev2.sqlite`,
  );
}

// fixture assembly

interface TreeFixture {
  readonly mainCtx: HarnessContext;
  readonly peerACtx: HarnessContext;
  readonly peerBCtx: HarnessContext;
  readonly mainPort: number;
  readonly mainProjectId: string;
  mainHandle: ServerHandle;
  readonly peerAHandle: ServerHandle;
  readonly peerBHandle: ServerHandle;
  mainClient: TreeClient;
  readonly peerAClient: TreeClient;
  readonly suiteId: string;
  readonly coordinatorId: string;
  readonly localId: string;
  readonly settledId: string;
  readonly linkedId: string;
  readonly offlineId: string;
  readonly maestroId: string;
  readonly linkedEnv: string;
  readonly offlineEnv: string;
  readonly treeJson: Record<string, string>;
}

async function peerLinkStatuses(client: TreeClient): Promise<Map<string, string>> {
  const parsed = asRecord(await client.ws.request("peerLinks.list", {}));
  const statuses = new Map<string, string>();
  for (const entry of listValue(parsed, "links")) {
    const link = plainRecord(entry);
    const env = link === null ? undefined : stringValue(link, "environmentId");
    const status = link === null ? undefined : stringValue(link, "status");
    if (env !== undefined && status !== undefined) statuses.set(env, status);
  }
  return statuses;
}

async function pollLinkStatus(
  client: TreeClient,
  environmentId: string,
  expected: string,
  deadlineMillis: number,
): Promise<string> {
  const deadline = Date.now() + deadlineMillis;
  let last = "absent";
  for (;;) {
    try {
      last = (await peerLinkStatuses(client)).get(environmentId) ?? "absent";
      if (last === expected) return last;
    } catch (error) {
      last = errorText(error);
    }
    if (Date.now() >= deadline) return last;
    await delay(POLL_INTERVAL_MS);
  }
}

async function buildFixture(
  contexts: {
    mainCtx: HarnessContext;
    peerACtx: HarnessContext;
    peerBCtx: HarnessContext;
  },
  actions: boolean,
): Promise<TreeFixture> {
  const { mainCtx, peerACtx, peerBCtx } = contexts;
  const mainPort = await freePort();
  const peerAPort = await freePort();
  const peerBPort = await freePort();
  const mainHandle = await mainCtx.startServer(mainPort);
  const peerAHandle = await peerACtx.startServer(peerAPort);
  const peerBHandle = await peerBCtx.startServer(peerBPort);
  record(
    "three disposable servers started",
    true,
    `main=${mainHandle.origin} env=${mainHandle.environmentId} peerA=${peerAHandle.origin} env=${peerAHandle.environmentId} peerB=${peerBHandle.origin} env=${peerBHandle.environmentId}`,
  );

  const mainClient = await connectTreeClient(mainCtx, mainHandle, "tree-main");
  const peerAClient = await connectTreeClient(peerACtx, peerAHandle, "tree-peer-a");
  const peerBClient = await connectTreeClient(peerBCtx, peerBHandle, "tree-peer-b");
  await enableLinkedEnvironments(mainClient);
  await enableLinkedEnvironments(peerAClient);
  await enableLinkedEnvironments(peerBClient);

  const peerAProject = await addProject(peerACtx);
  const linkedId = await startReplayThread(
    peerACtx,
    peerAProject,
    `${LINKED_NEEDLE} linked member seed`,
    "pk011 linked member",
    "seed linked member (peer A)",
  );
  const peerBProject = await addProject(peerBCtx);
  const offlineId = await startReplayThread(
    peerBCtx,
    peerBProject,
    "pk011 offline member seed",
    "pk011 offline member",
    "seed offline member (peer B)",
  );

  const mainProject = await addProject(mainCtx);
  const localId = await startReplayThread(
    mainCtx,
    mainProject,
    longLocalMessage(actions),
    "pk011 local active",
    "seed local active member (long message)",
  );
  const settledId = await startReplayThread(
    mainCtx,
    mainProject,
    "pk011 settled member seed",
    "pk011 local settled",
    "seed local settled member",
  );

  const suite = asRecord(
    await mainClient.ws.request("suites.create", {
      title: "PK-011 tree suite",
      goal: "gpui spike tree fixture",
      color: "blue",
      modelSelection: REPLAY_MODEL_SELECTION,
    }),
  );
  const suiteId = stringField(suite, "id");
  const coordinatorId = stringField(suite, "coordinatorThreadId");
  record("suite coordinator created", true, `suite=${suiteId} coordinator=${coordinatorId}`);

  const maestro = asRecord(
    await mainClient.ws.request("maestro.ensure", { modelSelection: REPLAY_MODEL_SELECTION }),
  );
  const maestroId = stringField(maestro, "threadId");
  if (stringField(maestro, "projectId") !== "maestro") {
    throw new Error("maestro.ensure did not return the maestro project");
  }
  record("maestro ensured", true, `maestro=${maestroId} project=maestro`);

  await sendUserMessage(mainClient, coordinatorId, `${COORDINATOR_NEEDLE} suite coordinator seed`);
  await sendUserMessage(mainClient, maestroId, `${MAESTRO_NEEDLE} maestro seed`);
  await waitForNeedleRunTerminal(mainClient, coordinatorId, COORDINATOR_NEEDLE);
  await waitForNeedleRunTerminal(mainClient, maestroId, MAESTRO_NEEDLE);
  record("coordinator and maestro needle runs terminal", true, "replay fixture turns completed");

  await settleThread(mainClient, settledId);
  await settleThread(mainClient, maestroId);
  record(
    "local settled member and maestro settled",
    true,
    `settled=${settledId} maestro=${maestroId}`,
  );

  const linkTo = async (
    peerCtx: HarnessContext,
    peerHandle: ServerHandle,
    label: string,
  ): Promise<void> => {
    // Explicit-URL linking only: PeerLinks picks answeringAt for a direct
    // address, while the picked-machine path (expectedEnvironmentId) refuses
    // own-loopback origins outright. Confirm the already verified disposable
    // peer identity first; no external address is ever handed to the link.
    const peerUrl = new URL(peerHandle.origin);
    if (
      peerUrl.protocol !== "http:" ||
      peerUrl.hostname !== "127.0.0.1" ||
      Number(peerUrl.port) !== peerHandle.port ||
      peerHandle.environmentId === mainHandle.environmentId
    ) {
      throw new Error(`refusing to link ${label}: peer origin is not the verified temp peer`);
    }
    const descriptor = await fetchJson(`${peerHandle.origin}/.well-known/kcode/environment`, {
      headers: { accept: "application/json" },
      timeoutMillis: 5_000,
    });
    if (descriptor.status !== 200) {
      throw new Error(`peer descriptor for ${label} answered HTTP ${descriptor.status}`);
    }
    const descriptorEnv = stringValue(asRecord(descriptor.json), "environmentId");
    if (descriptorEnv !== peerHandle.environmentId) {
      throw new Error(`peer descriptor for ${label} does not match its verified identity`);
    }
    const code = await peerCtx.createPairingCredential(label);
    // --actions needs full-access links: only a full-access link may hand a
    // client of the linking environment a pairing credential for the linked
    // one (peerLinks.pairClient), which the app driver relies on.
    const linkAccess = actions ? "full-access" : "auto";
    const linked = asRecord(
      await mainClient.ws.request("peerLinks.link", {
        url: peerHandle.origin,
        allowHttp: true,
        pairingCode: code,
        access: linkAccess,
      }),
    );
    const linkedUrls = listValue(linked, "urls").filter(
      (entry): entry is string => typeof entry === "string",
    );
    if (
      stringField(linked, "environmentId") !== peerHandle.environmentId ||
      !linkedUrls.includes(peerHandle.origin)
    ) {
      throw new Error(`peerLinks.link answered as another environment (${label})`);
    }
    record(
      `main linked to ${label}`,
      true,
      `env=${peerHandle.environmentId} identityConfirmedBeforeLink=1 access=${linkAccess}`,
    );
  };
  await linkTo(peerACtx, peerAHandle, "tree-link-a");
  await linkTo(peerBCtx, peerBHandle, "tree-link-b");

  const linkedStatus = await pollLinkStatus(
    mainClient,
    peerAHandle.environmentId,
    "reachable",
    60_000,
  );
  const offlineStatusUp = await pollLinkStatus(
    mainClient,
    peerBHandle.environmentId,
    "reachable",
    60_000,
  );
  record(
    "both links reachable before peer stop",
    linkedStatus === "reachable" && offlineStatusUp === "reachable",
    `linked=${linkedStatus} offlinePeer=${offlineStatusUp}`,
  );
  if (linkedStatus !== "reachable" || offlineStatusUp !== "reachable") {
    throw new Error("peer links did not both reach reachable");
  }

  await peerBCtx.stopServer(peerBHandle);
  record("offline peer stopped after linking", true, `env=${peerBHandle.environmentId}`);

  await mainCtx.stopServer(mainHandle);
  let mainDown = false;
  try {
    await fetchJson(`${mainHandle.origin}/.well-known/kcode/environment`, { timeoutMillis: 2_000 });
  } catch {
    mainDown = true;
  }
  record("host stopped before membership seeding", mainDown, "descriptor no longer answers");
  if (!mainDown)
    throw new Error("host server still answers after stopServer; refusing sqlite writes");

  seedSuiteMembers(mainCtx, suiteId, coordinatorId, [
    {
      suiteId,
      environmentId: mainHandle.environmentId,
      threadId: localId,
      title: "PK-011 local active",
    },
    {
      suiteId,
      environmentId: mainHandle.environmentId,
      threadId: settledId,
      title: "PK-011 local settled",
    },
    {
      suiteId,
      environmentId: peerAHandle.environmentId,
      threadId: linkedId,
      title: "PK-011 linked member",
    },
    {
      suiteId,
      environmentId: peerBHandle.environmentId,
      threadId: offlineId,
      title: "PK-011 offline member",
    },
  ]);

  const restartedHandle = await mainCtx.startServer(mainPort);
  record(
    "host restarted on same port and environment",
    restartedHandle.environmentId === mainHandle.environmentId &&
      restartedHandle.origin === mainHandle.origin,
    `pid=${restartedHandle.pid} origin=${restartedHandle.origin} env=${restartedHandle.environmentId}`,
  );
  if (restartedHandle.environmentId !== mainHandle.environmentId) {
    throw new Error("host restart changed environmentId");
  }
  await withTimeout(mainClient.ws.close(), 5_000);
  openClients.delete(mainClient.ws);
  const restartedClient = await connectTreeClient(mainCtx, restartedHandle, "tree-main-restarted");

  const treeJson: Record<string, string> = {
    suiteId,
    coordinatorId,
    localId,
    linkedId,
    linkedEnv: peerAHandle.environmentId,
    offlineId,
    offlineEnv: peerBHandle.environmentId,
    settledId,
    maestroId,
    coordinatorNeedle: COORDINATOR_NEEDLE,
    localNeedle: LOCAL_NEEDLE,
    linkedNeedle: LINKED_NEEDLE,
    maestroNeedle: MAESTRO_NEEDLE,
  };

  return {
    mainCtx,
    peerACtx,
    peerBCtx,
    mainPort,
    mainProjectId: mainProject,
    mainHandle: restartedHandle,
    peerAHandle,
    peerBHandle,
    mainClient: restartedClient,
    peerAClient,
    suiteId,
    coordinatorId,
    localId,
    settledId,
    linkedId,
    offlineId,
    maestroId,
    linkedEnv: peerAHandle.environmentId,
    offlineEnv: peerBHandle.environmentId,
    treeJson,
  };
}

// WS validation of the seeded fixture (runs in both modes)

async function validateFixture(fx: TreeFixture): Promise<void> {
  const suiteValue = await pollFirstChunk(
    fx.mainClient,
    "suites.subscribe",
    {},
    (candidate) => {
      const root = plainRecord(candidate);
      return (
        root !== null &&
        listValue(root, "suites").some((entry) => plainRecord(entry)?.id === fx.suiteId)
      );
    },
    60_000,
  );
  const suiteRoot = asRecord(suiteValue);
  const suite = listValue(suiteRoot, "suites")
    .map((entry) => plainRecord(entry))
    .find((entry) => entry?.id === fx.suiteId);
  if (suite === undefined || suite === null)
    throw new Error("suites.subscribe lost the seeded suite");
  const members = listValue(suite, "members").flatMap((entry) => {
    const member = plainRecord(entry);
    return member === null ? [] : [member];
  });
  const memberByKey = new Map(
    members.map((member) => [
      `${stringValue(member, "environmentId") ?? ""}:${stringValue(member, "threadId") ?? ""}`,
      member,
    ]),
  );
  const hostEnv = fx.mainHandle.environmentId;
  const expectMember = (
    env: string,
    threadId: string,
    label: string,
  ): Record<string, unknown> | null => {
    const member = memberByKey.get(`${env}:${threadId}`) ?? null;
    record(`suite member present: ${label}`, member !== null, `env=${env} thread=${threadId}`);
    return member;
  };
  expectMember(hostEnv, fx.localId, "local active");
  const settledMember = expectMember(hostEnv, fx.settledId, "local settled");
  expectMember(fx.linkedEnv, fx.linkedId, "linked");
  expectMember(fx.offlineEnv, fx.offlineId, "offline");
  record(
    "suite coordinator on host",
    suite.coordinatorThreadId === fx.coordinatorId,
    `coordinator=${String(suite.coordinatorThreadId)}`,
  );
  record(
    "settled member reads settled in suites snapshot",
    settledMember?.settled === true,
    `settled=${String(settledMember?.settled)}`,
  );

  const offlineStatus = await pollLinkStatus(fx.mainClient, fx.offlineEnv, "unreachable", 90_000);
  record(
    "offline link reports unreachable",
    offlineStatus === "unreachable",
    `status=${offlineStatus}`,
  );

  const localNeedleCheck = async (
    threadId: string,
    needle: string,
    label: string,
  ): Promise<Record<string, unknown>> => {
    const { projection, message } = await pollSnapshotWithNeedle(
      fx.mainClient,
      "orchestration.subscribeThread",
      { threadId, acceptBoundedSnapshot: true },
      needle,
      120_000,
    );
    record(
      label,
      message.text.includes(needle),
      `thread=${threadId} messageChars=${message.text.length}`,
    );
    return projection;
  };
  await localNeedleCheck(fx.coordinatorId, COORDINATOR_NEEDLE, "coordinator needle visible");
  const maestroProjection = await localNeedleCheck(
    fx.maestroId,
    MAESTRO_NEEDLE,
    "maestro needle visible",
  );
  const maestroShell = snapshotThreadShell(maestroProjection);
  record(
    "maestro lives in maestro project and reads settled",
    maestroShell?.projectId === "maestro" && maestroShell.settled === true,
    `project=${String(maestroShell?.projectId)} settled=${String(maestroShell?.settled)}`,
  );
  const settledProjection = await localNeedleCheck(
    fx.settledId,
    "pk011 settled member seed",
    "settled member visible",
  );
  const settledShell = snapshotThreadShell(settledProjection);
  record(
    "settled member shell is settled",
    settledShell?.settled === true,
    `settled=${String(settledShell?.settled)}`,
  );

  const { projection: localProjection, message: localMessage } = await pollSnapshotWithNeedle(
    fx.mainClient,
    "orchestration.subscribeThread",
    { threadId: fx.localId, acceptBoundedSnapshot: true },
    LOCAL_NEEDLE,
    120_000,
  );
  const lineCount = localMessage.text.split("\n").filter((line) => line.trim().length > 0).length;
  record(
    "local active long message seeded",
    localMessage.text.startsWith(LOCAL_NEEDLE) && lineCount >= LOCAL_LONG_LINE_COUNT,
    `lines=${lineCount} needleIsShortPrefix=${localMessage.text.startsWith(LOCAL_NEEDLE)}`,
  );
  const localShell = snapshotThreadShell(localProjection);
  record(
    "local active member is not settled",
    localShell?.settled === false,
    `settled=${String(localShell?.settled)}`,
  );

  const relay = await pollSnapshotWithNeedle(
    fx.mainClient,
    "peerLinks.subscribeThread",
    { environmentId: fx.linkedEnv, threadId: fx.linkedId },
    LINKED_NEEDLE,
    120_000,
  );
  record(
    "linked needle visible through peerLinks.subscribeThread",
    relay.message.text.includes(LINKED_NEEDLE),
    `env=${fx.linkedEnv} thread=${fx.linkedId}`,
  );

  // The offline relay must not open while its peer is stopped. Diagnostic
  // only: the required proof is the suite row plus the unreachable status.
  // Short probe window: the firstChunk timer interrupts on expiry, so a
  // slow server-side relay failure does not burn its whole timeout here.
  let offlineRelayOpened = false;
  try {
    await fx.mainClient.ws.firstChunk(
      "peerLinks.subscribeThread",
      { environmentId: fx.offlineEnv, threadId: fx.offlineId },
      OFFLINE_RELAY_PROBE_TIMEOUT_MS,
    );
    offlineRelayOpened = true;
  } catch {
    offlineRelayOpened = false;
  }
  record(
    "offline relay stays closed while peer stopped",
    !offlineRelayOpened,
    `opened=${offlineRelayOpened} within ${OFFLINE_RELAY_PROBE_TIMEOUT_MS}ms (diagnostic; unreachable status above is the proof)`,
    false,
  );
}

// app mode: spawn the GPUI binary, post the linked followup at READY

interface LinePump {
  readonly flush: () => void;
}

function pumpLines(
  stream: NodeJS.ReadableStream | null,
  onLine: (line: string) => void,
  onOverflow: () => void,
): LinePump {
  const decoder = new NodeStringDecoder.StringDecoder("utf8");
  let buffer = "";
  let failed = false;
  const emit = (raw: string): void => {
    onLine(raw.replace(/\r?\n$/, ""));
  };
  const refuse = (): void => {
    failed = true;
    buffer = "";
    onOverflow();
  };
  stream?.on("data", (chunk: Buffer) => {
    if (failed) return;
    buffer += decoder.write(chunk);
    if (buffer.length > MAX_STREAMED_LINE_CHARS && !buffer.includes("\n")) {
      refuse();
      return;
    }
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex + 1);
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > MAX_STREAMED_LINE_CHARS) {
        refuse();
        return;
      }
      emit(line);
      newlineIndex = buffer.indexOf("\n");
    }
  });
  return {
    flush: () => {
      const tail = buffer + decoder.end();
      buffer = "";
      if (tail.length > 0 && !failed) emit(tail);
    },
  };
}

/** The app log tail must carry no credential shape (diagnostic record only). */
function checkGpuiLogCredentialClean(root: string): void {
  const gpuiLogPath = NodePath.join(
    root,
    "Library",
    "Application Support",
    "KCode GPUI",
    "gpui.log",
  );
  try {
    const stat = NodeFS.lstatSync(gpuiLogPath);
    if (stat.isFile() && !stat.isSymbolicLink()) {
      const size = stat.size;
      const start = Math.max(0, size - 1_000_000);
      const fd = NodeFS.openSync(gpuiLogPath, "r");
      try {
        const buffer = Buffer.alloc(size - start);
        NodeFS.readSync(fd, buffer, 0, buffer.length, start);
        const text = buffer.toString("utf8");
        record(
          "gpui.log credential-clean",
          redact(text) === text,
          redact(text) === text
            ? "no credential shape in app log tail"
            : "credential shape in app log tail",
        );
      } finally {
        NodeFS.closeSync(fd);
      }
    } else {
      record(
        "gpui.log credential-clean",
        false,
        "gpui.log is not a regular non-symlink file",
        false,
      );
    }
  } catch {
    record("gpui.log credential-clean", false, "gpui.log absent (diagnostic only)", false);
  }
}

async function runApp(
  fx: TreeFixture,
  binaryPath: string,
  appearance: "--dark" | "--light",
): Promise<void> {
  const grant = rememberSecret(await fx.mainCtx.createPairingCredential("gpui-spike-tree-app"));
  const childEnv: NodeJS.ProcessEnv = { ...fx.mainCtx.env };
  childEnv.HOME = fx.mainCtx.root;
  childEnv.SPIKE_ORIGIN = fx.mainHandle.origin;
  childEnv.SPIKE_ENVIRONMENT_ID = fx.mainHandle.environmentId;
  childEnv.SPIKE_GRANT = grant;
  childEnv.SPIKE_THREAD_ID = fx.localId;
  childEnv.SPIKE_TREE_JSON = JSON.stringify(fx.treeJson);

  const child = NodeChildProcess.spawn(binaryPath, ["--poc-tree-smoke", appearance], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exitPromise = trackChild(child);
  let readySeen = false;
  let followupPosted = false;
  let followupPromise: Promise<void> | null = null;
  let secretSeen = false;
  let streamFailed = false;

  const safeStopChild = (): void => {
    void stopChild(child).catch(() => undefined);
  };

  const postFollowup = async (): Promise<void> => {
    try {
      await sendUserMessage(fx.peerAClient, fx.linkedId, FOLLOWUP_TEXT);
      followupPosted = true;
      record(
        "linked followup posted after TREE_STREAM_READY",
        true,
        `thread=${fx.linkedId} text=${FOLLOWUP_TEXT}`,
      );
    } catch (error) {
      record("linked followup posted after TREE_STREAM_READY", false, errorText(error));
      safeStopChild();
    }
  };

  const handleStdoutLine = (line: string): void => {
    if (redact(line) !== line) secretSeen = true;
    process.stdout.write(`${redact(line)}\n`);
    if (!readySeen && line === READY_LINE) {
      readySeen = true;
      logLine("tree smoke: TREE_STREAM_READY observed; posting linked followup on peer");
      followupPromise = postFollowup();
    }
  };
  const handleStderrLine = (line: string): void => {
    if (redact(line) !== line) secretSeen = true;
    if (line.trim().length > 0) process.stderr.write(`${redact(line)}\n`);
  };

  const onOverflow = (): void => {
    streamFailed = true;
    safeStopChild();
  };
  const stdoutPump = pumpLines(child.stdout, handleStdoutLine, onOverflow);
  const stderrPump = pumpLines(child.stderr, handleStderrLine, onOverflow);
  // Exit can fire before the pipes drain, so a READY line may still be in
  // flight; wait (bounded) for both streams to end before flushing tails.
  const streamsClosed = new Promise<void>((resolve) => {
    let settled = false;
    let endedStreams = 0;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const streamEnded = (): void => {
      endedStreams += 1;
      if (endedStreams >= 2) finish();
    };
    if (child.stdout) child.stdout.once("end", streamEnded);
    else endedStreams += 1;
    if (child.stderr) child.stderr.once("end", streamEnded);
    else endedStreams += 1;
    child.once("close", finish);
    child.once("error", finish);
  });

  const raced = await Promise.race([
    exitPromise.then((value) => ({ kind: "exit" as const, value })),
    delay(CHILD_TIMEOUT_MS).then(() => ({ kind: "timeout" as const, value: null })),
  ]);
  let info: Awaited<typeof exitPromise>;
  if (raced.kind === "timeout") {
    record(
      "tree smoke lifetime",
      false,
      `exceeded ${CHILD_TIMEOUT_MS}ms; stopping captured pid ${child.pid ?? "?"}`,
    );
    info = (await stopChild(child)) ?? { code: null, signal: "SIGKILL" };
  } else {
    info = raced.value as Awaited<typeof exitPromise>;
  }
  await withTimeout(streamsClosed, 5_000);
  stdoutPump.flush();
  stderrPump.flush();
  if (followupPromise !== null) await withTimeout(followupPromise, 60_000);

  record("tree smoke READY line observed", readySeen, `ready=${readySeen}`);
  record("tree smoke exit", info.code === 0, `code=${info.code} signal=${info.signal}`);
  record("tree smoke followup posted", followupPosted, `posted=${followupPosted}`);
  record(
    "tree smoke output credential-clean",
    !secretSeen && !streamFailed,
    secretSeen
      ? "redaction altered child output"
      : "no known secret or credential shape in child output",
  );

  // A nonzero exit, or a followup that was never posted, means the relay
  // polls below cannot succeed: fail both required checks now instead of
  // burning their full deadlines polling for a message that cannot exist.
  const followupSkipReason =
    info.code !== 0
      ? `child exited code=${info.code} signal=${info.signal}`
      : !followupPosted
        ? "linked followup was not posted"
        : null;
  if (followupSkipReason !== null) {
    record(
      "live linked followup observed through relay",
      false,
      `${followupSkipReason}; relay poll not run`,
    );
    record(
      "live linked followup observed on peer",
      false,
      `${followupSkipReason}; peer poll not run`,
    );
  } else {
    const relayFollowup = await pollSnapshotWithNeedle(
      fx.mainClient,
      "peerLinks.subscribeThread",
      { environmentId: fx.linkedEnv, threadId: fx.linkedId },
      FOLLOWUP_TEXT,
      90_000,
    ).catch((error: unknown) => {
      record("live linked followup observed through relay", false, errorText(error));
      return null;
    });
    if (relayFollowup !== null) {
      record(
        "live linked followup observed through relay",
        relayFollowup.message.text === FOLLOWUP_TEXT,
        `env=${fx.linkedEnv} thread=${fx.linkedId}`,
      );
    }
    const directFollowup = await pollSnapshotWithNeedle(
      fx.peerAClient,
      "orchestration.subscribeThread",
      { threadId: fx.linkedId, acceptBoundedSnapshot: true },
      FOLLOWUP_TEXT,
      90_000,
    ).catch((error: unknown) => {
      record("live linked followup observed on peer", false, errorText(error));
      return null;
    });
    if (directFollowup !== null) {
      record(
        "live linked followup observed on peer",
        directFollowup.message.text === FOLLOWUP_TEXT,
        `thread=${fx.linkedId}`,
      );
    }
  }

  checkGpuiLogCredentialClean(fx.mainCtx.root);

  if (followupSkipReason !== null) {
    throw new Error(
      `tree smoke failed promptly: ${followupSkipReason} (ready=${readySeen} posted=${followupPosted})`,
    );
  }
}

// app mode --actions: scoped grant, preflight, and the PK-012 parent oracle

/** Mints a pairing credential carrying the full standard scope set (access:write included). */
async function mintScopedPairingCredential(ctx: HarnessContext, label: string): Promise<string> {
  const args = ["auth", "pairing", "create", "--json", "--label", label];
  for (const scope of ACTION_APP_SCOPES) args.push("--scope", scope);
  const result = checkCli(await ctx.cli(args), `pairing create ${label}`);
  const parsed = asRecord(extractJson(result.stdout));
  return rememberSecret(stringField(parsed, "credential"));
}

function catalogModels(config: Record<string, unknown>): Array<Record<string, unknown>> {
  for (const entry of listValue(config, "providers")) {
    const provider = plainRecord(entry);
    if (provider?.instanceId !== REPLAY_INSTANCE) continue;
    return listValue(provider, "models")
      .map((model) => plainRecord(model))
      .filter((model): model is Record<string, unknown> => model !== null);
  }
  return [];
}

async function pollCatalog(
  client: TreeClient,
  expectedEnvironmentId: string,
  label: string,
): Promise<Array<Record<string, unknown>>> {
  const deadline = Date.now() + 90_000;
  let lastProblem = "no config yet";
  for (;;) {
    try {
      const config = asRecord(await client.ws.request("server.getConfig", {}));
      const environment = plainRecord(config.environment);
      const environmentId =
        environment === null ? undefined : stringValue(environment, "environmentId");
      const models = catalogModels(config);
      const slugs = new Set(
        models.map((model) => stringValue(model, "slug")).filter((slug) => slug !== undefined),
      );
      const identityOk = environmentId === expectedEnvironmentId;
      const catalogOk = ACTION_REQUIRED_MODELS.every((model) => slugs.has(model));
      if (identityOk && catalogOk) return models;
      lastProblem = `identityOk=${identityOk} catalogOk=${catalogOk} models=${models.length}`;
    } catch (error) {
      lastProblem = errorText(error);
    }
    if (Date.now() >= deadline) {
      throw new Error(`actions preflight ${label}: getConfig never settled (${lastProblem})`);
    }
    await delay(POLL_INTERVAL_MS);
  }
}

/**
 * Actions-only preflight (also in --fixture-only mode): verified identity and
 * Replay catalog, full-access peerLinks.pairClient, access:write probe session.
 * With effort, also seeds gpuiReplay before any app spawn.
 */
async function verifyActionsPreflight(fx: TreeFixture, effort: boolean): Promise<void> {
  const mainModels = await pollCatalog(fx.mainClient, fx.mainHandle.environmentId, "main");
  record(
    "actions preflight: main identity and Replay catalog via server.getConfig",
    mainModels.length >= ACTION_REQUIRED_MODELS.length,
    `models=${mainModels
      .map((model) => stringValue(model, "slug") ?? "?")
      .sort()
      .join(",")}`,
  );
  const peerModels = await pollCatalog(fx.peerAClient, fx.peerAHandle.environmentId, "peer-a");
  record(
    "actions preflight: peer-a identity and Replay catalog via server.getConfig",
    peerModels.length >= ACTION_REQUIRED_MODELS.length,
    `models=${peerModels
      .map((model) => stringValue(model, "slug") ?? "?")
      .sort()
      .join(",")}`,
  );

  // The Replay catalog carries no reasoning/effort option descriptor of its
  // own; this is diagnostic only. Effort proof needs a separate isolated
  // catalog fixture — never a paid provider.
  let effortDescriptors = 0;
  for (const model of mainModels) {
    const capabilities = plainRecord(model.capabilities);
    const descriptors = capabilities === null ? [] : listValue(capabilities, "optionDescriptors");
    for (const entry of descriptors) {
      const descriptor = plainRecord(entry);
      const id = descriptor === null ? undefined : stringValue(descriptor, "id");
      if (descriptor?.role === "reasoning" || (id !== undefined && /effort|thought/i.test(id))) {
        effortDescriptors += 1;
      }
    }
  }
  record(
    "actions preflight: Replay effort descriptor in catalog (diagnostic)",
    effortDescriptors > 0,
    `effortDescriptors=${effortDescriptors} (absent is expected for Replay; separate proof required)`,
    false,
  );

  const pairResult = asRecord(
    await fx.mainClient.ws.request("peerLinks.pairClient", { environmentId: fx.linkedEnv }),
  );
  if (typeof pairResult.credential === "string") rememberSecret(pairResult.credential);
  const pairUrls = listValue(pairResult, "urls").filter(
    (entry): entry is string => typeof entry === "string",
  );
  const pairOk =
    pairResult.type === "credential" &&
    pairResult.environmentId === fx.linkedEnv &&
    pairUrls.includes(fx.peerAHandle.origin);
  record(
    "actions preflight: peerLinks.pairClient mints for the linked environment",
    pairOk,
    pairOk
      ? `type=credential urls=${pairUrls.length} identityConfirmed=1`
      : `type=${String(pairResult.type)} reason=${String(pairResult.reason)}`,
  );
  if (!pairOk)
    throw new Error("peerLinks.pairClient did not mint a credential for the linked peer");

  const probe = await connectExchangedClient(
    fx.mainHandle.origin,
    await mintScopedPairingCredential(fx.mainCtx, "gpui-spike-actions-probe"),
    "gpui-spike-actions-probe",
  );
  const session = await fetchJson(`${fx.mainHandle.origin}/api/auth/session`, {
    headers: bearer(probe.token),
  });
  const sessionRecord = asRecord(session.json);
  const granted = [
    ...listValue(sessionRecord, "permissions"),
    ...listValue(sessionRecord, "scopes"),
  ].filter((entry): entry is string => typeof entry === "string");
  const scopeOk =
    session.status === 200 &&
    sessionRecord.authenticated === true &&
    granted.includes("access:write") &&
    granted.includes("orchestration:operate");
  record(
    "actions preflight: app scope list exchanges into an access:write session",
    scopeOk,
    `authenticated=${String(sessionRecord.authenticated)} granted=${granted.length}`,
  );
  if (!scopeOk) throw new Error("app scope list did not yield an access:write session");

  if (effort) {
    const { seedEffort } = await import("./effort.ts");
    await seedEffort(fx.mainCtx, fx.mainClient);
  }
}

async function runActionsApp(
  fx: TreeFixture,
  binaryPath: string,
  appearance: "--dark" | "--light",
  effort: boolean,
): Promise<void> {
  const grant = rememberSecret(
    await mintScopedPairingCredential(fx.mainCtx, "gpui-spike-actions-app"),
  );
  const childEnv: NodeJS.ProcessEnv = { ...fx.mainCtx.env };
  childEnv.HOME = fx.mainCtx.root;
  childEnv.SPIKE_ORIGIN = fx.mainHandle.origin;
  childEnv.SPIKE_ENVIRONMENT_ID = fx.mainHandle.environmentId;
  childEnv.SPIKE_GRANT = grant;
  childEnv.SPIKE_THREAD_ID = fx.localId;
  childEnv.SPIKE_TREE_JSON = JSON.stringify(fx.treeJson);
  childEnv.SPIKE_ACTIONS = "1";
  if (effort) childEnv.SPIKE_EFFORT = "1";

  const child = NodeChildProcess.spawn(binaryPath, ["--poc-tree-smoke", appearance], {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exitPromise = trackChild(child);
  const queue = new ActionEventQueue();
  const markers = new ActionMarkerRelease(fx.mainCtx.root);
  let secretSeen = false;
  let streamFailed = false;
  let malformed = false;
  let readyCount = 0;
  let passCount = 0;
  let lastStageObservedAt = Date.now();
  const seenReady = new Set<ActionStage>();

  const safeStopChild = (): void => {
    void stopChild(child).catch(() => undefined);
  };

  const oracleSettled = runActionsOracle({
    mainClient: fx.mainClient,
    peerAClient: fx.peerAClient,
    localThreadId: fx.localId,
    linkedThreadId: fx.linkedId,
    mainProjectId: fx.mainProjectId,
    baselineThreadIds: new Set([
      fx.coordinatorId,
      fx.localId,
      fx.settledId,
      fx.maestroId,
      fx.linkedId,
      fx.offlineId,
    ]),
    queue,
    markers,
    effort,
    stopPeerA: async () => {
      const pid = fx.peerAHandle.pid;
      await fx.peerACtx.stopServer(fx.peerAHandle);
      return pid;
    },
  }).then(
    (result) => ({ ok: true as const, result }),
    (error: unknown) => ({ ok: false as const, error }),
  );

  const handleStdoutLine = (line: string): void => {
    if (redact(line) !== line) secretSeen = true;
    process.stdout.write(`${redact(line)}\n`);
    const parsed = parseActionLine(line);
    if (parsed === "malformed") {
      malformed = true;
      record("actions child line shape", false, "ACTION_READY line was not exact");
      queue.fail(new Error("child printed a malformed ACTION_READY line"));
      safeStopChild();
      return;
    }
    if (parsed === null) return;
    if (parsed.kind === "pass") {
      passCount += 1;
      queue.push(parsed);
      return;
    }
    readyCount += 1;
    if (seenReady.has(parsed.stage)) {
      record("actions child stage uniqueness", false, `stage=${parsed.stage} printed twice`);
      queue.fail(new Error(`child printed ACTION_READY ${parsed.stage} twice`));
      safeStopChild();
      return;
    }
    seenReady.add(parsed.stage);
    lastStageObservedAt = Date.now();
    queue.push(parsed);
  };
  const handleStderrLine = (line: string): void => {
    if (redact(line) !== line) secretSeen = true;
    if (line.trim().length > 0) process.stderr.write(`${redact(line)}\n`);
  };

  const onOverflow = (): void => {
    streamFailed = true;
    queue.fail(new Error("child output line exceeded the size bound"));
    safeStopChild();
  };
  const stdoutPump = pumpLines(child.stdout, handleStdoutLine, onOverflow);
  const stderrPump = pumpLines(child.stderr, handleStderrLine, onOverflow);
  const streamsClosed = new Promise<void>((resolve) => {
    let settled = false;
    let endedStreams = 0;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const streamEnded = (): void => {
      endedStreams += 1;
      if (endedStreams >= 2) finish();
    };
    if (child.stdout) child.stdout.once("end", streamEnded);
    else endedStreams += 1;
    if (child.stderr) child.stderr.once("end", streamEnded);
    else endedStreams += 1;
    child.once("close", finish);
    child.once("error", finish);
  });

  const raced = await Promise.race([
    exitPromise.then((value) => ({ kind: "exit" as const, value })),
    delay(CHILD_TIMEOUT_MS).then(() => ({ kind: "timeout" as const, value: null })),
    oracleSettled.then((value) => ({ kind: "oracle" as const, value })),
  ]);
  let info: Awaited<typeof exitPromise>;
  if (raced.kind === "timeout") {
    record(
      "actions child lifetime",
      false,
      `exceeded ${CHILD_TIMEOUT_MS}ms; stopping captured pid ${child.pid ?? "?"}`,
    );
    info = (await stopChild(child)) ?? { code: null, signal: "SIGKILL" };
  } else if (raced.kind === "oracle") {
    // The oracle failed (or finished) while the child still runs: abort the
    // child by its tracked pid instead of waiting out the lifetime cap.
    if (!raced.value.ok) safeStopChild();
    const exited = await withTimeout(exitPromise, 30_000);
    info = exited ?? (await stopChild(child)) ?? { code: null, signal: "SIGKILL" };
  } else {
    info = raced.value as Awaited<typeof exitPromise>;
  }
  // Exit can fire before the pipes drain, so an ACTION_PASS may still be in
  // flight (same order as runApp): drain both streams and flush tails before
  // testing passCount or failing the queue.
  const streamsDrained = (await withTimeout(streamsClosed, 5_000)) !== null;
  stdoutPump.flush();
  stderrPump.flush();
  if (passCount === 0) {
    const diagnostics =
      `msSinceLastStage=${Date.now() - lastStageObservedAt} exitCode=${info.code} ` +
      `signal=${info.signal} streamsDrained=${streamsDrained}`;
    record("actions child no-pass diagnostics", false, diagnostics, false);
    queue.fail(new Error(`child exited (${diagnostics}) before ACTION_PASS`));
  }
  const oracle = await withTimeout(oracleSettled, 90_000);

  record(
    "actions oracle completed",
    oracle !== null && oracle.ok,
    oracle === null
      ? "oracle did not settle within 90s of child exit"
      : oracle.ok
        ? `stages=${oracle.result.seenStages.length} pass=${oracle.result.passSeen}`
        : errorText(oracle.error),
  );
  record(
    "actions child line counts",
    readyCount === ACTION_STAGES.length && passCount === 1 && !malformed,
    `ready=${readyCount} pass=${passCount} malformed=${malformed}`,
  );
  record("actions child exit", info.code === 0, `code=${info.code} signal=${info.signal}`);
  record(
    "actions child output credential-clean",
    !secretSeen && !streamFailed,
    secretSeen
      ? "redaction altered child output"
      : "no known secret or credential shape in child output",
  );
  checkGpuiLogCredentialClean(fx.mainCtx.root);

  if (
    oracle === null ||
    !oracle.ok ||
    info.code !== 0 ||
    readyCount !== ACTION_STAGES.length ||
    passCount !== 1 ||
    malformed
  ) {
    throw new Error(
      `actions smoke failed (ready=${readyCount} pass=${passCount} exit=${info.code} oracleOk=${oracle?.ok === true})`,
    );
  }
}

// cleanup: every context, even on error (run.ts cleanup stops all children
// globally on the first call, so later roots are removed explicitly)

const activeContexts: Array<HarnessContext> = [];

async function ensureContextCleaned(ctx: HarnessContext): Promise<void> {
  try {
    await ctx.cleanup();
  } catch (error) {
    logLine(`tree cleanup note: ${errorText(error)}`);
  }
  try {
    if (NodeFS.existsSync(ctx.root)) {
      assertDisposableTempRoot(ctx.root);
      NodeFS.rmSync(ctx.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  } catch (error) {
    logLine(`tree cleanup note: root removal failed: ${errorText(error)}`);
    throw error;
  }
}

async function cleanupAll(): Promise<boolean> {
  let ok = true;
  for (const client of openClients) {
    try {
      await client.close();
    } catch {
      // socket already gone after server stop
    }
    openClients.delete(client);
  }
  try {
    await stopAllChildren();
  } catch (error) {
    ok = false;
    logLine(`tree cleanup note: ${errorText(error)}`);
  }
  for (const ctx of activeContexts) {
    try {
      await ensureContextCleaned(ctx);
    } catch {
      ok = false;
    }
  }
  return ok;
}

let signalExitCode = 0;
async function shutdownFromSignal(signal: string): Promise<void> {
  signalExitCode = signal === "SIGINT" ? 130 : 143;
  console.error(redact(`tree harness received ${signal}; stopping spawned children`));
  try {
    await cleanupAll();
  } catch (error) {
    console.error(redact(`cleanup failed: ${errorText(error)}`));
  } finally {
    process.exit(signalExitCode);
  }
}

// entry point

interface TreeArgs {
  readonly fixtureOnly: boolean;
  readonly actions: boolean;
  readonly effort: boolean;
  readonly binaryPath?: string | undefined;
  readonly appearance?: "--dark" | "--light" | undefined;
}

function parseArgs(argv: ReadonlyArray<string>): TreeArgs {
  let fixtureOnly = false;
  let actions = false;
  let effort = false;
  let binaryPath: string | undefined;
  let appearance: "--dark" | "--light" | undefined;
  for (const arg of argv) {
    if (arg === "--fixture-only") {
      if (fixtureOnly) throw new Error("duplicate --fixture-only");
      fixtureOnly = true;
    } else if (arg === "--actions") {
      if (actions) throw new Error("duplicate --actions");
      actions = true;
    } else if (arg === "--effort") {
      if (effort) throw new Error("duplicate --effort");
      effort = true;
    } else if (arg === "--dark" || arg === "--light") {
      if (appearance !== undefined) throw new Error("pass only one of --dark/--light");
      appearance = arg;
    } else if (arg.startsWith("-")) {
      throw new Error(
        "unknown flag (only --dark, --light, --fixture-only, --actions, --effort are accepted)",
      );
    } else if (binaryPath === undefined) {
      binaryPath = arg;
    } else {
      throw new Error("unexpected extra argument");
    }
  }
  if (fixtureOnly && appearance !== undefined) {
    throw new Error("--fixture-only takes no appearance flag");
  }
  if (effort && !actions) throw new Error("--effort requires --actions");
  return { fixtureOnly, actions, effort, binaryPath, appearance };
}

function requireExecutable(binaryPath: string | undefined): string {
  if (binaryPath === undefined || binaryPath.length === 0) {
    throw new Error("missing GPUI executable path");
  }
  if (!NodePath.isAbsolute(binaryPath)) {
    throw new Error("GPUI executable path must be absolute");
  }
  let stat: NodeFS.Stats;
  try {
    stat = NodeFS.statSync(binaryPath);
    NodeFS.accessSync(binaryPath, NodeFS.constants.X_OK);
  } catch {
    throw new Error("GPUI executable is not an executable file");
  }
  if (!stat.isFile()) throw new Error("GPUI executable is not a regular file");
  return binaryPath;
}

async function main(argv: ReadonlyArray<string>): Promise<number> {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) {
    console.log(USAGE);
    return 0;
  }
  let args: TreeArgs;
  try {
    args = parseArgs(argv);
  } catch (error) {
    console.error(`${errorText(error)}\n${USAGE}`);
    return 2;
  }
  let binaryPath: string | undefined;
  if (!args.fixtureOnly) {
    if (args.appearance === undefined) {
      console.error(`missing --dark or --light\n${USAGE}`);
      return 2;
    }
    try {
      binaryPath = requireExecutable(args.binaryPath);
    } catch (error) {
      console.error(`${errorText(error)}\n${USAGE}`);
      return 2;
    }
  }

  process.once("SIGINT", () => void shutdownFromSignal("SIGINT"));
  process.once("SIGTERM", () => void shutdownFromSignal("SIGTERM"));

  const mainCtx = await createContext();
  activeContexts.push(mainCtx);
  const peerACtx = await createContext();
  activeContexts.push(peerACtx);
  const peerBCtx = await createContext();
  activeContexts.push(peerBCtx);
  logLine(
    `tree fixture: three disposable roots created (removed on exit); fixtureOnly=${args.fixtureOnly} actions=${args.actions} effort=${args.effort}`,
  );

  let exitCode = 0;
  try {
    const fx = await buildFixture({ mainCtx, peerACtx, peerBCtx }, args.actions);
    await validateFixture(fx);
    if (args.actions) await verifyActionsPreflight(fx, args.effort);
    if (!args.fixtureOnly) {
      if (binaryPath === undefined || args.appearance === undefined) {
        throw new Error("app mode requires an executable and an appearance flag");
      }
      if (args.actions) {
        await runActionsApp(fx, binaryPath, args.appearance, args.effort);
      } else {
        await runApp(fx, binaryPath, args.appearance);
      }
    } else {
      logLine("tree fixture-only validation complete; app was not launched");
    }
  } catch (error) {
    console.error(redact(`FAILED: ${errorText(error)}`));
    exitCode = 1;
  }
  if (failedRequired() > 0) exitCode = 1;
  logLine(`tree harness summary: ${failedRequired()} required failure(s); exitCode=${exitCode}`);
  const cleaned = await cleanupAll();
  if (!cleaned) exitCode = 1;
  return exitCode;
}

process.exitCode = await main(process.argv.slice(2));
