import { assert, describe, it } from "@effect/vitest";

import {
  KCODE_DEVICE_TOOL_INSTRUCTIONS,
  KCODE_ORCHESTRATION_INSTRUCTIONS,
  KCodeOrchestrationSections,
  kcodeAcpPromptWithInstructions,
  kcodeOrchestrationPrompt,
  kcodeOrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("KCode parallel-work guidance", () => {
  it("keeps core routing and the section cap in both subagent states, with tool_batch guidance", () => {
    for (const nativeSubagents of [true, false]) {
      const sections = KCodeOrchestrationSections(nativeSubagents);
      const joined = sections.join("\n\n");
      // Core routing anchors: native-vs-delegate choice plus the capabilities call.
      assert.include(joined, "`delegate_task`");
      assert.include(joined, "`orchestrator_capabilities` once per thread");
      // Independent work batches; dependent work stays sequential.
      assert.include(joined, "Batch independent work");
      assert.include(joined, "native multi-file reads/edits where supported");
      assert.include(joined, "searches across sources");
      assert.include(joined, "agent dispatches");
      assert.include(joined, "Keep dependent calls sequential");
      assert.include(joined, "full-access/default");
      assert.include(joined, "prefer `tool_batch` with bare tool names for eligible KCode calls");
      assert.include(joined, "distinct stable `clientRequestId`");
      assert.include(joined, "reuse it only on retry");
      for (const section of sections) {
        assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
      }
    }
    const withProxy = kcodeAcpPromptWithInstructions({
      prompt: "Batch some searches.",
      state: {
        interactionMode: "default",
        hasKCodeMcp: true,
        hasDeviceTools: false,
        toolExposure: "deferred-proxy",
      },
    });
    assert.include(withProxy, "`tool_batch` are declared directly");
    assert.include(withProxy, "eligible independent calls may use `tool_batch` instead");
  });
});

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
