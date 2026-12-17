import * as NodeAssert from "node:assert/strict";
import type { AgentFeedbackMode, AgentRole } from "@kcode/contracts";
import {
  buildRuntimeInstructions,
  MAESTRO_SETTINGS_OFFER,
  PROJECT_KNOWLEDGE_BLOCK,
} from "@kcode/provider-core/server/runtimeInstructions";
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
        const context = buildCodexAdditionalContext(
          { ...runtime, projectKnowledge: true },
          availability,
        );
        NodeAssert.equal(context.kcode_code_project_knowledge?.value, PROJECT_KNOWLEDGE_BLOCK);

        for (const [key, entry] of Object.entries(context)) {
          // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
          const bytes = Buffer.byteLength(entry.value, "utf8");
          const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
          NodeAssert.ok(
            bytes < limit,
            `${key}: ${bytes} UTF-8 bytes is not under Codex's ${limit}-byte per-entry cap; split the instructions into separate entries to avoid silent truncation`,
          );
        }
      },
    );
  });

  it("sends project knowledge in its own entry, only for ordinary threads with the flag", () => {
    const ordinary = buildCodexAdditionalContext({ model: "gpt-5.4", projectKnowledge: true });
    NodeAssert.equal(ordinary.kcode_code_project_knowledge?.value, PROJECT_KNOWLEDGE_BLOCK);
    NodeAssert.doesNotMatch(ordinary.kcode_code_runtime?.value ?? "", /<project_knowledge>/);
    NodeAssert.ok(
      Buffer.byteLength(ordinary.kcode_code_project_knowledge?.value ?? "", "utf8") <
        CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
    );

    NodeAssert.equal(
      buildCodexAdditionalContext({ model: "gpt-5.4", projectKnowledge: false })
        .kcode_code_project_knowledge,
      undefined,
    );
    NodeAssert.equal(
      buildCodexAdditionalContext({ model: "gpt-5.4" }).kcode_code_project_knowledge,
      undefined,
    );
    for (const agentRole of ["maestro", "suite"] as const) {
      NodeAssert.equal(
        buildCodexAdditionalContext({ model: "gpt-5.4", agentRole, projectKnowledge: true })
          .kcode_code_project_knowledge,
        undefined,
      );
    }
    const maestroOn = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentRole: "maestro",
      projectKnowledge: true,
    });
    NodeAssert.match(
      maestroOn.kcode_code_runtime_knowledge?.value ?? "",
      /project_wiki_search with no project/,
    );
    const maestroOff = buildCodexAdditionalContext({
      model: "gpt-5.4",
      agentRole: "maestro",
      projectKnowledge: false,
    });
    NodeAssert.doesNotMatch(
      maestroOff.kcode_code_runtime_knowledge?.value ?? "",
      /project_wiki_search with no project/,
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
        Buffer.byteLength(entry.value, "utf8") < CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
        `${key} is not under the cap`,
      );
    }
    const joined = entries.map(([, entry]) => entry.value).join("");
    for (const line of lines) NodeAssert.ok(joined.includes(line), `lost line: ${line}`);
  });

  it("keeps every entry under the cap for every coordinator, feedback, advisor, model and instructions combination", () => {
    const roles: ReadonlyArray<AgentRole | undefined> = [undefined, "maestro", "suite"];
    const feedbackModes: ReadonlyArray<AgentFeedbackMode> = ["off", "on-request", "auto"];
    const advisors = [undefined, { displayName: "Claude Fable 5.2", maxUses: 3 }] as const;
    const projectKnowledgeModes = [false, true] as const;
    const longInstructions = "é".repeat(5_000);
    const modelVariants = [
      { label: "standard", model: "gpt-5.4", modelName: "GPT-5.4", reasoningEffort: "high" },
      {
        label: "spark-xhigh",
        model: "gpt-5.3-codex-spark",
        modelName: "GPT-5.3-Codex-Spark",
        reasoningEffort: "xhigh",
      },
    ] as const;
    const probe = buildCodexAdditionalContext({ model: "gpt-5.4", agentInstructions: "x" });
    const probeEntry = probe.kcode_code_agent_instructions;
    NodeAssert.ok(probeEntry !== undefined, "probe agent instructions entry");
    const overhead = Buffer.byteLength(probeEntry.value, "utf8") - 1;
    const instructionVariants: ReadonlyArray<{
      readonly label: string;
      readonly content?: string | undefined;
    }> = [
      { label: "none" },
      ...[3_999, 4_000, 4_001].map((target) => ({
        label: `boundary-${target}`,
        content: "x".repeat(target - overhead),
      })),
    ];
    for (const agentRole of roles) {
      for (const agentFeedback of feedbackModes) {
        for (const advisor of advisors) {
          for (const projectKnowledge of projectKnowledgeModes) {
            for (const maestroInstructions of [undefined, longInstructions]) {
              for (const modelVariant of modelVariants) {
                for (const instructionVariant of instructionVariants) {
                  const label = `role=${agentRole ?? "none"} feedback=${agentFeedback} advisor=${advisor === undefined ? "none" : "set"} projectKnowledge=${projectKnowledge ? "yes" : "no"} longInstructions=${maestroInstructions === undefined ? "no" : "yes"} model=${modelVariant.label} instructions=${instructionVariant.label}`;
                  const context = buildCodexAdditionalContext({
                    model: modelVariant.model,
                    modelName: modelVariant.modelName,
                    reasoningEffort: modelVariant.reasoningEffort,
                    agentFeedback,
                    ...(agentRole === undefined ? {} : { agentRole }),
                    ...(advisor === undefined ? {} : { advisor }),
                    ...(projectKnowledge ? { projectKnowledge: true } : {}),
                    ...(maestroInstructions === undefined ? {} : { maestroInstructions }),
                    ...(instructionVariant.content === undefined
                      ? {}
                      : { agentInstructions: instructionVariant.content }),
                  });
                  for (const [key, entry] of Object.entries(context)) {
                    const bytes = Buffer.byteLength(entry.value, "utf8");
                    NodeAssert.ok(
                      bytes < CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
                      `${label} ${key}: ${bytes} bytes is not under the ${CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES}-byte cap`,
                    );
                  }
                  const coordinator = agentRole !== undefined;
                  if (projectKnowledge && !coordinator) {
                    NodeAssert.equal(
                      context.kcode_code_project_knowledge?.value,
                      PROJECT_KNOWLEDGE_BLOCK,
                      label,
                    );
                  } else {
                    NodeAssert.equal(context.kcode_code_project_knowledge, undefined, label);
                  }
                  const expectedRuntime = buildRuntimeInstructions({
                    harness: "Codex",
                    coordinatorKnowledge: false,
                    projectKnowledge: false,
                    ...(advisor === undefined || coordinator ? {} : { advisor }),
                    model: modelVariant.model,
                    modelName: modelVariant.modelName,
                    reasoningEffort: modelVariant.reasoningEffort,
                    agentFeedback,
                    ...(agentRole === undefined ? {} : { agentRole }),
                  });
                  const personaKey = (key: string): number | null =>
                    key === "kcode_code_runtime"
                      ? 1
                      : /^kcode_code_runtime_(\d+)$/.exec(key) === null
                        ? null
                        : Number(/^kcode_code_runtime_(\d+)$/.exec(key)?.[1]);
                  const personaPieces = Object.entries(context)
                    .filter(([key]) => personaKey(key) !== null)
                    .sort(([left], [right]) => (personaKey(left) ?? 0) - (personaKey(right) ?? 0))
                    .map(([, entry]) => entry.value)
                    .join("");
                  NodeAssert.equal(personaPieces, expectedRuntime, label);
                  const sortedKeys = Object.keys(context).sort();
                  const lastPersonaAt = Math.max(
                    ...sortedKeys.flatMap((key, index) =>
                      personaKey(key) === null ? [] : [index],
                    ),
                  );
                  if (agentRole === undefined) {
                    NodeAssert.equal(context.kcode_code_runtime_knowledge, undefined, label);
                    NodeAssert.equal(context.kcode_code_runtime_advisor, undefined, label);
                  } else {
                    NodeAssert.ok(context.kcode_code_runtime_knowledge !== undefined, label);
                    NodeAssert.ok(
                      lastPersonaAt < sortedKeys.indexOf("kcode_code_runtime_knowledge"),
                      `${label}: persona pieces sort ahead of knowledge`,
                    );
                    NodeAssert.doesNotMatch(
                      context.kcode_code_runtime?.value ?? "",
                      /<suite_knowledge>|<maestro_knowledge>/,
                    );
                    if (advisor === undefined) {
                      NodeAssert.equal(context.kcode_code_runtime_advisor, undefined, label);
                    } else {
                      NodeAssert.ok(context.kcode_code_runtime_advisor !== undefined, label);
                      NodeAssert.ok(
                        lastPersonaAt < sortedKeys.indexOf("kcode_code_runtime_advisor"),
                        `${label}: persona pieces sort ahead of advisor`,
                      );
                      NodeAssert.doesNotMatch(context.kcode_code_runtime?.value ?? "", /<advisor>/);
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  });
});
