#!/usr/bin/env node
// GPUI spike effort wrapper (PK-012): proxies the dev-replay child, pins it to multi-turn,
// and adds a reasoningEffort select (low/medium/high, current medium). session/set_config_option
// for reasoningEffort is answered here, never forwarded; other ACP traffic passes through.
// Child spawns only as <node> apps/server/scripts/dev-replay-agent.ts resolved from this file; stdout is JSON-RPC only.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

// constants

export const EFFORT_CONFIG_ID = "reasoningEffort";
export const EFFORT_VALUES = ["low", "medium", "high"] as const;
export type EffortValue = (typeof EFFORT_VALUES)[number];
export const EFFORT_DEFAULT: EffortValue = "medium";
export const EFFORT_MODEL_ID = "multi-turn";

const INJECT_TIMEOUT_MS = 10_000;
const CHILD_TERM_GRACE_MS = 2_000;
const CHILD_ENV_ALLOWLIST = [
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "SHELL",
  "TMPDIR",
  "HOME",
] as const;

// small helpers

type JsonRecord = Record<string, unknown>;

function plainRecord(value: unknown): JsonRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function stringValue(recordValue: JsonRecord, key: string): string | undefined {
  const value = recordValue[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isEffortValue(value: unknown): value is EffortValue {
  return typeof value === "string" && (EFFORT_VALUES as ReadonlyArray<string>).includes(value);
}

function effortConfigOptions(effort: string): Array<JsonRecord> {
  return [
    {
      id: EFFORT_CONFIG_ID,
      name: "Reasoning effort",
      category: "thought_level",
      type: "select",
      currentValue: effort,
      options: EFFORT_VALUES.map((value) => ({
        value,
        name: value[0]!.toUpperCase() + value.slice(1),
      })),
    },
  ];
}

function idKey(id: unknown): string {
  return `${typeof id}:${String(id)}`;
}

function parseLine(line: string): JsonRecord | null {
  try {
    return plainRecord(JSON.parse(line) as unknown);
  } catch {
    return null;
  }
}

// wrapper

interface InterceptedSetup {
  readonly method: string;
  readonly loadSessionId?: string;
}

function runWrapper(): void {
  const here = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
  const agentPath = NodePath.resolve(
    here,
    "..",
    "..",
    "..",
    "apps/server/scripts/dev-replay-agent.ts",
  );
  let agentOk = false;
  try {
    const stat = NodeFS.lstatSync(agentPath);
    agentOk = stat.isFile() && !stat.isSymbolicLink();
  } catch {
    agentOk = false;
  }
  if (!agentOk) {
    process.stderr.write("gpui effort replay: dev replay agent script unavailable\n");
    process.exit(1);
  }

  const childEnv: NodeJS.ProcessEnv = {};
  for (const key of CHILD_ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) childEnv[key] = value;
  }
  const child = NodeChildProcess.spawn(process.execPath, [agentPath], {
    env: childEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });
  child.stderr?.pipe(process.stderr);

  // Per-session effort chosen downstream; sessions start at the default.
  const effortBySession = new Map<string, string>();
  // Downstream session/new|load ids whose child response must be rewritten.
  const intercepted = new Map<string, InterceptedSetup>();
  // Child-originated request ids forwarded downstream, awaiting their response.
  const childRequests = new Set<string>();
  // Wrapper-originated set_model ids awaiting the child response (swallowed).
  const injected = new Map<string, (ok: boolean) => void>();
  let injectCounter = 0;
  let finishing = false;

  const writeDownstream = (message: JsonRecord): void => {
    try {
      process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
    } catch {
      // stdout gone; the close path stops the captured child
    }
  };
  const writeChild = (line: string): void => {
    try {
      child.stdin?.write(`${line}\n`);
    } catch {
      // child already gone; its exit path ends this process
    }
  };

  let childExited: Promise<void> | null = null;
  const watchChildExit = (): Promise<void> => {
    if (childExited === null) {
      childExited = new Promise<void>((resolve) => {
        child.once("exit", () => resolve());
        child.once("close", () => resolve());
        child.once("error", () => resolve());
      });
    }
    return childExited;
  };

  const stopCapturedChild = async (): Promise<void> => {
    if (child.pid === undefined) return;
    const exited = watchChildExit();
    const done = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), CHILD_TERM_GRACE_MS);
        timer.unref();
      }),
    ]);
    if (done) return;
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    const termed = await Promise.race([
      exited.then(() => true),
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), CHILD_TERM_GRACE_MS);
        timer.unref();
      }),
    ]);
    if (termed) return;
    try {
      child.kill("SIGKILL");
    } catch {
      // already gone
    }
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, CHILD_TERM_GRACE_MS);
        timer.unref();
      }),
    ]);
  };

  const shutdown = (code: number): void => {
    if (finishing) return;
    finishing = true;
    void stopCapturedChild().finally(() => process.exit(code));
  };

  const injectSetModel = (sessionId: string): Promise<boolean> =>
    new Promise<boolean>((resolve) => {
      const id = `gpui-effort-inject-${(injectCounter += 1)}`;
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        injected.delete(idKey(id));
        resolve(ok);
      };
      injected.set(idKey(id), finish);
      const timer = setTimeout(() => finish(false), INJECT_TIMEOUT_MS);
      timer.unref();
      writeChild(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "session/set_model",
          params: { sessionId, modelId: EFFORT_MODEL_ID },
        }),
      );
    });

  const rewrittenSetupResult = (
    entry: InterceptedSetup,
    result: JsonRecord,
    sessionId: string,
  ): JsonRecord => {
    const effort = effortBySession.get(sessionId) ?? EFFORT_DEFAULT;
    effortBySession.set(sessionId, effort);
    const childModels = plainRecord(result.models);
    const available = Array.isArray(childModels?.availableModels)
      ? (childModels.availableModels as Array<unknown>).filter((candidate) => {
          const model = plainRecord(candidate);
          return model !== null && stringValue(model, "modelId") !== undefined;
        })
      : [];
    const models = available.some(
      (candidate) =>
        stringValue(plainRecord(candidate) as JsonRecord, "modelId") === EFFORT_MODEL_ID,
    )
      ? { currentModelId: EFFORT_MODEL_ID, availableModels: available }
      : {
          currentModelId: EFFORT_MODEL_ID,
          availableModels: [{ modelId: EFFORT_MODEL_ID, name: "Multi turn" }],
        };
    const rewritten: JsonRecord = { ...result, models, configOptions: effortConfigOptions(effort) };
    if (entry.method === "session/new") {
      rewritten.sessionId = sessionId;
    } else {
      delete rewritten.sessionId;
    }
    return rewritten;
  };

  const handleChildSetupResponse = async (
    entry: InterceptedSetup,
    message: JsonRecord,
  ): Promise<void> => {
    const id = message.id;
    const error = plainRecord(message.error);
    const result = plainRecord(message.result);
    if (error !== null || result === null) {
      writeDownstream(
        error !== null
          ? { id, error }
          : { id, error: { code: -32603, message: "effort replay session setup failed" } },
      );
      return;
    }
    const sessionId =
      entry.method === "session/load"
        ? (entry.loadSessionId ?? "")
        : (stringValue(result, "sessionId") ?? "");
    if (sessionId.length === 0 || !(await injectSetModel(sessionId))) {
      writeDownstream({
        id,
        error: { code: -32603, message: "effort replay session setup failed" },
      });
      return;
    }
    writeDownstream({ id, result: rewrittenSetupResult(entry, result, sessionId) });
  };

  const handleDownstreamLine = (line: string): void => {
    if (line.trim().length === 0) return;
    const message = parseLine(line);
    if (message === null) return;
    const method = typeof message.method === "string" ? message.method : undefined;
    const id = message.id;
    const params = plainRecord(message.params) ?? {};

    // Response to a child-originated request: route it back to the child.
    if (method === undefined) {
      if (id !== undefined && childRequests.delete(idKey(id))) writeChild(line);
      return;
    }

    if (
      method === "session/set_config_option" &&
      stringValue(params, "configId") === EFFORT_CONFIG_ID
    ) {
      const sessionId = stringValue(params, "sessionId") ?? "";
      const value = params.value;
      if (id === undefined || sessionId.length === 0 || !isEffortValue(value)) {
        if (id !== undefined) {
          writeDownstream({
            id,
            error: { code: -32602, message: `Invalid ${EFFORT_CONFIG_ID} value` },
          });
        }
        return;
      }
      effortBySession.set(sessionId, value);
      writeDownstream({ id, result: { configOptions: effortConfigOptions(value) } });
      return;
    }

    if (method === "session/new" && id !== undefined) {
      intercepted.set(idKey(id), { method });
    } else if (method === "session/load" && id !== undefined) {
      const loadSessionId = stringValue(params, "sessionId") ?? "";
      intercepted.set(idKey(id), { method, loadSessionId });
      if (loadSessionId.length > 0 && !effortBySession.has(loadSessionId)) {
        effortBySession.set(loadSessionId, EFFORT_DEFAULT);
      }
    } else if (method === "session/close") {
      const sessionId = stringValue(params, "sessionId");
      if (sessionId !== undefined) effortBySession.delete(sessionId);
    }
    writeChild(line);
  };

  const handleChildLine = (line: string): void => {
    if (line.trim().length === 0) return;
    const message = parseLine(line);
    if (message === null) return;
    const method = typeof message.method === "string" ? message.method : undefined;
    const id = message.id;

    // Response arriving from the child.
    if (method === undefined) {
      if (id !== undefined && injected.has(idKey(id))) {
        injected.get(idKey(id))?.(
          plainRecord(message.error) === null && message.result !== undefined,
        );
        return;
      }
      if (id !== undefined && intercepted.has(idKey(id))) {
        const entry = intercepted.get(idKey(id)) as InterceptedSetup;
        intercepted.delete(idKey(id));
        void handleChildSetupResponse(entry, message).catch(() => {
          writeDownstream({
            id,
            error: { code: -32603, message: "effort replay session setup failed" },
          });
        });
        return;
      }
      writeDownstream(message);
      return;
    }

    // Child-originated request or notification: forward downstream.
    if (id !== undefined && id !== null) childRequests.add(idKey(id));
    writeDownstream(message);
  };

  NodeReadline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on(
    "line",
    handleDownstreamLine,
  );
  NodeReadline.createInterface({
    input: child.stdout as NodeJS.ReadableStream,
    crlfDelay: Infinity,
  }).on("line", handleChildLine);

  process.stdin.once("end", () => shutdown(0));
  process.stdin.once("close", () => shutdown(0));
  process.stdout.once("error", () => shutdown(1));
  process.once("SIGINT", () => shutdown(0));
  process.once("SIGTERM", () => shutdown(0));
  void watchChildExit().then(() => {
    if (!finishing) {
      finishing = true;
      process.exit(child.exitCode ?? 1);
    }
  });
}

if (import.meta.main) runWrapper();
