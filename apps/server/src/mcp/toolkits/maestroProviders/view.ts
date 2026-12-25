import {
  PROVIDER_DISPLAY_NAMES,
  defaultInstanceIdForDriver,
  isSecretReference,
  resolveProviderInstanceEnabled,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  type ProviderInstanceEnvironmentVariable,
  type ServerProvider,
  type ServerSettings,
} from "@kcode/contracts";
import { readCustomModelEntries } from "@kcode/shared/model";
import * as Schema from "effect/Schema";

import {
  activePresetForConfig,
  getProviderDriver,
  isBuiltInInstance,
  looksLikeSecretConfigName,
  looksLikeSecretEnvironmentName,
  providerDrivers,
  type ProviderDriverInfo,
} from "./drivers.ts";

export interface ProviderInstanceEntry {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly builtIn: boolean;
}

export const providerInstancesFromSettings = (
  settings: ServerSettings,
): ProviderInstanceEntry[] => {
  const entries: ProviderInstanceEntry[] = [];
  const seen = new Set<ProviderInstanceId>();
  for (const [rawId, instance] of Object.entries(settings.providerInstances)) {
    const instanceId = rawId as ProviderInstanceId;
    seen.add(instanceId);
    entries.push({
      instanceId,
      instance,
      builtIn: isBuiltInInstance(instanceId, instance.driver),
    });
  }
  for (const info of providerDrivers()) {
    if (!info.hasDefaultInstance) continue;
    const instanceId = defaultInstanceIdForDriver(info.driver);
    if (seen.has(instanceId)) continue;
    entries.push({ instanceId, instance: { driver: info.driver }, builtIn: true });
  }
  return entries;
};

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const URL_IN_TEXT = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'<>]+/g;

const sanitizeUrl = (value: string): string => {
  const url = new URL(value);
  if (url.username.length === 0 && url.password.length === 0 && url.search.length === 0) {
    return value;
  }
  url.username = "";
  url.password = "";
  url.search = "";
  return url.toString();
};

const sanitizeUrlsInText = (value: string): string =>
  value.replace(URL_IN_TEXT, (match) => {
    const trailing = /[.,;:!?)]+$/.exec(match)?.[0] ?? "";
    const candidate = trailing.length === 0 ? match : match.slice(0, -trailing.length);
    try {
      return `${sanitizeUrl(candidate)}${trailing}`;
    } catch {
      return match;
    }
  });

const sanitizeBaseUrl = (value: unknown): string | undefined => {
  if (typeof value !== "string" || value.trim().length === 0) return undefined;
  const trimmed = value.trim();
  if (!URL.canParse(trimmed)) return undefined;
  return sanitizeUrlsInText(trimmed);
};

export const sanitizedProviderConfigEntry = (
  driver: ProviderDriverKind | undefined,
  key: string,
  value: unknown,
): unknown => {
  const driverInfo = driver === undefined ? undefined : getProviderDriver(driver);
  const unknownKey = driverInfo === undefined || !driverInfo.fieldNames.has(key);
  if (unknownKey && looksLikeSecretConfigName(key)) return { stored: true };
  return typeof value === "string" ? sanitizeUrlsInText(value) : value;
};

export const environmentView = (
  environment: ReadonlyArray<ProviderInstanceEnvironmentVariable> | undefined,
): Record<string, string | { readonly stored: boolean }> | undefined => {
  if (environment === undefined || environment.length === 0) return undefined;
  const view: Record<string, string | { readonly stored: boolean }> = {};
  for (const variable of environment) {
    const value = variable.value;
    const secretName = looksLikeSecretEnvironmentName(variable.name);
    if (variable.sensitive || secretName || isSecretReference(value)) {
      view[variable.name] = {
        stored:
          variable.valueRedacted === true ||
          secretName ||
          isSecretReference(value) ||
          (typeof value === "string" && value.length > 0),
      };
    } else {
      view[variable.name] = typeof value === "string" ? value : { stored: false };
    }
  }
  return view;
};

const modelViews = (
  instance: ProviderInstanceConfig,
  snapshot: ServerProvider | undefined,
): {
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  readonly modelCount?: number;
} => {
  const models =
    snapshot !== undefined
      ? snapshot.models.map(({ slug, name }) => ({ slug, name }))
      : readCustomModelEntries(
          (plainRecord(instance.config) ? instance.config.customModels : undefined) ?? [],
        ).map(({ slug, name }) => ({ slug, name }));
  const limited = models.slice(0, 50);
  return {
    models: limited,
    ...(models.length > limited.length ? { modelCount: models.length } : {}),
  };
};

export interface ProviderViewResult {
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly driverLabel: string;
  readonly displayName: string;
  readonly enabled: boolean;
  readonly builtIn: boolean;
  readonly status: "ready" | "warning" | "error" | "disabled" | "pending";
  readonly message?: string;
  readonly models: ReadonlyArray<{ readonly slug: string; readonly name: string }>;
  readonly modelCount?: number;
  readonly baseUrl?: string;
  readonly apiFormat?: "chat_completions" | "responses";
  readonly preset?: string;
  readonly hasApiKey?: boolean;
  readonly environment?: Record<string, string | { readonly stored: boolean }>;
  readonly config: Record<string, unknown>;
}

export const buildProviderView = (input: {
  readonly instanceId: ProviderInstanceId;
  readonly instance: ProviderInstanceConfig;
  readonly builtIn: boolean;
  readonly snapshot?: ServerProvider;
  readonly pending?: boolean;
}): ProviderViewResult => {
  const driver = getProviderDriver(input.instance.driver);
  const driverLabel = driver?.label ?? input.instance.driver;
  const configRaw = plainRecord(input.instance.config) ? input.instance.config : {};
  const enabled = resolveProviderInstanceEnabled(input.instance);
  const status = !enabled
    ? "disabled"
    : input.pending === true
      ? "pending"
      : (input.snapshot?.status ?? "warning");

  const hiddenConfigKeys = new Set<string>([
    "enabled",
    "baseUrl",
    "apiMode",
    "customModels",
    ...(driver?.secretFields ?? []),
  ]);
  const config = Object.fromEntries(
    Object.entries(configRaw)
      .filter(([key]) => !hiddenConfigKeys.has(key))
      .map(([key, value]) => [
        key,
        sanitizedProviderConfigEntry(input.instance.driver, key, value),
      ]),
  );
  const hasApiKey =
    driver !== undefined &&
    driver.secretFields.some((field) => {
      const value = configRaw[field];
      return isSecretReference(value) || (typeof value === "string" && value.length > 0);
    });
  const baseUrl = sanitizeBaseUrl(configRaw.baseUrl);
  const apiFormat = driver?.fieldNames.has("apiMode")
    ? configRaw.apiMode === "responses"
      ? ("responses" as const)
      : ("chat_completions" as const)
    : undefined;
  const preset =
    driver === undefined ? undefined : activePresetForConfig(driver.presets, configRaw)?.id;
  const environment = environmentView(input.instance.environment);
  const { models, modelCount } = modelViews(input.instance, input.snapshot);

  return {
    instanceId: input.instanceId,
    driver: input.instance.driver,
    driverLabel,
    displayName:
      input.instance.displayName ?? PROVIDER_DISPLAY_NAMES[input.instance.driver] ?? driverLabel,
    enabled,
    builtIn: input.builtIn,
    status,
    ...(input.snapshot?.message === undefined
      ? {}
      : { message: sanitizeUrlsInText(input.snapshot.message) }),
    models,
    ...(modelCount === undefined ? {} : { modelCount }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiFormat === undefined ? {} : { apiFormat }),
    ...(preset === undefined ? {} : { preset }),
    ...(driver !== undefined && driver.secretFields.length > 0 ? { hasApiKey } : {}),
    ...(environment === undefined ? {} : { environment }),
    config,
  };
};

export const driversCatalogView = (allowedDrivers?: ReadonlyArray<ProviderDriverKind>) => {
  const allowed = allowedDrivers === undefined ? undefined : new Set(allowedDrivers);
  return providerDrivers()
    .filter((driver) => allowed === undefined || allowed.has(driver.driver))
    .map((driver) => ({
      driver: driver.driver,
      label: driver.label,
      presets: driver.presets.map(({ id, label }) => ({ id, label })),
      fields: driverFields(driver),
    }));
};

const driverFields = (driver: ProviderDriverInfo) => {
  const order =
    Schema.resolveAnnotations(driver.settingsSchema)?.providerSettingsFormSchema?.order ?? [];
  const position = (key: string) => (order.includes(key) ? order.indexOf(key) : order.length);
  const emitted = new Set<string>();
  return Object.keys(driver.settingsSchema.fields)
    .sort((left, right) => position(left) - position(right))
    .flatMap((key) => {
      const fieldSchema = driver.settingsSchema.fields[key];
      if (fieldSchema === undefined) return [];
      const annotations =
        Schema.resolveAnnotationsKey(fieldSchema) ?? Schema.resolveAnnotations(fieldSchema);
      const form = annotations?.providerSettingsForm ?? {};
      if (form.hidden === true) return [];
      const isSecret = driver.secretFields.includes(key);
      const name = isSecret ? "apiKey" : key === "apiMode" ? "apiFormat" : key;
      if (emitted.has(name)) return [];
      emitted.add(name);
      const title = typeof annotations?.title === "string" ? annotations.title : undefined;
      const options =
        Array.isArray(form.options) && form.options.length > 0
          ? form.options.map((option) => ({
              value:
                key === "apiMode" && option.value === "chat" ? "chat_completions" : option.value,
              label: option.label,
            }))
          : undefined;
      return [
        {
          name,
          ...(title === undefined ? {} : { title }),
          ...(options === undefined ? {} : { options }),
        },
      ];
    });
};
