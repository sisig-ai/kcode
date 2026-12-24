import { describe, expect, it } from "vite-plus/test";

import {
  activePresetForConfig,
  applyModelIdsText,
  applyPresetConfig,
  baseUrlProblem,
  clearPresetConfig,
  modelIdsTextFromConfig,
  parseModelIds,
  presetForNewDraft,
  resolveWizardNavigation,
} from "./AddProviderInstanceDialog.logic";

const fireworksNexus = {
  id: "fireworks-nexus",
  label: "Fireworks Nexus",
  config: {
    baseUrl: "https://api.fireworks.ai/inference/v1",
    customModels: [{ slug: "auto", name: "Nexus Auto" }],
  },
} as const;

const otherPreset = {
  id: "other",
  label: "Other",
  config: {
    baseUrl: "https://other.test/v1",
    customModels: ["glm-5p3"],
    authHeader: "x-api-key",
  },
} as const;

const apiKey = "fw_TESTKEY000000000000000000";

describe("resolveWizardNavigation", () => {
  const invalidId = { instanceIdError: "Instance ID is required." };

  // regression: #2813 the wizard advanced past an invalid instance id
  it("blocks Next from Identity to Config while the instance id is invalid", () => {
    expect(resolveWizardNavigation(1, 2, 3, invalidId)).toEqual({
      kind: "blocked",
      step: 1,
      error: "Instance ID is required.",
    });
  });
});

describe("direct-API provider drafts", () => {
  it("fills the first preset only for a new or empty draft", () => {
    expect(presetForNewDraft([fireworksNexus, otherPreset], undefined)).toEqual(
      fireworksNexus.config,
    );
    expect(presetForNewDraft([fireworksNexus], {})).toEqual(fireworksNexus.config);
    const typed = { baseUrl: "https://mine.test/v1", apiKey };
    expect(presetForNewDraft([fireworksNexus], typed)).toBe(typed);
    expect(presetForNewDraft([], {})).toEqual({});
  });

  it("applies presets over only the preset fields and keeps a typed key", () => {
    const presets = [
      fireworksNexus,
      otherPreset,
      { id: "anthropic", label: "Anthropic", config: { baseUrl: "https://a.test" } },
    ] as const;
    const config = {
      apiKey,
      baseUrl: "https://custom.test/v1",
      customModels: ["mine"],
      authHeader: "bearer",
      maxSteps: "12",
    };
    expect(applyPresetConfig(config, presets[0], presets)).toEqual({
      apiKey,
      maxSteps: "12",
      baseUrl: "https://api.fireworks.ai/inference/v1",
      customModels: [{ slug: "auto", name: "Nexus Auto" }],
    });
    expect(applyPresetConfig(config, presets[2], presets)).toEqual({
      apiKey,
      maxSteps: "12",
      baseUrl: "https://a.test",
    });
  });

  it("clears preset fields for a custom endpoint and keeps the typed key", () => {
    const config = {
      apiKey,
      baseUrl: "https://api.fireworks.ai/inference/v1",
      customModels: [{ slug: "auto", name: "Nexus Auto" }],
      maxOutputTokens: "4096",
    };
    expect(clearPresetConfig(config, [fireworksNexus, otherPreset])).toEqual({
      apiKey,
      maxOutputTokens: "4096",
    });
    expect(clearPresetConfig({}, [fireworksNexus])).toEqual({});
  });

  it("reports the matching preset and treats an edited endpoint as custom", () => {
    const presets = [fireworksNexus, otherPreset];
    expect(activePresetForConfig(presets, { ...fireworksNexus.config, apiKey })?.id).toBe(
      "fireworks-nexus",
    );
    expect(activePresetForConfig(presets, { baseUrl: "https://custom.test/v1" })).toBeNull();
    expect(activePresetForConfig([], {})).toBeNull();
  });
});

describe("base URL validation", () => {
  it.each([
    ["", "required"],
    ["   ", "required"],
    [undefined, "required"],
    ["not a url", "invalid"],
    ["ftp://api.fireworks.ai", "invalid"],
    ["api.fireworks.ai", "invalid"],
    ["http://localhost:8080/v1", null],
    [" https://api.fireworks.ai/inference/v1 ", null],
  ])("classifies %j as %j", (value, expected) => {
    expect(baseUrlProblem(value)).toBe(expected);
  });
});

describe("model IDs input", () => {
  it.each([
    ["", []],
    ["auto", ["auto"]],
    ["auto, glm-5p3", ["auto", "glm-5p3"]],
    ["auto\nglm-5p3\n\nauto", ["auto", "glm-5p3"]],
    [" , glm-5p3 , ", ["glm-5p3"]],
  ])("parses %j", (text, expected) => {
    expect(parseModelIds(text)).toEqual(expected);
  });

  it("reads and writes customModels in the CustomModelSetting shape", () => {
    const config = {
      baseUrl: "https://api.fireworks.ai/inference/v1",
      customModels: [{ slug: "auto", name: "Nexus Auto" }],
    };
    expect(modelIdsTextFromConfig(config)).toBe("auto");

    const edited = applyModelIdsText(config, "auto, glm-5p3\nauto");
    expect(edited).toEqual({
      baseUrl: "https://api.fireworks.ai/inference/v1",
      customModels: [{ slug: "auto", name: "Nexus Auto" }, "glm-5p3"],
    });
    expect(applyModelIdsText(edited, "glm-5p3")).toEqual({
      baseUrl: "https://api.fireworks.ai/inference/v1",
      customModels: ["glm-5p3"],
    });
    expect(applyModelIdsText(edited, "")).toEqual({
      baseUrl: "https://api.fireworks.ai/inference/v1",
    });
  });
});
