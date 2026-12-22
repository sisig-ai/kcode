import { isCoordinatorRole, type AgentFeedbackMode, type AgentRole } from "@kcode/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import type { ProviderAdapterRuntimePolicy } from "@kcode/provider-core/server/ProviderAdapter";
import {
  buildAdvisorBlock,
  buildAgentInstructionsBlock,
  buildCoordinatorKnowledgeBlock,
  buildCoordinatorUserInstructions,
  buildProjectKnowledgeBlock,
  buildRuntimeInstructions,
} from "@kcode/provider-core/server/runtimeInstructions";

import {
  KCODE_BROWSER_TOOL_INSTRUCTIONS,
  KCODE_DEVICE_TOOL_INSTRUCTIONS,
  KCodeOrchestrationSections,
} from "@kcode/provider-core/server/orchestrationInstructions";

/** Codex silently truncates additionalContext values over 1,000 tokens, counted as UTF-8 bytes / 4. */
export const CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES = 4_000;

export interface KCodeToolAvailability {
  readonly browser: boolean;
  readonly device: boolean;
  readonly nativeSubagents?: boolean;
  readonly homeWidgets?: boolean;
}

const normalizeAvailability = (
  availability: boolean | KCodeToolAvailability,
): KCodeToolAvailability =>
  typeof availability === "boolean" ? { browser: availability, device: false } : availability;

/** Instructions for unavailable tools would steer the model away from its remaining automation. */
const toolInstructions = (tools: KCodeToolAvailability): string =>
  [
    tools.browser ? KCODE_BROWSER_TOOL_INSTRUCTIONS : "",
    tools.device ? KCODE_DEVICE_TOOL_INSTRUCTIONS : "",
  ]
    .filter(Boolean)
    .join("\n\n");

export interface CodexRuntimeInfo {
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model: string;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** Coordinator threads get their persona; Codex's sandbox is forced read-only separately. */
  readonly agentRole?: AgentRole | undefined;
  /** Its own entry: inside the runtime entry it would lose text to Codex's 4 KB cap. */
  readonly maestroInstructions?: string | undefined;
  /** The user's Agent Instructions; its own entries, split to stay under Codex's cap. */
  readonly agentInstructions?: string | undefined;
  readonly replaceGlobalAgentInstructions?: boolean | undefined;
  /** The thread's advisor guidance, when one resolves active. */
  readonly advisor?: ProviderAdapterRuntimePolicy["advisor"];
  /** This project shares standing knowledge through the project_* tools. */
  readonly projectKnowledge?: boolean | undefined;
}

/**
 * Codex silently truncates an entry over its cap, so a long value continues in further entries.
 * Cuts at a line break when one fits, and the first piece keeps the plain key.
 */
function splitAcrossEntries(
  key: string,
  text: string,
): ReadonlyArray<readonly [string, V2TurnStartParams__AdditionalContextEntry]> {
  const maxBytes = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES - 1;
  if (byteLength(text) <= maxBytes) return [[key, entry(text)]];
  const pieces: Array<string> = [];
  let rest = text;
  while (rest !== "") {
    if (byteLength(rest) <= maxBytes) {
      pieces.push(rest);
      break;
    }
    let bytes = 0;
    let cut = 0;
    let lastLineBreak = -1;
    for (const character of rest) {
      const size = byteLength(character);
      if (bytes + size > maxBytes) break;
      bytes += size;
      cut += character.length;
      if (character === "\n") lastLineBreak = cut;
    }
    const end = lastLineBreak > 0 ? lastLineBreak : cut;
    pieces.push(rest.slice(0, end));
    rest = rest.slice(end);
  }
  return pieces.map((piece, index) => [index === 0 ? key : `${key}_${index + 1}`, entry(piece)]);
}

const entry = (value: string): V2TurnStartParams__AdditionalContextEntry => ({
  kind: "application",
  value,
});

/**
 * The user's Agent Instructions as their own Codex context entries. Separate from
 * {@link buildCodexAdditionalContext} because they reach the model even without KCode's MCP tools.
 */
export function buildCodexAgentInstructionsContext(runtime: {
  readonly agentInstructions?: string | undefined;
  readonly replaceGlobalAgentInstructions?: boolean | undefined;
}): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const agentInstructions = buildAgentInstructionsBlock({
    content: runtime.agentInstructions,
    replaceGlobal: runtime.replaceGlobalAgentInstructions === true,
    // Codex has no way to stop loading the user-global AGENTS.md, so the block says to ignore it.
    globalFileSkipped: false,
    globalFileHint:
      'Codex puts that file first in its AGENTS.md instructions: when the line "--- project-doc ---" is there, everything above it is the user-global file.',
  });
  return agentInstructions === ""
    ? {}
    : Object.fromEntries(splitAcrossEntries("kcode_code_agent_instructions", agentInstructions));
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | KCodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  const {
    maestroInstructions: rawMaestroInstructions,
    agentInstructions: rawAgentInstructions,
    replaceGlobalAgentInstructions,
    advisor,
    projectKnowledge: rawProjectKnowledge,
    ...runtimeInfo
  } = runtime;
  const maestroInstructions = buildCoordinatorUserInstructions(
    runtime.agentRole,
    rawMaestroInstructions,
  );
  const coordinator = isCoordinatorRole(runtime.agentRole);
  const knowledge = buildCoordinatorKnowledgeBlock(
    runtime.agentRole,
    runtime.projectKnowledge === true,
  );
  const projectKnowledge = buildProjectKnowledgeBlock({
    ...(runtime.agentRole === undefined ? {} : { agentRole: runtime.agentRole }),
    ...(rawProjectKnowledge === undefined ? {} : { projectKnowledge: rawProjectKnowledge }),
  });
  // A coordinator's persona entry is already near the cap, so its advisor guidance goes beside it.
  const advisorBlock = coordinator && advisor !== undefined ? buildAdvisorBlock(advisor) : "";
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      KCodeOrchestrationSections(availability.nativeSubagents, {
        themeRouting: true,
        widgetRouting: availability.homeWidgets === true,
      }).map((section, index) => [
        `kcode_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        entry(section),
      ]),
    ),
    ...Object.fromEntries(
      splitAcrossEntries(
        "kcode_code_runtime",
        buildRuntimeInstructions({
          harness: "Codex",
          coordinatorKnowledge: false,
          projectKnowledge: false,
          ...(advisor === undefined || coordinator ? {} : { advisor }),
          ...runtimeInfo,
        }),
      ),
    ),
    ...(advisorBlock === ""
      ? {}
      : {
          kcode_code_runtime_advisor: entry(advisorBlock),
        }),
    ...(knowledge === ""
      ? {}
      : {
          kcode_code_runtime_knowledge: entry(knowledge),
        }),
    ...(projectKnowledge === ""
      ? {}
      : {
          kcode_code_project_knowledge: entry(projectKnowledge),
        }),
    ...(maestroInstructions === ""
      ? {}
      : {
          kcode_code_maestro_instructions: entry(maestroInstructions),
        }),
    ...buildCodexAgentInstructionsContext({
      ...(rawAgentInstructions === undefined ? {} : { agentInstructions: rawAgentInstructions }),
      ...(replaceGlobalAgentInstructions === undefined ? {} : { replaceGlobalAgentInstructions }),
    }),
    ...(tools ? { kcode_code_tools: entry(tools) } : {}),
  };
}

const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;
