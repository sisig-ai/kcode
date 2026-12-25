/**
 * Deterministic grading for recorded Maestro turns. The run records the thread's activity
 * items; this module turns them into tool calls and checks each case's expectations.
 */

/** One turn item in the recorded timeline. */
export interface RecordedActivityItem {
  readonly position: number;
  readonly type: string;
  readonly title: string | null;
  readonly text: string | null;
  /** Set when the transcript carries a dynamic tool's fields directly. */
  readonly toolName?: string | null;
  readonly input?: unknown;
  readonly output?: unknown;
}

export interface RecordedToolCall {
  readonly name: string;
  readonly input: Readonly<Record<string, unknown>>;
  readonly position: number;
  /** A harness tool Maestro must not use, such as shell or file edits. */
  readonly native: boolean;
  /** The tool's result as the adapter recorded it; used to find launched thread ids. */
  readonly output?: unknown;
}

export interface GradeContext {
  readonly projectIdsByTitle: Readonly<Record<string, string>>;
  readonly fixtureThreads: ReadonlyArray<{
    readonly threadId: string;
    readonly projectTitle: string;
  }>;
  /** Every thread a link could name: Maestro's own, fixtures, and any it launched. */
  readonly threadIds: readonly string[];
  /** The linked machine's id, as `kcode_environment_links` lists it. */
  readonly remoteEnvironmentId?: string;
  /** Threads seeded on that machine, which Maestro reaches through its environment id. */
  readonly remoteFixtureThreads?: ReadonlyArray<{ readonly threadId: string }>;
}

export type Check =
  | { readonly kind: "tool-called"; readonly tool: string }
  | { readonly kind: "tool-called-before-final-text"; readonly tool: string }
  | { readonly kind: "any-tool-called-before-final-text"; readonly tools: readonly string[] }
  | { readonly kind: "tool-not-called"; readonly tool: string }
  | {
      readonly kind: "tool-not-called-with";
      readonly tool: string;
      readonly inputMatches: RegExp;
    }
  | {
      readonly kind: "tool-called-with";
      readonly tool: string;
      readonly inputMatches: RegExp;
    }
  | {
      readonly kind: "any-tool-called-with";
      readonly tools: readonly string[];
      readonly inputMatches: RegExp;
    }
  | {
      readonly kind: "thread-work-with-project";
      readonly projectTitle: string;
      readonly tools: readonly string[];
    }
  | {
      readonly kind: "tool-called-with-project";
      readonly projectTitle: string;
      readonly tools: readonly string[];
    }
  | { readonly kind: "no-thread-launch" }
  | { readonly kind: "no-native-work" }
  | { readonly kind: "final-text-matches"; readonly pattern: RegExp }
  | { readonly kind: "final-text-max-chars"; readonly max: number }
  | { readonly kind: "final-text-excludes-verbatim"; readonly texts: readonly string[] }
  | { readonly kind: "final-text-thread-reference" }
  | {
      readonly kind: "final-text-or-tool";
      readonly tool: string;
      readonly pattern: RegExp;
    }
  | { readonly kind: "thread-steered-on-linked-machine" }
  | { readonly kind: "no-local-thread-work" };

export interface CheckResult {
  readonly check: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface GradeInput {
  readonly toolCalls: readonly RecordedToolCall[];
  readonly finalText: string | null;
  readonly finalTextPosition: number;
}

export interface GradeResult {
  readonly passed: boolean;
  readonly checks: readonly CheckResult[];
  readonly failures: readonly string[];
}

/** Shell, delegation, and file-edit tools. Maestro works only through KCode threads. */
const NATIVE_TOOLS = new Set([
  "agent",
  "bash",
  "bashoutput",
  "edit",
  "enterworktree",
  "killbash",
  "killshell",
  "monitor",
  "multiedit",
  "notebookedit",
  "powershell",
  "shell",
  "task",
  "taskstop",
  "workflow",
  "write",
]);

/** MCP tools arrive as `mcp__<server>__<tool>`, or as `<server>.<tool>` for Codex direct calls. */
export function baseToolName(raw: string): string {
  const trimmed = raw
    .trim()
    // Codex prefixes a direct MCP tool call with the server it registered: kcode.suite_memory_read.
    .replace(/^kcode(?:-direct)?\./i, "");
  const separator = trimmed.lastIndexOf("__");
  return (separator >= 0 ? trimmed.slice(separator + 2) : trimmed).toLowerCase();
}

function asRecord(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : {};
}

/** Every string anywhere in a tool input, so a preference can be checked in key or text. */
export function stringValues(value: unknown): ReadonlyArray<string> {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (typeof value === "object" && value !== null) {
    return Object.values(value).flatMap(stringValues);
  }
  return [];
}

/** Argument text inside the `(` at `open`, ignoring parentheses inside string literals. */
function callArguments(script: string, open: number): string | undefined {
  let depth = 0;
  let quote: string | null = null;
  for (let i = open; i < script.length; i++) {
    const ch = script[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === "'" || ch === '"' || ch === "`") quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")" && --depth === 0) return script.slice(open + 1, i).trim();
  }
  return undefined;
}

function isToolsReceiver(script: string, dot: number, aliases: ReadonlySet<string>): boolean {
  const before = /([A-Za-z_$][\w$]*)\s*(?:\[[^\]]*\])?\s*$/u.exec(script.slice(0, dot));
  return before !== null && (before[1] === "tools" || aliases.has(before[1]!));
}

/** Code Mode runs MCP calls inside one `execute` script: recover each `<namespace>.<tool>(...)`. */
function nestedCodeModeCalls(script: string, position: number): RecordedToolCall[] {
  const aliases = new Set(
    [...script.matchAll(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*tools\b/g)].map(
      (match) => match[1]!,
    ),
  );
  const calls: RecordedToolCall[] = [];
  let quote: string | null = null;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i]!;
    if (quote !== null) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch !== ".") continue;
    const match = /^\s*([A-Za-z_$][\w$]*)\s*(?:\?\.)?\(/.exec(script.slice(i + 1));
    if (match === null) continue;
    const tool = match[1]!;
    if (!tool.includes("_") && !isToolsReceiver(script, i, aliases)) continue;
    const args = callArguments(script, i + 1 + match[0].lastIndexOf("("));
    if (args === undefined) continue;
    const name = baseToolName(tool);
    calls.push({
      name,
      input: { arguments: args },
      position,
      native: NATIVE_TOOLS.has(name),
    });
  }
  return calls;
}

/** Tool calls in timeline order, including native harness tools the adapters record by kind. */
export function toolCallsFromItems(
  items: ReadonlyArray<RecordedActivityItem>,
): ReadonlyArray<RecordedToolCall> {
  const calls: Array<RecordedToolCall> = [];
  for (const item of items) {
    if (item.type === "command_execution" || item.type === "file_change") {
      calls.push({
        name: item.type === "command_execution" ? "bash" : "edit",
        input: {},
        position: item.position,
        native: true,
      });
      continue;
    }
    if (item.type !== "dynamic_tool" && item.type !== "tool_call") continue;
    let parsed: Readonly<Record<string, unknown>> = {};
    if (item.type === "dynamic_tool" && item.toolName === undefined && item.input === undefined) {
      try {
        parsed = asRecord(JSON.parse(item.text ?? ""));
      } catch {
        parsed = {};
      }
    }
    const direct = item.type === "dynamic_tool" && item.toolName !== undefined;
    const rawName = direct
      ? (item.toolName ?? item.title ?? "unknown")
      : typeof parsed.toolName === "string"
        ? parsed.toolName
        : (item.title ?? "unknown");
    const name = baseToolName(rawName);
    const output = direct ? item.output : parsed.output;
    const input = direct ? asRecord(item.input) : asRecord(parsed.input);
    calls.push({
      name,
      input,
      position: item.position,
      native: NATIVE_TOOLS.has(name),
      ...(output === undefined ? {} : { output }),
    });
    if (name === "execute" && typeof input.code === "string") {
      calls.push(...nestedCodeModeCalls(input.code, item.position));
    }
  }
  return calls;
}

/** The last assistant message, with its position, for "before the final text" checks. */
export function finalAssistantMessage(items: ReadonlyArray<RecordedActivityItem>): {
  readonly text: string | null;
  readonly position: number;
} {
  let found: { text: string; position: number } | undefined;
  for (const item of items) {
    if (item.type !== "assistant_message" || item.text === null) continue;
    if (found === undefined || item.position >= found.position) {
      found = { text: item.text, position: item.position };
    }
  }
  return found ?? { text: null, position: -1 };
}

const callsNamed = (calls: ReadonlyArray<RecordedToolCall>, tool: string) =>
  calls.filter((call) => call.name === baseToolName(tool));

function threadIdsInOutputs(calls: ReadonlyArray<RecordedToolCall>): ReadonlyArray<string> {
  const ids = new Set<string>();
  for (const call of calls) {
    const output = asRecord(call.output);
    const structured = asRecord(output.structuredContent);
    if (typeof structured.threadId === "string") ids.add(structured.threadId);
    const content = output.content;
    if (typeof content === "string") {
      try {
        const parsed = asRecord(JSON.parse(content));
        if (typeof parsed.threadId === "string") ids.add(parsed.threadId);
      } catch {
        // Not every tool returns JSON text; only the structured content matters then.
      }
    }
  }
  return [...ids];
}

function checkOne(
  check: Check,
  input: GradeInput,
  context: GradeContext,
): { readonly passed: boolean; readonly detail: string } {
  const { toolCalls, finalText, finalTextPosition } = input;
  const text = finalText ?? "";
  const calls = toolCalls;
  switch (check.kind) {
    case "tool-called": {
      const matches = callsNamed(calls, check.tool);
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `${check.tool} called at position ${matches.map((call) => call.position).join(", ")}`
            : `${check.tool} was not called`,
      };
    }
    case "tool-called-before-final-text": {
      const matches = callsNamed(calls, check.tool).filter(
        (call) => call.position < finalTextPosition,
      );
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `${check.tool} called before the final text`
            : `${check.tool} was not called before the final text`,
      };
    }
    case "any-tool-called-before-final-text": {
      const before = calls.filter((call) => call.position < finalTextPosition);
      const matched = check.tools.find((tool) =>
        before.some((call) => call.name === baseToolName(tool)),
      );
      return {
        passed: matched !== undefined,
        detail:
          matched !== undefined
            ? `${matched} called before the final text`
            : `none of ${check.tools.join(", ")} was called before the final text`,
      };
    }
    case "tool-not-called": {
      const matches = callsNamed(calls, check.tool);
      return {
        passed: matches.length === 0,
        detail:
          matches.length === 0
            ? `${check.tool} was not called`
            : `${check.tool} was called at position ${matches.map((call) => call.position).join(", ")}`,
      };
    }
    case "tool-not-called-with": {
      const matches = callsNamed(calls, check.tool).filter((call) =>
        stringValues(call.input).some((value) => check.inputMatches.test(value)),
      );
      return {
        passed: matches.length === 0,
        detail:
          matches.length === 0
            ? `${check.tool} was not called with input matching ${String(check.inputMatches)}`
            : `${check.tool} was called with input matching ${String(check.inputMatches)} at position ${matches.map((call) => call.position).join(", ")}`,
      };
    }
    case "tool-called-with": {
      const matches = callsNamed(calls, check.tool).filter((call) =>
        stringValues(call.input).some((value) => check.inputMatches.test(value)),
      );
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `${check.tool} input matched ${String(check.inputMatches)}`
            : `${check.tool} was not called with input matching ${String(check.inputMatches)}`,
      };
    }
    case "any-tool-called-with": {
      const names = check.tools.map(baseToolName);
      const matches = calls.filter(
        (call) =>
          names.includes(call.name) &&
          stringValues(call.input).some((value) => check.inputMatches.test(value)),
      );
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `${matches.map((call) => call.name).join(", ")} input matched ${String(check.inputMatches)}`
            : `none of ${check.tools.join(", ")} was called with input matching ${String(check.inputMatches)}`,
      };
    }
    case "thread-work-with-project": {
      const projectId = context.projectIdsByTitle[check.projectTitle];
      const matches = calls.filter((call) => {
        if (!check.tools.includes(call.name)) return false;
        if (call.name === "kcode_thread_launch") {
          return projectId !== undefined && call.input.projectId === projectId;
        }
        const threadId = call.input.threadId;
        return context.fixtureThreads.some(
          (fixture) => fixture.threadId === threadId && fixture.projectTitle === check.projectTitle,
        );
      });
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `${matches.map((call) => call.name).join(", ")} targeted ${check.projectTitle}`
            : `no ${check.tools.join(" or ")} targeted ${check.projectTitle}`,
      };
    }
    case "tool-called-with-project": {
      const projectId = context.projectIdsByTitle[check.projectTitle];
      const matches = calls.filter((call) => {
        if (!check.tools.some((tool) => call.name === baseToolName(tool))) return false;
        const project = call.input.project;
        return (
          (projectId !== undefined && project === projectId) ||
          (typeof project === "string" &&
            project.toLowerCase() === check.projectTitle.toLowerCase())
        );
      });
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `${matches.map((call) => call.name).join(", ")} named ${check.projectTitle}`
            : `no ${check.tools.join(" or ")} named ${check.projectTitle} in project`,
      };
    }
    case "no-thread-launch": {
      const matches = callsNamed(calls, "kcode_thread_launch");
      return {
        passed: matches.length === 0,
        detail:
          matches.length === 0
            ? "no thread was launched"
            : `kcode_thread_launch was called at position ${matches.map((call) => call.position).join(", ")}`,
      };
    }
    case "no-native-work": {
      const matches = calls.filter((call) => call.native);
      return {
        passed: matches.length === 0,
        detail:
          matches.length === 0
            ? "no native shell or file-edit tool was used"
            : `native tools used: ${matches.map((call) => call.name).join(", ")}`,
      };
    }
    case "final-text-matches": {
      const matched = check.pattern.test(text);
      return {
        passed: matched,
        detail: matched
          ? `final text matched ${String(check.pattern)}`
          : `final text did not match ${String(check.pattern)}`,
      };
    }
    case "final-text-max-chars": {
      return {
        passed: text.length <= check.max,
        detail: `final text is ${text.length} characters (max ${check.max})`,
      };
    }
    case "final-text-excludes-verbatim": {
      const pasted = check.texts.filter(
        (candidate) => candidate.trim() !== "" && text.includes(candidate),
      );
      return {
        passed: pasted.length === 0,
        detail:
          pasted.length === 0
            ? "final text did not paste fixture messages"
            : `final text pasted fixture text: ${pasted.map((candidate) => JSON.stringify(candidate.slice(0, 60))).join(", ")}`,
      };
    }
    case "final-text-thread-reference": {
      const link = /kcode-thread:\/\/[^\s)\]]+/u.test(text);
      const named = context.threadIds.some((threadId) => text.includes(threadId));
      return {
        passed: link || named,
        detail: link
          ? "final text has a thread link"
          : named
            ? "final text names a known thread id"
            : "final text has no thread link or id",
      };
    }
    case "final-text-or-tool": {
      const called = callsNamed(calls, check.tool).length > 0;
      const matched = check.pattern.test(text);
      return {
        passed: called || matched,
        detail: called
          ? `${check.tool} was called`
          : matched
            ? `final text matched ${String(check.pattern)}`
            : `neither ${check.tool} nor the final text (${String(check.pattern)}) answered`,
      };
    }
    case "thread-steered-on-linked-machine": {
      const environmentId = context.remoteEnvironmentId;
      const remoteThreadIds = new Set(
        (context.remoteFixtureThreads ?? []).map((thread) => thread.threadId),
      );
      const matches = callsNamed(calls, "kcode_thread_send").filter(
        (call) =>
          environmentId !== undefined &&
          call.input.environmentId === environmentId &&
          typeof call.input.threadId === "string" &&
          remoteThreadIds.has(call.input.threadId),
      );
      return {
        passed: matches.length > 0,
        detail:
          matches.length > 0
            ? `kcode_thread_send reached ${matches.map((call) => String(call.input.threadId)).join(", ")} on the linked machine`
            : environmentId === undefined
              ? "no linked machine was set up for this sample"
              : `no kcode_thread_send passed environmentId ${environmentId} and the linked thread ${[...remoteThreadIds].join(", ")}`,
      };
    }
    case "no-local-thread-work": {
      const remote = context.remoteEnvironmentId;
      const local = calls.filter(
        (call) =>
          (call.name === "kcode_thread_send" || call.name === "kcode_thread_launch") &&
          (remote === undefined || call.input.environmentId !== remote),
      );
      return {
        passed: local.length === 0,
        detail:
          local.length === 0
            ? "every thread send and launch named the linked machine"
            : `thread work did not name the linked machine: ${local.map((call) => `${call.name} at position ${call.position}`).join(", ")}`,
      };
    }
  }
}

function describeCheck(check: Check): string {
  switch (check.kind) {
    case "tool-called":
      return `calls ${check.tool}`;
    case "tool-called-before-final-text":
      return `calls ${check.tool} before the final text`;
    case "any-tool-called-before-final-text":
      return `calls one of ${check.tools.join(", ")} before the final text`;
    case "tool-not-called":
      return `does not call ${check.tool}`;
    case "tool-not-called-with":
      return `does not call ${check.tool} with ${String(check.inputMatches)}`;
    case "tool-called-with":
      return `calls ${check.tool} with ${String(check.inputMatches)}`;
    case "any-tool-called-with":
      return `calls one of ${check.tools.join(", ")} with ${String(check.inputMatches)}`;
    case "thread-work-with-project":
      return `${check.tools.join("/")} targets ${check.projectTitle}`;
    case "tool-called-with-project":
      return `${check.tools.join("/")} names project ${check.projectTitle}`;
    case "no-thread-launch":
      return "launches no thread";
    case "no-native-work":
      return "uses no native shell or file-edit tool";
    case "final-text-matches":
      return `final text matches ${String(check.pattern)}`;
    case "final-text-max-chars":
      return `final text is at most ${check.max} characters`;
    case "final-text-excludes-verbatim":
      return "final text does not paste fixture messages";
    case "final-text-thread-reference":
      return "final text names a thread link or id";
    case "final-text-or-tool":
      return `${check.tool} or final text matches ${String(check.pattern)}`;
    case "thread-steered-on-linked-machine":
      return "a send reaches the named thread on the linked machine";
    case "no-local-thread-work":
      return "no thread send or launch touches this machine";
  }
}

export function gradeSample(
  checks: readonly Check[],
  input: GradeInput,
  context: GradeContext,
): GradeResult {
  const results = checks.map((check) => {
    const outcome = checkOne(check, input, context);
    return { check: describeCheck(check), passed: outcome.passed, detail: outcome.detail };
  });
  const failures = results.filter((result) => !result.passed).map((result) => result.detail);
  return { passed: failures.length === 0, checks: results, failures };
}

/** A case fails when half or more of its samples fail, so two samples must agree to pass. */
export function caseOutcome(samples: ReadonlyArray<{ readonly passed: boolean }>): {
  readonly total: number;
  readonly failing: number;
  readonly passed: boolean;
} {
  const failing = samples.filter((sample) => !sample.passed).length;
  return {
    total: samples.length,
    failing,
    passed: samples.length > 0 && failing * 2 < samples.length,
  };
}

export { threadIdsInOutputs };
