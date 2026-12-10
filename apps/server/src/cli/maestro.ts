import type { ModelSelection, ServerConfig } from "@kcode/contracts";
import * as Console from "effect/Console";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { Argument, Command, Flag } from "effect/cli";

import { makeStyle } from "../maestroCli/ansi.ts";
import {
  MaestroMissingTokenError,
  MaestroServerNotRunningError,
  resolveMaestroConnection,
  type MaestroConnection,
} from "../maestroCli/connection.ts";
import {
  createMaestroApp,
  defaultMaestroModelSelection,
  makeMaestroAppSession,
  makeProcessTerminal,
  resolveMaestroModelSelection,
  type MaestroAppSession,
} from "../maestroCli/interactive.ts";
import { runMaestroPrint } from "../maestroCli/printMode.ts";
import {
  MaestroDisconnectedError,
  MaestroHistoryPageError,
  MaestroRpcConnectError,
  makeMaestroRpcClient,
} from "../maestroCli/rpcClient.ts";
import { makeMaestroSession, type MaestroSession } from "../maestroCli/session.ts";
import { baseDirFlag } from "./config.ts";
import { suppressSqliteExperimentalWarnings } from "./maestroSqliteWarning.ts";

export class MaestroUsageError extends Schema.TaggedError<MaestroUsageError>()(
  "MaestroUsageError",
  { detail: Schema.String },
) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

class MaestroCommandError extends Schema.TaggedError<MaestroCommandError>()("MaestroCommandError", {
  detail: Schema.String,
}) {
  override readonly [Runtime.errorReported] = false;
  override get message(): string {
    return this.detail;
  }
}

const MaestroCliError = Schema.Union([
  MaestroUsageError,
  MaestroCommandError,
  MaestroMissingTokenError,
  MaestroServerNotRunningError,
  MaestroDisconnectedError,
  MaestroHistoryPageError,
  MaestroRpcConnectError,
]);
const isMaestroCliError = Schema.is(MaestroCliError);

/**
 * These errors are expected outcomes for a script, so they print as one line
 * on stderr instead of the runtime's logged stack trace.
 */
const reportMaestroErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isMaestroCliError(error) ? Console.error(error.message) : Effect.void,
    ),
  );

const messageOf = (cause: unknown): string =>
  cause instanceof Error && cause.message.length > 0 ? cause.message : String(cause);

// Installed by binMain before this graph loads; the handler calls it again
// for entry points that bypass binMain. See maestroSqliteWarning.ts.
export { suppressSqliteExperimentalWarnings };

export type MaestroPromptMode =
  | { readonly mode: "print"; readonly prompt: string }
  | { readonly mode: "interactive"; readonly initialPrompt?: string }
  | { readonly mode: "error"; readonly message: string };

/**
 * Picks print versus interactive from the flags, the positional prompt and piped stdin.
 * Piped stdin is the prompt with no `-p`, and context after the prompt with one, as `claude -p`.
 */
export function resolveMaestroPrompt(input: {
  readonly print: Option.Option<string>;
  readonly positional: ReadonlyArray<string>;
  readonly piped: string;
  readonly stdinIsTTY: boolean;
}): MaestroPromptMode {
  const piped = input.stdinIsTTY ? "" : input.piped;
  const hasPiped = piped.trim().length > 0;
  const positional = input.positional.join(" ").trim();
  const withPiped = (prompt: string): string => (hasPiped ? `${prompt}\n\n${piped}` : prompt);

  if (Option.isSome(input.print)) {
    const prompt = withPiped(input.print.value).trim();
    return prompt.length === 0
      ? { mode: "error", message: "The prompt is empty. Pass a prompt with -p." }
      : { mode: "print", prompt };
  }
  if (!input.stdinIsTTY) {
    const prompt = withPiped(positional).trim();
    if (prompt.length === 0) {
      return {
        mode: "error",
        message: "No prompt given. Pass one as an argument, with -p, or pipe it on stdin.",
      };
    }
    return { mode: "print", prompt };
  }
  return positional.length === 0
    ? { mode: "interactive" }
    : { mode: "interactive", initialPrompt: positional };
}

export const maestroStdinTimeoutNotice =
  "No stdin data received in 3s, proceeding without it. Redirect stdin from /dev/null to skip this wait.";

export interface PipedStdinRead {
  readonly text: string;
  readonly timedOut: boolean;
}

/**
 * Reads piped stdin to EOF. With an explicit prompt, waits at most `timeout`
 * for the first byte: an open idle stdin (an inherited harness pipe) must not
 * hang `claude -p` style runs. Once a byte arrives, reads to EOF as before.
 */
export const readPipedStdin = Effect.fn("cli.maestro.readPipedStdin")(function* (input: {
  readonly stdin: Stream.Stream<Uint8Array, unknown>;
  readonly hasExplicitPrompt: boolean;
  readonly timeout?: Duration.Input;
  readonly onTimeout?: () => void;
}): Effect.fn.Return<PipedStdinRead> {
  if (!input.hasExplicitPrompt) {
    const text = yield* input.stdin.pipe(
      Stream.decodeText(),
      Stream.mkString,
      Effect.orElseSucceed(() => ""),
    );
    return { text, timedOut: false };
  }
  const firstByte = yield* Deferred.make<void>();
  const readAll = input.stdin.pipe(
    Stream.tap((chunk) =>
      chunk.byteLength > 0 ? Deferred.succeed(firstByte, undefined) : Effect.void,
    ),
    Stream.decodeText(),
    Stream.mkString,
    Effect.orElseSucceed(() => ""),
  );
  const fiber = yield* Effect.forkChild(readAll);
  const firstByteOrDone = Effect.raceFirst(
    Deferred.await(firstByte).pipe(Effect.as("byte" as const)),
    Fiber.await(fiber).pipe(Effect.as("done" as const)),
  );
  const winner = yield* firstByteOrDone.pipe(
    Effect.timeoutOrElse({
      duration: input.timeout ?? "3 seconds",
      orElse: () => Effect.succeed("timeout" as const),
    }),
  );
  if (winner === "timeout") {
    yield* Fiber.interrupt(fiber);
    input.onTimeout?.();
    return { text: "", timedOut: true };
  }
  return { text: yield* Fiber.join(fiber), timedOut: false };
});

const detachStdin = (): void => {
  const stdin = process.stdin as unknown as {
    pause?: () => unknown;
    unref?: () => unknown;
  };
  const detach = (): void => {
    stdin.pause?.();
    stdin.unref?.();
  };
  detach();
  // pause takes effect on the tick after the last readable listener is removed.
  process.nextTick(detach);
};

const colorEnabled = (noColorFlag: boolean): boolean =>
  process.stdout.isTTY === true &&
  !noColorFlag &&
  process.env.NO_COLOR === undefined &&
  process.env.TERM !== "dumb";

const snapshotModelSelection = Effect.fn("cli.maestro.snapshotModelSelection")(function* (
  session: MaestroSession,
) {
  const selection = session.subscribe.pipe(
    Stream.filter((item) => item.kind === "snapshot"),
    Stream.runHead,
    Effect.map((head): ModelSelection | null =>
      Option.isSome(head) ? head.value.projection.thread.modelSelection : null,
    ),
  );
  return yield* selection.pipe(
    Effect.timeoutOption("10 seconds"),
    Effect.option,
    Effect.map((outer) => Option.getOrNull(Option.flatten(outer))),
  );
});

const runInteractive = Effect.fn("cli.maestro.runInteractive")(function* (input: {
  readonly session: MaestroSession;
  readonly connection: MaestroConnection;
  readonly config: ServerConfig | null;
  readonly initialPrompt: string | undefined;
  readonly verbose: boolean;
  readonly style: ReturnType<typeof makeStyle>;
}) {
  const resubscribe = yield* Queue.unbounded<void>();
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const facade: MaestroAppSession = makeMaestroAppSession(input.session, runPromise, {
    local: input.connection.local,
    onThreadReplaced: () => {
      void runPromise(Queue.offer(resubscribe, undefined)).catch(() => undefined);
    },
  });
  const terminal = makeProcessTerminal(process.stdin, process.stdout);
  const app = createMaestroApp({
    session: facade,
    terminal,
    options: {
      style: input.style,
      verbose: input.verbose,
      serverConfig: input.config,
      ...(input.initialPrompt === undefined ? {} : { initialPrompt: input.initialPrompt }),
    },
  });
  const onSigint = (): void => app.handleSignal("SIGINT");
  const onSigterm = (): void => app.handleSignal("SIGTERM");
  const onSighup = (): void => app.handleSignal("SIGHUP");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);
  terminal.enable();
  app.start();
  const loop = Effect.gen(function* () {
    while (true) {
      const fiber = yield* Stream.runForEach(input.session.subscribe, (item) =>
        Effect.sync(() => app.handleStreamItem(item)),
      ).pipe(Effect.forkScoped);
      type Outcome =
        | { readonly kind: "exit"; readonly code: number }
        | { readonly kind: "resubscribe" }
        | { readonly kind: "disconnected"; readonly message: string };
      const outcome: Outcome = yield* Effect.promise(() =>
        app.done.then((code): Outcome => ({ kind: "exit", code })),
      ).pipe(
        Effect.raceFirst(
          Queue.take(resubscribe).pipe(Effect.as({ kind: "resubscribe" } satisfies Outcome)),
        ),
        Effect.raceFirst(
          Deferred.await(input.session.disconnected).pipe(
            Effect.catch((error) =>
              Effect.succeed({ kind: "disconnected", message: error.message } satisfies Outcome),
            ),
          ),
        ),
        Effect.raceFirst(
          Fiber.await(fiber).pipe(
            Effect.map((exit): Outcome => ({
              kind: "disconnected",
              message: Exit.isFailure(exit)
                ? `Connection to the KCode server at ${input.session.origin} dropped. ${messageOf(exit.cause)}`
                : `Connection to the KCode server at ${input.session.origin} ended.`,
            })),
          ),
        ),
      );
      yield* Fiber.interrupt(fiber);
      if (outcome.kind === "exit") return outcome.code;
      if (outcome.kind === "resubscribe") continue;
      app.handleDisconnected(outcome.message);
      yield* Console.error(outcome.message);
      return 1;
    }
  });
  return yield* loop.pipe(
    Effect.ensuring(
      Effect.sync(() => {
        app.restore();
        terminal.restore();
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
        process.off("SIGHUP", onSighup);
      }),
    ),
  );
});

const printFlag = Flag.String("print").pipe(
  Flag.withDescription("Print the reply to one prompt and exit, like `claude -p`."),
  Flag.withAlias("p"),
  Flag.optional,
);
const urlFlag = Flag.String("url").pipe(
  Flag.withDescription(
    "Server origin, for example http://127.0.0.1:3773. Overrides local discovery.",
  ),
  Flag.optional,
);
const tokenFlag = Flag.String("token").pipe(
  Flag.withDescription("Bearer token for the server. Overrides KCODE_TOKEN."),
  Flag.optional,
);
const modelFlag = Flag.String("model").pipe(
  Flag.withDescription(
    "Model as provider/model or a model slug. Matches against the server config.",
  ),
  Flag.optional,
);
const newFlag = Flag.Boolean("new").pipe(
  Flag.withDescription("Start a fresh Maestro conversation instead of continuing the current one."),
  Flag.withDefault(false),
);
const verboseFlag = Flag.Boolean("verbose").pipe(
  Flag.withDescription("Print tool and thinking detail (stderr in print mode)."),
  Flag.withDefault(false),
);
const noColorFlag = Flag.Boolean("no-color").pipe(
  Flag.withDescription("Disable ANSI colour. NO_COLOR and TERM=dumb also disable it."),
  Flag.withDefault(false),
);
const promptArgument = Argument.String("prompt").pipe(
  Argument.withDescription("Initial prompt for the interactive chat."),
  Argument.optional,
);

export const maestroCommand = Command.make("maestro", {
  prompt: promptArgument,
  print: printFlag,
  url: urlFlag,
  token: tokenFlag,
  model: modelFlag,
  new: newFlag,
  verbose: verboseFlag,
  noColor: noColorFlag,
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription(
    "Chat with Maestro in this terminal, or print one reply with -p. Connects to the running KCode server (or --url/--token).",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      suppressSqliteExperimentalWarnings();
      const hasExplicitPrompt = Option.isSome(flags.print)
        ? flags.print.value.trim().length > 0
        : Option.exists(flags.prompt, (prompt) => prompt.trim().length > 0);
      let piped = "";
      if (process.stdin.isTTY !== true) {
        const stdio = yield* Stdio.Stdio;
        const result = yield* readPipedStdin({
          stdin: stdio.stdin,
          hasExplicitPrompt,
          onTimeout: () => {
            detachStdin();
            process.stderr.write(`${maestroStdinTimeoutNotice}\n`);
          },
        });
        piped = result.text;
      }
      const resolved = resolveMaestroPrompt({
        print: flags.print,
        positional: Option.toArray(flags.prompt),
        piped,
        stdinIsTTY: process.stdin.isTTY === true,
      });
      if (resolved.mode === "error") {
        return yield* new MaestroUsageError({ detail: resolved.message });
      }
      if (
        resolved.mode === "interactive" &&
        !(process.stdin.isTTY === true && process.stdout.isTTY === true)
      ) {
        return yield* new MaestroUsageError({
          detail:
            'Interactive mode needs a terminal on stdin and stdout. Pass -p "<prompt>" or pipe a prompt on stdin instead.',
        });
      }

      const code = yield* Effect.scoped(
        Effect.gen(function* () {
          const connection = yield* resolveMaestroConnection({
            url: flags.url,
            token: flags.token,
            baseDir: flags.baseDir,
          });
          const client = yield* makeMaestroRpcClient(connection);
          const session = yield* makeMaestroSession({ connection, client });
          const configOption = yield* session.serverConfig.pipe(Effect.option);
          const config = Option.getOrNull(configOption);

          const modelSelection =
            Option.isSome(flags.model) && config !== null
              ? resolveMaestroModelSelection(flags.model.value, config)
              : null;
          if (Option.isSome(flags.model) && modelSelection === null) {
            return yield* new MaestroUsageError({
              detail: `No model matches '${flags.model.value}'. Try a provider/model pair or a slug from /model.`,
            });
          }

          if (flags.new) {
            const fromSnapshot =
              modelSelection === null ? yield* snapshotModelSelection(session) : null;
            const selection: ModelSelection | null =
              modelSelection ??
              fromSnapshot ??
              (config === null ? null : defaultMaestroModelSelection(config));
            if (selection === null) {
              return yield* new MaestroUsageError({
                detail:
                  "No model is available to start a new conversation. Pass --model provider/model.",
              });
            }
            yield* session
              .newThread(selection)
              .pipe(
                Effect.mapError((cause) => new MaestroCommandError({ detail: messageOf(cause) })),
              );
          } else if (modelSelection !== null) {
            yield* session
              .setModel(modelSelection)
              .pipe(
                Effect.mapError((cause) => new MaestroCommandError({ detail: messageOf(cause) })),
              );
          }

          if (resolved.mode === "print") {
            const interrupt = yield* Deferred.make<never>();
            const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
            const onSigint = (): void => {
              void runPromise(Deferred.succeed(interrupt, undefined as never)).catch(
                () => undefined,
              );
            };
            const verboseStyle = makeStyle(
              colorEnabled(flags.noColor) && process.stderr.isTTY === true,
            );
            process.on("SIGINT", onSigint);
            return yield* runMaestroPrint(session, {
              prompt: resolved.prompt,
              verbose: flags.verbose,
              style: verboseStyle,
              width: process.stdout.columns ?? 80,
              stdout: (text) => {
                process.stdout.write(text);
              },
              stderr: (text) => {
                process.stderr.write(text);
              },
              interrupt,
            }).pipe(Effect.ensuring(Effect.sync(() => process.off("SIGINT", onSigint))));
          }

          return yield* runInteractive({
            session,
            connection,
            config,
            initialPrompt: resolved.initialPrompt,
            verbose: flags.verbose,
            style: makeStyle(colorEnabled(flags.noColor)),
          });
        }),
      );
      process.exitCode = code;
      if (resolved.mode === "interactive") {
        // The RPC socket can outlive scope close when exit lands mid-run, which
        // holds the event loop open. Exit once stdout has flushed instead.
        process.stdout.write("", () => process.exit(code));
      }
    }).pipe(reportMaestroErrors),
  ),
);
