import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import type { PreparedToolCall, ToolCall, ToolContext, ToolDisplay } from "../types.ts";

export type ToolServices =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner;

export class PathAccessError extends Schema.TaggedError<PathAccessError>()("PathAccessError", {
  reason: Schema.Literals(["invalid-path", "outside-roots"]),
  path: Schema.String,
}) {
  override get message(): string {
    return this.reason === "invalid-path"
      ? `Invalid path: ${this.path}.`
      : `Path is outside the allowed workspace roots: ${this.path}.`;
  }
}

const MAX_SYMLINK_HOPS = 40;

export function pathWithinRoot(target: string, root: string, path: Path.Path): boolean {
  const relative = path.relative(root, target);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function splitPath(value: string, path: Path.Path): Array<string> {
  return value.split(path.sep === "\\" ? /[\\/]/ : "/");
}

const canonicalize = Effect.fnUntraced(function* (
  inputPath: string,
  cwd: string,
): Effect.fn.Return<string, PathAccessError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let current: string;
  let queue: Array<string>;
  if (path.isAbsolute(inputPath)) {
    const root = path.parse(inputPath).root;
    current = root;
    queue = splitPath(inputPath.slice(root.length), path);
  } else {
    current = cwd;
    queue = splitPath(inputPath, path);
  }

  let hops = 0;
  while (queue.length > 0) {
    const segment = queue.shift()!;
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      const parent = path.dirname(current);
      current = parent === current ? current : parent;
      continue;
    }
    const next = path.join(current, segment);
    const listed = yield* Effect.result(fs.lstat(next));
    if (Result.isFailure(listed)) {
      if (listed.failure.reason._tag === "NotFound") {
        current = next;
        continue;
      }
      return yield* new PathAccessError({ reason: "invalid-path", path: inputPath });
    }
    if (listed.success.type === "SymbolicLink") {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        return yield* new PathAccessError({ reason: "invalid-path", path: inputPath });
      }
      const link = yield* Effect.result(fs.readLink(next));
      if (Result.isFailure(link)) {
        return yield* new PathAccessError({ reason: "invalid-path", path: inputPath });
      }
      const target = link.success;
      let targetSegments: Array<string>;
      if (path.isAbsolute(target)) {
        const root = path.parse(target).root;
        current = root;
        targetSegments = splitPath(target.slice(root.length), path);
      } else {
        targetSegments = splitPath(target, path);
      }
      queue = [...targetSegments, ...queue];
      continue;
    }
    current = next;
  }
  return current;
});

export const toDisplayPath = Effect.fnUntraced(function* (
  resolvedPath: string,
  cwd: string,
): Effect.fn.Return<string, never, Path.Path> {
  const path = yield* Path.Path;
  const relative = path.relative(cwd, resolvedPath);
  if (relative === "") return ".";
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return resolvedPath;
  }
  return relative;
});

export const resolveInRoots = Effect.fn("tools.resolveInRoots")(function* (
  inputPath: string,
  context: ToolContext,
  access: "read" | "write",
): Effect.fn.Return<string, PathAccessError, FileSystem.FileSystem | Path.Path> {
  if (inputPath.length === 0 || inputPath.includes("\0")) {
    return yield* new PathAccessError({ reason: "invalid-path", path: inputPath });
  }
  const path = yield* Path.Path;
  const resolved = yield* canonicalize(inputPath, context.cwd);
  const roots = [context.cwd, ...context.extraRoots];
  if (roots.some((root) => pathWithinRoot(resolved, root, path))) return resolved;
  if (
    access === "read" &&
    (context.readablePaths.has(resolved) || context.readablePaths.has(inputPath))
  ) {
    return resolved;
  }
  return yield* new PathAccessError({ reason: "outside-roots", path: inputPath });
});

export function isInsideGitDir(targetPath: string, roots?: ReadonlyArray<string>): boolean {
  const hasGitSegment = (value: string): boolean =>
    value.split(/[\\/]/).some((segment) => segment.toLowerCase() === ".git");

  if (roots === undefined || roots.length === 0) return hasGitSegment(targetPath);

  for (const root of roots) {
    const normalizedRoot = root.endsWith("/") || root.endsWith("\\") ? root.slice(0, -1) : root;
    if (targetPath === normalizedRoot) return false;
    if (
      targetPath.startsWith(`${normalizedRoot}/`) ||
      targetPath.startsWith(`${normalizedRoot}\\`)
    ) {
      const relative = targetPath.slice(normalizedRoot.length + 1);
      return hasGitSegment(relative);
    }
  }
  return false;
}

interface ToolCallDenyInput {
  readonly call: ToolCall;
  readonly display: ToolDisplay;
  readonly reason: string;
  readonly sessionGrantKey: string;
  readonly parallelSafe?: boolean;
}

function makeDeniedToolCallWithReason(
  input: ToolCallDenyInput,
  invalidArguments: boolean,
): PreparedToolCall {
  return {
    call: input.call,
    display: input.display,
    decision: {
      type: "deny",
      reason: input.reason,
      ...(invalidArguments ? { invalidArguments: true } : {}),
    },
    parallelSafe: input.parallelSafe ?? false,
    sessionGrantKey: input.sessionGrantKey,
    run: () =>
      Effect.succeed({
        isError: true,
        output: invalidArguments ? input.reason : `Denied: ${input.reason}`,
      }),
  };
}

export function makeDeniedToolCall(input: ToolCallDenyInput): PreparedToolCall {
  return makeDeniedToolCallWithReason(input, false);
}

export function makeInvalidToolCall(input: ToolCallDenyInput): PreparedToolCall {
  return makeDeniedToolCallWithReason(input, true);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const MAX_PARSER_MESSAGE_CHARS = 200;
const MAX_ISSUE_CHARS = 500;

export function checkToolArguments(
  call: ToolCall,
  parameters: Record<string, unknown>,
  context: ToolContext,
):
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly reason: string } {
  const raw = call.arguments.trim();
  let parsed: unknown;
  if (raw.length === 0) {
    parsed = {};
  } else {
    try {
      parsed = JSON.parse(raw) as unknown;
    } catch (error) {
      const parserMessage = context
        .redact(error instanceof Error ? error.message : String(error))
        .slice(0, MAX_PARSER_MESSAGE_CHARS);
      return {
        ok: false,
        reason: context.redact(
          `The arguments for ${call.name} were not valid JSON (${parserMessage}), so the call did not run. They may have been cut off. Send the call again with one complete JSON object, and split large content into smaller calls.`,
        ),
      };
    }
  }
  if (!isRecord(parsed)) {
    return {
      ok: false,
      reason: context.redact(
        `The arguments for ${call.name} must be a JSON object, so the call did not run.`,
      ),
    };
  }
  const required = parameters.required;
  if (Array.isArray(required) && required.every((name) => typeof name === "string")) {
    const missing = required.filter(
      (name) => !Object.hasOwn(parsed, name) || parsed[name] === undefined,
    );
    if (missing.length > 0) {
      const label = missing.length === 1 ? "field" : "fields";
      return {
        ok: false,
        reason: context.redact(
          `The call to ${call.name} did not run: missing required ${label} ${missing.join(", ")}. Send the call again with every required field.`,
        ),
      };
    }
  }
  return { ok: true, value: parsed };
}

export function invalidToolArgumentsReason(
  context: ToolContext,
  toolName: string,
  error: Schema.SchemaError,
): string {
  const detail = context.redact(error.message).slice(0, MAX_ISSUE_CHARS);
  return context.redact(
    `The arguments for ${toolName} are invalid, so the call did not run: ${detail}.`,
  );
}

export function denyReason(context: ToolContext, reason: string): string {
  return context.redact(reason);
}
