import { isCoordinatorRole, type AgentFeedbackMode } from "@kcode/contracts";
import type { ProviderAdapterRuntimePolicy } from "@kcode/provider-core/server/ProviderAdapter";
import {
  KCODE_BROWSER_TOOL_INSTRUCTIONS,
  KCODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  KCodeOrchestrationSections,
} from "@kcode/provider-core/server/orchestrationInstructions";
import {
  buildAgentInstructionsBlock,
  buildCoordinatorUserInstructions,
  buildRuntimeInstructions,
  buildWorkspaceInstructions,
} from "@kcode/provider-core/server/runtimeInstructions";
import * as HostProcess from "@kcode/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Result from "effect/Result";

import type { McpToolStatus } from "./mcp/session.ts";
import { isReadOnlySandbox } from "./tools/policy.ts";

const INSTRUCTIONS_MAX_BYTES = 32 * 1024;
const textEncoder = new TextEncoder();

const truncateToBytes = (text: string, maxBytes: number): string => {
  if (textEncoder.encode(text).length <= maxBytes) return text;
  const suffix = "\n\n[Project instructions truncated.]";
  const budget = Math.max(0, maxBytes - textEncoder.encode(suffix).length);
  let result = "";
  let bytes = 0;
  for (const character of text) {
    const size = textEncoder.encode(character).length;
    if (bytes + size > budget) break;
    result += character;
    bytes += size;
  }
  return `${result}${suffix}`;
};

const readOptionalFile = (
  fileSystem: FileSystem.FileSystem,
  target: string,
): Effect.Effect<string | undefined> =>
  Effect.result(fileSystem.readFileString(target)).pipe(
    Effect.map((result) => (Result.isSuccess(result) ? result.success : undefined)),
  );

const readProjectInstructions = Effect.fnUntraced(function* (
  cwd: string,
): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const agentsPath = path.join(cwd, "AGENTS.md");
  const followInclude = Effect.fnUntraced(function* (
    text: string,
  ): Effect.fn.Return<string | undefined, never, FileSystem.FileSystem> {
    if (text.trim() !== "@AGENTS.md") return text;
    const included = yield* readOptionalFile(fileSystem, agentsPath);
    if (included === undefined || included.trim() === "@AGENTS.md") return undefined;
    return included;
  });
  const agents = yield* readOptionalFile(fileSystem, agentsPath);
  if (agents !== undefined) {
    const content = yield* followInclude(agents);
    return content === undefined ? undefined : truncateToBytes(content, INSTRUCTIONS_MAX_BYTES);
  }
  const claude = yield* readOptionalFile(fileSystem, path.join(cwd, "CLAUDE.md"));
  if (claude === undefined) return undefined;
  const content = yield* followInclude(claude);
  return content === undefined ? undefined : truncateToBytes(content, INSTRUCTIONS_MAX_BYTES);
});

export interface DirectApiInstructionsInput {
  readonly cwd: string;
  readonly runtimePolicy: ProviderAdapterRuntimePolicy;
  readonly providerLabel: string;
  readonly model?: string;
  readonly platform?: NodeJS.Platform;
  readonly date?: string;
  readonly tools: ReadonlyArray<string>;
  readonly mcp?: McpToolStatus;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly effort?: string;
}

const KCODE_TOOL_PREFIX_NOTE =
  "KCode's tools are named `mcp__kcode__<tool>`, and the KCode instructions leave out that prefix. Only a core set is listed; find others with `mcp__kcode__tool_search`, after which they are listed and callable.";
const KCODE_UNREACHABLE_NOTE =
  "KCode's own tools could not be reached in this turn, so say so to the user and do not claim any action.";

const formatToolNames = (names: ReadonlyArray<string>): string => {
  const last = names.at(-1)!;
  return names.length === 1 ? last : `${names.slice(0, -1).join(", ")} and ${last}`;
};

const toolsSection = (offered: ReadonlyArray<string>): string => {
  const available = new Set(offered);
  const has = (name: string) => available.has(name);
  const editTools = ["edit_file", "write_file"].filter(has);
  const shell = has("shell");
  const preferred = ["read_file", "list_files", "edit_file", "write_file"].filter(has);
  const findTools = ["search_files", "list_files"].filter(has);
  const lines: Array<string> = [];
  if (preferred.length > 0) {
    if (shell) {
      lines.push(`- Prefer ${formatToolNames(preferred)} over shell commands.`);
    } else if (editTools.length > 0) {
      lines.push(`- Use ${formatToolNames(preferred)} to inspect and change files.`);
    } else {
      lines.push(`- Use ${formatToolNames(preferred)} to inspect files.`);
    }
  }
  if (has("read_file") && editTools.length > 0) {
    lines.push("- Read a file before you edit it.");
  }
  if (has("write_file") && has("edit_file")) {
    lines.push(
      "- Write a large file in parts: create a short skeleton with write_file that has unique placeholder markers, then replace one marker per edit_file call. One reply has an output limit, and a tool call cut off by it does not run.",
    );
  }
  if (findTools.length > 0) {
    lines.push(
      shell
        ? `- Use ${findTools.join(" or ")} to find files instead of shell commands.`
        : `- Use ${findTools.join(" or ")} to find files.`,
    );
  }
  if (shell && editTools.length > 0) {
    lines.push("- Run tests after you change code.");
  }
  return ["## Tools", ...lines].join("\n");
};

const howToWorkSection = (offered: ReadonlyArray<string>): string | undefined => {
  if (offered.length === 0) return undefined;
  const available = new Set(offered);
  const has = (name: string) => available.has(name);
  const editTools = ["edit_file", "write_file"].filter(has);
  const webTools = ["web_search", "web_fetch"].filter(has);
  const callKinds: Array<string> = [];
  if (["read_file", "list_files", "search_files", "edit_file", "write_file"].some(has)) {
    callKinds.push("reads");
  }
  if (has("search_files") || has("web_search")) callKinds.push("searches");
  if (webTools.length > 0) callKinds.push("fetches");
  const kinds = callKinds.length === 0 ? "" : ` (${callKinds.join(", ")})`;
  const shellClause = has("shell") ? " Chain related shell commands in one call." : "";
  const lines: Array<string> = [
    `- Put independent calls${kinds} in one reply; they run together. Do not make them one at a time.${shellClause}`,
  ];
  if (webTools.length > 0) {
    lines.push(
      `- Use ${formatToolNames(webTools.map((name) => `\`${name}\``))} for facts, docs and references outside the workspace. Do not clone or download an external repository to look something up. One or two searches, then fetch the best pages together.`,
    );
  }
  lines.push(
    `- Time-box research: about 10 steps of looking things up are enough before the first version of most results. Write it then, and correct doubtful details afterwards.${webTools.length > 0 ? " Do not read a project's source code to confirm what its documentation already says." : ""} Name what you could not confirm.`,
  );
  if (editTools.length > 0) {
    lines.push(
      "- Start writing early and improve in place. Do not read a file again that you just wrote or read.",
    );
  }
  lines.push(
    "- Check the result once, fix what is wrong, then stop with a short final answer. Do not build test scripts for small visual details.",
  );
  return ["## How to work", ...lines].join("\n");
};

export const buildDirectApiInstructions = Effect.fn("DirectApiInstructions.build")(function* (
  input: DirectApiInstructionsInput,
): Effect.fn.Return<string, never, FileSystem.FileSystem | Path.Path> {
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const date = input.date ?? DateTime.formatIsoDateUtc(yield* DateTime.now);
  const coordinator = isCoordinatorRole(input.runtimePolicy.agentRole);
  const planning = input.runtimePolicy.interactionMode === "plan";
  const planToolAvailable = planning && !coordinator && !isReadOnlySandbox(input.runtimePolicy);
  const projectInstructions = yield* readProjectInstructions(input.cwd);

  const sections: Array<string> = [];
  sections.push(
    `You are a coding assistant working in KCode through the ${input.providerLabel} provider. KCode runs the agent loop and calls the model API; there is no separate CLI agent.`,
  );
  sections.push(
    [
      "## Environment",
      `- Working directory: ${input.cwd}`,
      `- Platform: ${platform}`,
      `- Date: ${date} (UTC)`,
      ...(input.model === undefined ? [] : [`- Model: ${input.model}`]),
    ].join("\n"),
  );
  const howToWork = howToWorkSection(input.tools);
  if (howToWork !== undefined) sections.push(howToWork);
  sections.push(toolsSection(input.tools));
  if (planning) {
    sections.push(
      [
        "## Plan mode",
        "You are in plan mode. Investigate with read-only actions and do not edit files or run commands.",
        planToolAvailable
          ? "When the requirements are clear, call propose_plan with the complete implementation plan and do not start implementing it."
          : "When the requirements are clear, present a concrete implementation plan in your reply and do not start implementing it.",
      ].join("\n"),
    );
  }
  const mcp = input.mcp;
  if (mcp?.kcode === true) {
    if (!coordinator) sections.push(...KCodeOrchestrationSections(false));
    if (mcp.browser) sections.push(KCODE_BROWSER_TOOL_INSTRUCTIONS.trim());
    if (mcp.device) sections.push(KCODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH);
    sections.push(KCODE_TOOL_PREFIX_NOTE);
  } else if (coordinator) {
    sections.push(KCODE_UNREACHABLE_NOTE);
  }
  if (mcp !== undefined && mcp.failedServers.length > 0) {
    sections.push(
      `These MCP servers are not reachable in this turn: ${mcp.failedServers.join(", ")}.`,
    );
  }
  if (projectInstructions !== undefined && projectInstructions.trim().length > 0) {
    sections.push(
      `<project_instructions>\nInstructions from this project's root instruction file. Follow them alongside the instructions above.\n\n${projectInstructions}\n</project_instructions>`,
    );
  }
  if (mcp?.kcode === true) {
    sections.push(
      buildRuntimeInstructions({
        harness: input.providerLabel,
        runtimePolicy: input.runtimePolicy,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.effort === undefined ? {} : { reasoningEffort: input.effort }),
        ...(input.agentFeedback === undefined ? {} : { agentFeedback: input.agentFeedback }),
      }),
    );
  } else {
    const workspace = buildWorkspaceInstructions(input.runtimePolicy);
    if (workspace.length > 0) sections.push(workspace);
    const standing = buildCoordinatorUserInstructions(
      input.runtimePolicy.agentRole,
      input.runtimePolicy.maestroInstructions,
    );
    if (standing.length > 0) sections.push(standing);
    const agentInstructions = buildAgentInstructionsBlock({
      content: input.runtimePolicy.agentInstructions,
      replaceGlobal: input.runtimePolicy.replaceGlobalAgentInstructions === true,
      globalFileSkipped: false,
    });
    if (agentInstructions.length > 0) sections.push(agentInstructions);
  }
  return sections.join("\n\n");
});
