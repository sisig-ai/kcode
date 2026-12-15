import { assert, describe, it } from "@effect/vitest";

import {
  KCODE_BROWSER_TOOL_INSTRUCTIONS,
  KCODE_DEVICE_TOOL_INSTRUCTIONS,
  KCODE_ORCHESTRATION_INSTRUCTIONS,
  kcodeAcpPromptWithInstructions,
  kcodeOrchestrationPrompt,
  kcodeOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("KCode device instructions", () => {
  it.each([
    ["device", "## KCode devices"],
    ["browser", "## KCode browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        kcodeOrchestrationPrompt({
          prompt: "Check the login screen.",
          hasKCodeMcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? KCODE_DEVICE_TOOL_INSTRUCTIONS
          : KCODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        kcodeOrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(kcodeOrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(kcodeOrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, KCODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      kcodeOrchestrationPrompt({
        prompt: "Check the login screen.",
        hasKCodeMcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), KCODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasKCodeMcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = kcodeAcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = kcodeAcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## KCode browser"), hasBrowserTools);
      assert.equal(
        kcodeAcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        kcodeAcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## KCode browser",
      );
    }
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
