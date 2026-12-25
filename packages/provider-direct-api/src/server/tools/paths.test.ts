import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import type { ToolContext } from "../types.ts";
import { checkToolArguments, isInsideGitDir, resolveInRoots } from "./paths.ts";

const makeContext = (cwd: string, overrides: Partial<ToolContext> = {}): ToolContext => ({
  cwd,
  extraRoots: [],
  readablePaths: new Set(),
  environment: {},
  redact: (text) => text,
  ...overrides,
});

describe("resolveInRoots", () => {
  it.effect("confines relative, absolute, symlink, dangling, and prefix-sibling paths", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const temp = yield* fs.realPath(
          yield* fs.makeTempDirectoryScoped({ prefix: "kcode-paths-" }),
        );
        const root = path.join(temp, "work");
        const sibling = path.join(temp, "work2");
        const outside = path.join(temp, "outside");
        yield* fs.makeDirectory(root, { recursive: true });
        yield* fs.makeDirectory(sibling, { recursive: true });
        yield* fs.makeDirectory(outside, { recursive: true });
        yield* fs.writeFileString(path.join(root, "inside.txt"), "inside\n");
        yield* fs.writeFileString(path.join(outside, "secret.txt"), "secret\n");
        yield* fs.writeFileString(path.join(sibling, "sibling.txt"), "sibling\n");
        yield* fs.symlink(outside, path.join(root, "link-dir"));
        yield* fs.symlink(path.join(outside, "secret.txt"), path.join(root, "link-file"));
        yield* fs.symlink(path.join(outside, "missing.txt"), path.join(root, "dangling-out"));
        yield* fs.symlink(path.join(root, "new-target.txt"), path.join(root, "dangling-in"));

        const context = makeContext(root);
        const readableContext = makeContext(root, {
          readablePaths: new Set([path.join(outside, "secret.txt")]),
        });
        yield* fs.writeFileString(path.join(outside, "other.txt"), "other\n");

        const inside = yield* resolveInRoots("inside.txt", context, "read");
        expect(inside).toBe(path.join(root, "inside.txt"));
        const rootItself = yield* resolveInRoots(".", context, "read");
        expect(rootItself).toBe(root);

        for (const [label, input, access] of [
          ["dotdot", "../outside/other.txt", "read"],
          ["absolute", path.join(outside, "other.txt"), "write"],
          ["symlink dir", "link-dir/other.txt", "read"],
          ["symlink file", "link-file", "write"],
          ["dangling outside", "dangling-out", "write"],
          ["prefix sibling", path.join(sibling, "sibling.txt"), "read"],
          ["prefix sibling relative", "../work2/sibling.txt", "read"],
          ["nul", "inside\0.txt", "read"],
        ] as const) {
          const denied = yield* Effect.result(resolveInRoots(input, context, access));
          expect(Result.isFailure(denied), label).toBe(true);
        }

        const readable = yield* resolveInRoots(
          path.join(outside, "secret.txt"),
          readableContext,
          "read",
        );
        expect(readable).toBe(path.join(outside, "secret.txt"));
        const readableWrite = yield* Effect.result(
          resolveInRoots(path.join(outside, "secret.txt"), readableContext, "write"),
        );
        expect(Result.isFailure(readableWrite)).toBe(true);
        const readableParent = yield* Effect.result(
          resolveInRoots(outside, readableContext, "read"),
        );
        expect(Result.isFailure(readableParent)).toBe(true);

        const danglingInside = yield* resolveInRoots("dangling-in", context, "write");
        expect(danglingInside).toBe(path.join(root, "new-target.txt"));

        yield* fs.symlink(root, path.join(temp, "root-alias"));
        const aliasInput = path.join(temp, "root-alias", "inside.txt");
        const viaAlias = yield* resolveInRoots(aliasInput, context, "read");
        expect(viaAlias).toBe(path.join(root, "inside.txt"));
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("isInsideGitDir", () => {
  it("checks .git segments case-insensitively relative to the root", () => {
    expect(isInsideGitDir("/repo/.git/config", ["/repo"])).toBe(true);
    expect(isInsideGitDir("/repo/.GIT/hooks", ["/repo"])).toBe(true);
    expect(isInsideGitDir("/repo/.github/workflows/a.yml", ["/repo"])).toBe(false);
    expect(isInsideGitDir("/repo/.gitignore", ["/repo"])).toBe(false);
    expect(isInsideGitDir("/repo2/.git/config", ["/repo"])).toBe(false);
    expect(isInsideGitDir("/repo/.git/config")).toBe(true);
    expect(isInsideGitDir("/repo/sub/.git")).toBe(true);
  });
});

describe("checkToolArguments", () => {
  it("treats blank arguments as {} and validates required fields and objects", () => {
    const context = makeContext("/repo");
    const parameters = {
      type: "object",
      properties: { path: { type: "string" }, content: { type: "string" } },
      required: ["path", "content"],
    };
    const blank = checkToolArguments(
      { id: "1", name: "write_file", arguments: "  " },
      parameters,
      context,
    );
    expect(blank).toEqual({
      ok: false,
      reason:
        "The call to write_file did not run: missing required fields path, content. Send the call again with every required field.",
    });
    const inherited = checkToolArguments(
      { id: "2", name: "write_file", arguments: '{"path":"a","content":"b"}' },
      { ...parameters, required: ["toString"] },
      context,
    );
    expect(inherited.ok).toBe(false);
    const nonObject = checkToolArguments(
      { id: "3", name: "write_file", arguments: "[]" },
      parameters,
      context,
    );
    expect(nonObject).toEqual({
      ok: false,
      reason: "The arguments for write_file must be a JSON object, so the call did not run.",
    });
  });
});
