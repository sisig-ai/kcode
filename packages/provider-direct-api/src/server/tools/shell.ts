import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { signalProcessGroup } from "@kcode/provider-core/server/processGroup";
import * as HostProcess from "@kcode/shared/HostProcess";
import { windowsSystem32Path } from "@kcode/shared/windowsSystem";

import type {
  PreparedToolCall,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolPolicyInput,
  ToolResult,
} from "../types.ts";
import { makeStreamRedactor } from "../wire/redact.ts";
import {
  checkToolArguments,
  denyReason,
  invalidToolArgumentsReason,
  makeDeniedToolCall,
  makeInvalidToolCall,
  resolveInRoots,
  type ToolServices,
} from "./paths.ts";
import { decide, isRoutineShellCommand } from "./policy.ts";

export const shellDefinition: ToolDefinition = {
  name: "shell",
  description:
    "Run a shell command in the working directory with a timeout. Output merges stdout and stderr, keeps the first 10 KB and last 30 KB, and reports the exit code. Default timeout 120 seconds, max 600. Background processes are stopped when the command ends. Prefer read_file, edit_file, and search_files for file work.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", description: "Shell command to run." },
      description: { type: "string", description: "Optional short description of the command." },
      timeout_seconds: {
        type: "number",
        minimum: 0.1,
        maximum: 600,
        description: "Timeout in seconds. Defaults to 120, max 600.",
      },
    },
    required: ["command"],
    additionalProperties: false,
  },
};

const ShellArguments = Schema.Struct({
  command: Schema.String.check(Schema.isMinLength(1)),
  description: Schema.optional(Schema.String),
  timeout_seconds: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
});
const decodeShellArguments = Schema.decodeUnknownResult(ShellArguments, {
  onExcessProperty: "error",
});

const DEFAULT_TIMEOUT_SECONDS = 120;
const MAX_TIMEOUT_SECONDS = 600;
const HEAD_BYTES = 10 * 1024;
const TAIL_BYTES = 30 * 1024;
const TERMINATION_WAIT_MILLIS = 2000;
const TERMINATION_POLL_MILLIS = 50;
const READER_CLOSE_GRACE_MILLIS = 1000;
const TERMINATION_POLL_STEPS = Math.ceil(TERMINATION_WAIT_MILLIS / TERMINATION_POLL_MILLIS);
const LIVE_OUTPUT_LIMIT_BYTES = 64 * 1024;
const LIVE_OUTPUT_PAUSED_NOTE = "[Live output paused; the result keeps the start and end.]";

function sliceWithinUtf8Bytes(text: string, maxBytes: number, encoder: TextEncoder): string {
  if (maxBytes <= 0) return "";
  if (encoder.encode(text).length <= maxBytes) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    if (encoder.encode(text.slice(0, mid)).length <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0) {
    const last = text.charCodeAt(low - 1);
    if (last >= 0xd800 && last <= 0xdbff) low -= 1;
  }
  return text.slice(0, low);
}

class BoundedOutput {
  private readonly head = new Uint8Array(HEAD_BYTES);
  private headLength = 0;
  private readonly tail = new Uint8Array(TAIL_BYTES);
  private tailStart = 0;
  private tailLength = 0;
  private droppedBytes = 0;
  private readonly encoder = new TextEncoder();

  push(text: string): void {
    const bytes = this.encoder.encode(text);
    let offset = 0;
    if (this.headLength < HEAD_BYTES) {
      const take = Math.min(HEAD_BYTES - this.headLength, bytes.length);
      this.head.set(bytes.subarray(0, take), this.headLength);
      this.headLength += take;
      offset = take;
    }
    for (let index = offset; index < bytes.length; index++) {
      const byte = bytes[index]!;
      if (this.tailLength < TAIL_BYTES) {
        this.tail[(this.tailStart + this.tailLength) % TAIL_BYTES] = byte;
        this.tailLength += 1;
      } else {
        this.tail[this.tailStart] = byte;
        this.tailStart = (this.tailStart + 1) % TAIL_BYTES;
        this.droppedBytes += 1;
      }
    }
  }

  text(): string {
    const decoder = new TextDecoder();
    if (this.droppedBytes === 0) {
      const combined = new Uint8Array(this.headLength + this.tailLength);
      combined.set(this.head.subarray(0, this.headLength), 0);
      if (this.tailLength > 0) {
        for (let index = 0; index < this.tailLength; index++) {
          combined[this.headLength + index] = this.tail[(this.tailStart + index) % TAIL_BYTES]!;
        }
      }
      return decoder.decode(combined);
    }
    const headText = decoder.decode(this.head.subarray(0, this.headLength));
    const tailBytes = new Uint8Array(this.tailLength);
    for (let index = 0; index < this.tailLength; index++) {
      tailBytes[index] = this.tail[(this.tailStart + index) % TAIL_BYTES]!;
    }
    const tailText = decoder.decode(tailBytes);
    return `${headText}\n\n[... ${this.droppedBytes} bytes of output omitted ...]\n\n${tailText}`;
  }
}

function errorResult(output: string): ToolResult {
  return { isError: true, output };
}

const routineArgumentsConfined = Effect.fnUntraced(function* (
  command: string,
  context: ToolContext,
): Effect.fn.Return<boolean, never, ToolServices> {
  if (!isRoutineShellCommand(command)) return false;
  const argv = command.trim().split(/ +/);
  const rootsOnlyContext: ToolContext = {
    ...context,
    readablePaths: new Set<string>(),
  };
  for (const argument of argv.slice(1)) {
    if (argument.startsWith("-")) continue;
    const resolved = yield* Effect.result(resolveInRoots(argument, rootsOnlyContext, "read"));
    if (Result.isFailure(resolved)) return false;
  }
  return true;
});

export const prepareShell = Effect.fn("tools.prepareShell")(function* (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, never, ToolServices> {
  const checked = checkToolArguments(call, shellDefinition.parameters, context);
  if (!checked.ok) {
    return makeInvalidToolCall({
      call,
      display: { kind: "command", subject: call.name },
      reason: checked.reason,
      sessionGrantKey: call.name,
    });
  }
  const decoded = decodeShellArguments(checked.value);
  if (Result.isFailure(decoded)) {
    return makeInvalidToolCall({
      call,
      display: { kind: "command", subject: call.name },
      reason: invalidToolArgumentsReason(context, "shell", decoded.failure),
      sessionGrantKey: call.name,
    });
  }
  const args = decoded.success;
  const commandRoutine =
    policy.runtimeMode === "auto" ? yield* routineArgumentsConfined(args.command, context) : false;
  const decision = decide("shell", policy, { commandRoutine });
  const display = { kind: "command" as const, subject: context.redact(args.command) };
  if (decision.type === "deny") {
    return makeDeniedToolCall({
      call,
      display,
      reason: denyReason(context, decision.reason),
      sessionGrantKey: args.command,
    });
  }
  const services = yield* Effect.context<ToolServices>();
  const timeoutSeconds = Math.min(
    args.timeout_seconds ?? DEFAULT_TIMEOUT_SECONDS,
    MAX_TIMEOUT_SECONDS,
  );
  const timeoutMillis = Math.max(1, Math.round(timeoutSeconds * 1000));

  return {
    call,
    display,
    decision,
    parallelSafe: false,
    sessionGrantKey: args.command,
    run: (onOutput) =>
      Effect.provide(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const platform = yield* HostProcess.Platform;

          if (policy.runtimeMode === "auto" && decision.type === "run") {
            const stillRoutine = yield* routineArgumentsConfined(args.command, context);
            if (!stillRoutine) {
              return errorResult(
                "Denied: the command is no longer a routine in-workspace command and needs approval.",
              );
            }
          }

          let program: string;
          let programArgs: Array<string>;
          if (platform === "win32") {
            program = windowsSystem32Path(context.environment, "cmd.exe");
            programArgs = ["/d", "/s", "/c", args.command];
          } else {
            const bashAccess = yield* Effect.result(fs.access("/bin/bash"));
            const shellPath = Result.isSuccess(bashAccess)
              ? "/bin/bash"
              : context.environment.SHELL?.trim() || "/bin/sh";
            program = shellPath;
            programArgs = ["-lc", args.command];
          }

          const env: NodeJS.ProcessEnv = {
            ...context.environment,
            GIT_TERMINAL_PROMPT: "0",
            PAGER: "cat",
            GIT_PAGER: "cat",
            TERM: "dumb",
          };

          const scope = yield* Scope.make();
          const spawned = yield* Effect.result(
            spawner
              .spawn(
                ChildProcess.make(program, programArgs, {
                  cwd: context.cwd,
                  env,
                  extendEnv: false,
                  shell: false,
                  detached: platform !== "win32",
                  stdin: "ignore",
                  stdout: "pipe",
                  stderr: "pipe",
                  forceKillAfter: "2 seconds",
                }),
              )
              .pipe(Effect.provideService(Scope.Scope, scope)),
          );
          if (Result.isFailure(spawned)) {
            yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
            return errorResult("Failed to start the shell command.");
          }
          const child = spawned.success;

          const pid = Number(child.pid);
          const collector = new BoundedOutput();
          const redactor = makeStreamRedactor(context.redact);
          let finished = false;

          const liveEncoder = new TextEncoder();
          let liveBytes = 0;
          let livePaused = false;
          const emitLive = (chunk: string): Effect.Effect<void> => {
            if (chunk.length === 0 || livePaused) return Effect.void;
            const remaining = LIVE_OUTPUT_LIMIT_BYTES - liveBytes;
            if (remaining <= 0) {
              livePaused = true;
              return onOutput(LIVE_OUTPUT_PAUSED_NOTE);
            }
            const piece = sliceWithinUtf8Bytes(chunk, remaining, liveEncoder);
            if (piece.length > 0) {
              liveBytes += liveEncoder.encode(piece).length;
            }
            let effect = piece.length > 0 ? onOutput(piece) : Effect.void;
            if (piece.length < chunk.length) {
              livePaused = true;
              effect = effect.pipe(Effect.andThen(onOutput(LIVE_OUTPUT_PAUSED_NOTE)));
            }
            return effect;
          };

          const groupAlive = (): boolean => {
            try {
              if (platform === "win32") {
                process.kill(pid, 0);
              } else {
                signalProcessGroup(pid, 0);
              }
              return true;
            } catch (error) {
              return (error as NodeJS.ErrnoException | undefined)?.code === "EPERM";
            }
          };

          const signalGroup = (signal: NodeJS.Signals): void => {
            try {
              signalProcessGroup(pid, signal);
            } catch {
              // The group already exited.
            }
          };

          // Windows process.kill leaves children of cmd.exe running; taskkill /T reaps the tree.
          const terminateWindowsTree = Effect.gen(function* () {
            const taskkill = yield* spawner.spawn(
              ChildProcess.make(
                windowsSystem32Path(context.environment, "taskkill.exe"),
                ["/PID", String(pid), "/T", "/F"],
                { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
              ),
            );
            yield* taskkill.exitStatus.pipe(Effect.ignore);
          }).pipe(Effect.scoped, Effect.ignore);

          const terminate = Effect.gen(function* () {
            if (platform === "win32") {
              if (!finished || groupAlive()) {
                yield* terminateWindowsTree;
              }
              yield* child.exitStatus.pipe(Effect.ignore);
              finished = true;
              return;
            }
            if (!finished || groupAlive()) {
              if (groupAlive()) signalGroup("SIGTERM");
              if (groupAlive()) {
                for (let step = 0; step < TERMINATION_POLL_STEPS; step++) {
                  if (!groupAlive()) break;
                  yield* Effect.sleep(Duration.millis(TERMINATION_POLL_MILLIS));
                }
                if (groupAlive()) signalGroup("SIGKILL");
              }
            }
            yield* child.exitStatus.pipe(Effect.ignore);
            finished = true;
          }).pipe(Effect.uninterruptible);

          const reader = Effect.gen(function* () {
            yield* child.all.pipe(
              Stream.decodeText(),
              Stream.runForEach((chunk) =>
                Effect.gen(function* () {
                  const redacted = redactor.push(chunk);
                  if (redacted.length > 0) {
                    collector.push(redacted);
                    yield* emitLive(redacted);
                  }
                }),
              ),
              Effect.ignore,
            );
            const flushed = redactor.flush();
            if (flushed.length > 0) {
              collector.push(flushed);
              yield* emitLive(flushed).pipe(Effect.ignore);
            }
          });

          const readerFiber = yield* Effect.forkChild(reader);
          let readerStopped = false;

          const cleanup = Effect.gen(function* () {
            if (!readerStopped) {
              readerStopped = true;
              yield* Fiber.interrupt(readerFiber).pipe(Effect.ignore);
            }
            yield* terminate.pipe(Effect.ignore);
            yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
          }).pipe(Effect.uninterruptible);

          return yield* Effect.ensuring(
            Effect.gen(function* () {
              const outcome = yield* Effect.raceFirst(
                child.exitStatus.pipe(
                  Effect.orElseSucceed((): ChildProcessSpawner.ExitStatus => ({
                    _tag: "Exited",
                    code: ChildProcessSpawner.ExitCode(1),
                  })),
                  Effect.map((status) => ({ timedOut: false as const, status })),
                ),
                Effect.sleep(Duration.millis(timeoutMillis)).pipe(
                  Effect.map(() => ({ timedOut: true as const })),
                ),
              );

              if (outcome.timedOut) {
                yield* terminate;
              } else {
                finished = true;
              }

              const readerDone = yield* Fiber.join(readerFiber).pipe(
                Effect.ignore,
                Effect.as(true),
                Effect.timeoutOption(Duration.millis(READER_CLOSE_GRACE_MILLIS)),
              );
              if (Option.isNone(readerDone)) {
                readerStopped = true;
                yield* Fiber.interrupt(readerFiber).pipe(Effect.ignore);
                const flushed = redactor.flush();
                if (flushed.length > 0) {
                  collector.push(flushed);
                  yield* emitLive(flushed).pipe(Effect.ignore);
                }
              } else {
                readerStopped = true;
              }

              const body = collector.text();
              if (outcome.timedOut) {
                return errorResult(`Command timed out after ${timeoutSeconds} seconds.\n${body}`);
              }
              const exitCode = outcome.status._tag === "Exited" ? Number(outcome.status.code) : 128;
              if (exitCode !== 0) {
                return {
                  isError: true,
                  exitCode,
                  output: `Exit code ${exitCode}\n${body}`,
                };
              }
              return { isError: false, exitCode: 0, output: body };
            }),
            cleanup,
          );
        }),
        services,
      ),
  };
});
