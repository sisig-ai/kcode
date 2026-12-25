import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Duration from "effect/Duration";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PathFilter from "effect/PathFilter";
import type * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { resolveSpawnCommand } from "@kcode/shared/shell";

import type {
  PreparedToolCall,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolPolicyInput,
  ToolResult,
} from "../types.ts";
import {
  checkToolArguments,
  denyReason,
  invalidToolArgumentsReason,
  makeDeniedToolCall,
  makeInvalidToolCall,
  pathWithinRoot,
  resolveInRoots,
  toDisplayPath,
  type ToolServices,
} from "./paths.ts";
import { decide } from "./policy.ts";

export const listFilesDefinition: ToolDefinition = {
  name: "list_files",
  description:
    "List files under a directory, respecting .gitignore. Uses Git in a repository and a bounded walk elsewhere. Defaults to 200 entries, max 1000. Prefer this over shell ls when you need a bounded list.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Directory to list. Defaults to the working directory.",
      },
      glob: { type: "string", description: "Optional glob filter such as **/*.ts." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 1000,
        description: "Maximum entries. Defaults to 200.",
      },
    },
    additionalProperties: false,
  },
};

export const searchFilesDefinition: ToolDefinition = {
  name: "search_files",
  description:
    "Search file contents with line numbers and optional glob or path filters. Returns path:line:text, max 200 matches, each line cut at 300 chars. Uses git grep in a repository and a bounded walk elsewhere. Prefer this over shell grep for repository searches.",
  parameters: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "Text or regular expression to search for." },
      path: {
        type: "string",
        description: "File or directory to search. Defaults to the working directory.",
      },
      glob: { type: "string", description: "Optional glob filter such as **/*.ts." },
      literal: {
        type: "boolean",
        description: "Treat pattern as literal text instead of a regular expression.",
      },
      caseSensitive: { type: "boolean", description: "Match case exactly. Defaults to true." },
      limit: {
        type: "integer",
        minimum: 1,
        maximum: 200,
        description: "Maximum matches. Defaults to 200.",
      },
    },
    required: ["pattern"],
    additionalProperties: false,
  },
};

const ListFilesArguments = Schema.Struct({
  path: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  glob: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
const SearchFilesArguments = Schema.Struct({
  pattern: Schema.String.check(Schema.isMinLength(1)),
  path: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  glob: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  literal: Schema.optional(Schema.Boolean),
  caseSensitive: Schema.optional(Schema.Boolean),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
const decodeListFilesArguments = Schema.decodeUnknownResult(ListFilesArguments, {
  onExcessProperty: "error",
});
const decodeSearchFilesArguments = Schema.decodeUnknownResult(SearchFilesArguments, {
  onExcessProperty: "error",
});

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1000;
const DEFAULT_SEARCH_LIMIT = 200;
const MAX_SEARCH_LIMIT = 200;
const MAX_MATCH_CHARS = 300;
const MAX_WALK_ENTRIES = 50_000;
const MAX_GIT_OUTPUT_CHARS = 16_000_000;
const GIT_TIMEOUT = Duration.seconds(30);
const GIT_CONFIG_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null"];
const GIT_GREP_CONFIG_ARGS = [
  ...GIT_CONFIG_ARGS,
  "-c",
  "grep.fullName=false",
  "-c",
  "grep.column=false",
  "-c",
  "grep.lineNumber=true",
];
const NO_INDEX_EXCLUDE_PATHSPECS = [
  ":(exclude,glob)**/node_modules/**",
  ":(exclude,glob)**/.git/**",
];
const SEARCH_TIMEOUT_MESSAGE = "The search took too long. Narrow the path or pattern.";
const MAX_SEARCH_ERROR_CHARS = 2000;

function errorResult(output: string): ToolResult {
  return { isError: true, output };
}

function gitEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...environment,
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    PAGER: "cat",
    GIT_PAGER: "cat",
    TERM: "dumb",
  };
}

const collectLimitedText = Effect.fnUntraced(function* (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  maxChars: number,
): Effect.fn.Return<
  { readonly text: string; readonly truncated: boolean },
  PlatformError.PlatformError
> {
  let text = "";
  let truncated = false;
  yield* stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => {
      if (text.length >= maxChars) {
        truncated = true;
        return Effect.void;
      }
      const remaining = maxChars - text.length;
      if (chunk.length > remaining) {
        text += chunk.slice(0, remaining);
        truncated = true;
      } else {
        text += chunk;
      }
      return Effect.void;
    }),
  );
  return { text, truncated };
});

type GitFailure = "none" | "spawn" | "timeout" | "other";

interface GitResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly failure: GitFailure;
}

const runGit = Effect.fn("tools.runGit")(function* (
  args: ReadonlyArray<string>,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): Effect.fn.Return<GitResult, never, ToolServices> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const env = gitEnvironment(environment);
  const resolvedResult = yield* Effect.result(
    resolveSpawnCommand("git", [...args], { env, extendEnv: false }),
  );
  if (Result.isFailure(resolvedResult)) {
    return {
      code: null,
      stdout: "",
      stderr: "spawn failed",
      truncated: false,
      failure: "spawn",
    };
  }
  const resolved = resolvedResult.success;
  const attempt = Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(
        ChildProcess.make(resolved.command, resolved.args, {
          cwd,
          env,
          extendEnv: false,
          shell: resolved.shell,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
          forceKillAfter: "1 second",
        }),
      );
      const [stdout, stderr, status] = yield* Effect.all(
        [
          collectLimitedText(child.stdout, MAX_GIT_OUTPUT_CHARS),
          collectLimitedText(child.stderr, 64 * 1024),
          child.exitStatus,
        ],
        { concurrency: "unbounded" },
      );
      return {
        code: status._tag === "Exited" ? Number(status.code) : null,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: stdout.truncated,
        failure: "none" as const,
      } satisfies GitResult;
    }),
  );
  const outcome = yield* Effect.result(Effect.timeoutOption(attempt, GIT_TIMEOUT));
  if (Result.isFailure(outcome)) {
    return { code: null, stdout: "", stderr: "git failed", truncated: false, failure: "other" };
  }
  if (Option.isNone(outcome.success)) {
    return {
      code: null,
      stdout: "",
      stderr: "git timed out",
      truncated: false,
      failure: "timeout",
    };
  }
  return outcome.success.value;
});

function makeGlobMatcher(glob: string | undefined): (relativePath: string) => boolean {
  if (glob === undefined) return () => true;
  const pattern = glob.replaceAll("\\", "/");
  const filter = PathFilter.select(pattern);
  const basenameOnly = !pattern.includes("/");
  return (relativePath: string) => {
    const normalized = relativePath.replaceAll("\\", "/");
    const target = basenameOnly ? normalized.slice(normalized.lastIndexOf("/") + 1) : normalized;
    return PathFilter.match(filter, target)._tag === "Include";
  };
}

function displayFromAbsolute(absolutePath: string, cwd: string, path: Path.Path): string {
  const relative = path.relative(cwd, absolutePath);
  if (relative === "") return ".";
  if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return absolutePath;
  }
  return relative;
}

function withinWorkspaceRoots(target: string, context: ToolContext, path: Path.Path): boolean {
  return [context.cwd, ...context.extraRoots].some((root) => pathWithinRoot(target, root, path));
}

const collectFallbackFiles = Effect.fnUntraced(function* (
  rootDirectory: string,
  context: ToolContext,
): Effect.fn.Return<
  { readonly files: ReadonlyArray<string>; readonly truncated: boolean },
  never,
  ToolServices
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const files: Array<string> = [];
  const stack: Array<string> = [""];
  let visited = 0;
  while (stack.length > 0) {
    const relativeDirectory = stack.pop()!;
    const absoluteDirectory =
      relativeDirectory.length === 0 ? rootDirectory : path.join(rootDirectory, relativeDirectory);
    const entries = yield* Effect.result(fs.readDirectoryEntries(absoluteDirectory));
    if (Result.isFailure(entries)) continue;
    const sorted = [...entries.success].sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
    for (const entry of sorted) {
      visited += 1;
      if (visited > MAX_WALK_ENTRIES) return { files, truncated: true };
      if (entry.name === ".git" && entry.type === "Directory") continue;
      if (entry.name === "node_modules" && entry.type === "Directory") continue;
      const relativePath =
        relativeDirectory.length === 0 ? entry.name : `${relativeDirectory}/${entry.name}`;
      if (entry.type === "Directory") {
        stack.push(relativePath);
        continue;
      }
      if (entry.type === "File") {
        files.push(relativePath);
        continue;
      }
      if (entry.type === "SymbolicLink" || entry.type === "Unknown") {
        const absolutePath = path.join(rootDirectory, relativePath);
        const stat = yield* Effect.result(fs.stat(absolutePath));
        if (Result.isFailure(stat) || stat.success.type !== "File") continue;
        const confined = yield* Effect.result(resolveInRoots(absolutePath, context, "read"));
        if (Result.isSuccess(confined)) files.push(relativePath);
      }
    }
  }
  return { files, truncated: false };
});

export const prepareListFiles = Effect.fn("tools.prepareListFiles")(function* (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, never, ToolServices> {
  const checked = checkToolArguments(call, listFilesDefinition.parameters, context);
  if (!checked.ok) {
    return makeInvalidToolCall({
      call,
      display: { kind: "list", subject: call.name },
      reason: checked.reason,
      sessionGrantKey: `list_files:${call.name}`,
      parallelSafe: true,
    });
  }
  const decoded = decodeListFilesArguments(checked.value);
  if (Result.isFailure(decoded)) {
    return makeInvalidToolCall({
      call,
      display: { kind: "list", subject: call.name },
      reason: invalidToolArgumentsReason(context, "list_files", decoded.failure),
      sessionGrantKey: `list_files:${call.name}`,
      parallelSafe: true,
    });
  }
  const args = decoded.success;
  const inputPath = args.path ?? ".";
  const resolvedResult = yield* Effect.result(resolveInRoots(inputPath, context, "read"));
  if (Result.isFailure(resolvedResult)) {
    return makeDeniedToolCall({
      call,
      display: { kind: "list", subject: context.redact(inputPath) },
      reason: denyReason(context, resolvedResult.failure.message),
      sessionGrantKey: `list_files:${context.redact(inputPath)}`,
      parallelSafe: true,
    });
  }
  const resolved = resolvedResult.success;
  const subject = yield* toDisplayPath(resolved, context.cwd);
  const decision = decide("list_files", policy);
  if (decision.type === "deny") {
    return makeDeniedToolCall({
      call,
      display: { kind: "list", subject: context.redact(subject) },
      reason: denyReason(context, decision.reason),
      sessionGrantKey: `list_files:${context.redact(subject)}`,
      parallelSafe: true,
    });
  }

  const services = yield* Effect.context<ToolServices>();
  const limit = Math.min(args.limit ?? DEFAULT_LIST_LIMIT, MAX_LIST_LIMIT);
  return {
    call,
    display: { kind: "list", subject },
    decision,
    parallelSafe: true,
    sessionGrantKey: `list_files:${context.redact(subject)}`,
    run: () =>
      Effect.provide(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const resolvedAgain = yield* Effect.result(resolveInRoots(inputPath, context, "read"));
          if (Result.isFailure(resolvedAgain)) {
            return errorResult(`Denied: ${context.redact(resolvedAgain.failure.message)}`);
          }
          const directory = resolvedAgain.success;
          const statResult = yield* Effect.result(fs.stat(directory));
          if (Result.isFailure(statResult)) {
            return errorResult(
              statResult.failure.reason._tag === "NotFound"
                ? `Directory not found: ${context.redact(subject)}.`
                : `Cannot list ${context.redact(subject)}.`,
            );
          }
          if (statResult.success.type !== "Directory") {
            return errorResult(`Not a directory: ${context.redact(subject)}.`);
          }
          const globMatcher = Result.try(() => makeGlobMatcher(args.glob));
          if (Result.isFailure(globMatcher)) {
            return errorResult("Invalid glob pattern.");
          }
          const matchesGlob = globMatcher.success;

          const git = yield* runGit(
            [
              ...GIT_CONFIG_ARGS,
              "ls-files",
              "--cached",
              "--others",
              "--exclude-standard",
              "-z",
              "--",
            ],
            directory,
            context.environment,
          );
          let entries: ReadonlyArray<string>;
          let walkTruncated = false;
          if (git.code === 0) {
            entries = git.stdout.split("\0").filter((entry) => entry.length > 0);
          } else {
            const walked = yield* collectFallbackFiles(directory, context);
            entries = walked.files;
            walkTruncated = walked.truncated;
          }

          const relativeEntries = entries
            .filter((entry) => {
              const absolute = path.resolve(directory, entry);
              return withinWorkspaceRoots(absolute, context, path) && matchesGlob(entry);
            })
            .sort();
          const displayPaths = relativeEntries.map((entry) =>
            context.redact(displayFromAbsolute(path.join(directory, entry), context.cwd, path)),
          );
          const shown = displayPaths.slice(0, limit);
          const cut = displayPaths.length > shown.length || walkTruncated;
          const outputLines: Array<string> = [];
          if (shown.length === 0) {
            outputLines.push("No files found.");
          } else {
            outputLines.push(...shown);
          }
          if (cut) {
            const remaining = Math.max(0, displayPaths.length - shown.length);
            outputLines.push(
              "",
              `[Showing ${shown.length} of ${displayPaths.length} files${walkTruncated ? " (walk truncated)" : ""}${remaining > 0 ? `; ${remaining} more` : ""}. Narrow the path or glob, or raise limit up to ${MAX_LIST_LIMIT}.]`,
            );
          }
          return {
            isError: false,
            output: outputLines.join("\n"),
            matches: shown.map((entry) => ({ path: entry })),
          };
        }),
        services,
      ),
  };
});

interface SearchMatch {
  readonly path: string;
  readonly line: number;
  readonly text: string;
}

function parseGitGrepOutput(input: {
  readonly stdout: string;
  readonly truncated: boolean;
  readonly limit: number;
  readonly context: ToolContext;
  readonly path: Path.Path;
  readonly baseDirectory: string;
  readonly target: string;
  readonly matchesGlob: (relativePath: string) => boolean;
}): { readonly matches: ReadonlyArray<SearchMatch>; readonly cut: boolean } {
  const matches: Array<SearchMatch> = [];
  let cut = false;
  for (const record of input.stdout.split("\n")) {
    if (record.length === 0) continue;
    const parts = record.split("\0");
    if (parts.length < 3) continue;
    const relativePath = parts[0]!;
    if (!input.matchesGlob(relativePath)) continue;
    if (matches.length >= input.limit) {
      cut = true;
      break;
    }
    const lineNumber = Number(parts[1]);
    const text = parts.slice(2).join("\0");
    const absolute = input.path.resolve(input.baseDirectory, relativePath);
    if (!withinWorkspaceRoots(absolute, input.context, input.path) && absolute !== input.target) {
      continue;
    }
    matches.push({
      path: input.context.redact(displayFromAbsolute(absolute, input.context.cwd, input.path)),
      line: Number.isFinite(lineNumber) ? lineNumber : 0,
      text: input.context.redact(text).slice(0, MAX_MATCH_CHARS),
    });
  }
  if (input.truncated && matches.length >= input.limit) cut = true;
  return { matches, cut };
}

export const prepareSearchFiles = Effect.fn("tools.prepareSearchFiles")(function* (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, never, ToolServices> {
  const checked = checkToolArguments(call, searchFilesDefinition.parameters, context);
  if (!checked.ok) {
    return makeInvalidToolCall({
      call,
      display: { kind: "search", subject: call.name },
      reason: checked.reason,
      sessionGrantKey: `search_files:${call.name}`,
      parallelSafe: true,
    });
  }
  const decoded = decodeSearchFilesArguments(checked.value);
  if (Result.isFailure(decoded)) {
    return makeInvalidToolCall({
      call,
      display: { kind: "search", subject: call.name },
      reason: invalidToolArgumentsReason(context, "search_files", decoded.failure),
      sessionGrantKey: `search_files:${call.name}`,
      parallelSafe: true,
    });
  }
  const args = decoded.success;
  const inputPath = args.path ?? ".";
  const resolvedResult = yield* Effect.result(resolveInRoots(inputPath, context, "read"));
  if (Result.isFailure(resolvedResult)) {
    return makeDeniedToolCall({
      call,
      display: { kind: "search", subject: context.redact(args.pattern) },
      reason: denyReason(context, resolvedResult.failure.message),
      sessionGrantKey: `search_files:${context.redact(args.pattern)}`,
      parallelSafe: true,
    });
  }
  const subject = context.redact(args.pattern);
  const decision = decide("search_files", policy);
  if (decision.type === "deny") {
    return makeDeniedToolCall({
      call,
      display: { kind: "search", subject },
      reason: denyReason(context, decision.reason),
      sessionGrantKey: `search_files:${subject}`,
      parallelSafe: true,
    });
  }

  const services = yield* Effect.context<ToolServices>();
  const limit = Math.min(args.limit ?? DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
  const literal = args.literal ?? false;
  const caseSensitive = args.caseSensitive ?? true;

  return {
    call,
    display: { kind: "search", subject },
    decision,
    parallelSafe: true,
    sessionGrantKey: `search_files:${subject}`,
    run: () =>
      Effect.provide(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const resolvedAgain = yield* Effect.result(resolveInRoots(inputPath, context, "read"));
          if (Result.isFailure(resolvedAgain)) {
            return errorResult(`Denied: ${context.redact(resolvedAgain.failure.message)}`);
          }
          const target = resolvedAgain.success;
          const statResult = yield* Effect.result(fs.stat(target));
          if (Result.isFailure(statResult)) {
            return errorResult(
              statResult.failure.reason._tag === "NotFound"
                ? `Path not found: ${context.redact(inputPath)}.`
                : `Cannot search ${context.redact(inputPath)}.`,
            );
          }
          const isFile = statResult.success.type === "File";
          if (!isFile && statResult.success.type !== "Directory") {
            return errorResult(`Cannot search ${context.redact(inputPath)}.`);
          }
          const globMatcher = Result.try(() => makeGlobMatcher(args.glob));
          if (Result.isFailure(globMatcher)) {
            return errorResult("Invalid glob pattern.");
          }
          const matchesGlob = globMatcher.success;

          const baseDirectory = isFile ? path.dirname(target) : target;
          const pathspec = isFile ? `:(literal)${path.basename(target)}` : ".";
          const repoCheck = yield* runGit(
            [...GIT_CONFIG_ARGS, "rev-parse", "--is-inside-work-tree"],
            baseDirectory,
            context.environment,
          );
          if (repoCheck.failure === "timeout") {
            return errorResult(SEARCH_TIMEOUT_MESSAGE);
          }
          if (repoCheck.failure !== "none") {
            return errorResult("Could not start git to search files.");
          }
          const inRepository = repoCheck.code === 0 && repoCheck.stdout.trim() === "true";
          const git = yield* runGit(
            [
              ...GIT_GREP_CONFIG_ARGS,
              "grep",
              "--no-color",
              ...(inRepository ? ["--untracked"] : ["--no-index", "--exclude-standard"]),
              "-n",
              "-I",
              "-z",
              literal ? "-F" : "-E",
              ...(caseSensitive ? [] : ["-i"]),
              "-e",
              args.pattern,
              "--",
              pathspec,
              ...(inRepository ? [] : NO_INDEX_EXCLUDE_PATHSPECS),
            ],
            baseDirectory,
            context.environment,
          );
          if (git.failure === "timeout") {
            return errorResult(SEARCH_TIMEOUT_MESSAGE);
          }
          if (git.failure !== "none") {
            return errorResult("Could not start git to search files.");
          }
          if (git.code !== 0 && git.code !== 1) {
            const detail = context
              .redact(git.stderr.trim() || git.stdout.trim())
              .slice(0, MAX_SEARCH_ERROR_CHARS);
            return errorResult(detail.length > 0 ? detail : "git grep failed.");
          }

          const parsed = parseGitGrepOutput({
            stdout: git.stdout,
            truncated: git.truncated,
            limit,
            context,
            path,
            baseDirectory,
            target,
            matchesGlob,
          });
          if (parsed.matches.length === 0) {
            return { isError: false, output: "No matches found.", matches: [] };
          }
          const outputLines = parsed.matches.map(
            (match) => `${match.path}:${match.line}:${match.text}`,
          );
          if (parsed.cut) {
            outputLines.push(
              `[Showing the first ${parsed.matches.length} matches. Narrow the pattern, path or glob.]`,
            );
          }
          return {
            isError: false,
            output: outputLines.join("\n"),
            matches: parsed.matches.map((match) => ({
              path: match.path,
              line: match.line,
              preview: match.text,
            })),
          };
        }),
        services,
      ),
  };
});
