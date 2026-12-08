import type { ClientSettingsPatch } from "@kcode/contracts/settings";
import { decodePushedClientSetting } from "@kcode/contracts/settings";
import { Result } from "effect";

const APPLIED_PUSHED_CLIENT_SETTINGS_STORAGE_PREFIX = "kcode:pushed-client-settings-applied:v1:";

/** The server entry shape; structural so this module does not depend on the schema export name. */
export interface PushedClientSettingEntry {
  readonly value: unknown;
  readonly setAt: string;
}

export type PushedClientSettingsApplied = Readonly<Record<string, string>>;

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

function storageKey(environmentId: string): string {
  return `${APPLIED_PUSHED_CLIENT_SETTINGS_STORAGE_PREFIX}${environmentId}`;
}

export function readAppliedPushedClientSettings(
  environmentId: string,
): PushedClientSettingsApplied {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(storageKey(environmentId));
    if (raw === null) return {};
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const applied: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === "string") applied[key] = value;
    }
    return applied;
  } catch {
    return {};
  }
}

export function writeAppliedPushedClientSettings(
  environmentId: string,
  applied: PushedClientSettingsApplied,
): boolean {
  try {
    window.localStorage.setItem(storageKey(environmentId), JSON.stringify(applied));
    return true;
  } catch {
    return false;
  }
}
