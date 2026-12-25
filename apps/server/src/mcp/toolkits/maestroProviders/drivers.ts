import {
  defaultInstanceIdForDriver,
  type ProviderDriverKind,
  type ProviderInstanceId,
  secretSettingsFields,
} from "@kcode/contracts";
import type { ProviderConfigPreset, ProviderSettingsSchema } from "@kcode/provider-core/client";

import { knownProviderDrivers } from "../../../policy/managedProviders.ts";

export interface ProviderDriverInfo {
  readonly driver: ProviderDriverKind;
  readonly label: string;
  readonly settingsSchema: ProviderSettingsSchema;
  readonly presets: ReadonlyArray<ProviderConfigPreset>;
  readonly hasDefaultInstance: boolean;
  readonly secretFields: ReadonlyArray<string>;
  readonly fieldNames: ReadonlySet<string>;
}

const drivers = new Map<ProviderDriverKind, ProviderDriverInfo>(
  knownProviderDrivers().map((definition) => [
    definition.driver,
    {
      ...definition,
      secretFields: secretSettingsFields(definition.settingsSchema),
      fieldNames: new Set(Object.keys(definition.settingsSchema.fields)),
    },
  ]),
);

const builtInDefaults = new Map<ProviderInstanceId, ProviderDriverInfo>();
for (const info of drivers.values()) {
  if (!info.hasDefaultInstance) continue;
  builtInDefaults.set(defaultInstanceIdForDriver(info.driver), info);
}

export const getProviderDriver = (driver: ProviderDriverKind): ProviderDriverInfo | undefined =>
  drivers.get(driver);

export const providerDrivers = (): ReadonlyArray<ProviderDriverInfo> =>
  Array.from(drivers.values());

export const builtInDefaultDriver = (
  instanceId: ProviderInstanceId,
): ProviderDriverInfo | undefined => builtInDefaults.get(instanceId);

export const isBuiltInInstance = (
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
): boolean => {
  const info = drivers.get(driver);
  return (
    info !== undefined &&
    info.hasDefaultInstance &&
    defaultInstanceIdForDriver(driver) === instanceId
  );
};

export const secretFieldForDriver = (driver: ProviderDriverInfo): string | undefined =>
  driver.secretFields.includes("apiKey") ? "apiKey" : driver.secretFields[0];

const SECRET_ENVIRONMENT_SUFFIXES = ["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIALS"] as const;

export const looksLikeSecretEnvironmentName = (name: string): boolean => {
  const upper = name.toUpperCase();
  return SECRET_ENVIRONMENT_SUFFIXES.some((suffix) => upper.endsWith(suffix));
};

const SECRET_CONFIG_NAME_PATTERN = /(?:key|token|secret|password|credential|authorization)/i;

export const looksLikeSecretConfigName = (name: string): boolean =>
  SECRET_CONFIG_NAME_PATTERN.test(name);

const sameValue = (left: unknown, right: unknown) =>
  left === right || JSON.stringify(left) === JSON.stringify(right);

export const activePresetForConfig = (
  presets: ReadonlyArray<ProviderConfigPreset>,
  config: Readonly<Record<string, unknown>>,
): ProviderConfigPreset | undefined =>
  presets.find((preset) =>
    Object.entries(preset.config).every(([key, value]) => sameValue(config[key], value)),
  );
