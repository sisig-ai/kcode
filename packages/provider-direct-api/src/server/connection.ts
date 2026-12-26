import type { CustomModelSetting, SettingsSecretValue } from "@kcode/contracts";
import * as Redacted from "effect/Redacted";

import type { DirectApiAuthHeader, DirectApiConnection, DirectApiProtocol } from "./types.ts";

interface DirectApiConnectionSettings {
  readonly baseUrl: string;
  readonly apiKey: SettingsSecretValue;
  readonly authHeader?: string | undefined;
  readonly apiMode?: string | undefined;
}

export interface DirectApiSettingsShape extends DirectApiConnectionSettings {
  readonly enabled: boolean;
  readonly maxSteps: string;
  readonly maxOutputTokens: string;
  readonly contextWindow: string;
  readonly customModels: ReadonlyArray<CustomModelSetting>;
}

const DEFAULT_MAX_STEPS = 250;
const MAX_STEPS_PATTERN = /^[1-9]\d{0,3}$/;
const MAX_OUTPUT_TOKENS_PATTERN = /^[1-9]\d{0,6}$/;
const CONTEXT_WINDOW_PATTERN = /^[1-9]\d{3,6}$/;

export function directApiBaseUrlValid(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (trimmed.length === 0) return false;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

export const directApiConnectionLabel = (
  displayName: string | undefined,
  baseUrl: string,
): string => {
  const name = displayName?.trim();
  if (name !== undefined && name.length > 0) return name;
  try {
    const host = new URL(baseUrl.trim()).host;
    if (host.length > 0) return host;
  } catch {
    return "this provider";
  }
  return "this provider";
};

export function isDirectApiApiKeyUnresolved(apiKey: unknown): boolean {
  return typeof apiKey !== "string";
}

export const parseDirectApiMaxSteps = (value: string): number => {
  const trimmed = value.trim();
  return MAX_STEPS_PATTERN.test(trimmed) ? Number(trimmed) : DEFAULT_MAX_STEPS;
};

export const parseDirectApiMaxOutputTokens = (value: string): number | undefined => {
  const trimmed = value.trim();
  return MAX_OUTPUT_TOKENS_PATTERN.test(trimmed) ? Number(trimmed) : undefined;
};

export const parseDirectApiContextWindow = (value: string): number | undefined => {
  const trimmed = value.trim();
  return CONTEXT_WINDOW_PATTERN.test(trimmed) ? Number(trimmed) : undefined;
};

const authHeaderFor = (
  protocol: DirectApiProtocol,
  value: string | undefined,
): DirectApiAuthHeader =>
  protocol === "anthropic" && value === "bearer"
    ? "bearer"
    : protocol === "anthropic"
      ? "x-api-key"
      : "bearer";

export const resolveDirectApiConnection = (
  protocol: DirectApiProtocol,
  settings: DirectApiConnectionSettings,
  displayName: string | undefined,
): DirectApiConnection => {
  const resolvedProtocol: DirectApiProtocol =
    protocol === "openai" && settings.apiMode === "responses" ? "openai-responses" : protocol;
  return {
    protocol: resolvedProtocol,
    baseUrl: settings.baseUrl.trim(),
    apiKey: Redacted.make(typeof settings.apiKey === "string" ? settings.apiKey : ""),
    authHeader: authHeaderFor(resolvedProtocol, settings.authHeader),
    label: directApiConnectionLabel(displayName, settings.baseUrl),
  };
};
