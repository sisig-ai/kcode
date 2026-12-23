import type { ClientSettings, ClientSettingsPatch } from "@kcode/contracts/settings";
import {
  DEFAULT_CLIENT_SETTINGS,
  SHARED_VIEW_CLIENT_SETTING_KEYS,
  decodePushedClientSetting,
} from "@kcode/contracts/settings";
import { Result } from "effect";

const APPLIED_PUSHED_CLIENT_SETTINGS_STORAGE_PREFIX = "kcode:pushed-client-settings-applied:v1:";
const APPLIED_DESKTOP_VIEW_SETTINGS_STORAGE_PREFIX =
  "kcode:desktop-view-client-settings-applied:v1:";

/** The server entry shape; structural so this module does not depend on the schema export name. */
export interface PushedClientSettingEntry {
  readonly value: unknown;
  readonly setAt: string;
}

export type PushedClientSettingsApplied = Readonly<Record<string, string>>;
export type DesktopViewSettingsApplied = Readonly<Record<string, string>>;

const SHARED_VIEW_CLIENT_SETTING_KEY_SET: ReadonlySet<string> = new Set(
  SHARED_VIEW_CLIENT_SETTING_KEYS,
);

export interface PushedClientSettingsDecision {
  readonly patch: ClientSettingsPatch;
  /** The input map itself when no entry is new, so callers can skip the storage write. */
  readonly applied: PushedClientSettingsApplied;
  readonly invalidKeys: ReadonlyArray<string>;
}

/** Decodes one entry, returning the single-field patch the server published or null if invalid. */
function decodeEntry(key: string, value: unknown): ClientSettingsPatch | null {
  return Result.getOrNull(decodePushedClientSetting(key, value));
}

/**
 * Chooses the entries this device has not applied yet. Invalid entries count as applied so a
 * bad value is not decoded and retried on every settings push.
 */
export function pushedClientSettingsToApply(input: {
  readonly pushed: Readonly<Record<string, PushedClientSettingEntry>>;
  readonly applied: PushedClientSettingsApplied;
}): PushedClientSettingsDecision {
  let applied: Record<string, string> | null = null;
  const patch: Record<string, unknown> = {};
  const invalidKeys: string[] = [];
  for (const [key, entry] of Object.entries(input.pushed)) {
    if (input.applied[key] === entry.setAt) continue;
    applied ??= { ...input.applied };
    applied[key] = entry.setAt;
    const decoded = decodeEntry(key, entry.value);
    if (decoded === null) {
      invalidKeys.push(key);
      continue;
    }
    Object.assign(patch, decoded);
  }
  return {
    patch: patch as ClientSettingsPatch,
    applied: applied ?? input.applied,
    invalidKeys,
  };
}

function serializeSettingValue(value: unknown): string {
  return JSON.stringify(value) ?? "undefined";
}

function defaultValueFor(key: string): unknown {
  return DEFAULT_CLIENT_SETTINGS[key as keyof ClientSettings];
}

/**
 * Applies each desktop view setting whose current value differs from the last value this device
 * saw. A key missing from `desktop` returns to its default when it was applied before.
 */
export function desktopViewSettingsToApply(input: {
  readonly desktop: Readonly<Record<string, unknown>>;
  readonly applied: DesktopViewSettingsApplied;
}): PushedClientSettingsDecision {
  let applied: Record<string, string> | null = null;
  const patch: Record<string, unknown> = {};
  const invalidKeys: string[] = [];
  const ensureApplied = () => (applied ??= { ...input.applied });

  for (const [key, value] of Object.entries(input.desktop)) {
    if (!SHARED_VIEW_CLIENT_SETTING_KEY_SET.has(key)) continue;
    const seen = serializeSettingValue(value);
    const previous = input.applied[key];
    if (previous === undefined) {
      if (seen === serializeSettingValue(defaultValueFor(key))) continue;
    } else if (previous === seen) {
      continue;
    }
    ensureApplied()[key] = seen;
    const decoded = decodeEntry(key, value);
    if (decoded === null) {
      invalidKeys.push(key);
      continue;
    }
    Object.assign(patch, decoded);
  }

  for (const key of Object.keys(input.applied)) {
    if (!SHARED_VIEW_CLIENT_SETTING_KEY_SET.has(key) || Object.hasOwn(input.desktop, key)) {
      continue;
    }
    const defaultValue = defaultValueFor(key);
    const seen = serializeSettingValue(defaultValue);
    if (input.applied[key] === seen) continue;
    ensureApplied()[key] = seen;
    const decoded = decodeEntry(key, defaultValue);
    if (decoded === null) {
      invalidKeys.push(key);
      continue;
    }
    Object.assign(patch, decoded);
  }

  return {
    patch: patch as ClientSettingsPatch,
    applied: applied ?? input.applied,
    invalidKeys,
  };
}

function storageKey(prefix: string, environmentId: string): string {
  return `${prefix}${environmentId}`;
}

function readStringRecord(key: string): Readonly<Record<string, string>> {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const applied: Record<string, string> = {};
    for (const [entryKey, value] of Object.entries(parsed)) {
      if (typeof value === "string") applied[entryKey] = value;
    }
    return applied;
  } catch {
    return {};
  }
}

export function readAppliedPushedClientSettings(
  environmentId: string,
): PushedClientSettingsApplied {
  return readStringRecord(storageKey(APPLIED_PUSHED_CLIENT_SETTINGS_STORAGE_PREFIX, environmentId));
}

export function writeAppliedPushedClientSettings(
  environmentId: string,
  applied: PushedClientSettingsApplied,
): boolean {
  try {
    window.localStorage.setItem(
      storageKey(APPLIED_PUSHED_CLIENT_SETTINGS_STORAGE_PREFIX, environmentId),
      JSON.stringify(applied),
    );
    return true;
  } catch {
    return false;
  }
}

export function readAppliedDesktopViewSettings(environmentId: string): DesktopViewSettingsApplied {
  return readStringRecord(storageKey(APPLIED_DESKTOP_VIEW_SETTINGS_STORAGE_PREFIX, environmentId));
}

export function writeAppliedDesktopViewSettings(
  environmentId: string,
  applied: DesktopViewSettingsApplied,
): boolean {
  try {
    window.localStorage.setItem(
      storageKey(APPLIED_DESKTOP_VIEW_SETTINGS_STORAGE_PREFIX, environmentId),
      JSON.stringify(applied),
    );
    return true;
  } catch {
    return false;
  }
}
