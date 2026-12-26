import { isCoordinatorRole } from "@kcode/contracts";
import type { ToolDecision, ToolPolicyInput } from "../types.ts";

export const TOOL_NAMES = [
  "read_file",
  "list_files",
  "search_files",
  "edit_file",
  "write_file",
  "shell",
  "web_fetch",
  "web_search",
  "propose_plan",
] as const;
export type ToolName = (typeof TOOL_NAMES)[number];

const READ_TOOLS: ReadonlySet<ToolName> = new Set(["read_file", "list_files", "search_files"]);
const EDIT_TOOLS: ReadonlySet<ToolName> = new Set(["edit_file", "write_file"]);
const ROUTINE_COMMANDS: ReadonlySet<string> = new Set([
  "ls",
  "pwd",
  "cat",
  "head",
  "tail",
  "wc",
  "grep",
]);
const ROUTINE_COMMAND_PATTERN = /^[A-Za-z0-9 _./=,:@%+-]+$/;
const ENV_ASSIGNMENT_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=/;
const ROUTINE_FLAG_PATTERN = /^-[A-Za-z0-9]+$/;
const UNSAFE_ROUTINE_FLAG_LETTERS = /[RfFL]/;

export interface ToolDecisionOptions {
  readonly commandRoutine?: boolean;
  readonly insideGitDir?: boolean;
  readonly webHost?: string;
  readonly webQuery?: string;
}

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function isReadOnlySandbox(policy: Pick<ToolPolicyInput, "sandboxPolicy">): boolean {
  return unknownRecord(policy.sandboxPolicy)?.type === "readOnly";
}

function restrictedPolicy(policy: ToolPolicyInput): boolean {
  return isCoordinatorRole(policy.agentRole) || isReadOnlySandbox(policy);
}

export function availableTools(policy: ToolPolicyInput): ReadonlySet<ToolName> {
  if (restrictedPolicy(policy)) return new Set(READ_TOOLS);
  if (policy.interactionMode === "plan") {
    return new Set([...READ_TOOLS, "propose_plan", "web_fetch", "web_search"]);
  }
  return new Set([...READ_TOOLS, "edit_file", "write_file", "shell", "web_fetch", "web_search"]);
}

function deny(reason: string): ToolDecision {
  return { type: "deny", reason };
}

function ask(kind: "command" | "file-change" | "permission", prompt: string): ToolDecision {
  return { type: "ask", kind, prompt };
}

function denyUnavailable(tool: ToolName, policy: ToolPolicyInput): ToolDecision {
  if (isCoordinatorRole(policy.agentRole)) {
    return deny(`${tool} is not available to coordinator threads.`);
  }
  if (isReadOnlySandbox(policy)) {
    return deny(`${tool} is not available in a read-only sandbox.`);
  }
  if (policy.interactionMode === "plan") {
    return deny(`${tool} is not available in plan mode.`);
  }
  return deny(`${tool} is not available in this mode.`);
}

export function decide(
  tool: ToolName,
  policy: ToolPolicyInput,
  options: ToolDecisionOptions = {},
): ToolDecision {
  if (!availableTools(policy).has(tool)) return denyUnavailable(tool, policy);

  if (READ_TOOLS.has(tool) || tool === "propose_plan") return { type: "run" };

  if (EDIT_TOOLS.has(tool)) {
    switch (policy.runtimeMode) {
      case "approval-required":
        return ask("file-change", `Allow ${tool} to change a file?`);
      case "auto-accept-edits":
      case "auto":
        return options.insideGitDir
          ? ask("file-change", `Allow ${tool} to change a file inside a .git directory?`)
          : { type: "run" };
      case "full-access":
        return { type: "run" };
      default:
        return ask("file-change", `Allow ${tool} to change a file?`);
    }
  }

  if (tool === "shell") {
    switch (policy.runtimeMode) {
      case "approval-required":
      case "auto-accept-edits":
        return ask("command", "Allow this shell command to run?");
      case "auto":
        return options.commandRoutine
          ? { type: "run" }
          : ask("command", "Allow this shell command to run?");
      case "full-access":
        return { type: "run" };
      default:
        return ask("command", "Allow this shell command to run?");
    }
  }

  if (tool === "web_fetch" || tool === "web_search") {
    const prompt =
      tool === "web_fetch"
        ? `Allow web_fetch to fetch from ${options.webHost ?? "this host"}?`
        : `Allow web_search to search for ${JSON.stringify(options.webQuery ?? "")}?`;
    switch (policy.runtimeMode) {
      case "full-access":
      case "auto":
        return { type: "run" };
      case "approval-required":
      case "auto-accept-edits":
        return ask("permission", prompt);
      default:
        return ask("permission", prompt);
    }
  }

  return deny(`Unknown tool: ${String(tool)}.`);
}

function isUnsafeShellArgument(argument: string): boolean {
  if (argument.startsWith("-")) {
    if (!ROUTINE_FLAG_PATTERN.test(argument)) return true;
    return UNSAFE_ROUTINE_FLAG_LETTERS.test(argument.slice(1));
  }
  if (argument.startsWith("/") || argument.startsWith("~")) return true;
  if (/^[A-Za-z]:[\\/]/.test(argument) || argument.startsWith("\\\\")) return true;
  const segments = argument.split(/[\\/]/);
  if (segments.includes("..")) return true;
  return false;
}

/** Lexical half of the auto-mode routine command check; path containment runs in the shell tool. */
export function isRoutineShellCommand(command: string): boolean {
  if (command.length === 0 || /[\r\n\t]/.test(command)) return false;
  if (!ROUTINE_COMMAND_PATTERN.test(command)) return false;
  if (ENV_ASSIGNMENT_PREFIX.test(command)) return false;
  const argv = command.trim().split(/ +/);
  const executable = argv[0];
  if (executable === undefined || executable.length === 0 || !ROUTINE_COMMANDS.has(executable)) {
    return false;
  }
  return argv.slice(1).every((argument) => !isUnsafeShellArgument(argument));
}
