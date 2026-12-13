#!/usr/bin/env node
// GPUI spike service harness (PK-008): node service/run.ts coexist | exec <command> | poc <binary> [--move-port] | selftest | --help
// Every run uses a fresh mkdtemp root under os.tmpdir() with HOME, KCODE_HOME and --base-dir inside it, plus a sanitized child env; never the live ~/.kcode/userdata.
// The server spawns directly on a fresh loopback port with --dev-url for Replay (dev); pid, origin and the environment descriptor are verified before pairing.
// Credentials are never printed and are scrubbed from logs; cleanup signals only spawned pids and removes the temp root. `poc`/`exec` launch binaries with HOME=<disposable root> so HOME/.kcode resolves exactly; SPIKE_POC_REPLAY=1 is set only in `poc` mode.

import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeURL from "node:url";

// constants and small helpers

const SERVER_START_TIMEOUT_MS = 90_000;
const CLI_TIMEOUT_MS = 120_000;
const THREAD_TIMEOUT_MS = 240_000;
const HTTP_TIMEOUT_MS = 15_000;
const WS_OPEN_TIMEOUT_MS = 15_000;
const WS_REQUEST_TIMEOUT_MS = 20_000;
const STOP_GRACE_MS = 10_000;
const KILL_GRACE_MS = 5_000;
const TEMP_PREFIX = "kcode-gpui-spike-";
const DEV_REPLAY_INSTANCE = "devReplay";
const DEV_REPLAY_MODEL = "multi-turn";
const SPIKE_FIRST_MESSAGE = "hello from the gpui spike harness";
const SPIKE_SECOND_MESSAGE = "second sideline from gpui click proof";
const POC_CLICK_SMOKE_ARG = "--poc-click-smoke";
const TOKEN_EXCHANGE_GRANT_TYPE = "urn:ietf:params:oauth:grant-type:token-exchange";
const ACCESS_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:access_token";
const BOOTSTRAP_TOKEN_TYPE = "urn:kcode:params:oauth:token-type:environment-bootstrap";

export const delay = (millis: number): Promise<void> =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, millis);
    timer.unref();
  });

/** Bounded wait whose timer is always cleared when the wrapped promise wins. */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMillis: number,
): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMillis);
    timer.unref();
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const knownSecrets: Array<string> = [];

export function rememberSecret(value: unknown): string {
  const text = typeof value === "string" ? value : "";
  if (text.length >= 8) knownSecrets.push(text);
  return text;
}

/** Scrub known secrets, credential shapes, and permanent pairing codes
 * (canonical hyphenated and compact `KCP` + 32-char body) from a log line. */
export function redact(text: string): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret.length > 0) out = out.split(secret).join("[redacted]");
  }
  return out
    .replace(/(wsTicket=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/(token=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/(Bearer\s+)\S+/gi, "$1[redacted]")
    .replace(/((?:access_token|subject_token|credential)\s*[:=]\s*)\S+/gi, "$1[redacted]")
    .replace(/((?:Token:|Code:)\s*)\S+/g, "$1[redacted]")
    .replace(/\bKCP(?:[-\s][2-9A-HJ-NP-Z]{4}){8}\b/gi, "[redacted]")
    .replace(/\bKCP[2-9A-HJ-NP-Z]{32}\b/gi, "[redacted]")
    .replace(/KCP[0-9A-Z]{20,}/gi, "[redacted]");
}

export function logLine(text: string): void {
  console.log(redact(text));
}

/** Per-line bound for streamed exec output; longer lines fail closed below. */
const MAX_STREAMED_LINE_CHARS = 1_000_000;

/**
 * Buffers one child stream only until each newline, then emits the whole
 * redacted line (JSON lines keep their shape; no prefix is added). The final
 * unterminated line is flushed by flush(). A line over the bound is refused
 * outright: it is never emitted, so no unredacted overflow can leak.
 */
class RedactingLineStreamer {
  private buffer = "";
  private readonly decoder = new NodeStringDecoder.StringDecoder("utf8");
  private readonly writeLine: (text: string) => void;
  private failed = false;

  constructor(writeLine: (text: string) => void) {
    this.writeLine = writeLine;
  }

  private refuseOverflow(): never {
    this.failed = true;
    this.buffer = "";
    throw new Error(
      `streamed output line exceeded ${MAX_STREAMED_LINE_CHARS} chars; refusing to emit it`,
    );
  }

  push(chunk: Buffer): void {
    if (this.failed) this.refuseOverflow();
    this.buffer += this.decoder.write(chunk);
    let newlineIndex = this.buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.buffer.slice(0, newlineIndex + 1);
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.length > MAX_STREAMED_LINE_CHARS) this.refuseOverflow();
      this.writeLine(redact(line));
      newlineIndex = this.buffer.indexOf("\n");
    }
    if (this.buffer.length > MAX_STREAMED_LINE_CHARS) this.refuseOverflow();
  }

  flush(): void {
    if (this.failed) return;
    const tail = this.buffer + this.decoder.end();
    this.buffer = "";
    if (tail.length > MAX_STREAMED_LINE_CHARS) this.refuseOverflow();
    if (tail.length > 0) this.writeLine(redact(tail));
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

interface CheckRecord {
  readonly name: string;
  readonly required: boolean;
  readonly ok: boolean;
  readonly detail: string;
}

const checks: Array<CheckRecord> = [];

export function record(name: string, ok: boolean, detail: string, required = true): boolean {
  checks.push({ name, required, ok, detail });
  const tag = ok ? "PASS" : required ? "FAIL" : "WARN";
  logLine(`${tag} ${name}: ${detail}`);
  return ok;
}

export function failedRequired(): number {
  return checks.filter((check) => check.required && !check.ok).length;
}

export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (trimmed.length === 0) throw new Error("empty output, expected JSON");
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    // Fall through to line/substring scans (CLI logs may precede JSON).
  }
  const lines = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.startsWith("{") || line.startsWith("[")) {
      try {
        return JSON.parse(line) as unknown;
      } catch {
        // keep scanning
      }
    }
  }
  const start = Math.min(...[trimmed.indexOf("{"), trimmed.indexOf("[")].filter((at) => at >= 0));
  const end = Math.max(trimmed.lastIndexOf("}"), trimmed.lastIndexOf("]"));
  if (Number.isFinite(start) && end > start) {
    return JSON.parse(trimmed.slice(start, end + 1)) as unknown;
  }
  throw new Error("no JSON value found in CLI output");
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`expected a JSON object, got ${Array.isArray(value) ? "array" : typeof value}`);
  }
  return value as Record<string, unknown>;
}

export function stringField(recordValue: Record<string, unknown>, key: string): string {
  const value = recordValue[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`missing or empty string field '${key}'`);
  }
  return value;
}

// child process registry: only pids captured at spawn are ever signalled

interface ExitInfo {
  readonly code: number | null;
  readonly signal: string | null;
}

const tracked = new Map<
  number,
  { child: NodeChildProcess.ChildProcess; exit: Promise<ExitInfo> }
>();

export function trackChild(child: NodeChildProcess.ChildProcess): Promise<ExitInfo> {
  const pid = child.pid;
  if (pid === undefined) throw new Error("spawned child has no pid");
  const existing = tracked.get(pid);
  if (existing !== undefined) return existing.exit;
  let resolveExit: (info: ExitInfo) => void = () => undefined;
  const exit = new Promise<ExitInfo>((resolve) => {
    resolveExit = resolve;
  });
  tracked.set(pid, { child, exit });
  let settled = false;
  const settle = (info: ExitInfo): void => {
    if (settled) return;
    settled = true;
    resolveExit(info);
  };
  child.once("exit", (code, signal) => settle({ code, signal }));
  child.once("close", (code, signal) => settle({ code, signal }));
  child.once("error", () => settle({ code: -1, signal: null }));
  return exit;
}

async function waitChildExit(
  child: NodeChildProcess.ChildProcess,
  timeoutMillis: number,
): Promise<ExitInfo | null> {
  const entry = tracked.get(child.pid ?? -1);
  if (entry === undefined) return null;
  return withTimeout(entry.exit, timeoutMillis);
}

/** SIGTERM then SIGKILL on the captured child only; null = still alive. */
export async function stopChild(
  child: NodeChildProcess.ChildProcess,
  graceMillis = STOP_GRACE_MS,
): Promise<ExitInfo | null> {
  if (child.pid === undefined) return null;
  const already = await waitChildExit(child, 0);
  if (already !== null) return already;
  child.kill("SIGTERM");
  const stopped = await waitChildExit(child, graceMillis);
  if (stopped !== null) return stopped;
  child.kill("SIGKILL");
  return waitChildExit(child, KILL_GRACE_MS);
}

/** Stops every tracked child; throws if any captured pid will not exit. */
export async function stopAllChildren(): Promise<void> {
  const entries = [...tracked.values()].reverse();
  const stillAlive: Array<number> = [];
  for (const entry of entries) {
    const stopped = await stopChild(entry.child);
    if (stopped === null && entry.child.pid !== undefined) stillAlive.push(entry.child.pid);
  }
  if (stillAlive.length > 0) {
    throw new Error(`children did not exit after SIGTERM+SIGKILL: pids ${stillAlive.join(",")}`);
  }
}

export interface CaptureResult {
  readonly code: number;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
}

export function runCapture(
  command: string,
  args: ReadonlyArray<string>,
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
  },
): Promise<CaptureResult> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = (stdout + chunk.toString()).slice(-1_000_000);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString()).slice(-1_000_000);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMillis);
    timer.unref();
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    void trackChild(child).then((info) => {
      clearTimeout(timer);
      resolve({ code: info.code ?? -1, signal: info.signal, stdout, stderr, timedOut });
    });
  });
}

// environment sanitization

const DENY_PATTERN =
  /token|secret|password|passwd|credential|cookie|api[_-]?key|private[_-]?key|proxy|forward/i;
const ALLOW_KEYS = new Set(["PATH", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "TERM", "SHELL"]);

function buildSanitizedEnv(
  parent: NodeJS.ProcessEnv,
  home: string,
  kcodeHome: string,
  tmpDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOW_KEYS) {
    const value = parent[key];
    if (value !== undefined && !DENY_PATTERN.test(key)) env[key] = value;
  }
  if (env.PATH === undefined || env.PATH.length === 0) env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
  env.HOME = home;
  env.KCODE_HOME = kcodeHome;
  env.TMPDIR = tmpDir;
  env.XDG_CACHE_HOME = NodePath.join(home, ".cache");
  env.XDG_CONFIG_HOME = NodePath.join(home, ".config");
  env.XDG_DATA_HOME = NodePath.join(home, ".local", "share");
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

// repo discovery and disposable root

function findRepoRoot(startDir: string): string {
  let dir = NodePath.resolve(startDir);
  for (;;) {
    if (NodeFS.existsSync(NodePath.join(dir, "apps/server/src/bin.ts"))) return dir;
    const parent = NodePath.dirname(dir);
    if (parent === dir) {
      throw new Error(`could not find apps/server/src/bin.ts above ${startDir}`);
    }
    dir = parent;
  }
}

export function assertDisposableTempRoot(root: string): void {
  const tmpReal = NodeFS.realpathSync(NodeOS.tmpdir());
  const rootReal = NodeFS.realpathSync(root);
  if (!rootReal.startsWith(`${tmpReal}${NodePath.sep}`)) {
    throw new Error(`refusing to treat ${root} as disposable: not under ${tmpReal}`);
  }
  if (!NodePath.basename(rootReal).startsWith(TEMP_PREFIX)) {
    throw new Error(`refusing to remove ${root}: unexpected directory name`);
  }
}

function cleanDisposableTempRoot(root: string): void {
  assertDisposableTempRoot(root);
  NodeFS.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// http helpers

interface HttpResult {
  readonly status: number;
  readonly json: unknown;
  readonly text: string;
}

export async function fetchJson(
  url: string,
  init: {
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly timeoutMillis?: number;
  } = {},
): Promise<HttpResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMillis ?? HTTP_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: init.method ?? "GET",
      headers: init.headers,
      body: init.body,
      signal: controller.signal,
    });
    const text = await response.text();
    let json: unknown = null;
    try {
      json = text.length > 0 ? (JSON.parse(text) as unknown) : null;
    } catch {
      json = null;
    }
    return { status: response.status, json, text };
  } finally {
    clearTimeout(timer);
  }
}

export function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${rememberSecret(token)}` };
}

export async function exchangePairingCredential(
  origin: string,
  credential: string,
  label: string,
): Promise<{ token: string; tokenType: string }> {
  rememberSecret(credential);
  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
    subject_token: credential,
    subject_token_type: BOOTSTRAP_TOKEN_TYPE,
    requested_token_type: ACCESS_TOKEN_TYPE,
    client_label: label,
    client_device_type: "desktop",
    client_os: "macOS",
  });
  const result = await fetchJson(`${origin}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });
  if (result.status !== 200) {
    throw new Error(
      `token exchange for ${label} failed with HTTP ${result.status}: ${redact(result.text.slice(0, 400))}`,
    );
  }
  const parsed = asRecord(result.json);
  const token = rememberSecret(stringField(parsed, "access_token"));
  return { token, tokenType: typeof parsed.token_type === "string" ? parsed.token_type : "?" };
}

export async function getSessionState(
  origin: string,
  token: string,
): Promise<{ authenticated: boolean; sessionId: string | null }> {
  const result = await fetchJson(`${origin}/api/auth/session`, { headers: bearer(token) });
  if (result.status !== 200 || typeof result.json !== "object" || result.json === null) {
    return { authenticated: false, sessionId: null };
  }
  const parsed = result.json as Record<string, unknown>;
  return {
    authenticated: parsed.authenticated === true,
    sessionId: typeof parsed.sessionId === "string" ? parsed.sessionId : null,
  };
}

// minimal Effect-RPC-over-WebSocket client (subscribeServerConfig / probe ...)

interface WsLike {
  readyState: number;
  binaryType?: string;
  send(data: string): void;
  close(): void;
  addEventListener(type: string, listener: (event: never) => void): void;
  removeEventListener(type: string, listener: (event: never) => void): void;
}

class WsRpcClient {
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
    // The JSON serialization batches several envelopes into one array frame.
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
      // Stream flow control: every chunk batch must be acked or the server stalls.
      this.sendFrame({ _tag: "Ack", requestId: String(requestId) });
      const values = Array.isArray(frame.values) ? frame.values : [];
      const waiter = this.chunkWaiters.get(requestId);
      if (waiter !== undefined) {
        this.chunkWaiters.delete(requestId);
        clearTimeout(waiter.timer);
        waiter.resolve(values[0] ?? null);
        // firstChunk semantics: stop the stream after its first value.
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

  waitClosed(timeoutMillis: number): Promise<boolean> {
    if (this.closed) return Promise.resolve(true);
    return Promise.race([
      this.closedPromise.then(() => true),
      delay(timeoutMillis).then(() => false),
    ]);
  }
}

function environmentIdFromSnapshot(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const event = value as Record<string, unknown>;
  let config: unknown = event.config;
  if (typeof config === "string") {
    try {
      config = JSON.parse(config) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof config !== "object" || config === null) return null;
  const environment = (config as Record<string, unknown>).environment;
  if (typeof environment !== "object" || environment === null) return null;
  const id = (environment as Record<string, unknown>).environmentId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/** FNV-1a 64-bit over UTF-8 bytes, hex. Mirrors poc-contract.rs so the
 * oracle can match message texts by hash without printing contents. */
function fnv1a64Hex(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = (1n << 64n) - 1n;
  for (const byte of Buffer.from(text, "utf8")) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

interface PocSnapshotCounts {
  readonly messages: number;
  /** User messages whose text hashes to the target, by content. */
  readonly hashCount: number;
  /** User turn items linked to a matching user message id (rpc
   * replay_counts counts by messageId, not by text); -1 when the
   * snapshot carries no turn items at all (nothing to count against). */
  readonly turnCount: number;
  readonly runs: number;
  /** Runs whose userMessageId names a matching user message. */
  readonly runsForMessage: number;
  /** Matching runs the server reports `interrupted` (live-contract terminal). */
  readonly interruptedRunsForMessage: number;
  /** Matching runs the server reports `cancelled` (live-contract terminal). */
  readonly cancelledRunsForMessage: number;
  /** Matching runs in either terminal interrupt status. */
  readonly terminalRunsForMessage: number;
  /** Matching runs in a live-contract nonterminal status. */
  readonly nonTerminalRunsForMessage: number;
  readonly textMatches: boolean;
  readonly hasMore: boolean;
}

/** Run statuses live-contract treats as still active. */
const POC_NONTERMINAL_RUN_STATUSES = new Set([
  "preparing",
  "queued",
  "starting",
  "running",
  "waiting",
]);

/** Interrupt proof from one oracle snapshot: exactly one matching user
 * message, turn, and run, and that run is server-reported interrupted or
 * cancelled (never merely inactive, completed, or still running). */
function pocInterruptOracleOk(counts: PocSnapshotCounts): boolean {
  return (
    counts.hashCount === 1 &&
    counts.turnCount === 1 &&
    counts.runsForMessage === 1 &&
    counts.terminalRunsForMessage === 1 &&
    counts.interruptedRunsForMessage + counts.cancelledRunsForMessage === 1 &&
    counts.nonTerminalRunsForMessage === 0 &&
    counts.textMatches
  );
}

/** Loopback http port of an origin, or null for anything else. */
function loopbackOriginPort(origin: string): number | null {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
  if (url.username.length > 0 || url.password.length > 0) return null;
  if (url.search.length > 0 || url.hash.length > 0) return null;
  if (url.pathname !== "" && url.pathname !== "/") return null;
  if (url.port.length === 0) return null;
  const port = Number(url.port);
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : null;
}

/** True only when both origins share scheme and loopback host and
 * differ solely in port (the --move-port restart shape). */
function sameLoopbackExceptPort(first: string, second: string): boolean {
  const firstPort = loopbackOriginPort(first);
  const secondPort = loopbackOriginPort(second);
  if (firstPort === null || secondPort === null || firstPort === secondPort) return false;
  try {
    const a = new URL(first);
    const b = new URL(second);
    return a.protocol === b.protocol && a.hostname === b.hostname;
  } catch {
    return false;
  }
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Counts over one snapshot (oracle side), following rpc replay_counts:
 * user messages matched by text hash, then turns/runs counted by that
 * message id (a deduped turn item may omit its text). Counts only. */
function pocSnapshotCounts(value: unknown, textHash: string): PocSnapshotCounts {
  const root = asPlainRecord(value);
  const snapshot = root === null ? null : asPlainRecord(root.snapshot);
  const projection =
    (root === null ? null : asPlainRecord(root.projection)) ??
    (snapshot === null ? null : asPlainRecord(snapshot.projection)) ??
    root;
  const messagesRaw =
    projection !== null && Array.isArray(projection.messages) ? projection.messages : [];
  let hashCount = 0;
  const matchingMessageIds = new Set<string>();
  for (const entry of messagesRaw) {
    const message = asPlainRecord(entry);
    if (message?.role !== "user") continue;
    const text = message.text;
    if (typeof text === "string" && textHash.length > 0 && fnv1a64Hex(text) === textHash) {
      hashCount += 1;
      if (typeof message.id === "string" && message.id.length > 0) {
        matchingMessageIds.add(message.id);
      }
    }
  }
  let turnCount = -1;
  const turnItems =
    projection !== null && Array.isArray(projection.turnItems) ? projection.turnItems : null;
  const visibleRows =
    projection !== null && Array.isArray(projection.visibleTurnItems)
      ? projection.visibleTurnItems
      : null;
  const countTurns = (
    items: ReadonlyArray<unknown>,
    pickItem: (entry: unknown) => unknown,
  ): number => {
    let count = 0;
    for (const entry of items) {
      const item = asPlainRecord(pickItem(entry));
      const messageId = item?.messageId;
      if (
        item?.type === "user_message" &&
        typeof messageId === "string" &&
        matchingMessageIds.has(messageId)
      ) {
        count += 1;
      }
    }
    return count;
  };
  if (turnItems !== null) {
    turnCount = countTurns(turnItems, (entry) => entry);
  } else if (visibleRows !== null) {
    turnCount = countTurns(visibleRows, (row) => asPlainRecord(row)?.item);
  }
  const runsRaw = projection !== null && Array.isArray(projection.runs) ? projection.runs : [];
  let runsForMessage = 0;
  let interruptedRunsForMessage = 0;
  let cancelledRunsForMessage = 0;
  let nonTerminalRunsForMessage = 0;
  for (const entry of runsRaw) {
    const run = asPlainRecord(entry);
    const userMessageId = run?.userMessageId;
    if (typeof userMessageId === "string" && matchingMessageIds.has(userMessageId)) {
      runsForMessage += 1;
      const status = typeof run?.status === "string" ? run.status : "";
      if (status === "interrupted") interruptedRunsForMessage += 1;
      if (status === "cancelled") cancelledRunsForMessage += 1;
      if (POC_NONTERMINAL_RUN_STATUSES.has(status)) nonTerminalRunsForMessage += 1;
    }
  }
  const hasMore = root?.hasMoreHistory === true || projection?.hasMoreHistory === true;
  return {
    messages: messagesRaw.length,
    hashCount,
    turnCount,
    runs: runsRaw.length,
    runsForMessage,
    interruptedRunsForMessage,
    cancelledRunsForMessage,
    terminalRunsForMessage: interruptedRunsForMessage + cancelledRunsForMessage,
    nonTerminalRunsForMessage,
    textMatches: hashCount > 0,
    hasMore,
  };
}

/** Identity of a runtime file for untouched checks: inode, size, mtime,
 * mode and SHA-256 of the contents. */
export function fingerprintFile(path: string): string {
  const stat = NodeFS.statSync(path);
  const digest = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex");
  return `ino=${stat.ino} size=${stat.size} mtimeMs=${stat.mtimeMs} mode=${(stat.mode & 0o777).toString(8)} sha256=${digest}`;
}

/** Throws with redacted, truncated output when a captured CLI run failed. */
export function checkCli(result: CaptureResult, what: string): CaptureResult {
  if (result.timedOut) throw new Error(`${what} timed out`);
  if (result.code !== 0) {
    throw new Error(
      `${what} failed (code ${result.code}): ${redact(
        `${result.stderr}\n${result.stdout}`.trim().slice(0, 1200),
      )}`,
    );
  }
  return result;
}

// harness context: temp layout, envs, tracked server, CLI runner

export interface ServerHandle {
  readonly child: NodeChildProcess.ChildProcess;
  readonly pid: number;
  readonly origin: string;
  readonly port: number;
  readonly environmentId: string;
}

export interface HarnessContext {
  readonly root: string;
  readonly home: string;
  readonly baseDir: string;
  readonly projectDir: string;
  readonly tmpDir: string;
  readonly binPath: string;
  readonly repoRoot: string;
  readonly env: NodeJS.ProcessEnv;
  cli(args: ReadonlyArray<string>, timeoutMillis?: number): Promise<CaptureResult>;
  createPairingCredential(label: string): Promise<string>;
  startServer(port: number): Promise<ServerHandle>;
  stopServer(handle: ServerHandle | null): Promise<void>;
  cleanup(): Promise<void>;
}

export async function createContext(): Promise<HarnessContext> {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), TEMP_PREFIX));
  const home = NodePath.join(root, "home");
  const baseDir = NodePath.join(root, ".kcode");
  const projectDir = NodePath.join(root, "project");
  const tmpDir = NodePath.join(root, "tmp");
  const logDir = NodePath.join(root, "logs");
  let repoRoot: string;
  let binPath: string;
  let env: NodeJS.ProcessEnv;
  try {
    for (const dir of [home, baseDir, projectDir, tmpDir, logDir]) {
      NodeFS.mkdirSync(dir, { recursive: true });
    }
    repoRoot = findRepoRoot(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
    binPath = NodePath.join(repoRoot, "apps/server/src/bin.ts");
    // HOME is the disposable root itself (not ctx.home), so a spawned
    // child's HOME/.kcode resolves exactly to baseDir. ctx.home remains
    // available as a plain subdirectory of the root.
    env = buildSanitizedEnv(process.env, root, baseDir, tmpDir);
  } catch (error) {
    // A half-built context must not leak its temp root.
    try {
      cleanDisposableTempRoot(root);
    } catch {
      // Best effort: the original failure is the one to report.
    }
    throw error;
  }
  let serverCounter = 0;
  let cleaned = false;
  // Per-context, so cleaning one context never joins or blocks another's.
  let cleanupInFlight: Promise<void> | null = null;

  const cli = async (
    args: ReadonlyArray<string>,
    timeoutMillis = CLI_TIMEOUT_MS,
  ): Promise<CaptureResult> => {
    const withBase = args.includes("--base-dir") ? [...args] : [...args, "--base-dir", baseDir];
    return runCapture(process.execPath, [binPath, ...withBase], {
      cwd: projectDir,
      env,
      timeoutMillis,
    });
  };

  const createPairingCredential = async (label: string): Promise<string> => {
    const result = checkCli(
      await cli(["auth", "pairing", "create", "--json", "--label", label]),
      `pairing create ${label}`,
    );
    const parsed = asRecord(extractJson(result.stdout));
    return rememberSecret(stringField(parsed, "credential"));
  };

  let currentServer: ServerHandle | null = null;

  const startServer = async (port: number): Promise<ServerHandle> => {
    serverCounter += 1;
    let origin = `http://127.0.0.1:${port}`;
    let boundPort = port;
    const devUrl = `http://127.0.0.1:${await freePort()}`;
    const logPath = NodePath.join(logDir, `server-${serverCounter}.log`);
    const logStream = NodeFS.createWriteStream(logPath, { flags: "a" });
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        binPath,
        "serve",
        "--base-dir",
        baseDir,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--dev-url",
        devUrl,
      ],
      { cwd: projectDir, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    trackChild(child);
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
    const pid = child.pid;
    if (pid === undefined) throw new Error("server spawn produced no pid");
    const runtimePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
    const deadline = Date.now() + SERVER_START_TIMEOUT_MS;
    let lastProblem = "no runtime state yet";
    while (Date.now() < deadline) {
      const exited = await waitChildExit(child, 0);
      if (exited !== null) {
        logStream.end();
        const tail = NodeFS.existsSync(logPath)
          ? NodeFS.readFileSync(logPath, "utf8").slice(-2000)
          : "";
        throw new Error(
          `server exited early (code ${exited.code}, signal ${exited.signal}): ${redact(tail)}`,
        );
      }
      let runtime: Record<string, unknown> | null = null;
      try {
        runtime = JSON.parse(NodeFS.readFileSync(runtimePath, "utf8")) as Record<string, unknown>;
      } catch {
        runtime = null;
      }
      if (runtime !== null) {
        if (runtime.pid !== pid) {
          lastProblem = `runtime pid ${String(runtime.pid)} != spawned pid ${pid}`;
        } else if (
          runtime.origin !== origin &&
          !(
            port === 0 &&
            typeof runtime.origin === "string" &&
            loopbackOriginPort(runtime.origin) !== null
          )
        ) {
          lastProblem = `runtime origin ${String(runtime.origin)} != ${origin}`;
        } else {
          if (port === 0 && typeof runtime.origin === "string") {
            // Ephemeral bind: adopt the loopback origin the runtime file verified.
            origin = runtime.origin;
            boundPort = loopbackOriginPort(origin) ?? port;
          }
          try {
            const descriptor = await fetchJson(`${origin}/.well-known/kcode/environment`, {
              headers: { accept: "application/json" },
              timeoutMillis: 3_000,
            });
            if (
              descriptor.status === 200 &&
              typeof descriptor.json === "object" &&
              descriptor.json !== null
            ) {
              const environmentId = (descriptor.json as Record<string, unknown>).environmentId;
              if (typeof environmentId === "string" && environmentId.length > 0) {
                const handle: ServerHandle = { child, pid, origin, port: boundPort, environmentId };
                currentServer = handle;
                return handle;
              }
              lastProblem = "descriptor had no environmentId";
            } else {
              lastProblem = `descriptor HTTP ${descriptor.status}`;
            }
          } catch (error) {
            lastProblem = error instanceof Error ? error.message : String(error);
          }
          // Runtime verified; descriptor may lag listen readiness by a beat.
          lastProblem = `${lastProblem}; runtime file verified pid=${pid} origin=${origin}`;
        }
      }
      await delay(250);
    }
    await stopChild(child);
    logStream.end();
    throw new Error(
      `server did not become ready within ${SERVER_START_TIMEOUT_MS}ms (${lastProblem})`,
    );
  };

  const stopServer = async (handle: ServerHandle | null): Promise<void> => {
    const target = handle ?? currentServer;
    if (target === null) return;
    await stopChild(target.child);
    if (currentServer?.pid === target.pid) currentServer = null;
  };

  const cleanup = async (): Promise<void> => {
    if (cleanupInFlight !== null) return cleanupInFlight;
    cleanupInFlight = (async () => {
      if (cleaned) return;
      cleaned = true;
      const failures: Array<string> = [];
      try {
        await stopAllChildren();
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
      try {
        cleanDisposableTempRoot(root);
      } catch (error) {
        failures.push(
          `temp root removal failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (failures.length > 0) throw new Error(failures.join("; "));
    })();
    return cleanupInFlight;
  };

  const context: HarnessContext = {
    root,
    home,
    baseDir,
    projectDir,
    tmpDir,
    binPath,
    repoRoot,
    env,
    cli,
    createPairingCredential,
    startServer,
    stopServer,
    cleanup,
  };
  return context;
}

// shared setup steps

export interface ClientHolder {
  readonly label: string;
  readonly token: string;
  readonly sessionId: string;
  ws: WsRpcClient | null;
  draft: string;
}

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

async function connectClient(holder: ClientHolder, origin: string): Promise<WsRpcClient> {
  if (holder.ws !== null) await holder.ws.close();
  const ticket = await mintTicket(origin, holder.token);
  const url = new URL("/ws", origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("wsTicket", ticket);
  url.searchParams.set("clientSurface", "web");
  url.searchParams.set("clientDeviceType", "desktop");
  url.searchParams.set("connectionMethod", "direct");
  url.searchParams.set("orchestrationProtocol", "2");
  const client = new WsRpcClient(holder.label);
  await client.connect(url.toString());
  holder.ws = client;
  return client;
}

export async function connectExchangedClient(
  origin: string,
  credential: string,
  label: string,
): Promise<ClientHolder> {
  const { token, tokenType } = await exchangePairingCredential(origin, credential, label);
  if (tokenType !== "Bearer") {
    throw new Error(`${label}: expected Bearer token from token exchange, got ${tokenType}`);
  }
  const session = await getSessionState(origin, token);
  if (!session.authenticated || session.sessionId === null) {
    throw new Error(`${label}: exchanged token is not authenticated`);
  }
  return { label, token, sessionId: session.sessionId, ws: null, draft: "" };
}

interface SetupProjectThreadOptions {
  readonly clickSmoke?: boolean;
}

export async function setupProjectAndThread(
  ctx: HarnessContext,
  options: SetupProjectThreadOptions = {},
): Promise<{ projectId: string; threadId: string; threadIdB?: string }> {
  const git = await runCapture("git", ["init", "-q"], {
    cwd: ctx.projectDir,
    env: ctx.env,
    timeoutMillis: 15_000,
  });
  if (git.code !== 0) {
    record(
      "project git init",
      false,
      "`git init` unavailable or failed; continuing with a plain folder",
      false,
    );
  }
  const added = checkCli(
    await ctx.cli(["project", "add", ctx.projectDir, "--title", "gpui-spike"]),
    "project add",
  );
  const match = /Added project\s+(\S+)\s*\(/.exec(added.stdout + added.stderr);
  const projectId = match?.[1] ?? ctx.projectDir;
  logLine(`project added: ${projectId.startsWith(ctx.root) ? "(temp project)" : projectId}`);

  // One bounded Replay start per thread (fresh 90s retry window). Click-smoke
  // passes the message as explicit --title; cli/thread.ts never generates a
  // title for that, so both headers stay distinct. Other modes pass none.
  const startReplayThread = async (
    message: string,
    title: string | undefined,
    recordLabel: string,
  ): Promise<{ projectId: string; threadId: string }> => {
    const deadline = Date.now() + 90_000;
    let lastDetail = "";
    for (;;) {
      const result = await ctx.cli(
        [
          "thread",
          "start",
          projectId,
          message,
          ...(title === undefined ? [] : ["--title", title]),
          "--provider",
          DEV_REPLAY_INSTANCE,
          "--model",
          DEV_REPLAY_MODEL,
          "--wait",
          "--json",
        ],
        THREAD_TIMEOUT_MS,
      );
      if (result.code === 0) {
        const parsed = asRecord(extractJson(result.stdout));
        const threadId = stringField(parsed, "threadId");
        const launchedProjectId =
          typeof parsed.projectId === "string" && parsed.projectId.length > 0
            ? parsed.projectId
            : projectId;
        const status = typeof parsed.status === "string" ? parsed.status : "?";
        const reply = typeof parsed.reply === "string" ? parsed.reply : "";
        record(
          recordLabel,
          status === "completed" && reply.includes("fixture turn complete"),
          `thread=${threadId} status=${status} reply ${
            reply.includes("fixture turn complete")
              ? "contains the replay fixture turn"
              : "did not contain the expected fixture text"
          }`,
        );
        return { projectId: launchedProjectId, threadId };
      }
      lastDetail = redact(`${result.stderr}\n${result.stdout}`.trim().slice(0, 800));
      const retryableReplayRejection =
        lastDetail.includes("No model matches") ||
        lastDetail.includes(
          "Model multi-turn is not advertised by provider devReplay. Advertised models: default.",
        );
      if (!retryableReplayRejection || Date.now() > deadline) {
        throw new Error(`thread start failed (code ${result.code}): ${lastDetail}`);
      }
      logLine("thread start: Replay model not advertised yet, retrying");
      await delay(2_000);
    }
  };

  const first = await startReplayThread(
    SPIKE_FIRST_MESSAGE,
    options.clickSmoke === true ? SPIKE_FIRST_MESSAGE : undefined,
    "real action: Replay thread completes",
  );
  if (options.clickSmoke !== true) {
    return { projectId: first.projectId, threadId: first.threadId };
  }
  const second = await startReplayThread(
    SPIKE_SECOND_MESSAGE,
    SPIKE_SECOND_MESSAGE,
    "real action: Replay thread completes (second)",
  );
  return { projectId: first.projectId, threadId: first.threadId, threadIdB: second.threadId };
}

async function revokeHelperScript(ctx: HarnessContext): Promise<string> {
  const helperPath = NodePath.join(ctx.root, "spike-revoke.sh");
  const script = [
    "#!/bin/sh",
    "# GPUI spike: revoke one session id (argv[1]) via the temp KCode CLI.",
    `HOME=${shellQuote(ctx.root)}`,
    `KCODE_HOME=${shellQuote(ctx.baseDir)}`,
    "export HOME KCODE_HOME",
    'if [ "$#" -ne 1 ]; then echo "usage: spike-revoke <session-id>" >&2; exit 2; fi',
    `exec ${shellQuote(process.execPath)} ${shellQuote(ctx.binPath)} auth session revoke "$1" --base-dir ${shellQuote(ctx.baseDir)}`,
    "",
  ].join("\n");
  NodeFS.writeFileSync(helperPath, script, { mode: 0o755 });
  return helperPath;
}

// coexist: two token-exchange clients against one fresh server

async function runCoexist(ctx: HarnessContext): Promise<number> {
  const port = await freePort();
  const first = await ctx.startServer(port);
  const origin = first.origin;
  const environmentId = first.environmentId;
  record(
    "server verified before pairing",
    true,
    `pid=${first.pid} origin=${origin} environmentId=${environmentId} runtime=<base>/userdata/server-runtime.json`,
  );

  // 1 port conflict: second server, different base-dir, same occupied port.
  {
    const conflictBase = NodePath.join(ctx.root, "conflict", ".kcode");
    const conflictCwd = NodePath.join(ctx.root, "conflict", "project");
    NodeFS.mkdirSync(conflictCwd, { recursive: true });
    const logPath = NodePath.join(ctx.root, "logs", "server-conflict.log");
    const logStream = NodeFS.createWriteStream(logPath, { flags: "a" });
    const child = NodeChildProcess.spawn(
      process.execPath,
      [
        ctx.binPath,
        "serve",
        "--base-dir",
        conflictBase,
        "--host",
        "127.0.0.1",
        "--port",
        String(port),
        "--dev-url",
        `http://127.0.0.1:${await freePort()}`,
      ],
      { cwd: conflictCwd, env: ctx.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    trackChild(child);
    child.stdout?.pipe(logStream);
    child.stderr?.pipe(logStream);
    const exited = await waitChildExit(child, SERVER_START_TIMEOUT_MS);
    logStream.end();
    if (exited === null) {
      await stopChild(child);
      record("port conflict refused", false, "second server on the same port kept running");
    } else {
      record(
        "port conflict refused",
        exited.code !== 0 || exited.signal !== null,
        `second server (other base-dir, same port ${port}) exited code=${exited.code} signal=${exited.signal}`,
      );
    }
    const descriptor = await fetchJson(`${origin}/.well-known/kcode/environment`);
    const stillId =
      typeof descriptor.json === "object" && descriptor.json !== null
        ? (descriptor.json as Record<string, unknown>).environmentId
        : null;
    record(
      "first server unaffected by port conflict",
      stillId === environmentId,
      `descriptor environmentId ${String(stillId)}`,
    );
  }

  // Two distinct ordinary one-time token-exchange clients.
  const credentialA = await ctx.createPairingCredential("gpui-spike-a");
  const credentialB = await ctx.createPairingCredential("gpui-spike-b");
  const clientA = await connectExchangedClient(origin, credentialA, "client-a");
  const clientB = await connectExchangedClient(origin, credentialB, "client-b");
  record(
    "two distinct token-exchange sessions",
    clientA.sessionId !== clientB.sessionId && clientA.token !== clientB.token,
    `a=${clientA.sessionId} b=${clientB.sessionId}`,
  );
  {
    const reuse = await fetchJson(`${origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: TOKEN_EXCHANGE_GRANT_TYPE,
        subject_token: credentialA,
        subject_token_type: BOOTSTRAP_TOKEN_TYPE,
        requested_token_type: ACCESS_TOKEN_TYPE,
        client_label: "client-a-reuse",
      }).toString(),
    });
    record(
      "one-time credential cannot be exchanged twice",
      reuse.status !== 200,
      `second exchange of A's credential returned HTTP ${reuse.status}`,
    );
  }

  const wsA = await connectClient(clientA, origin);
  const wsB = await connectClient(clientB, origin);
  const snapshotA = await wsA.firstChunk("subscribeServerConfig", {}, WS_REQUEST_TIMEOUT_MS);
  const snapshotB = await wsB.firstChunk("subscribeServerConfig", {}, WS_REQUEST_TIMEOUT_MS);
  record(
    "both clients coexist over WS with stable environmentId",
    environmentIdFromSnapshot(snapshotA) === environmentId &&
      environmentIdFromSnapshot(snapshotB) === environmentId,
    `a=${environmentIdFromSnapshot(snapshotA) ?? "?"} b=${environmentIdFromSnapshot(snapshotB) ?? "?"}`,
  );
  await wsA.probe();
  await wsB.probe();
  record("both clients answer server.probe", true, "concurrent sockets on one server");

  const { projectId, threadId } = await setupProjectAndThread(ctx);

  // Local host features at list/subscribe level (terminal.create not used).
  try {
    const previews = asRecord(await wsB.request("preview.list", { threadId }));
    const sessions = Array.isArray(previews.sessions) ? previews.sessions : [];
    record(
      "local host: preview.list",
      true,
      `${sessions.length} preview session(s) for the disposable thread`,
    );
  } catch (error) {
    record(
      "local host: preview.list",
      false,
      error instanceof Error ? error.message : String(error),
    );
  }
  try {
    await wsA.firstChunk("subscribeTerminalMetadata", {}, 4_000);
    record("local host: subscribeTerminalMetadata", true, "first chunk received", false);
  } catch {
    record(
      "local host: subscribeTerminalMetadata",
      false,
      "no initial chunk within 4s (stream subscribed; treated as optional)",
      false,
    );
  }
  try {
    await wsA.firstChunk("subscribePreviewEvents", {}, 4_000);
    record("local host: subscribePreviewEvents", true, "first chunk received", false);
  } catch {
    record(
      "local host: subscribePreviewEvents",
      false,
      "no initial event within 4s (stream subscribed; treated as optional)",
      false,
    );
  }

  // Peer / scheduler, where feasible (best-effort).
  try {
    const peer = asRecord(await wsB.request("peerLinks.list", {}));
    const links = Array.isArray(peer.links) ? peer.links : [];
    record("peer: peerLinks.list", true, `${links.length} peer link(s)`, false);
  } catch (error) {
    record(
      "peer: peerLinks.list",
      false,
      error instanceof Error ? error.message : String(error),
      false,
    );
  }
  try {
    const tasks = asRecord(await wsB.firstChunk("scheduledTasks.subscribe", {}, 8_000));
    const list = Array.isArray(tasks.tasks) ? tasks.tasks : [];
    record("scheduler: scheduledTasks.subscribe", true, `${list.length} scheduled task(s)`, false);
  } catch (error) {
    record(
      "scheduler: scheduledTasks.subscribe",
      false,
      error instanceof Error ? error.message : String(error),
      false,
    );
  }

  // Per-client drafts (client-local by design in KCode; see header).
  clientA.draft = "gpui-spike draft from client A (unsent)";
  clientB.draft = "gpui-spike draft from client B (unsent)";

  // 20 alternating quits; the other client must stay alive each time.
  let quitsOk = 0;
  for (let index = 0; index < 20; index += 1) {
    const target = index % 2 === 0 ? clientA : clientB;
    const other = index % 2 === 0 ? clientB : clientA;
    const step = index + 1;
    try {
      await target.ws?.close();
      if (target.ws?.closed !== true) throw new Error(`${target.label} socket did not close`);
      await other.ws?.probe();
      await connectClient(target, origin);
      await target.ws?.probe();
      quitsOk += 1;
      logLine(
        `PASS quit ${step}/20 ${target.label}: closed, ${other.label} probe ok, reconnected probe ok`,
      );
      checks.push({
        name: `alternating quit ${step}/20`,
        required: true,
        ok: true,
        detail: `${target.label} quit and reconnected; ${other.label} stayed alive`,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      record(`alternating quit ${step}/20`, false, detail);
      try {
        await connectClient(target, origin);
        await target.ws?.probe();
      } catch {
        // next steps will surface a dead client; keep going to report rest
      }
    }
  }
  record("20 alternating quits", quitsOk === 20, `${quitsOk}/20 cycles clean`);

  // 5 restarts, stable environmentId, same tokens reconnect.
  let current = first;
  for (let restart = 1; restart <= 5; restart += 1) {
    await ctx.stopServer(current);
    await clientA.ws?.close();
    await clientB.ws?.close();
    current = await ctx.startServer(port);
    const stable = current.environmentId === environmentId && current.origin === origin;
    let reconnectDetail = "reconnect probes pending";
    try {
      const a = await connectClient(clientA, origin);
      const b = await connectClient(clientB, origin);
      await a.probe();
      await b.probe();
      const snap = await a.firstChunk("subscribeServerConfig", {}, WS_REQUEST_TIMEOUT_MS);
      reconnectDetail = `both reconnected; snapshot environmentId=${
        environmentIdFromSnapshot(snap) ?? "?"
      }`;
      record(
        `restart ${restart}/5`,
        stable && environmentIdFromSnapshot(snap) === environmentId,
        `new pid=${current.pid} origin=${current.origin} environmentId=${current.environmentId}; ${reconnectDetail}`,
      );
    } catch (error) {
      record(
        `restart ${restart}/5`,
        false,
        `pid=${current.pid} environmentId=${current.environmentId}; ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  record(
    "drafts stay per-client across quits and restarts",
    clientA.draft.includes("client A") && clientB.draft.includes("client B"),
    "harness-local per-client drafts retained; not a server persistence proof",
  );
  void projectId;
  void threadId;

  // Independent revoke: A self-revoke refused, B revokes A, B survives.
  {
    const selfRevoke = await fetchJson(`${origin}/api/auth/clients/revoke`, {
      method: "POST",
      headers: { ...bearer(clientA.token), "content-type": "application/json" },
      body: JSON.stringify({ sessionId: clientA.sessionId }),
    });
    const selfRevokeBody =
      typeof selfRevoke.json === "object" &&
      selfRevoke.json !== null &&
      !Array.isArray(selfRevoke.json)
        ? (selfRevoke.json as Record<string, unknown>)
        : null;
    record(
      "self-revoke refused",
      selfRevoke.status === 403 &&
        selfRevokeBody !== null &&
        selfRevokeBody.code === "operation_forbidden" &&
        selfRevokeBody.reason === "current_session_revoke_not_allowed",
      `A revoking A returned HTTP ${selfRevoke.status} ${
        selfRevokeBody === null
          ? "non-object body"
          : `code=${String(selfRevokeBody.code)} reason=${String(selfRevokeBody.reason)}`
      } ${redact(selfRevoke.text.slice(0, 200))}`,
    );
    const aStillValid = await getSessionState(origin, clientA.token);
    record(
      "refused self-revoke leaves A valid",
      aStillValid.authenticated,
      `a=${clientA.sessionId}`,
    );

    const revokeA = await fetchJson(`${origin}/api/auth/clients/revoke`, {
      method: "POST",
      headers: { ...bearer(clientB.token), "content-type": "application/json" },
      body: JSON.stringify({ sessionId: clientA.sessionId }),
    });
    const revokeBody =
      typeof revokeA.json === "object" && revokeA.json !== null && !Array.isArray(revokeA.json)
        ? (revokeA.json as Record<string, unknown>)
        : null;
    const revoked = revokeBody !== null && revokeBody.revoked === true;
    record(
      "independent revoke: B revokes A",
      revokeA.status === 200 && revoked,
      `HTTP ${revokeA.status} revoked=${String(revoked)}`,
    );
    const aSocketClosed = clientA.ws !== null ? await clientA.ws.waitClosed(10_000) : false;
    record(
      "revoked client's socket is cut",
      aSocketClosed,
      `client-a socket closed=${aSocketClosed}`,
    );
    const aTicket = await fetchJson(`${origin}/api/auth/websocket-ticket/rpc`, {
      method: "POST",
      headers: bearer(clientA.token),
    });
    record(
      "revoked client cannot mint a ticket",
      aTicket.status === 401 || aTicket.status === 403,
      `ticket mint returned HTTP ${aTicket.status}`,
    );
    const aState = await getSessionState(origin, clientA.token);
    record(
      "revoked client session is unauthenticated",
      !aState.authenticated,
      `a=${clientA.sessionId}`,
    );

    await clientB.ws?.probe();
    record("surviving client stays open after revoke", true, `b=${clientB.sessionId} probe ok`);
    await clientB.ws?.close();
    await connectClient(clientB, origin);
    await clientB.ws?.probe();
    record("surviving client reconnects after revoke", true, "fresh ticket + probe ok");

    const listed = checkCli(await ctx.cli(["auth", "session", "list", "--json"]), "session list");
    const sessions = extractJson(listed.stdout);
    const ids = Array.isArray(sessions)
      ? sessions
          .map((entry) =>
            typeof entry === "object" && entry !== null
              ? String((entry as Record<string, unknown>).sessionId ?? "")
              : "",
          )
          .filter((id) => id.length > 0)
      : [];
    record(
      "session list shows B present and A gone",
      ids.includes(clientB.sessionId) && !ids.includes(clientA.sessionId),
      `listed=${ids.length} session(s)`,
    );
    await clientB.ws?.close();
  }

  return failedRequired() === 0 ? 0 : 1;
}

// poc-click-smoke fixture helpers (exec mode only; see runExec)

function hasPocClickSmokeArg(commandAndArgs: ReadonlyArray<string>): boolean {
  return commandAndArgs.slice(1).includes(POC_CLICK_SMOKE_ARG);
}

interface ClickSmokeThreadShell {
  readonly id: string;
  readonly title: string;
  readonly projectId: string;
  readonly settled: boolean;
  readonly archived: boolean;
  readonly deleted: boolean;
}

/** Thread shell from a subscribeThread snapshot projection, else null. Settled
 * follows the contract pair: a string settledOverride decides, else settledAt. */
function clickSmokeShellFromSnapshot(value: unknown): ClickSmokeThreadShell | null {
  const root = asPlainRecord(value);
  if (root === null) return null;
  const snapshot = asPlainRecord(root.snapshot);
  const candidates = [
    asPlainRecord(root.projection),
    snapshot === null ? null : asPlainRecord(snapshot.projection),
    root,
    snapshot,
  ];
  for (const candidate of candidates) {
    if (candidate === null) continue;
    const thread = asPlainRecord(candidate.thread);
    if (thread === null) continue;
    const id = thread.id;
    const title = thread.title;
    const shellProjectId = thread.projectId;
    if (typeof id !== "string" || id.length === 0) return null;
    if (typeof title !== "string" || title.length === 0) return null;
    if (typeof shellProjectId !== "string" || shellProjectId.length === 0) return null;
    const override = thread.settledOverride;
    return {
      id,
      title,
      projectId: shellProjectId,
      settled: typeof override === "string" ? override === "settled" : thread.settledAt != null,
      archived: thread.archivedAt != null,
      deleted: thread.deletedAt != null,
    };
  }
  return null;
}

/** Bounded snapshot read through the setup client, before it is revoked: at
 * most two fresh subscriptions; a shell-less first chunk retries once. */
async function fetchClickSmokeShell(
  ws: WsRpcClient,
  threadId: string,
): Promise<ClickSmokeThreadShell | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let snapshot: unknown = null;
    try {
      snapshot = await ws.firstChunk(
        "orchestration.subscribeThread",
        { threadId, acceptBoundedSnapshot: true },
        WS_REQUEST_TIMEOUT_MS,
      );
    } catch {
      return null;
    }
    const shell = clickSmokeShellFromSnapshot(snapshot);
    if (shell !== null) return shell.id === threadId ? shell : null;
    if (attempt === 0) await delay(500);
  }
  return null;
}

/** Fallback shell read through the local CLI thread list when no snapshot
 * projection could be extracted; same fields, still booleans only. */
async function fetchClickSmokeShellFromThreadList(
  ctx: HarnessContext,
  threadId: string,
): Promise<ClickSmokeThreadShell | null> {
  const listed = checkCli(
    await ctx.cli(["thread", "list", "--json"]),
    "thread list (poc-click-smoke)",
  );
  const entries = extractJson(listed.stdout);
  if (!Array.isArray(entries)) return null;
  for (const entry of entries) {
    const thread = asPlainRecord(entry);
    if (thread?.threadId !== threadId) continue;
    const title = thread.title;
    const shellProjectId = thread.projectId;
    if (typeof title !== "string" || title.length === 0) return null;
    if (typeof shellProjectId !== "string" || shellProjectId.length === 0) return null;
    return {
      id: threadId,
      title,
      projectId: shellProjectId,
      settled: typeof thread.settled === "boolean" ? thread.settled : thread.settledAt != null,
      archived: false,
      deleted: false,
    };
  }
  return null;
}

/** Click-smoke fixture proof through setup client C before revoke: two real
 * threads, distinct colon ids, visible un-settled in the same project, titles
 * distinct and equal to the explicit --title values. Snapshot first; the CLI
 * thread list is the fallback; neither readable fails closed. Counts only. */
async function verifyPocClickSmokeThreads(
  ctx: HarnessContext,
  ws: WsRpcClient,
  projectId: string,
  threadId: string,
  threadIdB: string,
): Promise<void> {
  const idsOk = threadId !== threadIdB && threadId.includes(":") && threadIdB.includes(":");
  let shellA = idsOk ? await fetchClickSmokeShell(ws, threadId) : null;
  let shellB = idsOk ? await fetchClickSmokeShell(ws, threadIdB) : null;
  let source = "snapshot";
  if (idsOk && (shellA === null || shellB === null)) {
    source = "cli-list";
    shellA ??= await fetchClickSmokeShellFromThreadList(ctx, threadId).catch(() => null);
    shellB ??= await fetchClickSmokeShellFromThreadList(ctx, threadIdB).catch(() => null);
  }
  const shellsOk = shellA !== null && shellB !== null;
  const projectsOk =
    shellA !== null &&
    shellB !== null &&
    shellA.projectId === projectId &&
    shellB.projectId === projectId;
  const titlesOk =
    shellA !== null &&
    shellB !== null &&
    shellA.title === SPIKE_FIRST_MESSAGE &&
    shellB.title === SPIKE_SECOND_MESSAGE &&
    shellA.title !== shellB.title;
  const unsettledOk =
    shellA !== null &&
    shellB !== null &&
    !shellA.settled &&
    !shellB.settled &&
    !shellA.archived &&
    !shellB.archived &&
    !shellA.deleted &&
    !shellB.deleted;
  const ok = idsOk && shellsOk && projectsOk && titlesOk && unsettledOk;
  record(
    "poc-click-smoke threads visible un-settled",
    ok,
    `source=${source} idsDistinctColon=${idsOk ? 1 : 0} shells=${shellsOk ? 2 : 0} ` +
      `projectsMatch=${projectsOk ? 1 : 0} titlesDistinctExplicit=${titlesOk ? 1 : 0} ` +
      `unsettled=${unsettledOk ? 1 : 0}`,
  );
  if (!ok) {
    throw new Error(
      "poc-click-smoke: setup snapshot did not verify two distinct un-settled threads " +
        "with distinct explicit titles in the same project",
    );
  }
}

const POC_CLICK_SMOKE_STAGES = [
  "mouse-down",
  "row-click",
  "select-action",
  "select",
  "subscribe",
  "subscribed",
  "response",
  "timeline",
  "light",
  "dark",
] as const;

/** Token-bounded occurrences: `select` never counts inside `select-action`,
 * and `subscribe` never counts inside `subscribed`. */
function countPocClickSmokeStage(text: string, stage: string): number {
  const escaped = stage.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(`(?<![A-Za-z0-9_-])${escaped}(?![A-Za-z0-9_-])`, "g");
  return [...text.matchAll(pattern)].length;
}

/** Credential-clean verdict for one isolated gpui.log tail: known secrets and
 * grants, bearer/token shapes, pairing codes, URLs, the origin, and the exact
 * user messages must all be absent. Boolean only; content is never echoed. */
function pocClickSmokeLogIsCredentialClean(text: string, origin: string): boolean {
  if (knownSecrets.some((secret) => secret.length >= 8 && text.includes(secret))) return false;
  if (origin.length > 0 && text.includes(origin)) return false;
  if (text.includes(SPIKE_FIRST_MESSAGE) || text.includes(SPIKE_SECOND_MESSAGE)) return false;
  const candidate = text.split("[redacted]").join("");
  const dirtyPatterns = [
    /Bearer\s+\S+/i,
    /(?:wsTicket|token|access_token|subject_token|credential)\s*[:=]\s*\S+/i,
    /"(?:access_token|subject_token|credential)"\s*:/i,
    /(?:Token:|Code:)\s*\S+/,
    /KCP(?:[-\s][2-9A-HJ-NP-Z]{4}){8}/i,
    /KCP[2-9A-HJ-NP-Z]{32}/i,
    /KCP[0-9A-Z]{20,}/i,
    /https?:\/\//i,
    /wss?:\/\//i,
  ];
  return dirtyPatterns.every((pattern) => !pattern.test(candidate));
}

interface PocClickSmokeLogReport {
  readonly present: boolean;
  readonly credentialClean: boolean;
  readonly counts: ReadonlyArray<{ readonly stage: string; readonly count: number }>;
}

/** Isolated diagnostics log at the exact HOME-based path (HOME is the
 * disposable root for exec); a regular non-symlink file only, never outside. */
function pocClickSmokeLogPath(ctx: HarnessContext): string | null {
  const path = NodePath.join(ctx.root, "Library", "Application Support", "KCode GPUI", "gpui.log");
  try {
    const stat = NodeFS.lstatSync(path);
    return stat.isFile() && !stat.isSymbolicLink() ? path : null;
  } catch {
    return null;
  }
}

function readTextTail(path: string, maxBytes: number): string {
  const stat = NodeFS.statSync(path);
  const start = Math.max(0, stat.size - maxBytes);
  const fd = NodeFS.openSync(path, "r");
  try {
    const buffer = Buffer.alloc(stat.size - start);
    NodeFS.readSync(fd, buffer, 0, buffer.length, start);
    return buffer.toString("utf8");
  } finally {
    NodeFS.closeSync(fd);
  }
}

function readPocClickSmokeLog(ctx: HarnessContext, origin: string): PocClickSmokeLogReport {
  const zeroCounts = POC_CLICK_SMOKE_STAGES.map((stage) => ({ stage, count: 0 }));
  const path = pocClickSmokeLogPath(ctx);
  if (path === null) return { present: false, credentialClean: false, counts: zeroCounts };
  const text = readTextTail(path, 1_000_000);
  return {
    present: true,
    credentialClean: pocClickSmokeLogIsCredentialClean(text, origin),
    counts: POC_CLICK_SMOKE_STAGES.map((stage) => ({
      stage,
      count: countPocClickSmokeStage(text, stage),
    })),
  };
}

// exec: fresh server, then spawn the command with SPIKE_* env

async function runExec(
  ctx: HarnessContext,
  commandAndArgs: ReadonlyArray<string>,
): Promise<number> {
  const [command, ...args] = commandAndArgs;
  if (command === undefined || command.length === 0) {
    console.error("usage: node service/run.ts exec <command> [args...]");
    return 2;
  }
  if (command.includes("/") && !NodeFS.existsSync(NodePath.resolve(command))) {
    console.error(`exec: command not found relative to ${process.cwd()}: ${command}`);
    return 2;
  }
  const clickSmoke = hasPocClickSmokeArg(commandAndArgs);

  const port = await freePort();
  const server = await ctx.startServer(port);
  const origin = server.origin;
  logLine(
    `server verified pid=${server.pid} origin=${origin} environmentId=${server.environmentId}`,
  );

  // Unused grants for the spawned binary; a separate third session (C) does
  // setup and is revoked through SPIKE_REVOKE before the binary starts.
  const grantA = await ctx.createPairingCredential("gpui-spike-exec-a");
  const grantB = await ctx.createPairingCredential("gpui-spike-exec-b");
  const clientC = await connectExchangedClient(
    origin,
    await ctx.createPairingCredential("gpui-spike-exec-c"),
    "client-c-setup",
  );

  const { projectId, threadId, threadIdB } = await setupProjectAndThread(
    ctx,
    clickSmoke ? { clickSmoke: true } : {},
  );
  const wsC = await connectClient(clientC, origin);
  await wsC.probe();
  const previews = asRecord(await wsC.request("preview.list", { threadId }));
  logLine(
    `third-session setup ok: project=${projectId} thread=${threadId} previews=${
      Array.isArray(previews.sessions) ? previews.sessions.length : 0
    }`,
  );
  if (clickSmoke) {
    if (threadIdB === undefined) {
      throw new Error("poc-click-smoke: second Replay thread was not created");
    }
    await verifyPocClickSmokeThreads(ctx, wsC, projectId, threadId, threadIdB);
    logLine(`poc-click-smoke: second thread ready threadB=${threadIdB}`);
  }

  const revokePath = await revokeHelperScript(ctx);
  const revokeRun = await runCapture(revokePath, [clientC.sessionId], {
    cwd: process.cwd(),
    env: ctx.env,
    timeoutMillis: CLI_TIMEOUT_MS,
  });
  checkCli(revokeRun, "SPIKE_REVOKE helper self-check (revoke setup session)");
  const cState = await getSessionState(origin, clientC.token);
  if (cState.authenticated) {
    throw new Error("setup session C is still authenticated after SPIKE_REVOKE");
  }
  logLine("setup session C revoked via SPIKE_REVOKE helper; grants A/B untouched");

  // Prebuilt binaries only: sanitized env, no cargo/rustup forwarding.
  // HOME=<disposable root> so HOME/.kcode resolves exactly to this
  // server's base-dir; legacy binaries stay isolated in fresh temp
  // space. SPIKE_POC_REPLAY is only set by `poc` mode, never here.
  const execEnv: NodeJS.ProcessEnv = { ...ctx.env };
  execEnv.HOME = ctx.root;
  execEnv.SPIKE_ORIGIN = origin;
  execEnv.SPIKE_ENVIRONMENT_ID = server.environmentId;
  execEnv.SPIKE_GRANT = grantA;
  execEnv.SPIKE_GRANT_B = grantB;
  execEnv.SPIKE_CWD = ctx.projectDir;
  execEnv.SPIKE_THREAD_ID = threadId;
  if (clickSmoke && threadIdB !== undefined) execEnv.SPIKE_THREAD_ID_B = threadIdB;
  execEnv.SPIKE_PROJECT_ID = projectId;
  execEnv.SPIKE_REVOKE = revokePath;

  logLine(`exec: spawning ${command} (cwd=${process.cwd()}) with SPIKE_* env`);
  const child = NodeChildProcess.spawn(command, [...args], {
    cwd: process.cwd(),
    env: execEnv,
    stdio: ["inherit", "pipe", "pipe"],
  });
  const exitPromise = trackChild(child);
  // Stream child output line-by-line through redaction (known grants/tokens
  // included) to the matching parent stream; nothing reaches our stdout or
  // stderr unredacted, and overlarge lines stop the child instead of leaking.
  let streamError: Error | null = null;
  const stdoutStreamer = new RedactingLineStreamer((text) => {
    process.stdout.write(text);
  });
  const stderrStreamer = new RedactingLineStreamer((text) => {
    process.stderr.write(text);
  });
  const handleChunk = (streamer: RedactingLineStreamer, chunk: Buffer): void => {
    if (streamError !== null) return;
    try {
      streamer.push(chunk);
    } catch (error) {
      streamError = error instanceof Error ? error : new Error(String(error));
      void stopChild(child);
    }
  };
  child.stdout?.on("data", (chunk: Buffer) => handleChunk(stdoutStreamer, chunk));
  child.stderr?.on("data", (chunk: Buffer) => handleChunk(stderrStreamer, chunk));
  const streamsFlushed = new Promise<void>((resolve) => {
    let settled = false;
    let endedStreams = 0;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      if (streamError === null) {
        try {
          stdoutStreamer.flush();
          stderrStreamer.flush();
        } catch (error) {
          streamError = error instanceof Error ? error : new Error(String(error));
        }
      }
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
  const timeoutText = process.env.GPUI_SPIKE_EXEC_TIMEOUT_MS;
  const timeoutMillis =
    timeoutText !== undefined && Number(timeoutText) > 0 ? Number(timeoutText) : 0;
  let info: ExitInfo;
  if (timeoutMillis > 0) {
    const raced = await Promise.race([
      exitPromise.then((value) => ({ kind: "exit" as const, value })),
      delay(timeoutMillis).then(() => ({ kind: "timeout" as const, value: null })),
    ]);
    if (raced.kind === "timeout") {
      logLine(`exec: child exceeded GPUI_SPIKE_EXEC_TIMEOUT_MS=${timeoutMillis}, stopping it`);
      info = (await stopChild(child, STOP_GRACE_MS)) ?? { code: null, signal: "SIGKILL" };
    } else {
      info = raced.value as ExitInfo;
    }
  } else {
    info = await exitPromise;
  }
  await streamsFlushed;
  let clickSmokeCredentialDirty = false;
  if (clickSmoke) {
    try {
      const report = readPocClickSmokeLog(ctx, origin);
      const countsText = report.counts.map((entry) => `${entry.stage}=${entry.count}`).join(" ");
      if (report.present) {
        record(
          "poc-click-smoke gpui.log credential-clean",
          report.credentialClean,
          `present=1 ${countsText} credentialClean=${report.credentialClean}`,
        );
        clickSmokeCredentialDirty = !report.credentialClean;
      } else {
        // Diagnostic only: a missing trace never masks the child's own result.
        record(
          "poc-click-smoke gpui.log trace",
          false,
          `present=0 ${countsText} credentialClean=false`,
          false,
        );
      }
    } catch {
      record("poc-click-smoke gpui.log trace", false, "unavailable (diagnostic only)", false);
    }
  }
  if (streamError !== null) {
    await stopChild(child);
    throw streamError;
  }
  logLine(`exec: child exited code=${info.code} signal=${info.signal}`);
  if (info.code !== null) return info.code === 0 && clickSmokeCredentialDirty ? 1 : info.code;
  const signals: Record<string, number> = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 };
  return 128 + (signals[info.signal ?? ""] ?? 1);
}

// poc: Session contract proof (PK-009). The binary drives only the public Session API;
// this parent owns server lifecycle, CLI setup, oracle B, and restarts (captured pid only;
// --move-port: fresh loopback port, new verified origin in the restart reply).
// At a checkpoint the binary blocks on stdin; the parent replies `go`/`abort`.
const POC_CHILD_TIMEOUT_MS = 900_000;

interface PocChildMessage {
  readonly type?: unknown;
  readonly step?: unknown;
  readonly detail?: unknown;
  readonly threadId?: unknown;
  readonly textHash?: unknown;
}

async function runPoc(
  ctx: HarnessContext,
  binaryArg: string | undefined,
  movePort = false,
): Promise<number> {
  if (binaryArg === undefined || binaryArg.length === 0) {
    console.error("usage: node service/run.ts poc <binary> [--move-port]");
    return 2;
  }
  const binaryPath = NodePath.isAbsolute(binaryArg)
    ? binaryArg
    : NodePath.resolve(process.cwd(), binaryArg);
  let binaryOk = false;
  try {
    NodeFS.accessSync(binaryPath, NodeFS.constants.X_OK);
    binaryOk = NodeFS.statSync(binaryPath).isFile();
  } catch {
    binaryOk = false;
  }
  if (!binaryOk) {
    console.error(
      `poc: binary not found or not executable: ${binaryArg} (build it first; the harness never builds)`,
    );
    return 2;
  }

  const port = await freePort();
  let server = await ctx.startServer(port);
  let origin = server.origin;
  const environmentId = server.environmentId;
  // HOME for the poc binary is the disposable root: HOME/.kcode is
  // exactly the server base-dir, so discovery reads the real runtime
  // file of this disposable server (never a symlink, never live data).
  const runtimePath = NodePath.join(ctx.root, ".kcode", "userdata", "server-runtime.json");
  if (runtimePath !== NodePath.join(ctx.baseDir, "userdata", "server-runtime.json")) {
    throw new Error("poc: internal runtime path mismatch");
  }
  const runtimeInfo = JSON.parse(NodeFS.readFileSync(runtimePath, "utf8")) as Record<
    string,
    unknown
  >;
  if (runtimeInfo.pid !== server.pid || runtimeInfo.origin !== origin) {
    throw new Error("poc: runtime file does not name the spawned server captured pid/origin");
  }
  const fingerprintAtStart = fingerprintFile(runtimePath);
  let fingerprintAfterRestart: string | null = null;
  record(
    "poc server verified before pairing",
    true,
    `pid=${server.pid} origin=${origin} environmentId=${environmentId} runtime=<root>/.kcode/userdata/server-runtime.json fingerprintCaptured=1`,
  );

  const grantA = await ctx.createPairingCredential("gpui-spike-poc-a");
  const clientB = await connectExchangedClient(
    origin,
    await ctx.createPairingCredential("gpui-spike-poc-b"),
    "poc-oracle-b",
  );
  const { projectId, threadId } = await setupProjectAndThread(ctx);
  const wsB = await connectClient(clientB, origin);
  await wsB.probe();
  record(
    "poc oracle session B connected",
    true,
    `b=${clientB.sessionId} (separate session; its grant is never handed to the poc binary)`,
  );
  // Fresh third grant for the explicit remote path only. Minted here,
  // after setup; it reaches the binary solely through its env and is
  // never logged (rememberSecret scrubs it from every log line).
  const grantC = await ctx.createPairingCredential("gpui-spike-poc-c-remote");
  record(
    "poc remote grant C minted",
    true,
    "fresh third grant passed to the poc binary in env only; never logged",
  );

  const pocEnv: NodeJS.ProcessEnv = { ...ctx.env };
  pocEnv.HOME = ctx.root;
  pocEnv.SPIKE_ORIGIN = origin;
  pocEnv.SPIKE_ENVIRONMENT_ID = environmentId;
  pocEnv.SPIKE_GRANT = grantA;
  pocEnv.SPIKE_GRANT_REMOTE = grantC;
  pocEnv.SPIKE_PROJECT_ID = projectId;
  pocEnv.SPIKE_THREAD_ID = threadId;
  pocEnv.SPIKE_CWD = ctx.projectDir;
  pocEnv.SPIKE_POC_REPLAY = "1";
  delete pocEnv.SPIKE_GRANT_B;

  const oracleCounts = async (
    oracleThreadId: string,
    textHash: string,
  ): Promise<PocSnapshotCounts> => {
    const socket = clientB.ws;
    if (socket === null || !socket.isOpen) {
      throw new Error("poc oracle: session B socket is not open");
    }
    const snapshot = await socket.firstChunk(
      "orchestration.subscribeThread",
      { threadId: oracleThreadId, acceptBoundedSnapshot: true },
      WS_REQUEST_TIMEOUT_MS,
    );
    return pocSnapshotCounts(snapshot, textHash);
  };

  logLine(`poc: spawning ${binaryPath} (HOME=<disposable root>, SPIKE_POC_REPLAY=1)`);
  const child = NodeChildProcess.spawn(binaryPath, [], {
    cwd: process.cwd(),
    env: pocEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exitPromise = trackChild(child);
  const writeToChild = (text: string): void => {
    try {
      child.stdin?.write(text);
    } catch {
      // Child already gone; its exit code below records the failure.
    }
  };

  let baselineRuns = -1;
  let baselineMessages = -1;
  let handledRestart = false;
  let pocSecretSeen = false;
  let stderrStreamError: Error | null = null;
  // Stderr is buffered whole-line by the streamer, so secrets split
  // across chunks are still redacted whole; "[redacted]" in an emitted
  // line means the raw line carried a secret or credential shape.
  const stderrStreamer = new RedactingLineStreamer((text) => {
    if (text.includes("[redacted]")) pocSecretSeen = true;
    const line = text.replace(/\n$/, "");
    if (line.trim().length > 0) {
      logLine(`poc-contract stderr: ${line.slice(0, 400)}`);
    }
  });
  let lineQueue: Promise<void> = Promise.resolve();
  const isCheckpointLine = (rawLine: string): boolean => {
    try {
      const parsed = JSON.parse(rawLine) as PocChildMessage;
      return parsed.type === "checkpoint";
    } catch {
      return false;
    }
  };
  const handleLine = (rawLine: string): void => {
    lineQueue = lineQueue
      .then(async () => {
        const line = rawLine.trim();
        if (line.length === 0) return;
        if (redact(line) !== line) pocSecretSeen = true;
        let parsed: PocChildMessage;
        try {
          parsed = JSON.parse(line) as PocChildMessage;
        } catch {
          record(
            "poc-contract output shape",
            false,
            `non-JSON line from poc binary: ${redact(line.slice(0, 200))}`,
          );
          return;
        }
        const kind = typeof parsed.type === "string" ? parsed.type : "?";
        const step = typeof parsed.step === "string" ? parsed.step : "?";
        const detail = typeof parsed.detail === "string" ? parsed.detail : "";
        if (kind === "pass") {
          record(`poc ${step}`, true, detail.length > 0 ? detail : "ok");
          return;
        }
        if (kind === "fail") {
          record(`poc ${step}`, false, detail.length > 0 ? detail : "reported failure");
          return;
        }
        if (kind === "diagnostics") {
          logLine(`poc diagnostics ${step}: ${redact(detail.slice(0, 400))}`);
          return;
        }
        if (kind === "done") {
          logLine(`poc done: ${redact(detail.slice(0, 400))}`);
          return;
        }
        if (kind !== "checkpoint") {
          record("poc-contract output shape", false, `unknown message type '${kind}'`);
          return;
        }
        const checkpointThread = typeof parsed.threadId === "string" ? parsed.threadId : "";
        if (step === "pre-ambiguous") {
          const textHash = typeof parsed.textHash === "string" ? parsed.textHash : "";
          if (textHash.length === 0) {
            throw new Error("pre-ambiguous checkpoint carried no first-message textHash");
          }
          // Bounded propagation at B: poll fresh snapshots until the
          // first run is interrupted/cancelled with matching counts.
          // The deadline only fails closed (abort); it never relaxes.
          const interruptDeadline = Date.now() + 60_000;
          let counts = await oracleCounts(checkpointThread, textHash);
          let polls = 1;
          while (!pocInterruptOracleOk(counts) && Date.now() < interruptDeadline) {
            await delay(500);
            counts = await oracleCounts(checkpointThread, textHash);
            polls += 1;
          }
          const interruptOk = pocInterruptOracleOk(counts);
          record(
            "poc oracle interrupt verification (B)",
            interruptOk,
            `thread=${checkpointThread} hashCount=${counts.hashCount} turnCount=${counts.turnCount} runsForMessage=${counts.runsForMessage} interrupted=${counts.interruptedRunsForMessage} cancelled=${counts.cancelledRunsForMessage} terminal=${counts.terminalRunsForMessage} nonTerminal=${counts.nonTerminalRunsForMessage} textMatches=${counts.textMatches} polls=${polls}`,
          );
          if (!interruptOk) {
            writeToChild("abort interrupt-oracle-not-terminal\n");
            return;
          }
          baselineRuns = counts.runs;
          baselineMessages = counts.messages;
          record(
            "poc oracle baseline (B)",
            true,
            `thread=${checkpointThread} runs=${counts.runs} messages=${counts.messages} hasMore=${counts.hasMore} interruptTerminal=${counts.terminalRunsForMessage}`,
          );
          writeToChild(
            `go runs=${counts.runs} messages=${counts.messages} ${JSON.stringify({
              hashCount: counts.hashCount,
              turnCount: counts.turnCount,
              runsForMessage: counts.runsForMessage,
              interruptedRunsForMessage: counts.interruptedRunsForMessage,
              cancelledRunsForMessage: counts.cancelledRunsForMessage,
              terminalRunsForMessage: counts.terminalRunsForMessage,
              nonTerminalRunsForMessage: counts.nonTerminalRunsForMessage,
              textMatches: counts.textMatches,
            })}\n`,
          );
          return;
        }
        if (step === "post-ambiguous") {
          const textHash = typeof parsed.textHash === "string" ? parsed.textHash : "";
          const counts = await oracleCounts(checkpointThread, textHash);
          const runsDelta = baselineRuns >= 0 ? counts.runs - baselineRuns : -1;
          // Exactly-once by message id (rpc replay_counts shape): one
          // user message, one user turn, one run for that message, and
          // exactly one new run since the pre-send baseline.
          const oracleOk =
            counts.hashCount === 1 &&
            counts.turnCount === 1 &&
            counts.runsForMessage === 1 &&
            runsDelta === 1 &&
            counts.textMatches;
          record(
            "poc oracle after ambiguous disconnect (B)",
            oracleOk,
            `thread=${checkpointThread} messages=${counts.messages} hashCount=${counts.hashCount} turnCount=${counts.turnCount} runs=${counts.runs} runsForMessage=${counts.runsForMessage} runsDelta=${runsDelta} textMatches=${counts.textMatches} baselineMessages=${baselineMessages} hasMore=${counts.hasMore}`,
          );
          writeToChild(
            `oracle ${JSON.stringify({
              hashCount: counts.hashCount,
              turnCount: counts.turnCount,
              runsDelta,
              runsForMessage: counts.runsForMessage,
              textMatches: counts.textMatches,
              messages: counts.messages,
              runs: counts.runs,
            })}\n`,
          );
          return;
        }
        if (step === "restart") {
          const oldPid = server.pid;
          const oldPort = server.port;
          const oldOrigin = origin;
          const oldEnvironmentId = server.environmentId;
          await ctx.stopServer(server);
          let restartPort = oldPort;
          if (movePort) {
            do {
              restartPort = await freePort();
            } while (restartPort === oldPort);
          }
          server = await ctx.startServer(restartPort);
          handledRestart = true;
          fingerprintAfterRestart = fingerprintFile(runtimePath);
          const stable = movePort
            ? server.environmentId === oldEnvironmentId &&
              server.pid !== oldPid &&
              server.port === restartPort &&
              server.port !== oldPort &&
              sameLoopbackExceptPort(oldOrigin, server.origin)
            : server.environmentId === oldEnvironmentId && server.origin === oldOrigin;
          record(
            movePort
              ? "poc server restart (new port, same environment)"
              : "poc server restart (same port/environment)",
            stable && server.pid !== oldPid,
            `oldPid=${oldPid} newPid=${server.pid} oldOrigin=${oldOrigin} origin=${server.origin} environmentId=${server.environmentId}`,
          );
          if (stable) origin = server.origin;
          if (movePort && !stable) {
            writeToChild("abort restart-not-stable\n");
            return;
          }
          try {
            const reconnected = await connectClient(clientB, origin);
            await reconnected.probe();
            record("poc oracle B reconnects after restart", true, `b=${clientB.sessionId}`);
          } catch (error) {
            record(
              "poc oracle B reconnects after restart",
              false,
              error instanceof Error ? error.message : String(error),
            );
          }
          writeToChild(movePort ? `go origin=${server.origin}\n` : "go\n");
          return;
        }
        if (step === "dropping") {
          logLine("poc: binary is dropping its session and quitting");
          return;
        }
        record("poc-contract checkpoint", false, `unknown checkpoint step '${step}'`);
        // The binary blocks on stdin at a checkpoint; an unanswered
        // unknown step would burn the whole child lifetime budget.
        writeToChild("abort\n");
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        record("poc harness interaction", false, redact(message).slice(0, 400));
        // Any checkpoint error answers abort so the binary fails fast
        // instead of blocking on stdin until the lifetime timeout. The
        // dropping checkpoint never reads a reply, so answering it too
        // is harmless buffered input.
        if (isCheckpointLine(rawLine)) writeToChild("abort\n");
      });
  };

  let stdoutBuffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString();
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex);
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      handleLine(line);
      newlineIndex = stdoutBuffer.indexOf("\n");
    }
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    if (stderrStreamError !== null) return;
    try {
      stderrStreamer.push(chunk);
    } catch (error) {
      stderrStreamError = error instanceof Error ? error : new Error(String(error));
      record("poc stderr stream", false, redact(stderrStreamError.message).slice(0, 400));
      void stopChild(child);
    }
  });
  const stderrEnded = new Promise<void>((resolve) => {
    child.stderr?.once("end", resolve);
    child.stderr?.once("close", resolve);
    child.once("close", () => resolve());
    if (!child.stderr) resolve();
  });

  const raced = await Promise.race([
    exitPromise.then((value) => ({ kind: "exit" as const, value })),
    delay(POC_CHILD_TIMEOUT_MS).then(() => ({ kind: "timeout" as const, value: null })),
  ]);
  let info: ExitInfo;
  if (raced.kind === "timeout") {
    record(
      "poc-contract lifetime",
      false,
      `exceeded ${POC_CHILD_TIMEOUT_MS}ms; stopping captured pid ${child.pid ?? "?"}`,
    );
    info = (await stopChild(child, STOP_GRACE_MS)) ?? { code: null, signal: "SIGKILL" };
  } else {
    info = raced.value as ExitInfo;
  }
  // Drain buffered stderr bytes through the streamer before judging the
  // log path: an unterminated final line is redacted whole by flush().
  await withTimeout(stderrEnded, 5_000);
  if (stderrStreamError === null) {
    try {
      stderrStreamer.flush();
    } catch (error) {
      stderrStreamError = error instanceof Error ? error : new Error(String(error));
      record("poc stderr stream", false, redact(stderrStreamError.message).slice(0, 400));
    }
  }
  if (stdoutBuffer.trim().length > 0) handleLine(stdoutBuffer);
  await lineQueue;
  const childOk = info.code === 0;
  record(
    "poc-contract exit",
    childOk,
    `code=${info.code} signal=${info.signal} timedOut=${raced.kind === "timeout"}`,
  );
  record(
    "poc logs free of secrets",
    !pocSecretSeen,
    pocSecretSeen
      ? "redaction altered poc-contract output; secret-shaped text reached the log path"
      : "no known secret or credential shape in poc-contract stdout/stderr",
  );

  // After the binary drops its session and quits, the disposable
  // server and the oracle socket must both still be alive, and the
  // runtime file must be untouched since the restart (or start).
  const descriptor = await fetchJson(`${origin}/.well-known/kcode/environment`, {
    headers: { accept: "application/json" },
    timeoutMillis: 5_000,
  }).catch(() => null);
  const aliveId =
    descriptor !== null && typeof descriptor.json === "object" && descriptor.json !== null
      ? (descriptor.json as Record<string, unknown>).environmentId
      : null;
  record(
    "server alive after poc session drop/quit",
    aliveId === environmentId,
    `descriptor environmentId=${String(aliveId)} pid=${server.pid}`,
  );
  try {
    const socket = clientB.ws;
    if (socket !== null && socket.isOpen) {
      await socket.probe();
    } else {
      const reconnected = await connectClient(clientB, origin);
      await reconnected.probe();
    }
    record("oracle socket alive after poc session drop/quit", true, `b=${clientB.sessionId}`);
  } catch (error) {
    record(
      "oracle socket alive after poc session drop/quit",
      false,
      error instanceof Error ? error.message : String(error),
    );
  }
  const expectedFingerprint = fingerprintAfterRestart ?? fingerprintAtStart;
  let fingerprintNow: string | null = null;
  try {
    fingerprintNow = fingerprintFile(runtimePath);
  } catch {
    fingerprintNow = null;
  }
  record(
    "runtime file untouched after poc exit",
    fingerprintNow !== null && fingerprintNow === expectedFingerprint,
    handledRestart ? "unchanged since post-restart capture" : "unchanged since start capture",
  );
  const savedDir = NodePath.join(ctx.root, "Library", "Application Support", "KCode GPUI");
  if (NodeFS.existsSync(savedDir)) {
    const entries = NodeFS.readdirSync(savedDir);
    record(
      "saved store dir empty after forget",
      entries.length === 0,
      `${entries.length} entr${entries.length === 1 ? "y" : "ies"} under the GPUI saved-store dir`,
    );
  } else {
    record("saved store dir empty after forget", true, "saved-store dir absent after forget");
  }

  return failedRequired() === 0 && childOk ? 0 : 1;
}

// selftest (offline; no server, no network beyond an ephemeral listen)

async function runSelftest(): Promise<number> {
  let failures = 0;
  const check = (name: string, ok: boolean, detail: string): void => {
    if (!ok) failures += 1;
    logLine(`${ok ? "PASS" : "FAIL"} selftest ${name}: ${detail}`);
  };

  const fakeParent: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    KCODE_TOKEN: "parent-token-value",
    KCODE_DEV_AUTH_TOKEN: "parent-dev-token-value",
    NODE_OPTIONS: "--import /tmp/evil.mjs",
    HTTP_PROXY: "http://proxy.example.test:8080",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    GITHUB_TOKEN: "gh-token-value",
    AWS_SECRET_ACCESS_KEY: "aws-secret-value",
    DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
    RUSTUP_HOME: "/parent-home/.rustup",
    CARGO_HOME: "/parent-home/.cargo",
  };
  const env = buildSanitizedEnv(
    fakeParent,
    "/tmp/fake-home",
    "/tmp/fake-home/.kcode",
    "/tmp/fake-tmp",
  );
  check(
    "sanitizer strips secrets/forwarding",
    env.KCODE_TOKEN === undefined &&
      env.KCODE_DEV_AUTH_TOKEN === undefined &&
      env.NODE_OPTIONS === undefined &&
      env.HTTP_PROXY === undefined &&
      env.SSH_AUTH_SOCK === undefined &&
      env.GITHUB_TOKEN === undefined &&
      env.AWS_SECRET_ACCESS_KEY === undefined &&
      env.DYLD_INSERT_LIBRARIES === undefined &&
      env.RUSTUP_HOME === undefined &&
      env.CARGO_HOME === undefined,
    "no parent credentials, cargo dirs, or injection vars survive",
  );
  check(
    "sanitizer pins HOME/KCODE_HOME/TMPDIR",
    env.HOME === "/tmp/fake-home" &&
      env.KCODE_HOME === "/tmp/fake-home/.kcode" &&
      env.TMPDIR === "/tmp/fake-tmp" &&
      env.PATH === "/usr/bin:/bin",
    "disposable locations win; PATH preserved",
  );

  rememberSecret("super-secret-token-value-123");
  const scrubbed = redact("wsTicket=abc123 token=xyz Bearer qqq super-secret-token-value-123");
  check(
    "redaction",
    !scrubbed.includes("abc123") &&
      !scrubbed.includes("super-secret-token-value-123") &&
      scrubbed.includes("[redacted]"),
    "tickets, bearer tokens, and known secrets are scrubbed",
  );

  // Permanent pairing codes: canonical hyphenated and compact spellings,
  // including lowercase pastes (normalization uppercases before matching).
  const canonicalCode = "KCP-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ";
  const compactCode = "KCP23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
  const scrubbedCanonical = redact(`pairing ${canonicalCode} done`);
  const scrubbedCompact = redact(`pairing ${compactCode} done`);
  const scrubbedLower = redact(
    `pairing ${canonicalCode.toLowerCase()} ${compactCode.toLowerCase()}`,
  );
  check(
    "redaction removes canonical and compact permanent codes",
    scrubbedCanonical === "pairing [redacted] done" &&
      scrubbedCompact === "pairing [redacted] done" &&
      !scrubbedLower.includes("2345") &&
      !scrubbedLower.includes("6789") &&
      scrubbedLower.includes("[redacted]"),
    "hyphenated canonical and compact KCP permanent codes are scrubbed whole",
  );

  // Exec streaming: whole-line redaction across chunk splits, JSON kept
  // parseable, stdout/stderr kept apart, unterminated tail flushed on flush().
  {
    rememberSecret("exec-grant-value-123456");
    const stdoutLines: Array<string> = [];
    const stderrLines: Array<string> = [];
    const stdoutStreamer = new RedactingLineStreamer((text) => stdoutLines.push(text));
    const stderrStreamer = new RedactingLineStreamer((text) => stderrLines.push(text));
    stdoutStreamer.push(Buffer.from('{"grant":"exec-grant-val'));
    stdoutStreamer.push(Buffer.from('ue-123456","ok":true}\nplain Bearer abcdef done\n'));
    stdoutStreamer.push(Buffer.from("tail without newline"));
    stderrStreamer.push(Buffer.from("err line exec-grant-value-123456\n"));
    stdoutStreamer.flush();
    stderrStreamer.flush();
    let jsonOk = false;
    try {
      jsonOk = (JSON.parse(stdoutLines[0] ?? "") as Record<string, unknown>).ok === true;
    } catch {
      jsonOk = false;
    }
    check(
      "exec streamer redacts known grants as whole lines, preserves JSON",
      stdoutLines.length === 3 &&
        stderrLines.length === 1 &&
        !stdoutLines.join("").includes("exec-grant-value-123456") &&
        stdoutLines[0]?.includes("[redacted]") === true &&
        stdoutLines[1]?.includes("Bearer [redacted]") === true &&
        jsonOk,
      "secret split across chunks is scrubbed; JSON line still parses",
    );
    check(
      "exec streamer distinguishes streams and flushes unterminated tail",
      stdoutLines[2] === "tail without newline" &&
        stderrLines[0]?.startsWith("err line [redacted]") === true &&
        !(stdoutLines[0] ?? "").includes("err line"),
      "stderr never lands on stdout; final partial line is emitted by flush()",
    );
    const overflowLines: Array<string> = [];
    const overflowStreamer = new RedactingLineStreamer((text) => overflowLines.push(text));
    let overflowRefused = false;
    try {
      overflowStreamer.push(Buffer.from("x".repeat(MAX_STREAMED_LINE_CHARS + 1)));
    } catch {
      overflowRefused = true;
    }
    check(
      "exec streamer fails closed on overlarge line",
      overflowRefused && overflowLines.length === 0,
      "oversized line is refused, not emitted unredacted",
    );
  }

  let refusedRoot = false;
  try {
    assertDisposableTempRoot("/");
  } catch {
    refusedRoot = true;
  }
  check("temp-root guard refuses real paths", refusedRoot, "'/' is not removable");

  const port = await freePort();
  check("ephemeral port allocation", port > 0 && port < 65_536, `port=${port}`);

  const parsed = extractJson('noise line\n{"a":1,"b":[2,3]}\n');
  check(
    "extractJson tolerates log noise",
    (parsed as Record<string, unknown>).a === 1,
    "JSON found after a noise line",
  );

  const repoRoot = findRepoRoot(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)));
  check(
    "repo root discovery",
    NodeFS.existsSync(NodePath.join(repoRoot, "apps/server/src/bin.ts")),
    repoRoot,
  );

  check(
    "snapshot environmentId extraction",
    environmentIdFromSnapshot({ config: { environment: { environmentId: "env-1" } } }) ===
      "env-1" &&
      environmentIdFromSnapshot({
        config: JSON.stringify({ environment: { environmentId: "env-2" } }),
      }) === "env-2",
    "object and string-encoded configs both parse",
  );

  // POC oracle helpers: FNV-1a vectors and snapshot counting (offline).
  check(
    "fnv1a64 vectors",
    fnv1a64Hex("") === "cbf29ce484222325" && fnv1a64Hex("a") === "af63dc4c8601ec8c",
    "empty and single-byte hashes match the reference values",
  );
  {
    const targetHash = fnv1a64Hex("hello poc");
    const duplicated = pocSnapshotCounts(
      {
        kind: "snapshot",
        projection: {
          messages: [
            { id: "m1", role: "user", text: "hello poc" },
            { id: "m2", role: "assistant", text: "answer" },
            { id: "m3", role: "user", text: "hello poc" },
          ],
          runs: [{ id: "r1", userMessageId: "m1" }, { id: "r2" }],
          turnItems: [
            { id: "t1", type: "user_message", messageId: "m1", text: "hello poc" },
            { id: "t2", type: "assistant_message", text: "answer" },
          ],
        },
      },
      targetHash,
    );
    check(
      "poc snapshot counts duplicates by hash and message id",
      duplicated.messages === 3 &&
        duplicated.hashCount === 2 &&
        duplicated.turnCount === 1 &&
        duplicated.runs === 2 &&
        duplicated.runsForMessage === 1 &&
        duplicated.textMatches &&
        duplicated.hasMore === false,
      "two matching user messages, one turn and one run by message id, without printing texts",
    );
    const omittedText = pocSnapshotCounts(
      {
        kind: "snapshot",
        projection: {
          messages: [{ id: "m9", role: "user", text: "hello poc" }],
          runs: [{ id: "r9", userMessageId: "m9" }],
          turnItems: [{ id: "t9", type: "user_message", messageId: "m9" }],
        },
      },
      targetHash,
    );
    check(
      "poc snapshot counts a deduped turn item with omitted text",
      omittedText.hashCount === 1 &&
        omittedText.turnCount === 1 &&
        omittedText.runsForMessage === 1 &&
        omittedText.textMatches,
      "turn counted by messageId even though its text is omitted; text matches via the user message",
    );
    const noTurns = pocSnapshotCounts(
      { kind: "snapshot", projection: { messages: [], runs: [] } },
      targetHash,
    );
    const visibleTurns = pocSnapshotCounts(
      {
        kind: "snapshot",
        hasMoreHistory: true,
        projection: {
          messages: [{ id: "m9", role: "user", text: "hello poc" }],
          runs: [],
          visibleTurnItems: [
            { item: { type: "user_message", messageId: "m9", text: "hello poc" } },
          ],
        },
      },
      targetHash,
    );
    check(
      "poc snapshot turn absence and visible rows",
      noTurns.turnCount === -1 &&
        noTurns.runsForMessage === 0 &&
        !noTurns.textMatches &&
        visibleTurns.turnCount === 1 &&
        visibleTurns.hashCount === 1 &&
        visibleTurns.hasMore === true,
      "absent turn items stay -1; visible row items are counted by messageId",
    );
    const runCounts = (status: string): PocSnapshotCounts =>
      pocSnapshotCounts(
        {
          kind: "snapshot",
          projection: {
            messages: [{ id: "m9", role: "user", text: "hello poc" }],
            runs: [{ id: "r9", userMessageId: "m9", status }],
            turnItems: [{ id: "t9", type: "user_message", messageId: "m9" }],
          },
        },
        targetHash,
      );
    const interruptedRun = runCounts("interrupted");
    const cancelledRun = runCounts("cancelled");
    check(
      "poc interrupt oracle accepts interrupted and cancelled runs",
      interruptedRun.interruptedRunsForMessage === 1 &&
        interruptedRun.terminalRunsForMessage === 1 &&
        interruptedRun.nonTerminalRunsForMessage === 0 &&
        pocInterruptOracleOk(interruptedRun) &&
        cancelledRun.cancelledRunsForMessage === 1 &&
        cancelledRun.terminalRunsForMessage === 1 &&
        pocInterruptOracleOk(cancelledRun),
      "exactly one matching run in a terminal interrupt status passes",
    );
    const completedRun = runCounts("completed");
    const runningRun = runCounts("running");
    check(
      "poc interrupt oracle rejects completed and running runs",
      completedRun.terminalRunsForMessage === 0 &&
        !pocInterruptOracleOk(completedRun) &&
        runningRun.nonTerminalRunsForMessage === 1 &&
        runningRun.terminalRunsForMessage === 0 &&
        !pocInterruptOracleOk(runningRun),
      "inactive is not enough: only interrupted/cancelled passes, never relaxed",
    );
  }
  check(
    "poc move-port origin differs only by loopback port",
    sameLoopbackExceptPort("http://127.0.0.1:1111", "http://127.0.0.1:2222") &&
      !sameLoopbackExceptPort("http://127.0.0.1:1111", "http://127.0.0.1:1111") &&
      !sameLoopbackExceptPort("http://127.0.0.1:1111", "http://localhost:2222") &&
      !sameLoopbackExceptPort("http://127.0.0.1:1111", "http://192.0.2.1:2222") &&
      !sameLoopbackExceptPort("http://127.0.0.1:1111", "http://127.0.0.1:2222/path") &&
      loopbackOriginPort("http://127.0.0.1:2222") === 2222 &&
      loopbackOriginPort("https://127.0.0.1:2222") === null,
    "same scheme/host with a different loopback port passes; same port, other host, path, and https refuse",
  );

  // POC click-smoke helpers: arg gate, snapshot shells, stage counts, verdict.
  check(
    "poc-click-smoke arg detection is exec-only",
    hasPocClickSmokeArg(["native/target/debug/kcode-gpui-spike", "--poc-click-smoke", "--dark"]) &&
      !hasPocClickSmokeArg(["native/target/debug/kcode-gpui-spike", "--dark"]) &&
      !hasPocClickSmokeArg(["--poc-click-smoke"]),
    "flag after the exec command enables the mode; the mode word alone does not",
  );
  {
    const unsettledShell = clickSmokeShellFromSnapshot({
      kind: "snapshot",
      projection: {
        thread: {
          id: "thread:a",
          title: SPIKE_FIRST_MESSAGE,
          projectId: "project:x",
          settledOverride: null,
          settledAt: null,
          archivedAt: null,
          deletedAt: null,
        },
      },
    });
    const settledShell = clickSmokeShellFromSnapshot({
      projection: {
        thread: {
          id: "thread:b",
          title: SPIKE_SECOND_MESSAGE,
          projectId: "project:x",
          settledOverride: "settled",
          settledAt: "2026-01-01T00:00:00Z",
        },
      },
    });
    check(
      "poc-click-smoke snapshot shell extraction and settled pair",
      unsettledShell?.id === "thread:a" &&
        unsettledShell.settled === false &&
        settledShell?.settled === true &&
        clickSmokeShellFromSnapshot({ kind: "synchronized" }) === null,
      "projection.thread shells parse; override decides settled; synchronized-only chunks yield null",
    );
    const stageSample =
      "mouse-down row-click select-action select subscribe subscribed response timeline light dark";
    check(
      "poc-click-smoke stage counts are token-bounded",
      POC_CLICK_SMOKE_STAGES.every((stage) => countPocClickSmokeStage(stageSample, stage) === 1) &&
        countPocClickSmokeStage("select-action subscribed", "select") === 0 &&
        countPocClickSmokeStage("select-action subscribed", "subscribe") === 0,
      "each fixed stage counts once; select/subscribe do not count inside longer stages",
    );
    rememberSecret("click-smoke-grant-value-123");
    const dirtySamples = [
      "stage mouse-down click-smoke-grant-value-123",
      "authorization Bearer abcdefghij",
      "origin https://127.0.0.1:4321/ws",
      "pairing KCP1234567890ABCDEFGHIJ",
      "pairing KCP-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ",
      SPIKE_FIRST_MESSAGE,
      SPIKE_SECOND_MESSAGE,
      "access_token=abcdefghij",
    ];
    check(
      "poc-click-smoke log verdict rejects credential shapes and message text",
      pocClickSmokeLogIsCredentialClean(stageSample, "http://127.0.0.1:4321") &&
        dirtySamples.every(
          (sample) => !pocClickSmokeLogIsCredentialClean(sample, "http://127.0.0.1:4321"),
        ),
      "stage-only text is clean; grants, bearer tokens, codes, urls, and messages are dirty",
    );
  }

  // Fake-socket wire test: headers, batched frames, Ack, Interrupt, rejects.
  {
    const globals = globalThis as unknown as Record<string, unknown>;
    const originalWebSocket = globals.WebSocket;
    interface FakeSocket {
      sent: Array<Record<string, unknown>>;
      listeners: Record<string, Array<(event: never) => void>>;
    }
    const instances: Array<FakeSocket> = [];
    class FakeWebSocket {
      readyState = 0;
      binaryType = "";
      sent: Array<Record<string, unknown>> = [];
      listeners: Record<string, Array<(event: never) => void>> = {};
      constructor() {
        instances.push(this as unknown as FakeSocket);
      }
      addEventListener(type: string, listener: (event: never) => void): void {
        (this.listeners[type] ??= []).push(listener);
      }
      removeEventListener(): void {
        return;
      }
      emit(type: string, event: unknown): void {
        for (const listener of this.listeners[type] ?? []) listener(event as never);
      }
      send(data: string): void {
        this.sent.push(JSON.parse(data) as Record<string, unknown>);
      }
      close(): void {
        this.readyState = 3;
        this.emit("close", {});
      }
    }
    globals.WebSocket = FakeWebSocket;
    try {
      const client = new WsRpcClient("selftest-ws");
      const connecting = client.connect("ws://127.0.0.1/ws?wsTicket=fake");
      const fake = instances[0] as unknown as FakeWebSocket;
      fake.readyState = 1;
      fake.emit("open", {});
      await connecting;
      check(
        "fake socket binaryType",
        fake.binaryType === "arraybuffer",
        "binaryType=arraybuffer set",
      );
      const chunkPromise = client.firstChunk("subscribeServerConfig", {}, 2_000);
      const requestFrame = fake.sent[0] as Record<string, unknown>;
      const requestId = String(requestFrame.id);
      check(
        "request frame carries headers",
        Array.isArray(requestFrame.headers) && requestFrame.headers.length === 0,
        "headers: [] present (server rejects frames without it)",
      );
      fake.emit("message", {
        data: JSON.stringify([
          {
            _tag: "Chunk",
            requestId,
            values: [{ config: { environment: { environmentId: "env-9" } } }],
          },
          { _tag: "Ping" },
        ]),
      });
      const chunk = (await chunkPromise) as {
        config?: { environment?: { environmentId?: string } };
      };
      check(
        "batched chunk resolves firstChunk",
        chunk?.config?.environment?.environmentId === "env-9",
        "array batch frame handled",
      );
      const tags = fake.sent.map((frame) => frame._tag);
      check(
        "chunk acked and interrupted",
        tags.includes("Ack") && tags.includes("Interrupt") && tags.includes("Pong"),
        `sent tags after batch: ${tags.join(",")}`,
      );
      const failing = client.firstChunk("subscribeServerConfig", {}, 2_000);
      const failingId = String((fake.sent[fake.sent.length - 1] as Record<string, unknown>).id);
      fake.emit("message", {
        data: JSON.stringify({
          _tag: "Exit",
          requestId: failingId,
          exit: { _tag: "Failure", cause: [] },
        }),
      });
      let rejected = false;
      try {
        await failing;
      } catch {
        rejected = true;
      }
      check("chunk waiter rejected on Exit failure", rejected, "no hang until timeout");
    } finally {
      if (originalWebSocket === undefined) delete globals.WebSocket;
      else globals.WebSocket = originalWebSocket;
    }
  }

  logLine(`selftest done: ${failures === 0 ? "all checks passed" : `${failures} failure(s)`}`);
  return failures === 0 ? 0 : 1;
}

// entry point

const USAGE = `usage:
  node service/run.ts coexist          live two-client coexistence proof on a fresh temp server
  node service/run.ts exec <command> [args...]
                                       fresh temp server, then spawn <command> with SPIKE_* env
  node service/run.ts poc <binary> [--move-port]
                                       Session contract proof: fresh temp server + oracle session,
                                       spawn <binary> (prebuilt) with HOME=<temp root> and
                                       SPIKE_POC_REPLAY=1, grants only in env; the binary drives
                                       the public Session API, this parent owns CLI setup, the
                                       oracle snapshot, and any server restart (captured pid only;
                                       --move-port restarts on a fresh loopback port and replies
                                       with the new verified origin)
  node service/run.ts selftest         offline checks only (no server)
  node service/run.ts --help

exec env: SPIKE_ORIGIN SPIKE_ENVIRONMENT_ID SPIKE_GRANT SPIKE_GRANT_B
          SPIKE_CWD SPIKE_THREAD_ID SPIKE_PROJECT_ID SPIKE_REVOKE
          PATH HOME KCODE_HOME (prebuilt binaries only; no cargo/rustup forwarding;
          HOME is the disposable temp root so HOME/.kcode resolves exactly)
          only with --poc-click-smoke: SPIKE_THREAD_ID_B (a second Replay thread
          in the same project); after the child exits, its isolated gpui.log is
          counted by fixed stage and checked credential-clean before cleanup
poc env:  SPIKE_ORIGIN SPIKE_ENVIRONMENT_ID SPIKE_GRANT SPIKE_GRANT_REMOTE
          SPIKE_PROJECT_ID SPIKE_THREAD_ID SPIKE_CWD SPIKE_POC_REPLAY=1 HOME KCODE_HOME
          (the oracle grant stays in this parent; never handed to the binary;
          SPIKE_GRANT_REMOTE is a fresh third grant for the remote path only)
optional: GPUI_SPIKE_EXEC_TIMEOUT_MS bounds the exec child lifetime`;

let activeContext: HarnessContext | null = null;
let signalExitCode = 0;

async function shutdownFromSignal(signal: string): Promise<void> {
  signalExitCode = signal === "SIGINT" ? 130 : 143;
  console.error(redact(`service harness received ${signal}; stopping spawned children`));
  try {
    await activeContext?.cleanup();
  } catch (error) {
    console.error(
      redact(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`),
    );
  } finally {
    process.exit(signalExitCode);
  }
}

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const [mode, ...rest] = argv;
  if (mode === "--help" || mode === "-h" || mode === undefined) {
    console.log(USAGE);
    return mode === undefined ? 2 : 0;
  }
  if (mode === "selftest") return runSelftest();
  if (mode !== "coexist" && mode !== "exec" && mode !== "poc") {
    console.error(`unknown mode '${mode}'\n${USAGE}`);
    return 2;
  }

  process.once("SIGINT", () => void shutdownFromSignal("SIGINT"));
  process.once("SIGTERM", () => void shutdownFromSignal("SIGTERM"));

  const ctx = await createContext();
  activeContext = ctx;
  let exitCode = 0;
  try {
    logLine(`disposable root: ${ctx.root} (removed on exit)`);
    if (mode === "coexist") {
      if (rest.length > 0) logLine(`note: ignoring extra coexist args: ${rest.join(" ")}`);
      exitCode = await runCoexist(ctx);
    } else if (mode === "poc") {
      const movePort = rest.includes("--move-port");
      const binaryArg = rest.find((arg) => arg !== "--move-port");
      exitCode = await runPoc(ctx, binaryArg, movePort);
    } else {
      exitCode = await runExec(ctx, rest);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(redact(`FAILED: ${message}`));
    if (mode === "coexist" || mode === "poc") {
      logLine(
        `${mode} summary: ${checks.length} check(s), ${failedRequired()} required failure(s)`,
      );
      for (const check of checks.filter((entry) => !entry.ok)) {
        logLine(`  ${check.required ? "FAIL" : "WARN"} ${check.name}: ${check.detail}`);
      }
    }
    exitCode = 1;
  }
  try {
    await ctx.cleanup();
  } catch (error) {
    console.error(
      redact(`cleanup failed: ${error instanceof Error ? error.message : String(error)}`),
    );
    exitCode = 1;
  } finally {
    activeContext = null;
  }
  return exitCode;
}

/** True only when this file is the process entry point, never when imported. */
function isMainModule(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return (
      NodeFS.realpathSync(entry) === NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

// Importing this module only defines the harness library: main() and its
// signal handlers run solely through this entry-point guard.
if (isMainModule()) {
  process.exitCode = await main(process.argv.slice(2));
}
