import { ProviderDriverKind } from "@kcode/contracts";
import { defineProviderClient } from "@kcode/provider-core/client";

import { AnthropicCompatibleSettings, OpenAICompatibleSettings } from "./settings.ts";

const NEXUS_MODELS = [{ slug: "auto", name: "Nexus Auto" }];

export const openAICompatibleClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("openaiCompatibleApi"),
  label: "OpenAI Compatible",
  settingsSchema: OpenAICompatibleSettings,
  hasDefaultInstance: false,
  presets: [
    {
      id: "fireworks-nexus",
      label: "Fireworks Nexus",
      config: {
        baseUrl: "https://api.fireworks.ai/inference/v1",
        customModels: NEXUS_MODELS,
      },
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#111111", dark: "#F5F5F5" },
    paths: [
      { d: "M7 2H9V7H7Z" },
      { d: "M15 2H17V7H15Z" },
      { d: "M5 7H19V11C19 14.3 16.6 17.3 13 18.3V21H11V18.3C7.4 17.3 5 14.3 5 11V7Z" },
    ],
  },
});

export const anthropicCompatibleClient = defineProviderClient({
  driverKind: ProviderDriverKind.make("anthropicCompatibleApi"),
  label: "Anthropic Compatible",
  settingsSchema: AnthropicCompatibleSettings,
  hasDefaultInstance: false,
  presets: [
    {
      id: "fireworks-nexus",
      label: "Fireworks Nexus",
      config: {
        baseUrl: "https://api.fireworks.ai/inference",
        authHeader: "bearer",
        customModels: NEXUS_MODELS,
      },
    },
  ],
  icon: {
    viewBox: "0 0 24 24",
    fill: { light: "#111111", dark: "#F5F5F5" },
    paths: [
      { d: "M10 4H4V20H10V17.5H6.5V6.5H10Z" },
      { d: "M14 4H20V20H14V17.5H17.5V6.5H14Z" },
      { d: "M13 5H15L11 19H9Z" },
    ],
  },
});
