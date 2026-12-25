import {
  SecretRef,
  type CustomModelSetting,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironment,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceId,
  type ServerSettings,
} from "@kcode/contracts";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import {
  builtInDefaultDriver,
  getProviderDriver,
  isBuiltInInstance,
  looksLikeSecretEnvironmentName,
  providerDrivers,
  secretFieldForDriver,
  type ProviderDriverInfo,
} from "./drivers.ts";
import type { MaestroProviderUpdateInput } from "./tools.ts";

const decodeSecretRef = Schema.decodeUnknownResult(SecretRef);
const settingsDecoders = new Map(
  providerDrivers().map(
    (driver) =>
      [
        driver.driver,
        Schema.decodeUnknownResult(
          driver.settingsSchema as unknown as Schema.Codec<Record<string, unknown>, unknown>,
        ),
      ] as const,
  ),
);

export type SecretValueSpec =
  | { readonly kind: "literal"; readonly value: string }
  | { readonly kind: "null" }
  | { readonly kind: "secretRef"; readonly ref: SecretRef }
  | { readonly kind: "file"; readonly file: string };

export type EnvironmentPlanEntry =
  | { readonly kind: "keep"; readonly variable: ProviderInstanceEnvironmentVariable }
  | {
      readonly kind: "set";
      readonly name: string;
      readonly spec: SecretValueSpec;
      readonly sensitive: boolean;
    };

export interface ProviderUpdatePlan {
  readonly action: "create" | "update" | "remove";
  readonly instanceId: ProviderInstanceId;
  readonly builtIn: boolean;
  readonly instance?: ProviderInstanceConfig;
  readonly secretField?: string;
  readonly secret?: SecretValueSpec;
  readonly environment?: ReadonlyArray<EnvironmentPlanEntry>;
  readonly note?: string;
}

export interface ProviderInstancePatch {
  readonly driver?: ProviderDriverKind;
  readonly displayName?: string;
  readonly enabled?: boolean;
  readonly environment?: ProviderInstanceEnvironment;
  readonly config?: Readonly<Record<string, unknown>>;
}

export const buildProviderInstance = (
  base: ProviderInstanceConfig,
  patch: ProviderInstancePatch,
): ProviderInstanceConfig => ({
  ...base,
  ...(patch.driver === undefined ? {} : { driver: patch.driver }),
  ...(patch.displayName === undefined ? {} : { displayName: patch.displayName }),
  ...(patch.enabled === undefined ? {} : { enabled: patch.enabled }),
  ...(patch.environment === undefined ? {} : { environment: patch.environment }),
  ...(patch.config === undefined ? {} : { config: patch.config }),
});

export const mergeProviderConfig = (
  base: unknown,
  patch: Readonly<Record<string, unknown>>,
): Record<string, unknown> => {
  const merged = plainRecord(base) ? { ...base } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete merged[key];
    else if (value !== undefined) merged[key] = value;
  }
  return merged;
};

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const invalid = (message: string) => Result.fail(message);

const parseSecretValue = (value: unknown): Result.Result<SecretValueSpec, string> => {
  if (value === null) return Result.succeed({ kind: "null" });
  if (typeof value === "string") return Result.succeed({ kind: "literal", value });
  if (!plainRecord(value))
    return invalid("A secret value must be text, `{ secretRef }`, `{ file }`, or null.");
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "secretRef") {
    const decoded = decodeSecretRef(value.secretRef);
    return Result.isFailure(decoded)
      ? invalid("That `secretRef` is not valid.")
      : Result.succeed({ kind: "secretRef", ref: decoded.success });
  }
  if (keys.length === 1 && keys[0] === "file") {
    const file = value.file;
    if (typeof file !== "string" || file.trim().length === 0) {
      return invalid("`file` must be a path that `request_secret` returned.");
    }
    return Result.succeed({ kind: "file", file });
  }
  return invalid("A secret value must be text, `{ secretRef }`, `{ file }`, or null.");
};

const ENVIRONMENT_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

interface ParsedEnvironmentEntry {
  readonly name: string;
  readonly spec: SecretValueSpec;
}

const parseEnvironment = (
  environment: unknown,
): Result.Result<ReadonlyArray<ParsedEnvironmentEntry>, string> => {
  if (!plainRecord(environment)) {
    return invalid("`environment` must map variable names to values.");
  }
  const entries: Array<ParsedEnvironmentEntry> = [];
  for (const [name, raw] of Object.entries(environment)) {
    if (name.length > 128 || !ENVIRONMENT_NAME_PATTERN.test(name)) {
      return invalid(
        "Environment variable names must start with a letter or underscore and use only letters, digits, and underscores.",
      );
    }
    const parsed = parseSecretValue(raw);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
    entries.push({ name, spec: parsed.success });
  }
  return Result.succeed(entries);
};

type ParsedModel = string | { readonly slug: string; readonly name?: string };

const parseModels = (models: unknown): Result.Result<ReadonlyArray<ParsedModel>, string> => {
  if (!Array.isArray(models)) {
    return invalid("`models` must be a list of model ids or `{ slug, name }` objects.");
  }
  const parsed: Array<ParsedModel> = [];
  for (const model of models) {
    if (typeof model === "string") {
      const slug = model.trim();
      if (slug.length === 0) return invalid("Every model needs a non-empty `slug`.");
      parsed.push(slug);
      continue;
    }
    if (!plainRecord(model) || typeof model.slug !== "string") {
      return invalid("`models` entries must be a model id or `{ slug, name }`.");
    }
    const slug = model.slug.trim();
    if (slug.length === 0) return invalid("Every model needs a non-empty `slug`.");
    if (model.name === undefined) {
      parsed.push({ slug });
      continue;
    }
    if (typeof model.name !== "string" || model.name.trim().length === 0) {
      return invalid("A model `name` must be non-empty text.");
    }
    parsed.push({ slug, name: model.name.trim() });
  }
  return Result.succeed(parsed);
};

const parseBaseUrl = (value: unknown): Result.Result<string, string> => {
  if (typeof value !== "string") {
    return invalid("`baseUrl` must be an http(s) URL without a username or password.");
  }
  const trimmed = value.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return invalid("`baseUrl` must be an http(s) URL without a username or password.");
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username.length > 0 ||
    url.password.length > 0
  ) {
    return invalid("`baseUrl` must be an http(s) URL without a username or password.");
  }
  return Result.succeed(trimmed);
};

interface ParsedProviderFields {
  readonly apiKey?: SecretValueSpec;
  readonly environment?: ReadonlyArray<ParsedEnvironmentEntry>;
  readonly configPatch?: Readonly<Record<string, unknown>>;
  readonly baseUrl?: string;
  readonly apiMode?: "chat" | "responses";
  readonly models?: ReadonlyArray<CustomModelSetting>;
}

const configFieldRefusal = (
  key: string,
  driver: ProviderDriverInfo | undefined,
): string | undefined => {
  if (key === "baseUrl") return "Set `baseUrl` at the top level, not inside `config`.";
  if (key === "apiMode" || key === "apiFormat") {
    return "Set `apiFormat` at the top level, not inside `config`.";
  }
  if (key === "customModels" || key === "models") {
    return "Set `models` at the top level, not inside `config`.";
  }
  if (key === "enabled") return "Set `enabled` at the top level, not inside `config`.";
  if (driver?.secretFields.includes(key)) {
    return "Set `apiKey` at the top level, not inside `config`.";
  }
  return undefined;
};

export const validateProviderUpdateFields = (
  input: Pick<
    MaestroProviderUpdateInput,
    "apiKey" | "environment" | "config" | "baseUrl" | "apiFormat" | "models" | "preset"
  >,
  driver: ProviderDriverInfo | undefined,
): Result.Result<ParsedProviderFields, string> => {
  if (
    input.preset !== undefined &&
    driver !== undefined &&
    !driver.presets.some((preset) => preset.id === input.preset)
  ) {
    return invalid(`Unknown preset "${input.preset}" for ${driver.label}.`);
  }

  let apiKey: SecretValueSpec | undefined;
  if (input.apiKey !== undefined) {
    const parsed = parseSecretValue(input.apiKey);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
    if (driver !== undefined && secretFieldForDriver(driver) === undefined) {
      return invalid(`This provider has no API key setting.`);
    }
    apiKey = parsed.success;
  }

  let environment: ReadonlyArray<ParsedEnvironmentEntry> | undefined;
  if (input.environment !== undefined) {
    const parsed = parseEnvironment(input.environment);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
    environment = parsed.success;
  }

  let configPatch: Readonly<Record<string, unknown>> | undefined;
  if (input.config !== undefined) {
    if (!plainRecord(input.config)) return invalid("`config` must be an object.");
    const patch: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(input.config)) {
      const refusal = configFieldRefusal(key, driver);
      if (refusal !== undefined) return Result.fail(refusal);
      if (driver !== undefined && !driver.fieldNames.has(key)) {
        return invalid(`Unknown setting "${key}" for ${driver.label}.`);
      }
      if (value !== undefined) patch[key] = value;
    }
    configPatch = patch;
  }

  let baseUrl: string | undefined;
  if (input.baseUrl !== undefined) {
    if (driver !== undefined && !driver.fieldNames.has("baseUrl")) {
      return invalid(`\`baseUrl\` is not a setting for ${driver.label}.`);
    }
    const parsed = parseBaseUrl(input.baseUrl);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
    baseUrl = parsed.success;
  }

  let apiMode: "chat" | "responses" | undefined;
  if (input.apiFormat !== undefined) {
    if (driver !== undefined && !driver.fieldNames.has("apiMode")) {
      return invalid(`\`apiFormat\` is not a setting for ${driver.label}.`);
    }
    if (input.apiFormat === "chat_completions") apiMode = "chat";
    else if (input.apiFormat === "responses") apiMode = "responses";
    else return invalid("`apiFormat` must be chat_completions or responses.");
  }

  let models: ReadonlyArray<CustomModelSetting> | undefined;
  if (input.models !== undefined) {
    if (driver !== undefined && !driver.fieldNames.has("customModels")) {
      return invalid(`\`models\` is not a setting for ${driver.label}.`);
    }
    const parsed = parseModels(input.models);
    if (Result.isFailure(parsed)) return Result.fail(parsed.failure);
    models = parsed.success;
  }

  return Result.succeed({
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(environment === undefined ? {} : { environment }),
    ...(configPatch === undefined ? {} : { configPatch }),
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiMode === undefined ? {} : { apiMode }),
    ...(models === undefined ? {} : { models }),
  });
};

const resolveExisting = (
  current: ServerSettings,
  instanceId: ProviderInstanceId,
): Result.Result<{ readonly base: ProviderInstanceConfig; readonly builtIn: boolean }, string> => {
  const saved = Object.hasOwn(current.providerInstances, instanceId)
    ? current.providerInstances[instanceId]
    : undefined;
  if (saved !== undefined) {
    return Result.succeed({ base: saved, builtIn: isBuiltInInstance(instanceId, saved.driver) });
  }
  const builtIn = builtInDefaultDriver(instanceId);
  if (builtIn !== undefined) {
    return Result.succeed({ base: { driver: builtIn.driver }, builtIn: true });
  }
  return invalid(`Unknown provider instance "${instanceId}". Read the provider list first.`);
};

const removeNote = (
  current: ServerSettings,
  instanceId: ProviderInstanceId,
  builtIn: boolean,
): string | undefined => {
  const notes: Array<string> = [];
  if (builtIn) {
    notes.push(`${instanceId} is a built-in provider, so its settings were reset to defaults.`);
  }
  if (current.defaultModelSelection?.instanceId === instanceId) {
    notes.push(`${instanceId} was the saved default model.`);
  }
  if (current.textGenerationModelSelection?.instanceId === instanceId) {
    notes.push(`${instanceId} was the saved text generation choice.`);
  }
  return notes.length === 0 ? undefined : notes.join(" ");
};

const planEnvironment = (
  base: ProviderInstanceEnvironment | undefined,
  updates: ReadonlyArray<ParsedEnvironmentEntry>,
): ReadonlyArray<EnvironmentPlanEntry> => {
  const order: Array<string> = [];
  const baseByName = new Map<string, ProviderInstanceEnvironmentVariable>();
  for (const variable of base ?? []) {
    if (!baseByName.has(variable.name)) order.push(variable.name);
    baseByName.set(variable.name, variable);
  }
  const updateByName = new Map(updates.map((entry) => [entry.name, entry.spec] as const));
  for (const name of updateByName.keys()) {
    if (!order.includes(name)) order.push(name);
  }
  const entries: Array<EnvironmentPlanEntry> = [];
  for (const name of order) {
    const spec = updateByName.get(name);
    if (spec !== undefined) {
      if (spec.kind === "null") continue;
      entries.push({
        kind: "set",
        name,
        spec,
        sensitive: spec.kind === "literal" ? looksLikeSecretEnvironmentName(name) : true,
      });
      continue;
    }
    const variable = baseByName.get(name);
    if (variable !== undefined) entries.push({ kind: "keep", variable });
  }
  return entries;
};

export const validateProviderRemoveInput = (
  input: MaestroProviderUpdateInput,
): Result.Result<void, string> => {
  if (input.action !== "remove") return Result.succeed(undefined);
  for (const [key, value] of Object.entries(input)) {
    if (
      value === undefined ||
      key === "action" ||
      key === "instanceId" ||
      key === "environmentId"
    ) {
      continue;
    }
    return invalid(
      `Removing a provider does not take \`${key}\`; pass only \`instanceId\` and \`environmentId\`.`,
    );
  }
  return Result.succeed(undefined);
};

export const planProviderUpdate = (
  input: MaestroProviderUpdateInput,
  current: ServerSettings,
): Result.Result<ProviderUpdatePlan, string> => {
  const { action, instanceId } = input;

  if (action === "remove") {
    const removeCheck = validateProviderRemoveInput(input);
    if (Result.isFailure(removeCheck)) return Result.fail(removeCheck.failure);
    const existing = resolveExisting(current, instanceId);
    if (Result.isFailure(existing)) return Result.fail(existing.failure);
    const note = removeNote(current, instanceId, existing.success.builtIn);
    return Result.succeed({
      action,
      instanceId,
      builtIn: existing.success.builtIn,
      ...(note === undefined ? {} : { note }),
    });
  }

  let base: ProviderInstanceConfig;
  let builtIn: boolean;
  let driverInfo: ProviderDriverInfo | undefined;

  if (action === "create") {
    if (input.driver === undefined) {
      return invalid("`driver` is required to create a provider.");
    }
    if (
      Object.hasOwn(current.providerInstances, instanceId) ||
      builtInDefaultDriver(instanceId) !== undefined
    ) {
      return invalid(`Provider instance "${instanceId}" already exists.`);
    }
    driverInfo = getProviderDriver(input.driver);
    if (driverInfo === undefined) {
      return invalid(`Unknown provider driver "${input.driver}".`);
    }
    base = { driver: input.driver };
    builtIn = false;
  } else {
    const existing = resolveExisting(current, instanceId);
    if (Result.isFailure(existing)) return Result.fail(existing.failure);
    base = existing.success.base;
    builtIn = existing.success.builtIn;
    if (input.driver !== undefined && input.driver !== base.driver) {
      return invalid("A provider's driver cannot be changed; remove it and create a new one.");
    }
    driverInfo = getProviderDriver(base.driver);
    if (driverInfo === undefined) {
      return invalid(`The driver "${base.driver}" is not available in this KCode.`);
    }
  }

  const parsedResult = validateProviderUpdateFields(input, driverInfo);
  if (Result.isFailure(parsedResult)) return Result.fail(parsedResult.failure);
  const parsed = parsedResult.success;

  let config: Record<string, unknown> = plainRecord(base.config) ? { ...base.config } : {};
  if (input.preset !== undefined) {
    const preset = driverInfo.presets.find((candidate) => candidate.id === input.preset);
    if (preset !== undefined) config = { ...config, ...preset.config };
  }
  for (const [key, value] of Object.entries(parsed.configPatch ?? {})) {
    if (value === null) delete config[key];
    else config[key] = value;
  }
  if (parsed.baseUrl !== undefined) config.baseUrl = parsed.baseUrl;
  if (parsed.apiMode !== undefined) config.apiMode = parsed.apiMode;
  if (parsed.models !== undefined) {
    if (parsed.models.length === 0) delete config.customModels;
    else config.customModels = parsed.models;
  }

  let secretField: string | undefined;
  if (parsed.apiKey !== undefined) {
    secretField = secretFieldForDriver(driverInfo);
    if (secretField === undefined) return invalid("This provider has no API key setting.");
    if (parsed.apiKey.kind === "null") delete config[secretField];
    else if (parsed.apiKey.kind === "literal") config[secretField] = parsed.apiKey.value;
    else config[secretField] = "secret";
  }

  let enabled = base.enabled;
  if (typeof config.enabled === "boolean" && enabled === undefined) enabled = config.enabled;
  delete config.enabled;

  const rawConfig = Object.fromEntries(
    Object.entries(config).filter(([, value]) => value !== undefined),
  );
  const mutableConfig = Object.fromEntries(
    Object.entries(rawConfig).filter(([key]) => driverInfo.fieldNames.has(key)),
  );
  const decodeSettings = settingsDecoders.get(driverInfo.driver);
  const decoded =
    decodeSettings === undefined ? Result.fail(undefined) : decodeSettings(mutableConfig);
  if (Result.isFailure(decoded)) {
    return invalid(`The settings do not match the ${driverInfo.label} provider settings.`);
  }
  const decodedRecord = decoded.success;
  const configOut: Record<string, unknown> = {};
  for (const key of Object.keys(rawConfig)) {
    if (key === "enabled") continue;
    const value = driverInfo.fieldNames.has(key) ? decodedRecord[key] : rawConfig[key];
    if (value !== undefined) configOut[key] = value;
  }

  const finalEnabled = input.enabled ?? enabled;
  const instance = buildProviderInstance(base, {
    ...(finalEnabled === undefined ? {} : { enabled: finalEnabled }),
    ...(input.displayName === undefined ? {} : { displayName: input.displayName }),
    config: configOut,
  });

  return Result.succeed({
    action,
    instanceId,
    builtIn,
    instance,
    ...(secretField === undefined ? {} : { secretField }),
    ...(parsed.apiKey === undefined ? {} : { secret: parsed.apiKey }),
    ...(parsed.environment === undefined
      ? {}
      : { environment: planEnvironment(base.environment, parsed.environment) }),
  });
};

export type ResolvedSecret = (spec: SecretValueSpec) => Effect.Effect<string | null, string>;
