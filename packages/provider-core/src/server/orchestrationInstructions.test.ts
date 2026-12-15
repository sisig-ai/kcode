import { assert, describe, it } from "@effect/vitest";

import {
  KCODE_DEVICE_TOOL_INSTRUCTIONS,
  KCODE_ORCHESTRATION_INSTRUCTIONS,
  kcodeAcpPromptWithInstructions,
  kcodeOrchestrationPrompt,
  kcodeOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("KCode device instructions", () => {
  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(kcodeOrchestrationSystemPrompt(true, true), KCODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(kcodeOrchestrationSystemPrompt(true, false), "## KCode devices");
    assert.isUndefined(kcodeOrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      kcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasKCodeMcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), KCODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## KCode devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      kcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasKCodeMcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), KCODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), KCODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      kcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasKCodeMcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), KCODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasKCodeMcp: true, hasDeviceTools: false } as const;
    const withDevices = kcodeAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    assert.include(withDevices, KCODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      kcodeAcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(kcodeAcpPromptWithInstructions({ prompt: "Hi.", state }), "## KCode devices");
    const withProxy = kcodeAcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(kcodeAcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});
