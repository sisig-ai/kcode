import type {
  ModelCapabilities,
  ModelSelection,
  RuntimeMode,
  ServerProviderAuth,
  ServerProviderModel,
  ServerProviderState,
} from "@kcode/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";

import {
  buildSelectOptionDescriptor,
  COMPACT_SLASH_COMMAND,
  buildServerProvider,
  providerModelsFromSettings,
  type ServerProviderDraft,
  type ServerProviderPresentation,
} from "@kcode/provider-core/server/snapshotProbe";
import { createModelCapabilities, getModelSelectionStringOptionValue } from "@kcode/shared/model";

import { DEFAULT_CONTEXT_WINDOW } from "./compaction.ts";
import {
  directApiBaseUrlValid,
  isDirectApiApiKeyUnresolved,
  parseDirectApiContextWindow,
  type DirectApiSettingsShape,
} from "./connection.ts";
import type { DirectApiClient } from "./types.ts";

const MAX_DISCOVERED_MODELS = 200;
const ALL_RUNTIME_MODES: ReadonlyArray<RuntimeMode> = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
];
const BASE_URL_MESSAGE = "Set the base URL in this provider's settings.";
const API_KEY_UNREADABLE_MESSAGE =
  "Could not read the API key from its secret provider. Unlock it, then refresh.";
const EFFORT_VALUES: ReadonlySet<string> = new Set([
  "none",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const MODEL_CAPABILITIES: ModelCapabilities = createModelCapabilities({
  optionDescriptors: [
    buildSelectOptionDescriptor({
      id: "reasoningEffort",
      label: "Reasoning",
      options: [
        { value: "default", label: "Provider default", isDefault: true },
        { value: "none", label: "Off" },
        { value: "low", label: "Low" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "xhigh", label: "Extra high" },
        { value: "max", label: "Max" },
      ],
    }),
  ],
});

export const directApiEffort = (selection: ModelSelection): string | undefined => {
  const value = getModelSelectionStringOptionValue(selection, "reasoningEffort");
  return value !== undefined && EFFORT_VALUES.has(value) ? value : undefined;
};

export const resolveContextWindow = (input: {
  readonly settings: Pick<DirectApiSettingsShape, "contextWindow">;
  readonly contextWindows: ReadonlyMap<string, number>;
  readonly model: string;
}): number => {
  const configured = parseDirectApiContextWindow(input.settings.contextWindow);
  if (configured !== undefined) return configured;
  return input.contextWindows.get(input.model) ?? DEFAULT_CONTEXT_WINDOW;
};

interface DirectApiStatusInput {
  readonly settings: DirectApiSettingsShape;
  readonly client: DirectApiClient;
  readonly providerLabel: string;
  readonly contextWindows?: Ref.Ref<ReadonlyMap<string, number>>;
}

type DirectApiListedModel = Effect.Success<DirectApiClient["listModels"]>[number];

interface SnapshotInput {
  readonly settings: DirectApiSettingsShape;
  readonly providerLabel: string;
  readonly checkedAt: string;
  readonly installed: boolean;
  readonly status: Exclude<ServerProviderState, "disabled">;
  readonly auth: ServerProviderAuth;
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly message?: string;
}

const presentationFor = (providerLabel: string): ServerProviderPresentation => ({
  displayName: providerLabel,
  showInteractionModeToggle: true,
  reportsContextWindow: true,
  supportsConversationRollback: true,
  supportedRuntimeModes: ALL_RUNTIME_MODES,
});

const withCapabilities = (
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<ServerProviderModel> =>
  models.map((model) => ({ ...model, capabilities: MODEL_CAPABILITIES }));

function customModels(settings: DirectApiSettingsShape): ReadonlyArray<ServerProviderModel> {
  return settings.customModels.length === 0
    ? []
    : withCapabilities(providerModelsFromSettings([], settings.customModels, null));
}

function modelsFor(
  settings: DirectApiSettingsShape,
  discovered?: ReadonlyArray<DirectApiListedModel>,
): ReadonlyArray<ServerProviderModel> {
  if (settings.customModels.length > 0) return customModels(settings);
  if (discovered === undefined) return [];
  return discovered
    .filter((model) => model.id.trim().length > 0)
    .toSorted((left, right) => left.id.localeCompare(right.id))
    .slice(0, MAX_DISCOVERED_MODELS)
    .map((model) => ({
      slug: model.id,
      name: model.id,
      isCustom: false,
      capabilities: MODEL_CAPABILITIES,
    }));
}

function snapshotFor(input: SnapshotInput): ServerProviderDraft {
  const draft = buildServerProvider({
    presentation: presentationFor(input.providerLabel),
    enabled: input.settings.enabled,
    checkedAt: input.checkedAt,
    models: input.models,
    slashCommands: input.settings.enabled ? [COMPACT_SLASH_COMMAND] : [],
    probe: {
      installed: input.installed,
      version: null,
      status: input.status,
      auth: input.auth,
      ...(input.message === undefined ? {} : { message: input.message }),
    },
  });
  return { ...draft, supportsTextGeneration: true };
}

const disabledSnapshot = (
  settings: DirectApiSettingsShape,
  providerLabel: string,
  checkedAt: string,
): ServerProviderDraft =>
  snapshotFor({
    settings,
    providerLabel,
    checkedAt,
    installed: false,
    status: "warning",
    auth: { status: "unknown" },
    models: customModels(settings),
    message: `${providerLabel} is disabled in KCode settings.`,
  });

const configurationErrorSnapshot = (
  settings: DirectApiSettingsShape,
  providerLabel: string,
  checkedAt: string,
): ServerProviderDraft | undefined => {
  if (!directApiBaseUrlValid(settings.baseUrl)) {
    return snapshotFor({
      settings,
      providerLabel,
      checkedAt,
      installed: false,
      status: "error",
      auth: { status: "unknown" },
      models: customModels(settings),
      message: BASE_URL_MESSAGE,
    });
  }
  if (isDirectApiApiKeyUnresolved(settings.apiKey)) {
    return snapshotFor({
      settings,
      providerLabel,
      checkedAt,
      installed: true,
      status: "error",
      auth: { status: "unknown" },
      models: customModels(settings),
      message: API_KEY_UNREADABLE_MESSAGE,
    });
  }
  return undefined;
};

export const buildInitialDirectApiProviderSnapshot = Effect.fn("DirectApiStatus.initial")(
  function* (input: {
    readonly settings: DirectApiSettingsShape;
    readonly providerLabel: string;
  }): Effect.fn.Return<ServerProviderDraft> {
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    if (!input.settings.enabled) {
      return disabledSnapshot(input.settings, input.providerLabel, checkedAt);
    }
    const invalid = configurationErrorSnapshot(input.settings, input.providerLabel, checkedAt);
    if (invalid !== undefined) return invalid;
    return snapshotFor({
      settings: input.settings,
      providerLabel: input.providerLabel,
      checkedAt,
      installed: true,
      status: "warning",
      auth: { status: "unknown" },
      models: customModels(input.settings),
      message: `Checking ${input.providerLabel} status...`,
    });
  },
);

export const checkDirectApiProviderStatus = Effect.fn("DirectApiStatus.check")(function* (
  input: DirectApiStatusInput,
): Effect.fn.Return<ServerProviderDraft> {
  const { settings, client, providerLabel, contextWindows } = input;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  if (!settings.enabled) {
    return disabledSnapshot(settings, providerLabel, checkedAt);
  }
  const invalid = configurationErrorSnapshot(settings, providerLabel, checkedAt);
  if (invalid !== undefined) return invalid;

  const result = yield* Effect.result(client.listModels);
  if (Result.isFailure(result)) {
    const error = result.failure;
    if (error.kind === "not_found" || error.kind === "protocol") {
      return snapshotFor({
        settings,
        providerLabel,
        checkedAt,
        installed: true,
        status: "ready",
        auth: { status: "unknown" },
        models: modelsFor(settings),
      });
    }
    return snapshotFor({
      settings,
      providerLabel,
      checkedAt,
      installed: true,
      status: "error",
      auth: { status: error.kind === "auth" ? "unauthenticated" : "unknown" },
      models: modelsFor(settings),
      message: error.message,
    });
  }

  const discovered = result.success;
  if (contextWindows !== undefined) {
    yield* Ref.set(
      contextWindows,
      new Map(
        discovered.flatMap((model) =>
          model.contextWindow === undefined ? [] : [[model.id, model.contextWindow] as const],
        ),
      ),
    );
  }
  return snapshotFor({
    settings,
    providerLabel,
    checkedAt,
    installed: true,
    status: "ready",
    auth: {
      status:
        typeof settings.apiKey === "string" && settings.apiKey.trim().length > 0
          ? "authenticated"
          : "unknown",
    },
    models: modelsFor(settings, discovered),
  });
});
