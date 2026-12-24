import { msg } from "gt-react";

import type { ProviderConfigPreset } from "@kcode/provider-core/client";
import {
  readCustomModelEntries,
  toCustomModelSetting,
  type CustomModelDefinition,
} from "@kcode/shared/model";

export type WizardNavigation =
  | { readonly kind: "navigate"; readonly step: number }
  | { readonly kind: "blocked"; readonly step: number; readonly error: string };

const IDENTITY_STEP = 1;
const ACP_REGISTRY_IDENTITY_STEP = 1;

const PROVIDER_STEP = msg({ context: "wizard step" })`Provider`;
const IDENTITY_STEP_LABEL = msg({ context: "wizard step" })`Identity`;

export const ADD_PROVIDER_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Config`,
] as const;
export const ACP_REGISTRY_WIZARD_STEPS = [
  PROVIDER_STEP,
  IDENTITY_STEP_LABEL,
  msg({ context: "wizard step" })`Sign in`,
] as const;
export const LOCAL_ACP_WIZARD_STEPS = [PROVIDER_STEP, IDENTITY_STEP_LABEL] as const;

export interface ProviderIdentityDraft {
  readonly label: string;
  readonly accentColor: string;
  readonly instanceIdOverride: string | null;
}

const EMPTY_PROVIDER_IDENTITY_DRAFT: ProviderIdentityDraft = {
  label: "",
  accentColor: "",
  instanceIdOverride: null,
};

function getProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
): ProviderIdentityDraft {
  return drafts[driver] ?? EMPTY_PROVIDER_IDENTITY_DRAFT;
}

export function updateProviderIdentityDraft(
  drafts: Readonly<Record<string, ProviderIdentityDraft>>,
  driver: string,
  update: Partial<ProviderIdentityDraft>,
): Record<string, ProviderIdentityDraft> {
  return {
    ...drafts,
    [driver]: { ...getProviderIdentityDraft(drafts, driver), ...update },
  };
}

export function isConfiguredAcpRegistryAgent(
  instances: Readonly<Record<string, { readonly driver: string; readonly config?: unknown }>>,
  agentId: string,
): boolean {
  return Object.values(instances).some((instance) => {
    if (
      instance.driver !== "acpRegistry" ||
      !instance.config ||
      typeof instance.config !== "object"
    ) {
      return false;
    }
    const config = instance.config as Record<string, unknown>;
    return config.source !== "local" && config.agentId === agentId;
  });
}

export function resolveWizardNavigation(
  currentStep: number,
  requestedStep: number,
  stepCount: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly identityStep?: number;
    readonly prerequisite?: {
      readonly step: number;
      readonly error: string | null;
    };
  },
): WizardNavigation {
  const lastStep = Math.max(0, stepCount - 1);
  const targetStep = Math.max(0, Math.min(lastStep, requestedStep));
  const identityStep = validation.identityStep ?? IDENTITY_STEP;
  const prerequisite = validation.prerequisite;

  if (prerequisite?.error && currentStep <= prerequisite.step && targetStep > prerequisite.step) {
    return {
      kind: "blocked",
      step: Math.min(prerequisite.step, lastStep),
      error: prerequisite.error,
    };
  }

  const movesForwardPastIdentity = currentStep <= identityStep && targetStep > identityStep;

  if (movesForwardPastIdentity && validation.instanceIdError !== null) {
    return {
      kind: "blocked",
      step: Math.min(identityStep, lastStep),
      error: validation.instanceIdError,
    };
  }

  return { kind: "navigate", step: targetStep };
}

export function resolveAcpRegistryWizardNavigation(
  currentStep: number,
  requestedStep: number,
  validation: {
    readonly instanceIdError: string | null;
    readonly selectionError: string | null;
  },
): WizardNavigation {
  return resolveWizardNavigation(currentStep, requestedStep, ACP_REGISTRY_WIZARD_STEPS.length, {
    instanceIdError: validation.instanceIdError,
    identityStep: ACP_REGISTRY_IDENTITY_STEP,
    prerequisite: { step: 0, error: validation.selectionError },
  });
}

export type BaseUrlProblem = "required" | "invalid";

export function baseUrlProblem(value: unknown): BaseUrlProblem | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (text.length === 0) return "required";
  try {
    const url = new URL(text);
    return url.protocol === "http:" || url.protocol === "https:" ? null : "invalid";
  } catch {
    return "invalid";
  }
}

function sameValue(actual: unknown, expected: unknown): boolean {
  if (actual === expected) return true;
  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      actual.length === expected.length &&
      expected.every((item, index) => sameValue(actual[index], item))
    );
  }
  if (expected !== null && typeof expected === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return false;
    const actualRecord = actual as Record<string, unknown>;
    const expectedRecord = expected as Record<string, unknown>;
    const expectedKeys = Object.keys(expectedRecord);
    return (
      expectedKeys.length === Object.keys(actualRecord).length &&
      expectedKeys.every(
        (key) =>
          Object.hasOwn(actualRecord, key) && sameValue(actualRecord[key], expectedRecord[key]),
      )
    );
  }
  return false;
}

function presetConfigFields(
  presets: ReadonlyArray<ProviderConfigPreset> | undefined,
): ReadonlySet<string> {
  return new Set((presets ?? []).flatMap((preset) => Object.keys(preset.config)));
}

function presetMatchesConfig(
  preset: ProviderConfigPreset,
  config: Readonly<Record<string, unknown>>,
): boolean {
  return Object.entries(preset.config).every(([key, value]) => sameValue(config[key], value));
}

export function activePresetForConfig(
  presets: ReadonlyArray<ProviderConfigPreset> | undefined,
  config: Readonly<Record<string, unknown>>,
): ProviderConfigPreset | null {
  return presets?.find((preset) => presetMatchesConfig(preset, config)) ?? null;
}

/** The first preset fills a new driver draft; an existing draft stays as typed. */
export function presetForNewDraft(
  presets: ReadonlyArray<ProviderConfigPreset> | undefined,
  draft: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (!presets || presets.length === 0) return draft;
  if (draft !== undefined && Object.keys(draft).length > 0) return draft;
  return { ...presets[0]!.config };
}

export function applyPresetConfig(
  config: Readonly<Record<string, unknown>>,
  preset: ProviderConfigPreset,
  presets: ReadonlyArray<ProviderConfigPreset>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...config };
  for (const field of presetConfigFields(presets)) delete next[field];
  return { ...next, ...preset.config };
}

export function clearPresetConfig(
  config: Readonly<Record<string, unknown>>,
  presets: ReadonlyArray<ProviderConfigPreset>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...config };
  for (const field of presetConfigFields(presets)) delete next[field];
  return next;
}

export function parseModelIds(text: string): ReadonlyArray<string> {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const raw of text.split(/[,\n]+/)) {
    const id = raw.trim();
    if (id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function modelIdsFromConfig(config: Readonly<Record<string, unknown>>): ReadonlyArray<string> {
  return readCustomModelEntries(config.customModels).map((entry) => entry.slug);
}

export function modelIdsTextFromConfig(config: Readonly<Record<string, unknown>>): string {
  return modelIdsFromConfig(config).join(", ");
}

export function applyModelIdsText(
  config: Readonly<Record<string, unknown>>,
  text: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...config };
  const ids = parseModelIds(text);
  if (ids.length === 0) {
    delete next.customModels;
    return next;
  }
  const existing = new Map<string, CustomModelDefinition>(
    readCustomModelEntries(config.customModels).map((entry) => [entry.slug, entry]),
  );
  next.customModels = ids.map((id) => {
    const entry = existing.get(id);
    return entry ? toCustomModelSetting(entry) : id;
  });
  return next;
}
