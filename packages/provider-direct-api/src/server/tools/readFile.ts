import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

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
  resolveInRoots,
  toDisplayPath,
  type ToolServices,
} from "./paths.ts";
import { decide } from "./policy.ts";

export const readFileDefinition: ToolDefinition = {
  name: "read_file",
  description:
    "Read a text file with line numbers. Prefer this over shell commands such as cat. Returns up to 2000 lines and 60 KB per call; continue with offset. Refuses binary files, directories, and files over 20 MB.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to the file, relative to the working directory or absolute inside it.",
      },
      offset: {
        type: "integer",
        minimum: 1,
        description: "1-based line number to start reading from. Defaults to 1.",
      },
      limit: {
        type: "integer",
        minimum: 1,
        description: "Maximum number of lines to read. Defaults to 2000.",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
};

const ReadFileArguments = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  limit: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
});
const decodeReadFileArguments = Schema.decodeUnknownResult(ReadFileArguments, {
  onExcessProperty: "error",
});

const DEFAULT_LINES = 2000;
const MAX_OUTPUT_BYTES = 60 * 1024;
const NOTE_RESERVE_BYTES = 256;
const MAX_LINE_CHARS = 2000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const BINARY_PROBE_BYTES = 8192;
const encoder = new TextEncoder();

function errorResult(output: string): ToolResult {
  return { isError: true, output };
}

export const prepareReadFile = Effect.fn("tools.prepareReadFile")(function* (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, never, ToolServices> {
  const checked = checkToolArguments(call, readFileDefinition.parameters, context);
  if (!checked.ok) {
    return makeInvalidToolCall({
      call,
      display: { kind: "read", subject: call.name },
      reason: checked.reason,
      sessionGrantKey: `read_file:${call.name}`,
      parallelSafe: true,
    });
  }
  const decoded = decodeReadFileArguments(checked.value);
  if (Result.isFailure(decoded)) {
    return makeInvalidToolCall({
      call,
      display: { kind: "read", subject: call.name },
      reason: invalidToolArgumentsReason(context, "read_file", decoded.failure),
      sessionGrantKey: `read_file:${call.name}`,
      parallelSafe: true,
    });
  }
  const args = decoded.success;
  const resolvedResult = yield* Effect.result(resolveInRoots(args.path, context, "read"));
  if (Result.isFailure(resolvedResult)) {
    return makeDeniedToolCall({
      call,
      display: { kind: "read", subject: context.redact(args.path) },
      reason: denyReason(context, resolvedResult.failure.message),
      sessionGrantKey: `read_file:${context.redact(args.path)}`,
      parallelSafe: true,
    });
  }
  const resolved = resolvedResult.success;
  const subject = yield* toDisplayPath(resolved, context.cwd);
  const decision = decide("read_file", policy);
  if (decision.type === "deny") {
    return makeDeniedToolCall({
      call,
      display: { kind: "read", subject: context.redact(subject) },
      reason: denyReason(context, decision.reason),
      sessionGrantKey: `read_file:${context.redact(subject)}`,
      parallelSafe: true,
    });
  }

  const services = yield* Effect.context<ToolServices>();
  const offset = args.offset ?? 1;
  const requestedLimit = Math.min(args.limit ?? DEFAULT_LINES, DEFAULT_LINES);

  return {
    call,
    display: { kind: "read", subject },
    decision,
    parallelSafe: true,
    sessionGrantKey: `read_file:${context.redact(subject)}`,
    run: () =>
      Effect.provide(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const resolvedResult = yield* Effect.result(resolveInRoots(args.path, context, "read"));
          if (Result.isFailure(resolvedResult)) {
            return errorResult(`Denied: ${context.redact(resolvedResult.failure.message)}`);
          }
          const target = resolvedResult.success;

          const statResult = yield* Effect.result(fs.stat(target));
          if (Result.isFailure(statResult)) {
            return errorResult(
              statResult.failure.reason._tag === "NotFound"
                ? `File not found: ${context.redact(subject)}.`
                : `Cannot read ${context.redact(subject)}.`,
            );
          }
          const info = statResult.success;
          if (info.type === "Directory") {
            return errorResult(
              `Cannot read ${context.redact(subject)}: it is a directory. Use list_files instead.`,
            );
          }
          if (info.type !== "File") {
            return errorResult(`Cannot read ${context.redact(subject)}: it is not a regular file.`);
          }
          if (ByteSize.toBigInt(info.size) > BigInt(MAX_FILE_BYTES)) {
            return errorResult(
              `Cannot read ${context.redact(subject)}: the file is larger than 20 MB.`,
            );
          }

          const headResult = yield* Effect.result(
            Effect.scoped(
              Effect.gen(function* () {
                const file = yield* fs.open(target, { flag: "r" });
                return yield* file.readAlloc(BINARY_PROBE_BYTES);
              }),
            ),
          );
          if (Result.isFailure(headResult)) {
            return errorResult(`Cannot read ${context.redact(subject)}.`);
          }
          const head = Option.isSome(headResult.success)
            ? headResult.success.value
            : new Uint8Array();
          if (head.includes(0)) {
            return errorResult(`Cannot read ${context.redact(subject)}: it is a binary file.`);
          }

          const bytesResult = yield* Effect.result(fs.readFile(target));
          if (Result.isFailure(bytesResult)) {
            return errorResult(`Cannot read ${context.redact(subject)}.`);
          }
          const text = context.redact(new TextDecoder().decode(bytesResult.success));
          const lines = text.split(/\r?\n/);
          if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
          const totalLines = lines.length;
          if (offset > totalLines) {
            return {
              isError: false,
              output: `[Offset ${offset} is past the end of the file (${totalLines} lines total).]`,
            };
          }

          const bodyLimit = MAX_OUTPUT_BYTES - NOTE_RESERVE_BYTES;
          const bodyLines: Array<string> = [];
          let bodyBytes = 0;
          let lastLine = offset - 1;
          const endLine = Math.min(totalLines, offset - 1 + requestedLimit);
          for (let index = offset - 1; index < endLine; index++) {
            const rawLine = lines[index] ?? "";
            const cutLine = rawLine.slice(0, MAX_LINE_CHARS);
            const numbered = `${index + 1}\t${cutLine}`;
            const lineBytes = encoder.encode(numbered).length;
            const addition = lineBytes + (bodyLines.length === 0 ? 0 : 1);
            if (bodyBytes + addition > bodyLimit) break;
            bodyLines.push(numbered);
            bodyBytes += addition;
            lastLine = index + 1;
          }

          if (bodyLines.length === 0) {
            return {
              isError: false,
              output: `[No lines fit within the ${MAX_OUTPUT_BYTES / 1024} KB output limit.]`,
            };
          }
          const hasMore = lastLine < totalLines;
          const note = hasMore
            ? `\n\n[Lines ${offset}-${lastLine} of ${totalLines}. Continue with offset ${lastLine + 1}.]`
            : `\n\n[Lines ${offset}-${lastLine} of ${totalLines} (end of file).]`;
          return { isError: false, output: `${bodyLines.join("\n")}${note}` };
        }),
        services,
      ),
  };
});
