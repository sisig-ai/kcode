import { ProviderInstanceId, type ModelSelection } from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { ModelOption } from "../../lib/modelOptions";
import {
  suiteBackgroundModelOptions,
  suiteBackgroundModelSelection,
} from "./suiteBackgroundModelOptions";

const INSTANCE = ProviderInstanceId.make("codex");
const OTHER_INSTANCE = ProviderInstanceId.make("claude");

function modelOption(instanceId: typeof INSTANCE, model: string): ModelOption {
  return {
    key: `${instanceId}:${model}`,
    slug: model,
    label: model,
    subtitle: "",
    providerKey: instanceId,
    providerLabel: instanceId,
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: null,
    selection: { instanceId, model } satisfies ModelSelection,
  };
}

const options = [
  modelOption(INSTANCE, "gpt-5"),
  modelOption(OTHER_INSTANCE, "opus"),
  modelOption(INSTANCE, "gpt-5-mini"),
];

describe("suite background model options", () => {
  it("keeps only the Suite chat's provider instance", () => {
    expect(
      suiteBackgroundModelOptions(options, INSTANCE).map((option) => option.selection),
    ).toEqual([
      { instanceId: INSTANCE, model: "gpt-5" },
      { instanceId: INSTANCE, model: "gpt-5-mini" },
    ]);
  });

  it("maps the default row to no background model", () => {
    expect(suiteBackgroundModelSelection(null)).toBeNull();
  });

  it("maps a picked model to its selection", () => {
    expect(suiteBackgroundModelSelection(modelOption(OTHER_INSTANCE, "opus"))).toEqual({
      instanceId: OTHER_INSTANCE,
      model: "opus",
    });
  });
});
