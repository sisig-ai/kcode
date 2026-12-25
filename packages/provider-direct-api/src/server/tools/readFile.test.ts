import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import type { ToolContext, ToolPolicyInput, ToolResult, ToolRuntime } from "../types.ts";
import { makeToolRuntime } from "./runtime.ts";

const policy: ToolPolicyInput = { runtimeMode: "full-access", interactionMode: "default" };

const makeContext = (cwd: string, overrides: Partial<ToolContext> = {}): ToolContext => ({
  cwd,
  extraRoots: [],
  readablePaths: new Set(),
  environment: { PATH: process.env.PATH },
  redact: (text) => text,
  ...overrides,
});

const call = (args: unknown) => ({
  id: "call_read",
  name: "read_file",
  arguments: JSON.stringify(args),
});

const read = (
  runtime: ToolRuntime,
  context: ToolContext,
  args: unknown,
): Effect.Effect<ToolResult> =>
  runtime
    .prepare(call(args), policy, context)
    .pipe(Effect.flatMap((prepared) => prepared.run(() => Effect.void)));

describe("read_file", () => {
  it.effect("reads numbered lines with offset, limit, and a continuation note", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-read-" });
        yield* fs.writeFileString(`${cwd}/a.txt`, "alpha\nbeta\ngamma\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const first = yield* read(runtime, context, { path: "a.txt", offset: 2, limit: 1 });
        expect(first.isError).toBe(false);
        expect(first.output).toContain("2\tbeta");
        expect(first.output).not.toContain("1\talpha");
        expect(first.output).toContain("Lines 2-2 of 3. Continue with offset 3.");

        const rest = yield* read(runtime, context, { path: "a.txt", offset: 3 });
        expect(rest.output).toContain("3\tgamma");
        expect(rest.output).toContain("(end of file)");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("cuts lines at 2000 chars, caps output at 60 KB, and redacts before capping", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-read-cap-" });
        const longLine = "x".repeat(2500);
        yield* fs.writeFileString(`${cwd}/long.txt`, `${longLine}\n`);
        const manyLines = Array.from(
          { length: 4000 },
          (_, index) => `line-${index}-${"y".repeat(40)}`,
        ).join("\n");
        yield* fs.writeFileString(`${cwd}/many.txt`, `${manyLines}\n`);
        yield* fs.writeFileString(`${cwd}/secret.txt`, "TOP_SECRET_VALUE\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd, {
          redact: (text) => text.replaceAll("TOP_SECRET_VALUE", "[REDACTED]"),
        });

        const long = yield* read(runtime, context, { path: "long.txt" });
        const numberedLine = long.output.split("\n")[0] ?? "";
        expect(numberedLine.slice(numberedLine.indexOf("\t") + 1).length).toBe(2000);

        const capped = yield* read(runtime, context, { path: "many.txt" });
        expect(new TextEncoder().encode(capped.output).length).toBeLessThanOrEqual(60 * 1024);
        expect(capped.output).toContain("Continue with offset");

        const secret = yield* read(runtime, context, { path: "secret.txt" });
        expect(secret.output).toContain("[REDACTED]");
        expect(secret.output).not.toContain("TOP_SECRET_VALUE");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses directories, binary files, and files over 20 MB", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-read-refuse-" });
        yield* fs.makeDirectory(`${cwd}/dir`);
        yield* fs.writeFileString(`${cwd}/binary.bin`, "abc\0def");
        yield* fs.writeFileString(`${cwd}/huge.bin`, "");
        yield* fs.truncate(`${cwd}/huge.bin`, 21 * 1024 * 1024);
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);

        const directory = yield* read(runtime, context, { path: "dir" });
        expect(directory.isError).toBe(true);
        expect(directory.output).toContain("directory");

        const binary = yield* read(runtime, context, { path: "binary.bin" });
        expect(binary.isError).toBe(true);
        expect(binary.output).toContain("binary");

        const huge = yield* read(runtime, context, { path: "huge.bin" });
        expect(huge.isError).toBe(true);
        expect(huge.output).toContain("20 MB");

        const missing = yield* read(runtime, context, { path: "missing.txt" });
        expect(missing.isError).toBe(true);
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("allows exact readable attachments outside the roots for reads only", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-read-root-" });
        const outside = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-read-out-" });
        yield* fs.writeFileString(`${outside}/attach.txt`, "attachment\n");
        yield* fs.writeFileString(`${outside}/other.txt`, "other\n");
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd, {
          readablePaths: new Set([`${outside}/attach.txt`]),
        });

        const allowed = yield* runtime.prepare(
          call({ path: `${outside}/attach.txt` }),
          policy,
          context,
        );
        expect(allowed.decision.type).toBe("run");
        const result = yield* allowed.run(() => Effect.void);
        expect(result.output).toContain("attachment");

        const sibling = yield* runtime.prepare(
          call({ path: `${outside}/other.txt` }),
          policy,
          context,
        );
        expect(sibling.decision.type).toBe("deny");
        const preparedWrite = yield* runtime.prepare(
          {
            id: "c",
            name: "write_file",
            arguments: JSON.stringify({ path: `${outside}/attach.txt`, content: "x" }),
          },
          policy,
          context,
        );
        expect(preparedWrite.decision.type).toBe("deny");

        yield* fs.writeFileString(`${outside}/secret.txt`, "secret\n");
        yield* fs.symlink(`${outside}/secret.txt`, `${cwd}/link`);
        const escaped = yield* runtime.prepare(call({ path: "link" }), policy, context);
        expect(escaped.decision.type).toBe("deny");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("names the schema issue when arguments have the wrong type", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "kcode-read-invalid-" });
        const runtime = yield* makeToolRuntime;
        const context = makeContext(cwd);
        const prepared = yield* runtime.prepare(
          { id: "call_bad_type", name: "read_file", arguments: JSON.stringify({ path: 123 }) },
          policy,
          context,
        );
        expect(prepared.decision.type).toBe("deny");
        if (prepared.decision.type === "deny") {
          expect(prepared.decision.invalidArguments).toBe(true);
          expect(prepared.decision.reason).toContain(
            "The arguments for read_file are invalid, so the call did not run:",
          );
          expect(prepared.decision.reason).toContain("Expected string");
        }
        const result = yield* prepared.run(() => Effect.void);
        expect(result.isError).toBe(true);
        expect(result.output).not.toContain("Denied:");
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  );
});
