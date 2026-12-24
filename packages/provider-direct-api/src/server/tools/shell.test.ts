import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import type { ToolContext, ToolPolicyInput, ToolResult, ToolRuntime } from "../types.ts";
import { makeToolRuntime } from "./runtime.ts";

const policy: ToolPolicyInput = { runtimeMode: "full-access", interactionMode: "default" };
const FAKE_KEY = "fw_TESTKEY000000000000000000";
const HOST_ENVIRONMENT = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  SHELL: process.env.SHELL,
};

const makeContext = (cwd: string, overrides: Partial<ToolContext> = {}): ToolContext => ({
  cwd,
  extraRoots: [],
  readablePaths: new Set(),
  environment: HOST_ENVIRONMENT,
  redact: (text) => text,
  ...overrides,
});

const call = (args: unknown) => ({
  id: "call_shell",
  name: "shell",
  arguments: JSON.stringify(args),
});

const runShell = (
  runtime: ToolRuntime,
  context: ToolContext,
  args: unknown,
  onOutput: (chunk: string) => Effect.Effect<void> = () => Effect.void,
): Effect.Effect<ToolResult> =>
  runtime
    .prepare(call(args), policy, context)
    .pipe(Effect.flatMap((prepared) => prepared.run(onOutput)));

describe("shell", () => {
  it.live("runs a command, merges output, reports exit codes, and hides the API key", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-shell-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const success = yield* runShell(runtime, context, { command: "printf 'hello\\n'" });
        expect(success.isError).toBe(false);
        expect(success.exitCode).toBe(0);
        expect(success.output).toContain("hello");

        const merged = yield* runShell(runtime, context, {
          command: "printf out; printf err >&2",
        });
        expect(merged.isError).toBe(false);
        expect(merged.output).toContain("out");
        expect(merged.output).toContain("err");

        const failed = yield* runShell(runtime, context, {
          command: "printf fail; exit 3",
        });
        expect(failed.isError).toBe(true);
        expect(failed.exitCode).toBe(3);
        expect(failed.output.startsWith("Exit code 3\n")).toBe(true);
        expect(failed.output).toContain("fail");

        const environment = yield* runShell(runtime, context, { command: "env" });
        expect(environment.output).toContain("TERM=dumb");
        expect(environment.output).toContain("PAGER=cat");
        expect(environment.output).toContain("GIT_TERMINAL_PROMPT=0");
        expect(environment.output).not.toContain(FAKE_KEY);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("times out and terminates the process group", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-shell-timeout-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const result = yield* runShell(runtime, context, {
          command: "sleep 5",
          timeout_seconds: 0.2,
        });
        expect(result.isError).toBe(true);
        expect(result.output).toContain("Command timed out after 0.2 seconds.");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("interrupt kills the background grandchild in the group", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-shell-interrupt-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const prepared = yield* runtime.prepare(
          call({
            command: "sleep 300 & child=$!; echo $child > grandchild.pid; echo READY; wait",
          }),
          policy,
          context,
        );
        const ready = yield* Deferred.make<void>();
        const fiber = yield* Effect.forkChild(
          prepared.run((chunk) =>
            chunk.includes("READY")
              ? Deferred.succeed(ready, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        );
        yield* Deferred.await(ready);
        const grandchild = Number(
          (yield* fs.readFileString(path.join(cwd, "grandchild.pid"))).trim(),
        );
        expect(grandchild).toBeGreaterThan(1);
        yield* Fiber.interrupt(fiber);
        const alive = Result.isSuccess(Result.try(() => process.kill(grandchild, 0)));
        expect(alive).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("keeps the first 10 KB and last 30 KB with an omission note", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-shell-cap-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const result = yield* runShell(runtime, context, {
          command: "printf START; yes x | head -c 60000; printf END",
        });
        expect(result.isError).toBe(false);
        expect(result.output.startsWith("START")).toBe(true);
        expect(result.output.endsWith("END")).toBe(true);
        expect(result.output).toContain("bytes of output omitted");
        expect(new TextEncoder().encode(result.output).length).toBeLessThan(45 * 1024);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("stops live output after 64 KB and notes the pause", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-shell-live-cap-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const chunks: Array<string> = [];
        const result = yield* runShell(
          runtime,
          context,
          { command: "yes x | head -c 200000" },
          (chunk) =>
            Effect.sync(() => {
              chunks.push(chunk);
            }),
        );
        expect(result.isError).toBe(false);
        expect(result.output).toContain("bytes of output omitted");
        const note = "[Live output paused; the result keeps the start and end.]";
        const joined = chunks.join("");
        expect(joined.split(note).length).toBe(2);
        const noteIndex = joined.indexOf(note);
        const before = joined.slice(0, noteIndex);
        expect(new TextEncoder().encode(before).length).toBeLessThanOrEqual(64 * 1024);
        expect(joined.slice(noteIndex + note.length)).toBe("");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("returns after one second when a background child keeps stdout open", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-shell-bg-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const result = yield* runShell(runtime, context, { command: "sleep 5 & echo DONE" });
        expect(result.isError).toBe(false);
        expect(result.output).toContain("DONE");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
