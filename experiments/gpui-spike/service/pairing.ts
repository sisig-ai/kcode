#!/usr/bin/env node
// GPUI spike permanent-pairing proof (PK-011): node service/pairing.ts <contract> <app>, --rust-only <contract>, or selftest.
// Never the live ~/.kcode home: fresh disposable context/server; parent owns lifecycle, auth CLI, and the exchange counter.
// A test-only loopback proxy counts only POST /oauth/token (statuses only); bodies, headers, and credentials are never logged.
// The Rust binary blocks at checkpoints where the parent must act; phases are judged by exact proxy deltas.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import {
  checkCli,
  createContext,
  delay,
  extractJson,
  failedRequired,
  fetchJson,
  freePort,
  getSessionState,
  logLine,
  record,
  redact,
  rememberSecret,
  runCapture,
  setupProjectAndThread,
  stopChild,
  stringField,
  trackChild,
  withTimeout,
  type HarnessContext,
  type ServerHandle,
} from "./run.ts";

const CHILD_TIMEOUT_MS = 900_000;
const APP_TIMEOUT_MS = 180_000;
const AUTH_REDACTED = "[redacted]";

function compactCode(code: string): string {
  return code.replace(/[\s-]/g, "").toUpperCase();
}

/** Credential-shape audit for captured text: known secrets and
 * credential assignments must be absent. Boolean only — the audited
 * text is never echoed into a log line. */
const localSecrets: Array<string> = [];

/** Register a secret with the shared redactor and this file's own
 * clean-audit list (the shared list itself is not exported). */
function rememberLocal(value: string): string {
  rememberSecret(value);
  if (value.length >= 8) localSecrets.push(value);
  return value;
}

function credentialCleanText(text: string): boolean {
  if (localSecrets.some((secret) => secret.length >= 8 && text.includes(secret))) return false;
  const candidate = text.split(AUTH_REDACTED).join("");
  const patterns = [
    /Bearer\s+\S+/i,
    /(?:wsTicket|access_token|subject_token|credential)\s*[:=]\s*\S+/i,
    /(?:^|[\s"'])token\s*[:=]\s*\S+/i,
    /"(?:access_token|subject_token|credential|token)"\s*:/i,
    /(?:Token:|Code:)\s*\S+/,
    /KCP(?:[-\s][2-9A-HJ-NP-Z]{4}){8}/i,
    /KCP[2-9A-HJ-NP-Z]{32}/i,
    /KCP[0-9A-Z]{16,}/i,
  ];
  return patterns.every((pattern) => !pattern.test(candidate));
}

function storeDirOf(ctx: HarnessContext): string {
  return NodePath.join(ctx.root, "Library", "Application Support", "KCode GPUI");
}

function readTextMaybe(path: string): string | null {
  try {
    const stat = NodeFS.lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return NodeFS.readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function filePresent(path: string): boolean {
  try {
    return NodeFS.lstatSync(path).isFile();
  } catch {
    return false;
  }
}

function modeOf(path: string): number | null {
  try {
    return NodeFS.statSync(path).mode & 0o777;
  } catch {
    return null;
  }
}

/// Rewrite the disposable server-runtime hint to the proxy origin
/// (pid and version preserved, port follows the origin). Returns the
/// verified pid, or null when the rewrite did not verify. The hint
/// file lives only inside the disposable context.
function rewriteRuntimeHintFile(
  path: string,
  proxyOrigin: string,
  proxyPort: number,
): number | null {
  try {
    const parsed: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const pid = rec.pid;
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return null;
    rec.origin = proxyOrigin;
    rec.port = proxyPort;
    NodeFS.writeFileSync(path, `${JSON.stringify(rec)}\n`);
    const check: unknown = JSON.parse(NodeFS.readFileSync(path, "utf8"));
    if (typeof check !== "object" || check === null || Array.isArray(check)) return null;
    const verified = check as Record<string, unknown>;
    return verified.pid === pid && verified.origin === proxyOrigin && verified.port === proxyPort
      ? pid
      : null;
  } catch {
    return null;
  }
}

class TokenProxy {
  count = 0;
  readonly statuses: Array<number> = [];
  port = 0;
  private server: NodeHttp.Server | null = null;
  private readonly sockets = new Set<NodeNet.Socket>();
  private readonly upstreamOrigin: string;

  constructor(upstreamOrigin: string) {
    this.upstreamOrigin = upstreamOrigin;
  }

  get origin(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  async start(): Promise<void> {
    const server = NodeHttp.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    server.on("upgrade", (req, socket, head) => this.handleUpgrade(req, socket, head));
    server.on("connection", (socket: NodeNet.Socket) => {
      this.sockets.add(socket);
      socket.once("close", () => this.sockets.delete(socket));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address();
    if (typeof address !== "object" || address === null) {
      throw new Error("counting proxy did not bind a loopback port");
    }
    this.port = address.port;
    this.server = server;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    if (server === null) return;
    await withTimeout(
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
      5_000,
    );
  }

  private async handleHttp(
    req: NodeHttp.IncomingMessage,
    res: NodeHttp.ServerResponse,
  ): Promise<void> {
    let pathname = "";
    try {
      pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    } catch {
      pathname = "";
    }
    const isTokenExchange = req.method === "POST" && pathname === "/oauth/token";
    // Count before forwarding: the exchange count is exact even when
    // the upstream rejects the exchange or is unreachable.
    if (isTokenExchange) this.count += 1;
    try {
      const chunks: Array<Buffer> = [];
      for await (const chunk of req) {
        chunks.push(chunk as Buffer);
        if (chunks.reduce((sum, part) => sum + part.length, 0) > 4_000_000) {
          throw new Error("proxy request body too large");
        }
      }
      const body = Buffer.concat(chunks);
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (
          lower === "host" ||
          lower === "connection" ||
          lower === "content-length" ||
          lower === "transfer-encoding"
        ) {
          continue;
        }
        if (value !== undefined) headers[key] = Array.isArray(value) ? value.join(", ") : value;
      }
      headers["accept-encoding"] = "identity";
      const method = req.method ?? "GET";
      const response = await fetch(`${this.upstreamOrigin}${req.url ?? "/"}`, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? undefined : body,
        redirect: "manual",
      });
      const responseBody = Buffer.from(await response.arrayBuffer());
      if (isTokenExchange) this.statuses.push(response.status);
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (
          lower === "content-encoding" ||
          lower === "content-length" ||
          lower === "connection" ||
          lower === "transfer-encoding"
        ) {
          return;
        }
        outHeaders[key] = value;
      });
      outHeaders["content-length"] = String(responseBody.length);
      res.writeHead(response.status, outHeaders);
      res.end(responseBody);
    } catch {
      if (isTokenExchange) this.statuses.push(0);
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("proxy upstream unavailable");
    }
  }

  private handleUpgrade(req: NodeHttp.IncomingMessage, socket: NodeNet.Socket, head: Buffer): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    let upstreamPort: number;
    let upstreamAuthority: string;
    try {
      const upstream = new URL(this.upstreamOrigin);
      upstreamPort = upstream.port.length > 0 ? Number(upstream.port) : 80;
      upstreamAuthority = `${upstream.hostname}:${upstreamPort}`;
    } catch {
      socket.destroy();
      return;
    }
    const target = NodeNet.connect(upstreamPort, "127.0.0.1", () => {
      const lines = [`${req.method ?? "GET"} ${req.url ?? "/"} HTTP/1.1`];
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined) continue;
        const rendered = Array.isArray(value) ? value.join(", ") : value;
        lines.push(
          key.toLowerCase() === "host" ? `host: ${upstreamAuthority}` : `${key}: ${rendered}`,
        );
      }
      target.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length > 0) target.write(head);
      socket.pipe(target);
      target.pipe(socket);
    });
    target.once("error", () => socket.destroy());
    socket.once("error", () => target.destroy());
  }
}

interface CounterSnap {
  readonly proxy1: number;
  readonly proxy2: number;
}

interface PairingState {
  readonly ctx: HarnessContext;
  readonly binaryPath: string;
  readonly appPath: string | null;
  server: ServerHandle;
  readonly port: number;
  readonly realOrigin: string;
  readonly environmentId: string;
  readonly oneTime: string;
  readonly perm1: string;
  perm2: string | null;
  proxy1: TokenProxy | null;
  proxy2: TokenProxy | null;
  prevSnap: CounterSnap;
  secretSeen: boolean;
}

function snapshotCounters(state: PairingState): CounterSnap {
  return {
    proxy1: state.proxy1?.count ?? 0,
    proxy2: state.proxy2?.count ?? 0,
  };
}

/// Exact counted-exchange delta since the previous snapshot point.
function expectDelta(
  state: PairingState,
  label: string,
  expected1: number,
  expected2: number,
): void {
  const snap = snapshotCounters(state);
  const d1 = snap.proxy1 - state.prevSnap.proxy1;
  const d2 = snap.proxy2 - state.prevSnap.proxy2;
  state.prevSnap = snap;
  record(
    label,
    d1 === expected1 && d2 === expected2,
    `proxy1Delta=${d1} (expected ${expected1}) proxy2Delta=${d2} (expected ${expected2})`,
  );
}

interface AuditExpectations {
  readonly sessionPresent?: boolean;
  readonly pairingContainsCodes?: ReadonlyArray<string>;
  readonly pairingNotContainsCodes?: ReadonlyArray<string>;
  readonly sessionNotContainsCodes?: ReadonlyArray<string>;
  readonly oneTimeAbsent?: boolean;
}

/// File audit over the disposable credential store. Every check is
/// reported as booleans; file contents never reach a log line.
function auditStore(state: PairingState, label: string, want: AuditExpectations): void {
  const dir = storeDirOf(state.ctx);
  const sessionPath = NodePath.join(dir, "session.json");
  const pairingPath = NodePath.join(dir, "pairing.json");
  const sessionText = readTextMaybe(sessionPath) ?? "";
  const pairingText = readTextMaybe(pairingPath) ?? "";
  const checks: Array<[string, boolean]> = [];
  if (want.sessionPresent !== undefined) {
    checks.push(["sessionPresent", filePresent(sessionPath) === want.sessionPresent]);
  }
  const modesOk =
    (filePresent(pairingPath) || filePresent(sessionPath)
      ? modeOf(dir) === 0o700
      : modeOf(dir) === null || modeOf(dir) === 0o700) &&
    (!filePresent(sessionPath) || modeOf(sessionPath) === 0o600) &&
    (!filePresent(pairingPath) || modeOf(pairingPath) === 0o600);
  checks.push(["modes0700_0600", modesOk]);
  for (const code of want.pairingContainsCodes ?? []) {
    checks.push([
      "pairingHasCode",
      pairingText.includes(code) || pairingText.includes(compactCode(code)),
    ]);
  }
  for (const code of want.pairingNotContainsCodes ?? []) {
    checks.push([
      "pairingLacksCode",
      !pairingText.includes(code) && !pairingText.includes(compactCode(code)),
    ]);
  }
  for (const code of want.sessionNotContainsCodes ?? []) {
    checks.push([
      "sessionLacksCode",
      !sessionText.includes(code) && !sessionText.includes(compactCode(code)),
    ]);
  }
  if (want.oneTimeAbsent === true) {
    let absent = true;
    try {
      for (const entry of NodeFS.readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isFile()) continue;
        const text = readTextMaybe(NodePath.join(dir, entry.name)) ?? "";
        if (text.includes(state.oneTime) || text.includes(compactCode(state.oneTime))) {
          absent = false;
        }
      }
    } catch {
      absent = !filePresent(sessionPath) && !filePresent(pairingPath);
    }
    checks.push(["oneTimeAbsentEverywhere", absent]);
  }
  const ok = checks.every(([, passed]) => passed);
  const detail = checks.map(([name, passed]) => `${name}=${passed ? 1 : 0}`).join(" ");
  record(`pairing files ${label}`, ok, detail);
}

/// Read the saved bearer from the disposable store (parent memory
/// only), remember it for redaction, and return its session id.
async function currentBearerSessionId(state: PairingState): Promise<string | null> {
  const text = readTextMaybe(NodePath.join(storeDirOf(state.ctx), "session.json"));
  if (text === null) return null;
  let token: string;
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    token = stringField(parsed, "token");
  } catch {
    return null;
  }
  rememberLocal(token);
  const session = await getSessionState(state.realOrigin, token);
  return session.authenticated && session.sessionId !== null ? session.sessionId : null;
}

async function verifyBearerValid(state: PairingState, label: string): Promise<void> {
  const sessionId = await currentBearerSessionId(state);
  record(label, sessionId !== null, `authenticated=${sessionId !== null ? 1 : 0}`);
}

async function revokeCurrentBearer(state: PairingState, label: string): Promise<void> {
  const sessionId = await currentBearerSessionId(state);
  if (sessionId === null) {
    record(label, false, "no authenticated saved bearer to revoke");
    return;
  }
  const result = checkCli(await state.ctx.cli(["auth", "session", "revoke", sessionId]), label);
  const revoked = result.stdout.includes("Revoked session");
  record(label, revoked, `revoked=${revoked ? 1 : 0}`);
}

async function createPermanentCode(state: PairingState, label: string): Promise<string> {
  const result = checkCli(
    await state.ctx.cli(["auth", "permanent-code", "create", "--json"]),
    label,
  );
  const parsed = parsedRecord(result.stdout);
  const credential = stringField(parsed, "credential");
  rememberLocal(credential);
  rememberLocal(compactCode(credential));
  const id = typeof parsed.id === "string" ? parsed.id : "?";
  record(label, credential.length > 0, `permanent code created id=${id}`);
  return credential;
}

async function revokePermanentCode(state: PairingState, label: string): Promise<void> {
  const result = checkCli(await state.ctx.cli(["auth", "permanent-code", "revoke"]), label);
  const revoked = result.stdout.includes("Revoked the permanent pairing code");
  record(label, revoked, `revoked=${revoked ? 1 : 0}`);
}

function parsedRecord(text: string): Record<string, unknown> {
  const parsed = extractJson(text);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("expected a JSON object from the auth CLI");
  }
  return parsed as Record<string, unknown>;
}

function rewriteHint(state: PairingState, proxy: TokenProxy, label: string): void {
  const path = NodePath.join(state.ctx.baseDir, "userdata", "server-runtime.json");
  const pid = rewriteRuntimeHintFile(path, proxy.origin, proxy.port);
  record(
    label,
    pid === state.server.pid,
    `hintOrigin=${proxy.origin} hintPort=${proxy.port} pidVerified=${pid === state.server.pid ? 1 : 0}`,
  );
}

/// One real-app cold start. The app's own `--poc-resume-smoke` mode
/// runs the same startup AutoResume as a normal launch, prints the
/// exact pass line for the expected screen, and exits.
async function runAppPhase(
  state: PairingState,
  kind: "workspace" | "error" | "connect",
  expectedDelta: number,
): Promise<void> {
  if (state.appPath === null) return;
  const snapBefore = snapshotCounters(state);
  const env: NodeJS.ProcessEnv = { ...state.ctx.env };
  env.HOME = state.ctx.root;
  env.KCODE_HOME = state.ctx.baseDir;
  const result = await runCapture(state.appPath, ["--poc-resume-smoke", kind], {
    cwd: process.cwd(),
    env,
    timeoutMillis: APP_TIMEOUT_MS,
  });
  const snapAfter = snapshotCounters(state);
  const delta = snapAfter.proxy1 - snapBefore.proxy1 + (snapAfter.proxy2 - snapBefore.proxy2);
  state.prevSnap = snapAfter;
  const passLine = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .includes(`AUTO_RESUME_PASS ${kind}`);
  const clean = credentialCleanText(`${result.stdout}\n${result.stderr}`);
  const ok = result.code === 0 && !result.timedOut && passLine && clean && delta === expectedDelta;
  record(
    `app cold-resume ${kind}`,
    ok,
    `exit=${result.code} timedOut=${result.timedOut ? 1 : 0} passLine=${passLine ? 1 : 0} clean=${clean ? 1 : 0} exchangeDelta=${delta} expected=${expectedDelta}`,
  );

  const logPath = NodePath.join(storeDirOf(state.ctx), "gpui.log");
  const logText = readTextMaybe(logPath);
  if (logText !== null) {
    const logClean = credentialCleanText(logText);
    record(
      `app gpui.log credential-clean (${kind})`,
      logClean,
      `present=1 clean=${logClean ? 1 : 0}`,
    );
  } else {
    record(`app gpui.log present (${kind})`, false, "absent (diagnostic only)", false);
  }
}

async function handleCheckpoint(state: PairingState, step: string): Promise<boolean> {
  const appMode = state.appPath !== null;
  switch (step) {
    case "one-time-paired": {
      expectDelta(state, "exchanges one-time pair", 1, 0);
      return true;
    }
    case "switched-resumed": {
      expectDelta(state, "exchanges switch + auto-resume", 0, 0);
      return true;
    }
    case "permanent-paired": {
      expectDelta(state, "exchanges permanent pair", 1, 0);
      auditStore(state, "after permanent pair", {
        sessionPresent: true,
        pairingContainsCodes: [state.perm1],
        sessionNotContainsCodes: [state.perm1, state.oneTime],
        oneTimeAbsent: true,
      });
      await revokeCurrentBearer(state, "revoke bearer after permanent pair");
      return true;
    }
    case "reexchanged": {
      expectDelta(state, "exchanges revoked-bearer re-exchange", 1, 0);
      await verifyBearerValid(state, "re-exchanged bearer is valid");
      auditStore(state, "after re-exchange", {
        sessionPresent: true,
        pairingContainsCodes: [state.perm1],
        sessionNotContainsCodes: [state.perm1, state.oneTime],
        oneTimeAbsent: true,
      });
      await revokeCurrentBearer(state, "revoke bearer for port-move phase");
      if (state.proxy1 !== null) await state.proxy1.close();
      const proxy2 = new TokenProxy(state.realOrigin);
      await proxy2.start();
      state.proxy2 = proxy2;
      activeProxies.push(proxy2);
      rewriteHint(state, proxy2, "runtime hint moved to proxy2");
      return true;
    }
    case "port-moved": {
      expectDelta(state, "exchanges port-move re-exchange (old entry)", 0, 1);
      await verifyBearerValid(state, "port-move bearer is valid");
      auditStore(state, "after port move", {
        sessionPresent: true,
        pairingContainsCodes: [state.perm1],
        sessionNotContainsCodes: [state.perm1],
      });
      if (appMode) await runAppPhase(state, "workspace", 0);
      return true;
    }
    case "app-reexchange-ready": {
      // The binary parked its actor via SwitchServer before this
      // checkpoint, so no established socket can race the app (or
      // the establishment resume in rust-only mode) for the single
      // re-exchange of the permanent code.
      expectDelta(state, "exchanges during switch park after port move", 0, 0);
      await revokeCurrentBearer(state, "revoke bearer for re-exchange phase");
      if (appMode) {
        await runAppPhase(state, "workspace", 1);
        await verifyBearerValid(state, "app re-exchanged bearer is valid");
        auditStore(state, "after app re-exchange", {
          sessionPresent: true,
          pairingContainsCodes: [state.perm1],
          sessionNotContainsCodes: [state.perm1, state.oneTime],
          oneTimeAbsent: true,
        });
      } else {
        record(
          "re-exchange phase (rust-only)",
          true,
          "bearer revoked; establishment resume consumes the single re-exchange",
        );
      }
      return true;
    }
    case "established": {
      // App mode resumes the app-rotated bearer (+0); rust-only
      // re-exchanged in the establishment resume (+1). Revocation
      // below is the last action before `go`, so the live actor's
      // forced reconnect is the next (single) exchange.
      if (appMode) {
        expectDelta(state, "exchanges establishing forced-reconnect actor", 0, 0);
      } else {
        expectDelta(
          state,
          "exchanges establishing forced-reconnect actor (rust-only re-exchange)",
          0,
          1,
        );
      }
      await verifyBearerValid(state, "established bearer is valid");
      auditStore(state, "after establishment", {
        sessionPresent: true,
        pairingContainsCodes: [state.perm1],
        sessionNotContainsCodes: [state.perm1, state.oneTime],
        oneTimeAbsent: true,
      });
      await revokeCurrentBearer(state, "revoke bearer for forced-reconnect phase");
      return true;
    }
    case "forced-reconnected": {
      expectDelta(state, "exchanges forced-reconnect re-exchange", 0, 1);
      await verifyBearerValid(state, "forced-reconnected bearer is valid");
      auditStore(state, "after forced reconnect", {
        sessionPresent: true,
        pairingContainsCodes: [state.perm1],
        sessionNotContainsCodes: [state.perm1, state.oneTime],
        oneTimeAbsent: true,
      });
      return true;
    }
    case "app-error-ready": {
      // No exchanges happen while the binary waits here; reset the
      // baseline, revoke both credentials, then (app mode) let the
      // real app cold start consume the single rejected exchange.
      state.prevSnap = snapshotCounters(state);
      await revokeCurrentBearer(state, "revoke bearer for both-revoked phase");
      await revokePermanentCode(state, "revoke permanent code for both-revoked phase");
      if (appMode) {
        await runAppPhase(state, "error", 1);
        auditStore(state, "after app both-revoked cold start", {
          sessionPresent: true,
          pairingNotContainsCodes: [state.perm1],
        });
      } else {
        record(
          "both-revoked setup (rust-only)",
          true,
          "bearer and permanent code revoked; binary consumes the exchange",
        );
      }
      return true;
    }
    case "both-revoked": {
      if (appMode) {
        expectDelta(state, "exchanges after app consumed rejection", 0, 0);
      } else {
        expectDelta(state, "exchanges both-revoked rejection", 0, 1);
      }
      auditStore(state, "after both-revoked rejection", {
        sessionPresent: true,
        pairingNotContainsCodes: [state.perm1],
      });
      state.perm2 = await createPermanentCode(state, "create second permanent code");
      const nextCodeFile = NodePath.join(state.ctx.root, "pairing-next-code.txt");
      NodeFS.writeFileSync(nextCodeFile, state.perm2, { mode: 0o600 });
      record(
        "second permanent code staged for binary",
        true,
        "0600 file under disposable root; deleted by binary after read",
      );
      return true;
    }
    case "repaired": {
      expectDelta(state, "exchanges second permanent pair", 0, 1);
      auditStore(state, "after second permanent pair", {
        sessionPresent: true,
        pairingContainsCodes: state.perm2 === null ? [] : [state.perm2],
        pairingNotContainsCodes: [state.perm1],
        sessionNotContainsCodes: [state.perm1],
        oneTimeAbsent: true,
      });
      await state.ctx.stopServer(state.server);
      record("server stopped for offline phase", true, `stoppedPid=${state.server.pid}`);
      return true;
    }
    case "offline-retained": {
      expectDelta(state, "exchanges during offline attempt", 0, 0);
      auditStore(state, "after offline attempt", {
        sessionPresent: true,
        pairingContainsCodes: state.perm2 === null ? [] : [state.perm2],
      });
      const restarted = await state.ctx.startServer(state.port);
      state.server = restarted;
      record(
        "server restarted on same port/environment",
        restarted.environmentId === state.environmentId && restarted.origin === state.realOrigin,
        `pid=${restarted.pid}`,
      );
      if (state.proxy2 !== null) {
        rewriteHint(state, state.proxy2, "runtime hint restored to proxy2 after restart");
      }
      return true;
    }
    case "recovered": {
      expectDelta(state, "exchanges on offline recovery", 0, 0);
      await verifyBearerValid(state, "retained bearer valid after restart");
      return true;
    }
    case "forgotten": {
      expectDelta(state, "exchanges on forget", 0, 0);
      auditStore(state, "after forget", { sessionPresent: false });
      const pairingGone = !filePresent(NodePath.join(storeDirOf(state.ctx), "pairing.json"));
      record("pairing.json removed on forget", pairingGone, `present=${pairingGone ? 0 : 1}`);
      if (appMode) await runAppPhase(state, "connect", 0);
      return true;
    }
    default: {
      record("pairing-contract checkpoint", false, `unknown checkpoint step '${step}'`);
      return false;
    }
  }
}

interface ChildMessage {
  readonly type?: unknown;
  readonly step?: unknown;
  readonly detail?: unknown;
}

async function runPairingBinary(state: PairingState): Promise<number> {
  const ctx = state.ctx;
  const env: NodeJS.ProcessEnv = { ...ctx.env };
  env.HOME = ctx.root;
  env.KCODE_HOME = ctx.baseDir;
  env.SPIKE_PAIRING_CONTRACT = "1";
  env.SPIKE_PAIRING_ONE_TIME = state.oneTime;
  env.SPIKE_PAIRING_PERMANENT = state.perm1;
  env.SPIKE_PAIRING_ORIGIN = state.proxy1?.origin ?? state.realOrigin;
  env.SPIKE_PAIRING_ENVIRONMENT_ID = state.environmentId;
  env.SPIKE_PAIRING_NEXT_CODE_FILE = NodePath.join(ctx.root, "pairing-next-code.txt");

  const child = NodeChildProcess.spawn(state.binaryPath, [], {
    cwd: process.cwd(),
    env,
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

  let stderrBuffer = "";
  let stderrFailed = false;
  const handleStderrChunk = (chunk: Buffer): void => {
    if (stderrFailed) return;
    stderrBuffer += chunk.toString();
    if (stderrBuffer.length > 1_000_000) {
      stderrFailed = true;
      state.secretSeen = true;
      record(
        "pairing-contract stderr bound",
        false,
        "streamed line bound exceeded; refusing output",
      );
      void stopChild(child);
      return;
    }
    let newline = stderrBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stderrBuffer.slice(0, newline + 1);
      stderrBuffer = stderrBuffer.slice(newline + 1);
      if (redact(line) !== line) state.secretSeen = true;
      const trimmed = line.trim();
      if (trimmed.length > 0) {
        logLine(`pairing-contract stderr: ${trimmed.slice(0, 400)}`);
      }
      newline = stderrBuffer.indexOf("\n");
    }
  };
  child.stderr?.on("data", handleStderrChunk);

  let lineQueue: Promise<void> = Promise.resolve();
  const handleLine = (rawLine: string): void => {
    lineQueue = lineQueue
      .then(async () => {
        const line = rawLine.trim();
        if (line.length === 0) return;
        if (redact(line) !== line) state.secretSeen = true;
        let parsed: ChildMessage;
        try {
          parsed = JSON.parse(line) as ChildMessage;
        } catch {
          record(
            "pairing-contract output shape",
            false,
            `non-JSON line from pairing binary: ${redact(line.slice(0, 200))}`,
          );
          return;
        }
        const kind = typeof parsed.type === "string" ? parsed.type : "?";
        const step = typeof parsed.step === "string" ? parsed.step : "?";
        const detail = typeof parsed.detail === "string" ? parsed.detail : "";
        if (kind === "pass") {
          record(`pairing-contract ${step}`, true, detail.length > 0 ? detail : "ok");
          return;
        }
        if (kind === "fail") {
          record(
            `pairing-contract ${step}`,
            false,
            detail.length > 0 ? detail : "reported failure",
          );
          return;
        }
        if (kind === "diagnostics") {
          logLine(`pairing-contract diagnostics ${step}: ${redact(detail.slice(0, 400))}`);
          return;
        }
        if (kind === "done") {
          logLine(`pairing-contract done: ${redact(detail.slice(0, 400))}`);
          return;
        }
        if (kind !== "checkpoint") {
          record("pairing-contract output shape", false, `unknown message type '${kind}'`);
          writeToChild("abort\n");
          return;
        }
        let go = false;
        try {
          go = await handleCheckpoint(state, step);
        } catch (error) {
          record(
            "pairing harness checkpoint",
            false,
            redact(error instanceof Error ? error.message : String(error)).slice(0, 400),
          );
          go = false;
        }
        writeToChild(go ? "go\n" : "abort\n");
      })
      .catch((error: unknown) => {
        record(
          "pairing harness interaction",
          false,
          redact(error instanceof Error ? error.message : String(error)).slice(0, 400),
        );
        writeToChild("abort\n");
      });
  };

  let stdoutBuffer = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString();
    let newline = stdoutBuffer.indexOf("\n");
    while (newline >= 0) {
      const line = stdoutBuffer.slice(0, newline);
      stdoutBuffer = stdoutBuffer.slice(newline + 1);
      handleLine(line);
      newline = stdoutBuffer.indexOf("\n");
    }
  });

  const raced = await withTimeout(exitPromise, CHILD_TIMEOUT_MS);
  let code: number | null;
  let signal: string | null;
  let timedOut = false;
  if (raced === null) {
    timedOut = true;
    record(
      "pairing-contract lifetime",
      false,
      `exceeded ${CHILD_TIMEOUT_MS}ms; stopping captured pid ${child.pid ?? "?"}`,
    );
    const stopped = await stopChild(child);
    code = stopped?.code ?? null;
    signal = stopped?.signal ?? "SIGKILL";
  } else {
    code = raced.code;
    signal = raced.signal;
  }
  if (stderrBuffer.trim().length > 0 && !stderrFailed) {
    if (redact(stderrBuffer) !== stderrBuffer) state.secretSeen = true;
    logLine(`pairing-contract stderr: ${redact(stderrBuffer.trim()).slice(0, 400)}`);
  }
  if (stdoutBuffer.trim().length > 0) handleLine(stdoutBuffer);
  await lineQueue;

  const childOk = code === 0 && !timedOut;
  record(
    "pairing-contract exit",
    childOk,
    `code=${code} signal=${signal} timedOut=${timedOut ? 1 : 0}`,
  );
  record(
    "pairing-contract output credential-clean",
    !state.secretSeen,
    state.secretSeen
      ? "redaction altered binary output; secret-shaped text reached the log path"
      : "no known secret or credential shape in binary stdout/stderr",
  );
  return childOk ? 0 : 1;
}

let activeContext: HarnessContext | null = null;
let activeProxies: Array<TokenProxy> = [];
let signalExitCode = 0;

async function shutdownFromSignal(signal: string): Promise<void> {
  signalExitCode = signal === "SIGINT" ? 130 : 143;
  console.error(redact(`pairing harness received ${signal}; stopping spawned children`));
  for (const proxy of activeProxies) {
    try {
      await proxy.close();
    } catch {
      // best effort during shutdown
    }
  }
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

async function runPairing(
  ctx: HarnessContext,
  binaryPath: string,
  appPath: string | null,
): Promise<number> {
  const port = await freePort();
  let server = await ctx.startServer(port);
  const realOrigin = server.origin;
  const environmentId = server.environmentId;
  record(
    "pairing server verified before pairing",
    true,
    `pid=${server.pid} origin=${realOrigin} environmentId=${environmentId}`,
  );

  await setupProjectAndThread(ctx);

  const oneTime = rememberLocal(await ctx.createPairingCredential("gpui-spike-pairing-onetime"));
  const state: PairingState = {
    ctx,
    binaryPath,
    appPath,
    server,
    port,
    realOrigin,
    environmentId,
    oneTime,
    perm1: "",
    perm2: null,
    proxy1: null,
    proxy2: null,
    prevSnap: { proxy1: 0, proxy2: 0 },
    secretSeen: false,
  };
  state.perm1 = await createPermanentCode(state, "create permanent code");

  const proxy1 = new TokenProxy(realOrigin);
  await proxy1.start();
  state.proxy1 = proxy1;
  activeProxies.push(proxy1);
  rewriteHint(state, proxy1, "runtime hint points at proxy1");
  state.prevSnap = snapshotCounters(state);

  let exitCode = 1;
  try {
    exitCode = await runPairingBinary(state);
  } finally {
    const totals = snapshotCounters(state);
    logLine(
      `pairing exchange totals: proxy1=${totals.proxy1} proxy2=${totals.proxy2} statuses1=${state.proxy1?.statuses.join(",") ?? ""} statuses2=${state.proxy2?.statuses.join(",") ?? ""}`,
    );
    for (const proxy of activeProxies) {
      try {
        await proxy.close();
      } catch {
        // cleanup below still runs; a stuck proxy is reported by exit code paths
      }
    }
    activeProxies = [];
  }
  server = state.server;
  void server;
  return failedRequired() === 0 && exitCode === 0 ? 0 : 1;
}

async function runSelftest(): Promise<number> {
  let failures = 0;
  const check = (name: string, ok: boolean, detail: string): void => {
    if (!ok) failures += 1;
    logLine(`${ok ? "PASS" : "FAIL"} selftest ${name}: ${detail}`);
  };

  // Fake loopback upstream (this process only; never a KCode server).
  const upstreamHits: Array<string> = [];
  const upstream = NodeHttp.createServer((req, res) => {
    upstreamHits.push(
      `${req.method ?? "?"} ${new URL(req.url ?? "/", "http://127.0.0.1").pathname}`,
    );
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST" && pathname === "/oauth/token") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "rejected" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  const upstreamAddress = upstream.address();
  const upstreamPort =
    typeof upstreamAddress === "object" && upstreamAddress !== null ? upstreamAddress.port : 0;
  const upstreamOrigin = `http://127.0.0.1:${upstreamPort}`;

  const proxy = new TokenProxy(upstreamOrigin);
  await proxy.start();
  activeProxies.push(proxy);
  try {
    rememberLocal("selftest-marker-secret-123456");
    const rejected = await fetchJson(`${proxy.origin}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "grant_type=x&subject_token=selftest-marker-secret-123456",
    });
    const ping = await fetchJson(`${proxy.origin}/ping`);
    check(
      "proxy counts a rejected token exchange exactly once",
      rejected.status === 401 &&
        ping.status === 200 &&
        proxy.count === 1 &&
        proxy.statuses.length === 1 &&
        proxy.statuses[0] === 401 &&
        upstreamHits.filter((hit) => hit === "POST /oauth/token").length === 1,
      "count incremented before forwarding; non-token requests uncounted; status recorded numerically",
    );
    check(
      "credential-shape audit flags secrets and passes clean text",
      !credentialCleanText("subject_token=selftest-marker-secret-123456") &&
        !credentialCleanText("pairing stashed selftest-marker-secret-123456") &&
        credentialCleanText("connected=1 tokenRotated=1 errors=0"),
      "known secrets and credential shapes are dirty; stage/count text is clean",
    );
    const groupedKcp = "KCP-2345-6789-ABCD-EFGH-JKLM-NPQR-STUV-WXYZ";
    const groupedText = `pairing code ${groupedKcp} stored`;
    check(
      "credential-clean audit flags grouped KCP; shared redact scrubs it whole",
      !credentialCleanText(groupedText) &&
        !credentialCleanText(`code ${compactCode(groupedKcp)}`) &&
        redact(groupedText).includes(AUTH_REDACTED) &&
        !redact(groupedText).includes("2345") &&
        credentialCleanText(redact(groupedText)),
      "grouped and compact KCP forms are dirty raw and clean after shared redact",
    );
    check(
      "code compaction drops hyphens/spaces and uppercases",
      compactCode("ab-cd ef") === "ABCDEF" && compactCode(" KCP-2222 ") === "KCP2222",
      "stored-compact comparison form matches the pairing store rule",
    );

    // Upgrade pipe: a raw TCP upstream answering a canned 101 proves
    // the proxy forwards the upgrade request and pipes both ways.
    const rawSockets = new Set<NodeNet.Socket>();
    const rawServer = NodeNet.createServer((socket) => {
      rawSockets.add(socket);
      socket.once("close", () => rawSockets.delete(socket));
      let received = "";
      socket.on("data", (chunk: Buffer) => {
        received += chunk.toString();
        if (received.includes("\r\n\r\n") && !socket.writableEnded) {
          socket.write("HTTP/1.1 101 Switching Protocols\r\n\r\nhello-upgrade");
        }
      });
    });
    await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", () => resolve()));
    const rawAddress = rawServer.address();
    const rawPort = typeof rawAddress === "object" && rawAddress !== null ? rawAddress.port : 0;
    const rawProxy = new TokenProxy(`http://127.0.0.1:${rawPort}`);
    await rawProxy.start();
    activeProxies.push(rawProxy);
    try {
      const upgraded = await new Promise<boolean>((resolve) => {
        const client = NodeNet.connect(rawProxy.port, "127.0.0.1", () => {
          client.write(
            "GET /ws?wsTicket=selftest-marker-secret-123456 HTTP/1.1\r\nhost: 127.0.0.1\r\nupgrade: websocket\r\nconnection: Upgrade\r\n\r\n",
          );
        });
        let text = "";
        const timer = setTimeout(() => {
          client.destroy();
          resolve(text.includes("hello-upgrade"));
        }, 3_000);
        timer.unref();
        client.on("data", (chunk: Buffer) => {
          text += chunk.toString();
          if (text.includes("hello-upgrade")) {
            clearTimeout(timer);
            client.destroy();
            resolve(true);
          }
        });
        client.once("error", () => {
          clearTimeout(timer);
          resolve(false);
        });
      });
      check(
        "proxy pipes websocket upgrades without counting them",
        upgraded && rawProxy.count === 0,
        "upgrade request forwarded (query never logged); socket bytes flow back",
      );
    } finally {
      await rawProxy.close();
      for (const socket of rawSockets) socket.destroy();
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }

    // Runtime-hint rewrite inside a disposable context only.
    const ctx = await createContext();
    try {
      const runtimePath = NodePath.join(ctx.baseDir, "userdata", "server-runtime.json");
      NodeFS.mkdirSync(NodePath.dirname(runtimePath), { recursive: true });
      NodeFS.writeFileSync(
        runtimePath,
        JSON.stringify({ version: 1, pid: 4242, port: 1111, origin: "http://127.0.0.1:1111" }),
      );
      const pid = rewriteRuntimeHintFile(runtimePath, proxy.origin, proxy.port);
      check(
        "runtime hint rewrite preserves pid and verifies origin/port",
        pid === 4242,
        "disposable hint file repointed at the proxy origin with the server pid intact",
      );
    } finally {
      await ctx.cleanup();
    }
    // One bounded wait keeps the selftest honest about async close.
    await delay(10);
  } finally {
    await proxy.close();
    activeProxies = activeProxies.filter((candidate) => candidate !== proxy);
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }

  logLine(`selftest done: ${failures === 0 ? "all checks passed" : `${failures} failure(s)`}`);
  return failures === 0 ? 0 : 1;
}

const USAGE = `usage:
  node service/pairing.ts <absolute path pairing-contract> <absolute path KCodeGPUI>
                                       permanent-pairing / auto-resume proof on a fresh
                                       disposable server; counted exchanges via a test-only
                                       loopback proxy, actor phases in the Rust binary,
                                       real app cold starts (--poc-resume-smoke)
  node service/pairing.ts --rust-only <absolute path pairing-contract>
                                       same proof without the GPUI app phases
  node service/pairing.ts selftest     offline checks only (fake loopback upstream;
                                       no KCode server, no app launch)`;

function executableOk(path: string): boolean {
  try {
    return (
      NodeFS.statSync(path).isFile() &&
      (() => {
        try {
          NodeFS.accessSync(path, NodeFS.constants.X_OK);
          return true;
        } catch {
          return false;
        }
      })()
    );
  } catch {
    return false;
  }
}

async function main(argv: ReadonlyArray<string>): Promise<number> {
  const [mode] = argv;
  if (mode === "--help" || mode === "-h") {
    console.log(USAGE);
    return 0;
  }
  if (mode === "selftest") return runSelftest();
  if (mode === undefined) {
    console.error(USAGE);
    return 2;
  }

  const rustOnly = argv.includes("--rust-only");
  const positional = argv.filter((arg) => arg !== "--rust-only");
  const binaryArg = positional[0];
  const appArg = rustOnly ? undefined : positional[1];
  if (binaryArg === undefined || (!rustOnly && appArg === undefined)) {
    console.error(USAGE);
    return 2;
  }
  if (rustOnly && positional[1] !== undefined) {
    console.error(USAGE);
    return 2;
  }
  const binaryPath = NodePath.resolve(process.cwd(), binaryArg);
  const appPath = appArg === undefined ? null : NodePath.resolve(process.cwd(), appArg);
  if (!executableOk(binaryPath)) {
    console.error(
      redact(`pairing: pairing-contract binary not found or not executable: ${binaryArg}`),
    );
    return 2;
  }
  if (appPath !== null && !executableOk(appPath)) {
    console.error(redact(`pairing: GPUI app binary not found or not executable: ${appArg ?? ""}`));
    return 2;
  }
  process.once("SIGINT", () => void shutdownFromSignal("SIGINT"));
  process.once("SIGTERM", () => void shutdownFromSignal("SIGTERM"));

  const ctx = await createContext();
  activeContext = ctx;
  let exitCode = 1;
  try {
    logLine(`disposable root: ${ctx.root} (removed on exit)`);
    exitCode = await runPairing(ctx, binaryPath, appPath);
  } catch (error) {
    record(
      "pairing harness",
      false,
      redact(error instanceof Error ? error.message : String(error)).slice(0, 400),
    );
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
  return failedRequired() === 0 && exitCode === 0 ? 0 : 1;
}

const entry = process.argv[1];
const isMain =
  entry !== undefined &&
  (() => {
    try {
      return (
        NodeFS.realpathSync(entry) === NodeFS.realpathSync(NodeURL.fileURLToPath(import.meta.url))
      );
    } catch {
      return false;
    }
  })();
if (isMain) {
  process.exitCode = await main(process.argv.slice(2));
}
