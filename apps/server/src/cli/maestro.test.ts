import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@kcode/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { Command } from "effect/cli";

import {
  maestroCommand,
  maestroStdinTimeoutNotice,
  readPipedStdin,
  resolveMaestroPrompt,
  suppressSqliteExperimentalWarnings,
} from "./maestro.ts";

const layer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
);

it("picks print mode from -p, piped stdin, and puts stdin after the prompt", () => {
  assert.deepStrictEqual(
    resolveMaestroPrompt({
      print: Option.some("hello"),
      positional: [],
      piped: "",
      stdinIsTTY: true,
    }),
    { mode: "print", prompt: "hello" },
  );
  assert.deepStrictEqual(
    resolveMaestroPrompt({
      print: Option.none(),
      positional: [],
      piped: "from stdin",
      stdinIsTTY: false,
    }),
    { mode: "print", prompt: "from stdin" },
  );
  assert.deepStrictEqual(
    resolveMaestroPrompt({
      print: Option.some("question"),
      positional: [],
      piped: "context",
      stdinIsTTY: false,
    }),
    { mode: "print", prompt: "question\n\ncontext" },
  );
  assert.deepStrictEqual(
    resolveMaestroPrompt({
      print: Option.none(),
      positional: [],
      piped: "   ",
      stdinIsTTY: false,
    }),
    {
      mode: "error",
      message: "No prompt given. Pass one as an argument, with -p, or pipe it on stdin.",
    },
  );
});

it("filters only the sqlite experimental warning", () => {
  const originalListeners = process.listeners("warning");
  const originalNoWarnings = process.env.NODE_NO_WARNINGS;
  const originalWrite = process.stderr.write;
  const written: string[] = [];
  process.stderr.write = ((chunk: unknown) => {
    written.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    suppressSqliteExperimentalWarnings();
    const sqliteWarning = new Error(
      "SQLite is an experimental feature and might change at any time",
    );
    sqliteWarning.name = "ExperimentalWarning";
    process.emit("warning", sqliteWarning);
    const otherWarning = new Error("some other warning");
    otherWarning.name = "Warning";
    process.emit("warning", otherWarning);
  } finally {
    process.stderr.write = originalWrite;
    process.removeAllListeners("warning");
    for (const listener of originalListeners) {
      process.on("warning", listener);
    }
    if (originalNoWarnings === undefined) delete process.env.NODE_NO_WARNINGS;
    else process.env.NODE_NO_WARNINGS = originalNoWarnings;
  }
  assert.deepStrictEqual(written, ["Warning: some other warning\n"]);
});

it("prefills the interactive prompt from the positional argument on a TTY", () => {
  assert.deepStrictEqual(
    resolveMaestroPrompt({
      print: Option.none(),
      positional: ["hi", "there"],
      piped: "",
      stdinIsTTY: true,
    }),
    { mode: "interactive", initialPrompt: "hi there" },
  );
  assert.deepStrictEqual(
    resolveMaestroPrompt({
      print: Option.none(),
      positional: [],
      piped: "",
      stdinIsTTY: true,
    }),
    { mode: "interactive" },
  );
});

it.effect(
  "with a prompt and idle stdin, proceeds after the first-byte timeout and reports the notice",
  () =>
    Effect.gen(function* () {
      const notices: string[] = [];
      const fiber = yield* Effect.forkChild(
        readPipedStdin({
          stdin: Stream.never,
          hasExplicitPrompt: true,
          timeout: "3 seconds",
          onTimeout: () => {
            notices.push(maestroStdinTimeoutNotice);
          },
        }),
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("3 seconds");
      const result = yield* Fiber.join(fiber);
      assert.deepStrictEqual(result, { text: "", timedOut: true });
      assert.deepStrictEqual(notices, [
        "No stdin data received in 3s, proceeding without it. Redirect stdin from /dev/null to skip this wait.",
      ]);
      assert.deepStrictEqual(
        resolveMaestroPrompt({
          print: Option.some("hello"),
          positional: [],
          piped: result.text,
          stdinIsTTY: false,
        }),
        { mode: "print", prompt: "hello" },
      );
    }),
);

it.effect("appends stdin data that arrives as context after the prompt", () =>
  Effect.gen(function* () {
    const result = yield* readPipedStdin({
      stdin: Stream.make(new TextEncoder().encode("context")),
      hasExplicitPrompt: true,
      timeout: "3 seconds",
    });
    assert.deepStrictEqual(result, { text: "context", timedOut: false });
    assert.deepStrictEqual(
      resolveMaestroPrompt({
        print: Option.some("hello"),
        positional: [],
        piped: result.text,
        stdinIsTTY: false,
      }),
      { mode: "print", prompt: "hello\n\ncontext" },
    );
  }),
);

it.effect("immediately ended empty stdin adds no notice and leaves the prompt alone", () =>
  Effect.gen(function* () {
    const notices: string[] = [];
    const result = yield* readPipedStdin({
      stdin: Stream.empty,
      hasExplicitPrompt: true,
      timeout: "3 seconds",
      onTimeout: () => {
        notices.push(maestroStdinTimeoutNotice);
      },
    });
    assert.deepStrictEqual(result, { text: "", timedOut: false });
    assert.deepStrictEqual(notices, []);
    assert.deepStrictEqual(
      resolveMaestroPrompt({
        print: Option.some("hello"),
        positional: [],
        piped: result.text,
        stdinIsTTY: false,
      }),
      { mode: "print", prompt: "hello" },
    );
  }),
);

it.effect("with no server running, -p prints the actionable message and fails", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-maestro-cli-" });
    // The test worker's stdin is a pipe that never closes; present a TTY so the handler
    // does not block reading it.
    const stdin = process.stdin as unknown as { isTTY?: boolean };
    const wasTTY = stdin.isTTY;
    stdin.isTTY = true;
    const error = yield* Command.runWith(maestroCommand, { version: "0.0.0" })([
      "-p",
      "hi",
      "--base-dir",
      baseDir,
    ]).pipe(
      Effect.flip,
      Effect.ensuring(
        Effect.sync(() => {
          if (wasTTY === undefined) delete stdin.isTTY;
          else stdin.isTTY = wasTTY;
        }),
      ),
    );
    assert.include(error.message, "No running KCode server");
    assert.include(error.message, "kcode serve");
  }).pipe(Effect.provide(layer)),
);
