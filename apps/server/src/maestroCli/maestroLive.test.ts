// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers, effecttsgo/global-date -- opt-in live test drives real subprocesses and a PTY
// Live end-to-end for `kcode maestro` against an isolated server and the free Replay (dev)
// provider. Opt-in only: MAESTRO_CLI_LIVE_TEST=1 vp test run src/maestroCli/maestroLive.test.ts
// (from apps/server; the name avoids the test runner's KCODE_* env scrubbing). It spawns its
// own server under a temp --base-dir and never touches ~/.kcode/userdata.

import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const requireCjs = NodeModule.createRequire(import.meta.url);
const nodePty = requireCjs("node-pty") as typeof import("node-pty");

const repoRoot = NodePath.resolve(import.meta.dirname, "../../../..");
const binPath = NodePath.join(repoRoot, "apps/server/src/bin.ts");

interface RunResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly elapsedMillis: number;
}

const baseEnv = (): NodeJS.ProcessEnv => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "KCODE_URL" && key !== "KCODE_TOKEN") {
      env[key] = value;
    }
  }
  return env;
};

const delay = (millis: number): Promise<void> =>
  // oxlint-disable-next-line kcode/no-real-time-wait-in-tests -- bounded waits for live subprocesses in this opt-in test
  new Promise((resolve) => setTimeout(resolve, millis));

const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });

function runProcess(
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env: NodeJS.ProcessEnv;
    readonly timeoutMillis: number;
    // Keep stdin open and never write to it, like an inherited harness pipe.
    readonly idleStdin?: boolean;
  },
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // oxlint-disable-next-line kcode/no-wall-clock-in-tests -- live case asserts prompt exit with idle stdin
    const startedAt = Date.now();
    const child: NodeChildProcess.ChildProcess = NodeChildProcess.spawn(
      process.execPath,
      [binPath, ...args],
      {
        cwd: options.cwd,
        env: options.env,
        stdio: options.idleStdin === true ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    let stderr = "";
    // oxlint-disable-next-line kcode/no-real-time-wait-in-tests -- hard timeout so a hung CLI fails instead of hanging the test
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`timed out running ${args.join(" ")}: stdout=${stdout} stderr=${stderr}`));
    }, options.timeoutMillis);
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      child.stdin?.destroy();
      // oxlint-disable-next-line kcode/no-wall-clock-in-tests -- live case asserts prompt exit with idle stdin
      const elapsedMillis = Date.now() - startedAt;
      resolve({ code: code ?? 1, stdout, stderr, elapsedMillis });
    });
  });
}

describe.skipIf(process.env.MAESTRO_CLI_LIVE_TEST !== "1")("kcode maestro live", () => {
  it("prints a replayed reply, chats in a PTY, interrupts, and revokes its session", async () => {
    const baseDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "kcode-maestro-live-"));
    const workspace = NodePath.join(baseDir, "workspace");
    NodeFS.mkdirSync(workspace, { recursive: true });
    const port = await freePort();
    const env: NodeJS.ProcessEnv = { ...baseEnv(), KCODE_HOME: baseDir };

    const server: NodeChildProcess.ChildProcess = NodeChildProcess.spawn(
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
        "http://127.0.0.1:5173",
      ],
      { cwd: workspace, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let serverOutput = "";
    const serverWaiters: Array<{ test: (text: string) => boolean; resolve: () => void }> = [];
    server.stdout?.on("data", (chunk: Buffer) => {
      serverOutput += chunk.toString();
      for (const waiter of serverWaiters) {
        if (waiter.test(serverOutput)) waiter.resolve();
      }
    });
    server.stderr?.on("data", (chunk: Buffer) => {
      serverOutput += chunk.toString();
    });
    const waitForServer = (needle: string): Promise<void> =>
      serverOutput.includes(needle)
        ? Promise.resolve()
        : new Promise((resolve, reject) => {
            // oxlint-disable-next-line kcode/no-real-time-wait-in-tests -- hard timeout waiting for live server output
            const timer = setTimeout(
              () => reject(new Error(`server never printed '${needle}': ${serverOutput}`)),
              90_000,
            );
            serverWaiters.push({
              test: (text) => text.includes(needle),
              resolve: () => {
                clearTimeout(timer);
                resolve();
              },
            });
          });

    let ptyProcess: ReturnType<typeof nodePty.spawn> | undefined;
    try {
      await waitForServer("127.0.0.1");
      // The runtime-state file is the discovery contract the CLI reads.
      const runtimePath = NodePath.join(baseDir, "userdata", "server-runtime.json");
      for (let attempt = 0; attempt < 100 && !NodeFS.existsSync(runtimePath); attempt += 1) {
        await delay(100);
      }
      expect(NodeFS.existsSync(runtimePath)).toBe(true);

      const maestroArgs = [
        "maestro",
        "--base-dir",
        baseDir,
        "--new",
        "--model",
        "devReplay/multi-turn",
      ];
      let print: RunResult | undefined;
      for (let attempt = 0; attempt < 30 && print === undefined; attempt += 1) {
        const result = await runProcess([...maestroArgs, "-p", "hello"], {
          cwd: workspace,
          env,
          timeoutMillis: 90_000,
        });
        if (result.code === 0) {
          print = result;
        } else if (!result.stderr.includes("No model matches")) {
          throw new Error(`print failed (${result.code}): ${result.stderr} ${result.stdout}`);
        } else {
          await delay(500);
        }
      }
      if (print === undefined)
        throw new Error("print never succeeded: replay model never advertised");
      expect(print.stdout).toContain("first fixture turn complete");
      expect(print.stderr).toBe("");
      expect(print.stdout).not.toContain("\x1b[");

      const idleStdinPrint = await runProcess([...maestroArgs, "-p", "hello"], {
        cwd: workspace,
        env,
        timeoutMillis: 25_000,
        idleStdin: true,
      });
      expect(idleStdinPrint.code, idleStdinPrint.stderr).toBe(0);
      expect(idleStdinPrint.stdout).toContain("first fixture turn complete");
      expect(idleStdinPrint.stderr).toBe(
        "No stdin data received in 3s, proceeding without it. Redirect stdin from /dev/null to skip this wait.\n",
      );
      expect(idleStdinPrint.elapsedMillis).toBeLessThan(15_000);

      let output = "";
      const waiters: Array<{ needle: string; from: number; resolve: () => void }> = [];
      const flushWaiters = (): void => {
        for (const waiter of waiters) {
          if (output.slice(waiter.from).includes(waiter.needle)) waiter.resolve();
        }
      };
      const waitForOutput = (needle: string, from = 0): Promise<void> => {
        if (output.slice(from).includes(needle)) return Promise.resolve();
        return new Promise((resolve, reject) => {
          // oxlint-disable-next-line kcode/no-real-time-wait-in-tests -- hard timeout waiting for live PTY output
          const timer = setTimeout(
            () => reject(new Error(`PTY never printed '${needle}': ${output.slice(from)}`)),
            90_000,
          );
          waiters.push({
            needle,
            from,
            resolve: () => {
              clearTimeout(timer);
              resolve();
            },
          });
        });
      };

      ptyProcess = nodePty.spawn(
        process.execPath,
        [binPath, "maestro", "--base-dir", baseDir, "--model", "devReplay/multi-turn"],
        {
          name: "xterm-256color",
          cols: 100,
          rows: 30,
          cwd: workspace,
          env: { ...env, TERM: "xterm-256color" },
        },
      );
      ptyProcess.onData((data) => {
        output += data;
        flushWaiters();
      });
      const ptyExit = new Promise<number>((resolve) => {
        ptyProcess?.onExit((event) => resolve(event.exitCode));
      });

      await waitForOutput("KCode Maestro");
      ptyProcess.write("hello from pty\r");
      await Promise.race([
        waitForOutput("first fixture turn complete"),
        waitForOutput("second fixture turn complete"),
      ]);

      let mark = output.length;
      ptyProcess.write("/status\r");
      await waitForOutput("idle", mark);
      mark = output.length;
      ptyProcess.write("/help\r");
      await waitForOutput("Commands", mark);

      mark = output.length;
      ptyProcess.write("/model devReplay/bench-stream\r");
      await delay(750);
      ptyProcess.write("stream please\r");
      await waitForOutput("Step 1:", mark);
      ptyProcess.write("\x1b");
      await waitForOutput("Interrupted", mark);
      mark = output.length;
      ptyProcess.write("/status\r");
      await waitForOutput("thread  ", mark);

      ptyProcess.write("/exit\r");
      const exitCode = await Promise.race([ptyExit, delay(30_000).then(() => -1)]);
      expect(exitCode).toBe(0);
      const trimmed = output.replace(/[\r\n]+$/u, "");
      expect(trimmed.endsWith("\x1b[?2004l\x1b[?25h")).toBe(true);
      expect(output).not.toContain("\x1b[?1049h");
      expect(output).not.toContain("ExperimentalWarning");

      const sessions = await runProcess(["auth", "session", "list", "--base-dir", baseDir], {
        cwd: workspace,
        env,
        timeoutMillis: 60_000,
      });
      expect(sessions.code, sessions.stderr).toBe(0);
      expect(sessions.stdout).not.toContain("kcode maestro cli");
    } finally {
      ptyProcess?.kill();
      server.kill("SIGTERM");
      await Promise.race([new Promise((resolve) => server.once("exit", resolve)), delay(10_000)]);
      if (server.exitCode === null) server.kill("SIGKILL");
      NodeFS.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});
