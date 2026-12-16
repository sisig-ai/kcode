import {
  ADVISOR_FABLE_MODEL_SLUG,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ThreadAdvisorSettings,
} from "@kcode/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveAutoAdvisorTarget, resolveThreadAdvisor } from "./advisor.ts";

const threadModel: ModelSelection = {
  instanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus",
};

const defaultSettings = {
  advisor: { enabled: true, modelSelection: null, maxUses: 3 },
};

function provider(input: {
  readonly instanceId: string;
  readonly driver: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  readonly enabled?: boolean;
  readonly installed?: boolean;
  readonly status?: ServerProvider["status"];
  readonly authStatus?: ServerProvider["auth"]["status"];
  readonly availability?: ServerProvider["availability"];
}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(input.instanceId),
    driver: ProviderDriverKind.make(input.driver),
    enabled: input.enabled ?? true,
    installed: input.installed ?? true,
    version: null,
    status: input.status ?? "ready",
    auth: { status: input.authStatus ?? "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    ...(input.availability === undefined ? {} : { availability: input.availability }),
    models: input.models.map((model) => ({
      slug: model.slug,
      name: model.name,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  };
}

const fable = { slug: ADVISOR_FABLE_MODEL_SLUG, name: "Fable 5.2" };

function resolve(input: {
  readonly advisor?: ThreadAdvisorSettings;
  readonly settings?: {
    readonly enabled: boolean;
    readonly modelSelection: ModelSelection | null;
    readonly maxUses: number;
  };
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly modelSelection?: ModelSelection;
}) {
  return resolveThreadAdvisor({
    thread: {
      modelSelection: input.modelSelection ?? threadModel,
      ...(input.advisor === undefined ? {} : { advisor: input.advisor }),
    },
    settings: { advisor: input.settings ?? defaultSettings.advisor },
    providers: input.providers,
  });
}

describe("resolveThreadAdvisor", () => {
  it("resolves a claudeAgent Fable model for auto", () => {
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
    ];
    expect(resolve({ providers })).toEqual({
      active: true,
      modelSelection: { instanceId: "claudeAgent", model: ADVISOR_FABLE_MODEL_SLUG },
      displayName: "Fable 5.2",
      maxUses: 3,
    });
  });

  it("falls back to an opencode Fable slug", () => {
    const providers = [
      provider({
        instanceId: "opencode",
        driver: "opencode",
        models: [{ slug: "anthropic/claude-fable-5.2", name: "Fable 5.2" }],
      }),
    ];
    expect(resolve({ providers })).toEqual({
      active: true,
      modelSelection: { instanceId: "opencode", model: "anthropic/claude-fable-5.2" },
      displayName: "Fable 5.2",
      maxUses: 3,
    });
  });

  it("skips an unusable claudeAgent provider for a usable opencode one", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [fable],
        authStatus: "unauthenticated",
      }),
      provider({
        instanceId: "opencode",
        driver: "opencode",
        models: [{ slug: "anthropic/claude-fable-5.2", name: "Fable 5.2" }],
      }),
    ];
    expect(resolve({ providers })).toMatchObject({
      active: true,
      modelSelection: { instanceId: "opencode" },
    });
  });

  it("prefers claudeAgent over an opencode Fable model listed first", () => {
    const providers = [
      provider({
        instanceId: "opencode",
        driver: "opencode",
        models: [{ slug: "opencode/claude-fable-5-2", name: "Claude Fable 5.2" }],
      }),
      provider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [{ slug: ADVISOR_FABLE_MODEL_SLUG, name: "Claude Fable 5.2" }],
      }),
    ];
    expect(resolveAutoAdvisorTarget(providers)).toEqual({
      modelSelection: { instanceId: "claudeAgent", model: ADVISOR_FABLE_MODEL_SLUG },
      displayName: "Claude Fable 5.2",
    });
    expect(resolve({ providers })).toMatchObject({
      active: true,
      modelSelection: { instanceId: "claudeAgent", model: ADVISOR_FABLE_MODEL_SLUG },
    });
  });

  it("finds an opencode Fable model when claudeAgent is absent", () => {
    const providers = [
      provider({
        instanceId: "opencode",
        driver: "opencode",
        models: [{ slug: "opencode/claude-fable-5-2", name: "Claude Fable 5.2" }],
      }),
    ];
    expect(resolveAutoAdvisorTarget(providers)).toEqual({
      modelSelection: { instanceId: "opencode", model: "opencode/claude-fable-5-2" },
      displayName: "Claude Fable 5.2",
    });
  });

  it("is unavailable when no provider offers Fable", () => {
    const providers = [
      provider({
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        models: [{ slug: "claude-opus", name: "Opus" }],
      }),
    ];
    expect(resolve({ providers })).toEqual({ active: false, reason: "unavailable" });
  });

  it("is inactive when the thread already runs Fable", () => {
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
    ];
    expect(
      resolve({
        providers,
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: ADVISOR_FABLE_MODEL_SLUG,
        },
      }),
    ).toEqual({ active: false, reason: "same-model" });
  });

  it("is inactive in off mode", () => {
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
    ];
    expect(resolve({ providers, advisor: { mode: "off" } })).toEqual({
      active: false,
      reason: "off",
    });
  });

  it("resolves a custom model", () => {
    const custom: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
      provider({
        instanceId: "codex",
        driver: "codex",
        models: [{ slug: "gpt-5.4", name: "GPT 5.4" }],
      }),
    ];
    expect(resolve({ providers, advisor: { mode: "custom", modelSelection: custom } })).toEqual({
      active: true,
      modelSelection: custom,
      displayName: "GPT 5.4",
      maxUses: 3,
    });
  });

  it("turns auto off when the global setting is disabled", () => {
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
    ];
    expect(
      resolve({ providers, settings: { enabled: false, modelSelection: null, maxUses: 3 } }),
    ).toEqual({ active: false, reason: "off" });
  });

  it("uses the global model selection instead of Fable", () => {
    const global: ModelSelection = {
      instanceId: ProviderInstanceId.make("codex"),
      model: "gpt-5.4",
    };
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
      provider({
        instanceId: "codex",
        driver: "codex",
        models: [{ slug: "gpt-5.4", name: "GPT 5.4" }],
      }),
    ];
    expect(
      resolve({ providers, settings: { enabled: true, modelSelection: global, maxUses: 3 } }),
    ).toMatchObject({ active: true, modelSelection: global });
  });

  it("prefers the thread's maxUses over the global one", () => {
    const providers = [
      provider({ instanceId: "claudeAgent", driver: "claudeAgent", models: [fable] }),
    ];
    expect(resolve({ providers, advisor: { mode: "auto", maxUses: 9 } })).toMatchObject({
      active: true,
      maxUses: 9,
    });
    expect(
      resolve({ providers, settings: { enabled: true, modelSelection: null, maxUses: 4 } }),
    ).toMatchObject({ active: true, maxUses: 4 });
  });
});
