import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import { ProviderInstanceId, type ProviderOptionSelection } from "@kcode/contracts";
import { getProviderOptionDescriptors } from "@kcode/shared/model";

import type { ModelOption } from "../../lib/modelOptions";
import type { MessageResolver } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { modelOptionMemoryAtom } from "../../state/use-composer-drafts";
import {
  rememberModelOptions,
  withRememberedModelOptions,
} from "../../state/use-model-option-memory";
import {
  advisorModelSections,
  advisorStateLabel,
  canCommitPendingModel,
  modelMatchesCatalogQuery,
  pendingModelAfterPress,
} from "./thread-settings-sheet-state";

function modelOption(
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> = [],
): ModelOption {
  return {
    key: `codex:${model}`,
    slug: model,
    label: model,
    subtitle: "",
    providerKey: "codex",
    providerLabel: "Codex",
    providerDriver: "codex",
    isDefault: false,
    isLegacy: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "effort",
          label: "Reasoning",
          type: "select",
          options: [
            { id: "medium", label: "Medium", isDefault: true },
            { id: "high", label: "High" },
          ],
          currentValue: "medium",
        },
        {
          id: "serviceTier",
          label: "Service Tier",
          type: "select",
          options: [
            { id: "default", label: "Standard", isDefault: true },
            { id: "priority", label: "Fast" },
          ],
          currentValue: "default",
        },
      ],
    },
    selection: {
      instanceId: ProviderInstanceId.make("codex"),
      model,
      options,
    },
  };
}

function providerOption(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly providerLabel: string;
  readonly slug: string;
  readonly label: string;
  readonly isUnavailable?: boolean;
}): ModelOption {
  const base = modelOption(input.slug);
  return {
    ...base,
    key: `${input.instanceId}:${input.slug}`,
    label: input.label,
    providerKey: input.instanceId,
    providerLabel: input.providerLabel,
    providerDriver: input.driver,
    selection: { instanceId: ProviderInstanceId.make(input.instanceId), model: input.slug },
    ...(input.isUnavailable ? { isUnavailable: true } : {}),
  };
}

const claudeGroup = {
  providerKey: "claudeAgent",
  providerLabel: "Claude",
  models: [
    providerOption({
      instanceId: "claudeAgent",
      driver: "claudeAgent",
      providerLabel: "Claude",
      slug: "claude-fable-5-2",
      label: "Claude Fable 5.2",
    }),
  ],
};

const opencodeGroup = {
  providerKey: "opencode",
  providerLabel: "OpenCode",
  models: [
    providerOption({
      instanceId: "opencode",
      driver: "opencode",
      providerLabel: "OpenCode",
      slug: "opencode/claude-fable-5-2",
      label: "Claude Fable 5.2",
    }),
  ],
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  appAtomRegistry.set(modelOptionMemoryAtom, {});
});

describe("thread settings sheet state", () => {
  it("finds a model whose name and query encode the same accent differently", () => {
    const model = { ...modelOption("cafe-pro"), label: "Caf\u00e9 Pro" };
    expect(modelMatchesCatalogQuery({ model, providerLabel: "Pi", query: "Cafe\u0301 Pro" })).toBe(
      true,
    );
  });

  it("previews remembered options before Save when switching models", () => {
    const remembered = [
      { id: "effort", value: "high" },
      { id: "serviceTier", value: "priority" },
    ];
    rememberModelOptions("codex", "gpt-other", remembered);
    const pressed = modelOption("gpt-other");

    const pending = pendingModelAfterPress({
      current: modelOption("gpt-next"),
      pressed,
      pressedIsApplied: false,
      restoreSelection: withRememberedModelOptions,
    });

    expect(pending?.selection).toEqual({ ...pressed.selection, options: remembered });
    const preview = getProviderOptionDescriptors({
      caps: pressed.capabilities!,
      selections: pending?.selection.options,
    });
    expect(preview.map(({ id, currentValue }) => ({ id, value: currentValue }))).toEqual(
      remembered,
    );
    expect(pending?.selection).toEqual(withRememberedModelOptions(pressed.selection));
  });

  it("cannot save a staged model after sign-out removes it from the catalog", () => {
    const pending = modelOption("gemini-native");
    const group = { providerKey: "codex", providerLabel: "Codex", models: [pending] };

    expect(canCommitPendingModel(pending, [group])).toBe(true);
    expect(canCommitPendingModel(pending, [])).toBe(false);
    expect(
      canCommitPendingModel(pending, [
        {
          ...group,
          models: [{ ...pending, isUnavailable: true }],
        },
      ]),
    ).toBe(false);
  });

  it("groups advisor models by provider and drops groups without available models", () => {
    const unavailableGroup = {
      providerKey: "codex",
      providerLabel: "Codex",
      models: [
        providerOption({
          instanceId: "codex",
          driver: "codex",
          providerLabel: "Codex",
          slug: "gpt-5.4",
          label: "GPT-5.4",
          isUnavailable: true,
        }),
      ],
    };
    const sections = advisorModelSections([claudeGroup, unavailableGroup, opencodeGroup]);
    expect(
      sections.map(({ providerKey, providerLabel }) => ({ providerKey, providerLabel })),
    ).toEqual([
      { providerKey: "claudeAgent", providerLabel: "Claude" },
      { providerKey: "opencode", providerLabel: "OpenCode" },
    ]);
    expect(sections[0]?.models[0]?.selection.instanceId).toBe(
      ProviderInstanceId.make("claudeAgent"),
    );
    expect(sections[1]?.models[0]?.selection.instanceId).toBe(ProviderInstanceId.make("opencode"));
  });

  it("shows the provider in an active advisor label", () => {
    const resolve = ((message: unknown) => String(message)) as MessageResolver;
    const providerGroups = [claudeGroup, opencodeGroup];
    const claude = advisorStateLabel({
      resolution: {
        active: true,
        modelSelection: claudeGroup.models[0]!.selection,
        displayName: "Claude Fable 5.2",
        maxUses: 3,
      },
      providerGroups,
      resolve,
    });
    const opencode = advisorStateLabel({
      resolution: {
        active: true,
        modelSelection: opencodeGroup.models[0]!.selection,
        displayName: "Claude Fable 5.2",
        maxUses: 3,
      },
      providerGroups,
      resolve,
    });
    expect(claude).toBe("Claude Fable 5.2 · Claude");
    expect(opencode).toBe("Claude Fable 5.2 · OpenCode");
  });
});
