import type { AgentFeedbackMode, AgentRole } from "@kcode/contracts";
import type { V2TurnStartParams__AdditionalContextEntry } from "effect-codex-app-server/schema";
import {
  buildCoordinatorUserInstructions,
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
}

/** Keep this outside collaboration mode; model-catalog mode text overrides client developer_instructions. */
export function buildCodexAdditionalContext(
  runtime: CodexRuntimeInfo,
  toolsAvailable: boolean | KCodeToolAvailability = true,
): Record<string, V2TurnStartParams__AdditionalContextEntry> {
  const availability = normalizeAvailability(toolsAvailable);
  const tools = toolInstructions(availability);
  const { maestroInstructions: rawMaestroInstructions, ...runtimeInfo } = runtime;
  const maestroInstructions = buildCoordinatorUserInstructions(
    runtime.agentRole,
    rawMaestroInstructions,
  );
  // Split values to fit per-entry caps; number keys because Codex emits them in key order.
  return {
    ...Object.fromEntries(
      KCodeOrchestrationSections(availability.nativeSubagents).map((section, index) => [
        `kcode_code_orchestration_${String(index + 1).padStart(2, "0")}`,
        { kind: "application" as const, value: section },
      ]),
    ),
    kcode_code_runtime: {
      kind: "application",
      value: buildRuntimeInstructions({ harness: "Codex", ...runtimeInfo }),
    },
    ...(maestroInstructions === ""
      ? {}
      : {
          kcode_code_maestro_instructions: {
            kind: "application" as const,
            value: maestroInstructions,
          },
        }),
    ...(tools ? { kcode_code_tools: { kind: "application", value: tools } } : {}),
  };
}
