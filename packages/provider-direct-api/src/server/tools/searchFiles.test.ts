import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { ToolContext, ToolPolicyInput, ToolResult, ToolRuntime } from "../types.ts";
import { makeToolRuntime } from "./runtime.ts";

const policy: ToolPolicyInput = { runtimeMode: "full-access", interactionMode: "default" };

const makeContext = (cwd: string): ToolContext => ({
  cwd,
  extraRoots: [],
  readablePaths: new Set(),
  environment: { PATH: process.env.PATH, HOME: process.env.HOME },
  redact: (text) => text,
});

const call = (name: string, args: unknown) => ({
  id: "call_search",
  name,
  arguments: JSON.stringify(args),
});

const runTool = (
  runtime: ToolRuntime,
  context: ToolContext,
  name: string,
  args: unknown,
): Effect.Effect<ToolResult> =>
  runtime
    .prepare(call(name, args), policy, context)
    .pipe(Effect.flatMap((prepared) => prepared.run(() => Effect.void)));

const runCommand = (
  command: string,
  args: ReadonlyArray<string>,
  cwd: string,
): Effect.Effect<void, never, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const spawned = yield* Effect.result(
        spawner.spawn(ChildProcess.make(command, [...args], { cwd, stdin: "ignore" })),
      );
      if (Result.isFailure(spawned)) {
        return yield* Effect.die(new Error(`failed to start ${command}`));
      }
      const code = yield* spawned.success.exitCode.pipe(
        Effect.orElseSucceed(() => ChildProcessSpawner.ExitCode(1)),
      );
      if (Number(code) !== 0) {
        return yield* Effect.die(new Error(`${command} exited with ${Number(code)}`));
      }
    }),
  );

describe("list_files", () => {
  it.live("uses git ls-files in a repo, respects .gitignore, filters globs, and notes cuts", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-list-git-" });
        yield* fs.makeDirectory(path.join(cwd, "src"), { recursive: true });
        yield* fs.makeDirectory(path.join(cwd, "ignoreddir"), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\nignoreddir/\n");
        yield* fs.writeFileString(path.join(cwd, "a.txt"), "a\n");
        yield* fs.writeFileString(path.join(cwd, "src/b.ts"), "b\n");
        yield* fs.writeFileString(path.join(cwd, "ignored.txt"), "ignored\n");
        yield* fs.writeFileString(path.join(cwd, "ignoreddir/c.ts"), "ignored\n");
        yield* runCommand("git", ["init", "-q"], cwd);
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const all = yield* runTool(runtime, context, "list_files", {});
        expect(all.isError).toBe(false);
        expect(all.output.split("\n")).toEqual([".gitignore", "a.txt", "src/b.ts"]);

        const globbed = yield* runTool(runtime, context, "list_files", { glob: "*.ts" });
        expect(globbed.output).toBe("src/b.ts");
        const recursiveGlob = yield* runTool(runtime, context, "list_files", { glob: "**/*.ts" });
        expect(recursiveGlob.output).toBe("src/b.ts");

        const sub = yield* runTool(runtime, context, "list_files", { path: "src" });
        expect(sub.output).toBe("src/b.ts");

        const cut = yield* runTool(runtime, context, "list_files", { limit: 1 });
        expect(cut.output).toContain("Showing 1 of 3 files");
        expect(cut.output).toContain("2 more");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("falls back to a bounded walk outside Git and skips .git and node_modules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-list-walk-" });
        yield* fs.makeDirectory(path.join(cwd, "src"), { recursive: true });
        yield* fs.makeDirectory(path.join(cwd, "node_modules"), { recursive: true });
        yield* fs.makeDirectory(path.join(cwd, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, "a.txt"), "a\n");
        yield* fs.writeFileString(path.join(cwd, "src/b.ts"), "b\n");
        yield* fs.writeFileString(path.join(cwd, "node_modules/x.js"), "x\n");
        yield* fs.writeFileString(path.join(cwd, ".git/config"), "x\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const listed = yield* runTool(runtime, context, "list_files", {});
        expect(listed.output.split("\n")).toEqual(["a.txt", "src/b.ts"]);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("search_files", () => {
  it.live("uses git grep, honors filters and casing, cuts lines, and respects limits", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-git-" });
        yield* fs.writeFileString(path.join(cwd, ".gitignore"), "ignored.txt\n");
        yield* fs.writeFileString(path.join(cwd, "a.txt"), "hello world\nsecond hello\n");
        yield* fs.writeFileString(path.join(cwd, "b.ts"), "HELLO ts\n");
        yield* fs.writeFileString(path.join(cwd, "ignored.txt"), "hello ignored\n");
        yield* fs.writeFileString(path.join(cwd, "long.txt"), `hello ${"q".repeat(500)}\n`);
        yield* fs.writeFileString(
          path.join(cwd, "many.txt"),
          Array.from({ length: 205 }, (_, index) => `hit-${index}`).join("\n"),
        );
        yield* runCommand("git", ["init", "-q"], cwd);
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const found = yield* runTool(runtime, context, "search_files", { pattern: "hello" });
        expect(found.isError).toBe(false);
        expect(found.output.split("\n")).toEqual([
          "a.txt:1:hello world",
          "a.txt:2:second hello",
          "long.txt:1:hello " + "q".repeat(294),
        ]);
        expect(found.output).not.toContain("ignored");

        const insensitive = yield* runTool(runtime, context, "search_files", {
          pattern: "HELLO",
          caseSensitive: false,
          glob: "*.ts",
        });
        expect(insensitive.output).toContain("b.ts:1:HELLO ts");
        expect(insensitive.output).not.toContain("dash.txt");

        const literal = yield* runTool(runtime, context, "search_files", {
          pattern: "hello world",
          literal: true,
        });
        expect(literal.output).toBe("a.txt:1:hello world");

        const capped = yield* runTool(runtime, context, "search_files", {
          pattern: "hit-",
          limit: 200,
        });
        expect(capped.matches?.length).toBe(200);
        const cappedLines = capped.output.split("\n");
        expect(cappedLines.length).toBe(201);
        expect(cappedLines[200]).toBe(
          "[Showing the first 200 matches. Narrow the pattern, path or glob.]",
        );

        yield* fs.writeFileString(path.join(cwd, "pattern.txt"), "--output=x\n");
        const injection = yield* runTool(runtime, context, "search_files", {
          pattern: "--output=x",
          literal: true,
        });
        expect(injection.isError).toBe(false);
        expect(injection.matches?.length).toBe(1);
        expect(yield* fs.exists(path.join(cwd, "x"))).toBe(false);

        yield* fs.writeFileString(path.join(cwd, "-dash.txt"), "hello dash\n");
        const dashPath = yield* runTool(runtime, context, "search_files", {
          pattern: "hello dash",
          path: "-dash.txt",
          literal: true,
        });
        expect(dashPath.output).toBe("-dash.txt:1:hello dash");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("falls back to a bounded walk outside Git and skips binaries", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-walk-" });
        yield* fs.makeDirectory(path.join(cwd, "node_modules"), { recursive: true });
        yield* fs.makeDirectory(path.join(cwd, ".git"), { recursive: true });
        yield* fs.writeFileString(path.join(cwd, "a.txt"), "alpha\nhello fallback\n");
        yield* fs.writeFileString(path.join(cwd, "binary.bin"), "hello\0binary\n");
        yield* fs.writeFileString(path.join(cwd, "node_modules/x.txt"), "hello ignored\n");
        yield* fs.writeFileString(path.join(cwd, ".git/config"), "hello ignored\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const found = yield* runTool(runtime, context, "search_files", {
          pattern: "hello",
          literal: true,
        });
        expect(found.isError).toBe(false);
        expect(found.output).toBe("a.txt:2:hello fallback");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("treats file targets literally and drops matches outside the workspace", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repo = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-magic-" });
        const cwd = path.join(repo, "work");
        yield* fs.makeDirectory(cwd, { recursive: true });
        yield* fs.writeFileString(path.join(repo, "secret.txt"), "needle secret\n");
        yield* fs.writeFileString(path.join(cwd, ":(top)"), "needle top\n");
        yield* fs.writeFileString(path.join(cwd, ":(glob)*"), "needle glob\n");
        yield* fs.writeFileString(path.join(cwd, "other.txt"), "needle other\n");
        yield* runCommand("git", ["init", "-q"], repo);
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const top = yield* runTool(runtime, context, "search_files", {
          pattern: "needle",
          path: ":(top)",
          literal: true,
        });
        expect(top.isError).toBe(false);
        expect(top.output).toBe(":(top):1:needle top");

        const globPath = yield* runTool(runtime, context, "search_files", {
          pattern: "needle",
          path: ":(glob)*",
          literal: true,
        });
        expect(globPath.isError).toBe(false);
        expect(globPath.output).toBe(":(glob)*:1:needle glob");

        const attachments = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-attach-" });
        const attachmentPath = path.join(attachments, "note.txt");
        yield* fs.writeFileString(attachmentPath, "needle attached\n");
        yield* fs.writeFileString(path.join(attachments, "other.txt"), "needle sibling\n");
        const attached = yield* runTool(
          runtime,
          { ...context, readablePaths: new Set([attachmentPath]) },
          "search_files",
          { pattern: "needle", path: attachmentPath, literal: true },
        );
        expect(attached.isError).toBe(false);
        expect(attached.output).toBe(`${attachmentPath}:1:needle attached`);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("returns git's redacted error for an invalid pattern outside a repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-invalid-" });
        yield* fs.writeFileString(path.join(cwd, "a.txt"), "hello\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const invalid = yield* runTool(runtime, context, "search_files", { pattern: "[" });
        expect(invalid.isError).toBe(true);
        expect(invalid.output).toContain("Invalid regular expression");
        expect(invalid.output).not.toBe("Invalid regular expression pattern.");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live("ignores user git config that would change grep output", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-config-" });
        const home = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-search-home-" });
        yield* fs.writeFileString(path.join(cwd, "a.txt"), "hello\n");
        yield* fs.writeFileString(
          path.join(home, ".gitconfig"),
          "[grep]\n\tfullName = true\n\tcolumn = true\n\tlineNumber = false\n[color]\n\tgrep = always\n",
        );
        yield* runCommand("git", ["init", "-q"], cwd);
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const found = yield* runTool(
          runtime,
          { ...context, environment: { ...context.environment, HOME: home } },
          "search_files",
          { pattern: "hello" },
        );
        expect(found.isError).toBe(false);
        expect(found.output).toBe("a.txt:1:hello");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
