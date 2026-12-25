import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { writeFileStringAtomically } from "@kcode/shared/atomicWrite";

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
  isInsideGitDir,
  makeDeniedToolCall,
  makeInvalidToolCall,
  resolveInRoots,
  toDisplayPath,
  type ToolServices,
} from "./paths.ts";
import { decide } from "./policy.ts";

export const writeFileDefinition: ToolDefinition = {
  name: "write_file",
  description:
    "Create a file or replace its entire contents. Prefer edit_file for small changes to an existing file. Parent directories are created; the write is atomic.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to write, relative to the working directory or absolute inside it.",
      },
      content: { type: "string", description: "Full text content for the file." },
    },
    required: ["path", "content"],
    additionalProperties: false,
  },
};

export const editFileDefinition: ToolDefinition = {
  name: "edit_file",
  description:
    "Replace an exact text match in a file. Fails when the match is missing or not unique unless replace_all is true. Preserves the file's line endings and mode; the write is atomic.",
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Path to edit, relative to the working directory or absolute inside it.",
      },
      old_string: {
        type: "string",
        minLength: 1,
        description: "Exact text to replace. Include enough context to be unique.",
      },
      new_string: { type: "string", description: "Replacement text." },
      replace_all: {
        type: "boolean",
        description: "Replace every occurrence instead of exactly one.",
      },
    },
    required: ["path", "old_string", "new_string"],
    additionalProperties: false,
  },
};

const WriteFileArguments = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  content: Schema.String,
});
const EditFileArguments = Schema.Struct({
  path: Schema.String.check(Schema.isMinLength(1)),
  old_string: Schema.String,
  new_string: Schema.String,
  replace_all: Schema.optional(Schema.Boolean),
});
const decodeWriteFileArguments = Schema.decodeUnknownResult(WriteFileArguments, {
  onExcessProperty: "error",
});
const decodeEditFileArguments = Schema.decodeUnknownResult(EditFileArguments, {
  onExcessProperty: "error",
});

const REDACTED = "[REDACTED]";
const MAX_DIFF_CHARS = 100 * 1024;
const DIFF_TRUNCATED_NOTE = "\n[diff truncated]";
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_MYERS_CELLS = 250_000;

type Edit = { readonly type: "equal" | "add" | "del"; readonly text: string };

function splitDiffLines(text: string): Array<string> {
  if (text.length === 0) return [];
  const normalized = text.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function myersMiddle(a: ReadonlyArray<string>, b: ReadonlyArray<string>): Array<Edit> {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const v = new Map<number, number>([[1, 0]]);
  const trace: Array<Map<number, number>> = [];
  const backtrack = (dFinal: number): Array<Edit> => {
    let x = n;
    let y = m;
    const edits: Array<Edit> = [];
    for (let d = dFinal; d > 0; d--) {
      const snapshot = trace[d]!;
      const k = x - y;
      const down =
        k === -d ||
        (k !== d &&
          (snapshot.get(k - 1) ?? Number.NEGATIVE_INFINITY) <
            (snapshot.get(k + 1) ?? Number.NEGATIVE_INFINITY));
      const prevK = down ? k + 1 : k - 1;
      const prevX = snapshot.get(prevK) ?? 0;
      const prevY = prevX - prevK;
      while (x > prevX && y > prevY) {
        edits.push({ type: "equal", text: a[x - 1]! });
        x -= 1;
        y -= 1;
      }
      if (x === prevX) {
        edits.push({ type: "add", text: b[y - 1]! });
        y -= 1;
      } else {
        edits.push({ type: "del", text: a[x - 1]! });
        x -= 1;
      }
    }
    while (x > 0 && y > 0) {
      edits.push({ type: "equal", text: a[x - 1]! });
      x -= 1;
      y -= 1;
    }
    return edits.reverse();
  };

  for (let d = 0; d <= max; d++) {
    trace.push(new Map(v));
    for (let k = -d; k <= d; k += 2) {
      const down =
        k === -d ||
        (k !== d &&
          (v.get(k - 1) ?? Number.NEGATIVE_INFINITY) < (v.get(k + 1) ?? Number.NEGATIVE_INFINITY));
      let x = down ? (v.get(k + 1) ?? 0) : (v.get(k - 1) ?? 0) + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x += 1;
        y += 1;
      }
      v.set(k, x);
      if (x >= n && y >= m) return backtrack(d);
    }
  }
  return [];
}

function diffEdits(
  beforeLines: ReadonlyArray<string>,
  afterLines: ReadonlyArray<string>,
): Array<Edit> {
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const middleBefore = beforeLines.slice(prefix, beforeLines.length - suffix);
  const middleAfter = afterLines.slice(prefix, afterLines.length - suffix);
  const edits: Array<Edit> = [];
  for (let index = 0; index < prefix; index++) {
    edits.push({ type: "equal", text: beforeLines[index]! });
  }
  if (middleBefore.length === 0) {
    for (const line of middleAfter) edits.push({ type: "add", text: line });
  } else if (middleAfter.length === 0) {
    for (const line of middleBefore) edits.push({ type: "del", text: line });
  } else if (middleBefore.length * middleAfter.length > MAX_MYERS_CELLS) {
    for (const line of middleBefore) edits.push({ type: "del", text: line });
    for (const line of middleAfter) edits.push({ type: "add", text: line });
  } else {
    edits.push(...myersMiddle(middleBefore, middleAfter));
  }
  for (let index = beforeLines.length - suffix; index < beforeLines.length; index++) {
    edits.push({ type: "equal", text: beforeLines[index]! });
  }
  return edits;
}

function unifiedDiff(
  displayPath: string,
  beforeText: string,
  afterText: string,
  created: boolean,
): { readonly diff: string; readonly additions: number; readonly deletions: number } {
  const edits = diffEdits(splitDiffLines(beforeText), splitDiffLines(afterText));
  let additions = 0;
  let deletions = 0;
  for (const edit of edits) {
    if (edit.type === "add") additions += 1;
    if (edit.type === "del") deletions += 1;
  }
  const changed = edits.some((edit) => edit.type !== "equal");
  if (!changed) return { diff: "", additions: 0, deletions: 0 };

  const ops: Array<{
    readonly marker: " " | "+" | "-";
    readonly text: string;
    readonly oldBefore: number;
    readonly newBefore: number;
  }> = [];
  let oldLine = 1;
  let newLine = 1;
  for (const edit of edits) {
    const marker = edit.type === "equal" ? " " : edit.type === "add" ? "+" : "-";
    ops.push({ marker, text: edit.text, oldBefore: oldLine, newBefore: newLine });
    if (edit.type === "equal") {
      oldLine += 1;
      newLine += 1;
    } else if (edit.type === "add") {
      newLine += 1;
    } else {
      oldLine += 1;
    }
  }

  const changeIndexes: Array<number> = [];
  for (let index = 0; index < ops.length; index++) {
    if (ops[index]!.marker !== " ") changeIndexes.push(index);
  }
  const ranges: Array<readonly [number, number]> = [];
  if (changeIndexes.length > 0) {
    let start = Math.max(0, changeIndexes[0]! - 3);
    let end = Math.min(ops.length - 1, changeIndexes[0]! + 3);
    for (let index = 1; index < changeIndexes.length; index++) {
      const nextStart = Math.max(0, changeIndexes[index]! - 3);
      const nextEnd = Math.min(ops.length - 1, changeIndexes[index]! + 3);
      if (nextStart <= end + 1) {
        end = Math.max(end, nextEnd);
      } else {
        ranges.push([start, end]);
        start = nextStart;
        end = nextEnd;
      }
    }
    ranges.push([start, end]);
  }

  const normalizedPath = displayPath.replaceAll("\\", "/");
  const lines: Array<string> = [
    created ? "--- /dev/null" : `--- a/${normalizedPath}`,
    `+++ b/${normalizedPath}`,
  ];
  for (const [start, end] of ranges) {
    const slice = ops.slice(start, end + 1);
    const oldCount = slice.filter((op) => op.marker !== "+").length;
    const newCount = slice.filter((op) => op.marker !== "-").length;
    const first = ops[start]!;
    const oldStart = oldCount === 0 ? Math.max(0, first.oldBefore - 1) : first.oldBefore;
    const newStart = newCount === 0 ? Math.max(0, first.newBefore - 1) : first.newBefore;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) lines.push(`${op.marker}${op.text}`);
  }
  return { diff: `${lines.join("\n")}\n`, additions, deletions };
}

function capDiff(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) return diff;
  return `${diff.slice(0, MAX_DIFF_CHARS - DIFF_TRUNCATED_NOTE.length)}${DIFF_TRUNCATED_NOTE}`;
}

function errorResult(output: string): ToolResult {
  return { isError: true, output };
}

function fileChangeResult(input: {
  readonly context: ToolContext;
  readonly subject: string;
  readonly operation: "create" | "update";
  readonly additions: number;
  readonly deletions: number;
  readonly diff: string;
}): ToolResult {
  const redactedPath = input.context.redact(input.subject);
  const redactedDiff = capDiff(input.context.redact(input.diff));
  const output = input.context.redact(
    input.operation === "create" ? `Created ${input.subject}.` : `Updated ${input.subject}.`,
  );
  return {
    isError: false,
    output,
    fileChange: {
      path: redactedPath,
      operation: input.operation,
      additions: input.additions,
      deletions: input.deletions,
      diff: redactedDiff,
    },
  };
}

function invalidArgumentsCall(
  call: ToolCall,
  context: ToolContext,
  reason: string,
): PreparedToolCall {
  return makeInvalidToolCall({
    call,
    display: { kind: "file_change", subject: context.redact(call.name) },
    reason,
    sessionGrantKey: "edits",
  });
}

export const prepareWriteFile = Effect.fn("tools.prepareWriteFile")(function* (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, never, ToolServices> {
  const checked = checkToolArguments(call, writeFileDefinition.parameters, context);
  if (!checked.ok) return invalidArgumentsCall(call, context, checked.reason);
  const decoded = decodeWriteFileArguments(checked.value);
  if (Result.isFailure(decoded)) {
    return invalidArgumentsCall(
      call,
      context,
      invalidToolArgumentsReason(context, "write_file", decoded.failure),
    );
  }
  const args = decoded.success;

  const resolvedResult = yield* Effect.result(resolveInRoots(args.path, context, "write"));
  if (Result.isFailure(resolvedResult)) {
    return makeDeniedToolCall({
      call,
      display: { kind: "file_change", subject: context.redact(args.path) },
      reason: denyReason(context, resolvedResult.failure.message),
      sessionGrantKey: "edits",
    });
  }
  const resolved = resolvedResult.success;
  const subject = yield* toDisplayPath(resolved, context.cwd);
  const insideGitDir = isInsideGitDir(resolved, [context.cwd, ...context.extraRoots]);
  const sessionGrantKey = insideGitDir ? "edits:.git" : "edits";
  const decision = decide("write_file", policy, { insideGitDir });
  if (decision.type === "deny") {
    return makeDeniedToolCall({
      call,
      display: { kind: "file_change", subject: context.redact(subject) },
      reason: denyReason(context, decision.reason),
      sessionGrantKey,
    });
  }

  const services = yield* Effect.context<ToolServices>();
  return {
    call,
    display: { kind: "file_change", subject },
    decision,
    parallelSafe: false,
    sessionGrantKey,
    run: () =>
      Effect.provide(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const resolvedAgain = yield* Effect.result(resolveInRoots(args.path, context, "write"));
          if (Result.isFailure(resolvedAgain)) {
            return errorResult(`Denied: ${context.redact(resolvedAgain.failure.message)}`);
          }
          const target = resolvedAgain.success;
          if (target !== resolved) {
            return errorResult("Denied: the file path changed after it was resolved.");
          }
          const insideAgain = isInsideGitDir(target, [context.cwd, ...context.extraRoots]);
          const decisionAgain = decide("write_file", policy, { insideGitDir: insideAgain });
          if (
            decisionAgain.type === "deny" ||
            (decision.type === "run" && decisionAgain.type !== "run")
          ) {
            return errorResult("Denied: the file path is no longer allowed by the current policy.");
          }

          const currentResult = yield* Effect.result(fs.stat(target));
          let existed = false;
          let tooLarge = false;
          let currentText = "";
          if (Result.isSuccess(currentResult)) {
            if (currentResult.success.type === "Directory") {
              return errorResult(`Cannot write ${context.redact(subject)}: it is a directory.`);
            }
            if (currentResult.success.type !== "File") {
              return errorResult(
                `Cannot write ${context.redact(subject)}: it is not a regular file.`,
              );
            }
            existed = true;
            if (ByteSize.toBigInt(currentResult.success.size) > BigInt(MAX_FILE_BYTES)) {
              tooLarge = true;
            } else {
              const readResult = yield* Effect.result(fs.readFileString(target));
              if (Result.isFailure(readResult)) {
                return errorResult(
                  `Cannot write ${context.redact(subject)}: the file is unreadable.`,
                );
              }
              currentText = readResult.success;
            }
          } else if (currentResult.failure.reason._tag !== "NotFound") {
            return errorResult(`Cannot write ${context.redact(subject)}.`);
          }

          if (!tooLarge && args.content.includes(REDACTED) && !currentText.includes(REDACTED)) {
            return errorResult(
              `Refused to write ${context.redact(subject)}: the content contains ${REDACTED} but the current file does not.`,
            );
          }

          const writeResult = yield* Effect.result(
            writeFileStringAtomically({ filePath: target, contents: args.content }),
          );
          if (Result.isFailure(writeResult)) {
            return errorResult(`Cannot write ${context.redact(subject)}.`);
          }
          const displayPath = yield* toDisplayPath(target, context.cwd);
          if (tooLarge) {
            return fileChangeResult({
              context,
              subject: displayPath,
              operation: "update",
              additions: 0,
              deletions: 0,
              diff: "",
            });
          }
          const summary = unifiedDiff(displayPath, currentText, args.content, !existed);
          return fileChangeResult({
            context,
            subject: displayPath,
            operation: existed ? "update" : "create",
            additions: summary.additions,
            deletions: summary.deletions,
            diff: summary.diff,
          });
        }),
        services,
      ),
  };
});

export const prepareEditFile = Effect.fn("tools.prepareEditFile")(function* (
  call: ToolCall,
  policy: ToolPolicyInput,
  context: ToolContext,
): Effect.fn.Return<PreparedToolCall, never, ToolServices> {
  const checked = checkToolArguments(call, editFileDefinition.parameters, context);
  if (!checked.ok) return invalidArgumentsCall(call, context, checked.reason);
  const decoded = decodeEditFileArguments(checked.value);
  if (Result.isFailure(decoded)) {
    return invalidArgumentsCall(
      call,
      context,
      invalidToolArgumentsReason(context, "edit_file", decoded.failure),
    );
  }
  const args = decoded.success;

  const resolvedResult = yield* Effect.result(resolveInRoots(args.path, context, "write"));
  if (Result.isFailure(resolvedResult)) {
    return makeDeniedToolCall({
      call,
      display: { kind: "file_change", subject: context.redact(args.path) },
      reason: denyReason(context, resolvedResult.failure.message),
      sessionGrantKey: "edits",
    });
  }
  const resolved = resolvedResult.success;
  const subject = yield* toDisplayPath(resolved, context.cwd);
  const insideGitDir = isInsideGitDir(resolved, [context.cwd, ...context.extraRoots]);
  const sessionGrantKey = insideGitDir ? "edits:.git" : "edits";
  const decision = decide("edit_file", policy, { insideGitDir });
  if (decision.type === "deny") {
    return makeDeniedToolCall({
      call,
      display: { kind: "file_change", subject: context.redact(subject) },
      reason: denyReason(context, decision.reason),
      sessionGrantKey,
    });
  }

  const services = yield* Effect.context<ToolServices>();
  return {
    call,
    display: { kind: "file_change", subject },
    decision,
    parallelSafe: false,
    sessionGrantKey,
    run: () =>
      Effect.provide(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const resolvedAgain = yield* Effect.result(resolveInRoots(args.path, context, "write"));
          if (Result.isFailure(resolvedAgain)) {
            return errorResult(`Denied: ${context.redact(resolvedAgain.failure.message)}`);
          }
          const target = resolvedAgain.success;
          if (target !== resolved) {
            return errorResult("Denied: the file path changed after it was resolved.");
          }
          const insideAgain = isInsideGitDir(target, [context.cwd, ...context.extraRoots]);
          const decisionAgain = decide("edit_file", policy, { insideGitDir: insideAgain });
          if (
            decisionAgain.type === "deny" ||
            (decision.type === "run" && decisionAgain.type !== "run")
          ) {
            return errorResult("Denied: the file path is no longer allowed by the current policy.");
          }
          if (args.old_string.length === 0) {
            return errorResult("old_string is empty. Use write_file to create or replace a file.");
          }

          const statResult = yield* Effect.result(fs.stat(target));
          if (Result.isFailure(statResult)) {
            return errorResult(
              statResult.failure.reason._tag === "NotFound"
                ? `File not found: ${context.redact(subject)}.`
                : `Cannot edit ${context.redact(subject)}.`,
            );
          }
          if (statResult.success.type !== "File") {
            return errorResult(`Cannot edit ${context.redact(subject)}: not a regular file.`);
          }
          if (ByteSize.toBigInt(statResult.success.size) > BigInt(MAX_FILE_BYTES)) {
            return errorResult(
              `Cannot edit ${context.redact(subject)}: the file is larger than 20 MB.`,
            );
          }
          const readResult = yield* Effect.result(fs.readFile(target));
          if (Result.isFailure(readResult)) {
            return errorResult(`Cannot edit ${context.redact(subject)}: the file is unreadable.`);
          }
          const decoded = Result.try(() =>
            new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readResult.success),
          );
          if (Result.isFailure(decoded)) {
            return errorResult(`Cannot edit ${context.redact(subject)}: not a UTF-8 text file.`);
          }
          const content = decoded.success;

          if (args.old_string === args.new_string) {
            return errorResult("Refused to edit: old_string and new_string are equal.");
          }
          if (args.new_string.includes(REDACTED) && !content.includes(REDACTED)) {
            return errorResult(
              `Refused to edit ${context.redact(subject)}: new_string contains ${REDACTED} but the current file does not.`,
            );
          }

          const usesCrlf = content.includes("\r\n");
          const normalizeForFile = (value: string): string =>
            usesCrlf ? value.replace(/\r?\n/g, "\r\n") : value.replace(/\r\n/g, "\n");
          const oldForFile = normalizeForFile(args.old_string);
          const newForFile = normalizeForFile(args.new_string);
          if (oldForFile === newForFile) {
            return errorResult("Refused to edit: old_string and new_string are equal.");
          }

          let occurrences = 0;
          let searchIndex = 0;
          while (true) {
            const found = content.indexOf(oldForFile, searchIndex);
            if (found === -1) break;
            occurrences += 1;
            searchIndex = found + oldForFile.length;
          }
          if (occurrences === 0) {
            return errorResult(
              `Refused to edit: old_string was not found in ${context.redact(subject)}.`,
            );
          }
          if (occurrences > 1 && args.replace_all !== true) {
            return errorResult(
              `Refused to edit: old_string occurs ${occurrences} times in ${context.redact(subject)}. Set replace_all to true or include more context.`,
            );
          }

          const updated =
            args.replace_all === true
              ? content.split(oldForFile).join(newForFile)
              : (() => {
                  const first = content.indexOf(oldForFile);
                  return `${content.slice(0, first)}${newForFile}${content.slice(first + oldForFile.length)}`;
                })();

          const writeResult = yield* Effect.result(
            writeFileStringAtomically({ filePath: target, contents: updated }),
          );
          if (Result.isFailure(writeResult)) {
            return errorResult(`Cannot edit ${context.redact(subject)}.`);
          }
          const displayPath = yield* toDisplayPath(target, context.cwd);
          const summary = unifiedDiff(displayPath, content, updated, false);
          return fileChangeResult({
            context,
            subject: displayPath,
            operation: "update",
            additions: summary.additions,
            deletions: summary.deletions,
            diff: summary.diff,
          });
        }),
        services,
      ),
  };
});
