import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as HostProcess from "@kcode/shared/HostProcess";

import type { ToolContext, ToolPolicyInput, ToolResult, ToolRuntime } from "../types.ts";
import { makeToolRuntime } from "./runtime.ts";

const policy: ToolPolicyInput = { runtimeMode: "full-access", interactionMode: "default" };

const makeContext = (cwd: string): ToolContext => ({
  cwd,
  extraRoots: [],
  readablePaths: new Set(),
  environment: { PATH: process.env.PATH },
  redact: (text) => text,
});

const call = (name: string, args: unknown) => ({
  id: "call_edit",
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

describe("write_file and edit_file", () => {
  it.effect("creates and updates files with diffs and preserved mode", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const created = yield* runTool(runtime, context, "write_file", {
          path: "nested/new.txt",
          content: "line1\nline2\n",
        });
        expect(created.isError).toBe(false);
        expect(created.output).toBe("Created nested/new.txt.");
        expect(created.fileChange?.operation).toBe("create");
        expect(created.fileChange?.path).toBe("nested/new.txt");
        expect(created.fileChange?.additions).toBe(2);
        expect(created.fileChange?.deletions).toBe(0);
        expect(created.fileChange?.diff).toContain("--- /dev/null");
        expect(created.fileChange?.diff).toContain("+++ b/nested/new.txt");
        expect(created.fileChange?.diff).toContain("+line1");
        expect(yield* fs.readFileString(`${cwd}/nested/new.txt`)).toBe("line1\nline2\n");

        const existing = `${cwd}/mode.txt`;
        yield* fs.writeFileString(existing, "old\n");
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") yield* fs.chmod(existing, 0o640);
        const updated = yield* runTool(runtime, context, "write_file", {
          path: "mode.txt",
          content: "new\n",
        });
        expect(updated.output).toBe("Updated mode.txt.");
        expect(updated.fileChange?.operation).toBe("update");
        expect(updated.fileChange?.additions).toBe(1);
        expect(updated.fileChange?.deletions).toBe(1);
        expect(updated.fileChange?.diff).toContain("-old");
        expect(updated.fileChange?.diff).toContain("+new");
        if (platform !== "win32") {
          const info = yield* fs.stat(existing);
          expect(info.mode & 0o777).toBe(0o640);
        }
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses [REDACTED] content unless the current file already has it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-redacted-" });
        yield* fs.writeFileString(`${cwd}/a.txt`, "plain\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const refused = yield* runTool(runtime, context, "write_file", {
          path: "new.txt",
          content: "x [REDACTED]",
        });
        expect(refused.isError).toBe(true);
        expect(yield* fs.exists(`${cwd}/new.txt`)).toBe(false);

        const editRefused = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "plain",
          new_string: "[REDACTED]",
        });
        expect(editRefused.isError).toBe(true);
        expect(yield* fs.readFileString(`${cwd}/a.txt`)).toBe("plain\n");

        yield* fs.writeFileString(`${cwd}/redacted.txt`, "[REDACTED]\n");
        const allowed = yield* runTool(runtime, context, "write_file", {
          path: "redacted.txt",
          content: "[REDACTED]\nmore\n",
        });
        expect(allowed.isError).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("edits exactly, reports missing/ambiguous/equal, supports replace_all and CRLF", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-exact-" });
        yield* fs.writeFileString(`${cwd}/a.txt`, "one two two\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const missing = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "absent",
          new_string: "x",
        });
        expect(missing.isError).toBe(true);
        expect(missing.output).toContain("not found");

        const ambiguous = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "two",
          new_string: "x",
        });
        expect(ambiguous.isError).toBe(true);
        expect(ambiguous.output).toContain("occurs 2 times");

        const equal = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "one",
          new_string: "one",
        });
        expect(equal.isError).toBe(true);

        const empty = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "",
          new_string: "x",
        });
        expect(empty.isError).toBe(true);
        expect(empty.output).toBe(
          "old_string is empty. Use write_file to create or replace a file.",
        );

        const replaced = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "one",
          new_string: "ONE",
        });
        expect(replaced.isError).toBe(false);
        expect(yield* fs.readFileString(`${cwd}/a.txt`)).toBe("ONE two two\n");

        const replacedAll = yield* runTool(runtime, context, "edit_file", {
          path: "a.txt",
          old_string: "two",
          new_string: "three",
          replace_all: true,
        });
        expect(replacedAll.isError).toBe(false);
        expect(yield* fs.readFileString(`${cwd}/a.txt`)).toBe("ONE three three\n");

        yield* fs.writeFileString(`${cwd}/crlf.txt`, "a\r\nb\r\n");
        const crlf = yield* runTool(runtime, context, "edit_file", {
          path: "crlf.txt",
          old_string: "a\nb",
          new_string: "a\nc",
        });
        expect(crlf.isError).toBe(false);
        expect(yield* fs.readFileString(`${cwd}/crlf.txt`)).toBe("a\r\nc\r\n");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("caps diffs at 100 KB", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-diff-cap-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const content = `${"z".repeat(180_000)}\n`;
        const result = yield* runTool(runtime, context, "write_file", { path: "big.txt", content });
        expect(result.isError).toBe(false);
        expect(result.fileChange?.diff.length ?? 0).toBeLessThanOrEqual(100 * 1024);
        expect(result.fileChange?.diff).toContain("[diff truncated]");
        expect(yield* fs.readFileString(`${cwd}/big.txt`)).toBe(content);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses invalid UTF-8, keeps a BOM, and handles files over 20 MB", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-encoding-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        yield* fs.writeFile(`${cwd}/invalid.bin`, Uint8Array.from([0x66, 0x80, 0x6f]));
        const invalid = yield* runTool(runtime, context, "edit_file", {
          path: "invalid.bin",
          old_string: "f",
          new_string: "x",
        });
        expect(invalid.isError).toBe(true);
        expect(invalid.output).toContain("not a UTF-8 text file");
        expect([...(yield* fs.readFile(`${cwd}/invalid.bin`))]).toEqual([0x66, 0x80, 0x6f]);

        yield* fs.writeFile(`${cwd}/bom.txt`, new TextEncoder().encode("\uFEFFfirst\n"));
        const bom = yield* runTool(runtime, context, "edit_file", {
          path: "bom.txt",
          old_string: "first",
          new_string: "second",
        });
        expect(bom.isError).toBe(false);
        const bomBytes = yield* fs.readFile(`${cwd}/bom.txt`);
        expect(bomBytes[0]).toBe(0xef);
        expect(bomBytes[1]).toBe(0xbb);
        expect(bomBytes[2]).toBe(0xbf);
        expect(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bomBytes)).toBe(
          "\uFEFFsecond\n",
        );

        yield* fs.writeFileString(`${cwd}/huge.txt`, "");
        yield* fs.truncate(`${cwd}/huge.txt`, 21 * 1024 * 1024);
        const editHuge = yield* runTool(runtime, context, "edit_file", {
          path: "huge.txt",
          old_string: "a",
          new_string: "b",
        });
        expect(editHuge.isError).toBe(true);
        expect(editHuge.output).toContain("20 MB");

        const writeHuge = yield* runTool(runtime, context, "write_file", {
          path: "huge.txt",
          content: "small\n",
        });
        expect(writeHuge.isError).toBe(false);
        expect(writeHuge.fileChange?.diff).toBe("");
        expect(yield* fs.readFileString(`${cwd}/huge.txt`)).toBe("small\n");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("uses a .git-specific session grant key and rejects a changed target", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-grant-" });
        yield* fs.makeDirectory(`${cwd}/.git`);
        yield* fs.writeFileString(`${cwd}/.git/config`, "original\n");
        yield* fs.writeFileString(`${cwd}/a.txt`, "original\n");
        yield* fs.writeFileString(`${cwd}/b.txt`, "target\n");
        yield* fs.writeFileString(`${cwd}/c.txt`, "original\n");
        yield* fs.writeFileString(`${cwd}/d.txt`, "target\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const normal = yield* runtime.prepare(
          call("write_file", { path: "a.txt", content: "changed\n" }),
          policy,
          context,
        );
        expect(normal.sessionGrantKey).toBe("edits");
        const gitWrite = yield* runtime.prepare(
          call("write_file", { path: ".git/config", content: "changed\n" }),
          policy,
          context,
        );
        expect(gitWrite.sessionGrantKey).toBe("edits:.git");
        const gitEdit = yield* runtime.prepare(
          call("edit_file", { path: ".git/config", old_string: "original", new_string: "changed" }),
          policy,
          context,
        );
        expect(gitEdit.sessionGrantKey).toBe("edits:.git");

        const preparedWrite = yield* runtime.prepare(
          call("write_file", { path: "a.txt", content: "changed\n" }),
          policy,
          context,
        );
        yield* fs.remove(`${cwd}/a.txt`);
        yield* fs.symlink(`${cwd}/b.txt`, `${cwd}/a.txt`);
        const writeResult = yield* preparedWrite.run(() => Effect.void);
        expect(writeResult.isError).toBe(true);
        expect(yield* fs.readFileString(`${cwd}/b.txt`)).toBe("target\n");

        const preparedEdit = yield* runtime.prepare(
          call("edit_file", { path: "c.txt", old_string: "original", new_string: "changed" }),
          policy,
          context,
        );
        yield* fs.remove(`${cwd}/c.txt`);
        yield* fs.symlink(`${cwd}/d.txt`, `${cwd}/c.txt`);
        const editResult = yield* preparedEdit.run(() => Effect.void);
        expect(editResult.isError).toBe(true);
        expect(yield* fs.readFileString(`${cwd}/d.txt`)).toBe("target\n");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("re-checks confinement inside run when a symlink appears after prepare", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-swap-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-edit-swap-out-" });
        yield* fs.writeFileString(`${outside}/target.txt`, "outside\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const prepared = yield* runtime.prepare(
          call("write_file", { path: "target.txt", content: "changed\n" }),
          policy,
          context,
        );
        expect(prepared.decision.type).toBe("run");
        yield* fs.symlink(`${outside}/target.txt`, `${cwd}/target.txt`);
        const result = yield* prepared.run(() => Effect.void);
        expect(result.isError).toBe(true);
        expect(yield* fs.readFileString(`${outside}/target.txt`)).toBe("outside\n");

        yield* fs.symlink(`${outside}/missing`, `${cwd}/dangling`);
        const dangling = yield* runtime.prepare(
          call("write_file", { path: "dangling", content: "bad\n" }),
          policy,
          context,
        );
        expect(dangling.decision.type).toBe("deny");
        const danglingResult = yield* dangling.run(() => Effect.void);
        expect(danglingResult.isError).toBe(true);
        expect(yield* fs.exists(`${outside}/missing`)).toBe(false);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
