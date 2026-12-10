import * as NodeAssert from "node:assert/strict";
import type { AgentFeedbackMode, AgentRole } from "@kcode/contracts";
import { MAESTRO_SETTINGS_OFFER } from "@kcode/provider-core/server/runtimeInstructions";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([{ browser: true, device: true }])(
      "keeps every entry within Codex's per-entry cap with tools %j",
      (availability) => {
        const context = buildCodexAdditionalContext(runtime, availability);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes <= limit,
            `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });

  it("sends Maestro's instructions in their own entry", () => {
    const context = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentRole: "maestro",
      maestroInstructions: "Reply in French.",
    });

    NodeAssert.ok(context.kcode_code_maestro_instructions !== undefined);
    NodeAssert.match(context.kcode_code_maestro_instructions?.value ?? "", /Reply in French\./);
    NodeAssert.doesNotMatch(context.kcode_code_runtime?.value ?? "", /Reply in French\./);

    const regular = buildCodexAdditionalContext({
      model: "gpt-5.4",
      maestroInstructions: "Reply in French.",
    });
    NodeAssert.equal(regular.kcode_code_maestro_instructions, undefined);
  });

  it("sends a Suite agent's own block in that same entry, unwrapped", () => {
    const suiteBlock = "<suite>\nGoal: ship the beta.\n</suite>";
    const context = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentRole: "suite",
      maestroInstructions: suiteBlock,
    });

    NodeAssert.equal(context.kcode_code_maestro_instructions?.value, suiteBlock);
    NodeAssert.doesNotMatch(
      context.kcode_code_maestro_instructions?.value ?? "",
      /<user_maestro_instructions>/,
    );
    NodeAssert.doesNotMatch(context.kcode_code_runtime?.value ?? "", /ship the beta/);
    NodeAssert.match(context.kcode_code_runtime?.value ?? "", /<suite_agent>/);

    const regular = buildCodexAdditionalContext({
      model: "gpt-5.4",
      maestroInstructions: suiteBlock,
    });
    NodeAssert.equal(regular.kcode_code_maestro_instructions, undefined);
  });

  it("tells an ordinary Codex thread to ask Maestro for a settings change, and not Maestro", () => {
    const ordinary = buildCodexAdditionalContext({ model: "gpt-5.4" });
    NodeAssert.ok(ordinary.kcode_code_runtime?.value.includes(MAESTRO_SETTINGS_OFFER));

    const maestro = buildCodexAdditionalContext({ model: "gpt-5.4", agentRole: "maestro" });
    NodeAssert.ok(!maestro.kcode_code_runtime?.value.includes(MAESTRO_SETTINGS_OFFER));
  });

  it("sends Agent Instructions in their own entries, and none at defaults", () => {
    const unchecked = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentInstructions: "Always answer in French.",
    });
    NodeAssert.match(
      unchecked.kcode_code_agent_instructions?.value ?? "",
      /^<agent_instructions>\nThe user's Agent Instructions from KCode Settings\. Follow them alongside/,
    );
    NodeAssert.match(
      unchecked.kcode_code_agent_instructions?.value ?? "",
      /Always answer in French\./,
    );
    NodeAssert.doesNotMatch(unchecked.kcode_code_runtime?.value ?? "", /Always answer in French\./);

    const checked = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentInstructions: "Always answer in French.",
      replaceGlobalAgentInstructions: true,
    });
    NodeAssert.match(
      checked.kcode_code_agent_instructions?.value ?? "",
      /^<agent_instructions mode="replace">/,
    );

    const defaults = buildCodexAdditionalContext({ model: "gpt-5.4" });
    NodeAssert.equal(defaults.kcode_code_agent_instructions, undefined);
  });

  it("splits long Agent Instructions so no entry is silently truncated", () => {
    const lines = Array.from({ length: 400 }, (_, index) => `Instruction line ${index}.`);
    const context = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentInstructions: lines.join("\n"),
    });
    const entries = Object.entries(context).filter(([key]) =>
      key.startsWith("kcode_code_agent_instructions"),
    );
    NodeAssert.ok(entries.length > 1, `expected more than one entry, got ${entries.length}`);
    for (const [key, entry] of entries) {
      NodeAssert.ok(
        Buffer.byteLength(entry.value, "utf8") <= CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} exceeds the cap`,
      );
    }
    const joined = entries.map(([, entry]) => entry.value).join("");
    for (const line of lines) NodeAssert.ok(joined.includes(line), `lost line: ${line}`);
  });

  it("keeps every entry under the cap for every coordinator, feedback, advisor and long-instructions combination", () => {
    const roles: ReadonlyArray<AgentRole | undefined> = [undefined, "maestro", "suite"];
    const feedbackModes: ReadonlyArray<AgentFeedbackMode> = ["off", "on-request", "auto"];
    const advisors = [undefined, { displayName: "Claude Fable 5.2", maxUses: 3 }] as const;
    const longInstructions = "é".repeat(5_000);
    for (const agentRole of roles) {
      for (const agentFeedback of feedbackModes) {
        for (const advisor of advisors) {
          for (const maestroInstructions of [undefined, longInstructions]) {
            const label = `role=${agentRole ?? "none"} feedback=${agentFeedback} advisor=${advisor === undefined ? "none" : "set"} longInstructions=${maestroInstructions === undefined ? "no" : "yes"}`;
            const context = buildCodexAdditionalContext({
              model: "gpt-5.4",
              modelName: "GPT-5.4",
              reasoningEffort: "high",
              agentFeedback,
              ...(agentRole === undefined ? {} : { agentRole }),
              ...(advisor === undefined ? {} : { advisor }),
              ...(maestroInstructions === undefined ? {} : { maestroInstructions }),
            });
            for (const [key, entry] of Object.entries(context)) {
              const bytes = Buffer.byteLength(entry.value, "utf8");
              NodeAssert.ok(
                bytes < CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
                `${label} ${key}: ${bytes} bytes is not under the ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}-byte cap`,
              );
            }
            if (agentRole === undefined) {
              NodeAssert.equal(context.kcode_code_runtime_knowledge, undefined, label);
              NodeAssert.equal(context.kcode_code_runtime_advisor, undefined, label);
            } else {
              NodeAssert.ok(context.kcode_code_runtime_knowledge !== undefined, label);
              NodeAssert.doesNotMatch(
                context.kcode_code_runtime?.value ?? "",
                /<suite_knowledge>|<maestro_knowledge>/,
              );
              if (advisor === undefined) {
                NodeAssert.equal(context.kcode_code_runtime_advisor, undefined, label);
              } else {
                NodeAssert.ok(context.kcode_code_runtime_advisor !== undefined, label);
                NodeAssert.doesNotMatch(context.kcode_code_runtime?.value ?? "", /<advisor>/);
              }
            }
          }
        }
      }
    }
  });
});
