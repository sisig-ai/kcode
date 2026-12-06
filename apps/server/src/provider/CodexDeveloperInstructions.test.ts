import * as NodeAssert from "node:assert/strict";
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
});
