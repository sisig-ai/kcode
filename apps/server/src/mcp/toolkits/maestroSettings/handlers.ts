/** Maestro alone reads and changes these, here or on a linked machine it holds a full-access link to. */
import {
  type AgentInstructionsContent,
  ClientServerSettingsPatch,
  ClientSettingsPatch,
  decodePushedClientSetting,
  type GlobalSkillError,
  MAESTRO_SETTINGS_EXCLUDED_KEYS,
  OrchestratorMcpFailure,
  PROVIDER_DISPLAY_NAMES,
  type ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  resolveProviderInstanceEnabled,
  type ServerRemoveKeybindingInput,
  ServerSettings,
  ServerSettingsPatch,
  type ServerUpsertKeybindingInput,
} from "@kcode/contracts";
import { compileResolvedKeybindingRule } from "@kcode/shared/keybindings";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { maestroOnly } from "../../maestroOnly.ts";
import { unavailable } from "../../threadAccess.ts";
import {
  getProviderDriver,
  looksLikeSecretConfigName,
  looksLikeSecretEnvironmentName,
} from "../maestroProviders/drivers.ts";
import { buildProviderInstance, mergeProviderConfig } from "../maestroProviders/instance.ts";
import { environmentView, sanitizedProviderConfigEntry } from "../maestroProviders/view.ts";
import { withProviderWriteLock } from "../maestroProviders/writeLock.ts";
import {
  MaestroSettingsServerKeys,
  MaestroSettingsToolkit,
  type MaestroProviderUpdate,
  type MaestroSettingsReadInput,
  type MaestroSettingsUpdateInput,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const encodeServerSettings = Schema.encodeEffect(ServerSettings);
const decodeClientServerSettingsPatch = Schema.decodeResult(ClientServerSettingsPatch);

const globalSkillFailure = (error: GlobalSkillError) =>
  new OrchestratorMcpFailure({
    code: error.code === "store" ? "orchestration_error" : "invalid_request",
    message: error.message,
  });

const keybindingsFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "KCode could not read or save its keybindings.",
  });

const providersView = (settings: ServerSettings) =>
  Object.entries(deriveProviderInstanceConfigMap(settings)).map(([instanceId, instance]) => {
    const displayName = instance.displayName ?? PROVIDER_DISPLAY_NAMES[instance.driver];
    return {
      instanceId,
      driver: instance.driver,
      ...(displayName === undefined ? {} : { displayName }),
      enabled: resolveProviderInstanceEnabled(instance),
    };
  });

type View = Record<string, unknown>;

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const configValueUnchanged = (saved: unknown, next: unknown): boolean =>
  saved === next || JSON.stringify(saved) === JSON.stringify(next);

const changedSecretConfigKey = (
  driver: ProviderDriverKind,
  config: Readonly<Record<string, unknown>>,
  savedConfig: unknown,
): string | undefined => {
  const info = getProviderDriver(driver);
  const saved = plainRecord(savedConfig) ? savedConfig : {};
  for (const [key, value] of Object.entries(config)) {
    if (value === undefined) continue;
    if (Object.hasOwn(saved, key) && configValueUnchanged(saved[key], value)) continue;
    const knownNonSecret =
      info !== undefined && info.fieldNames.has(key) && !info.secretFields.includes(key);
    if (!knownNonSecret && looksLikeSecretConfigName(key)) return key;
  }
  return undefined;
};

const secretConfigFailure = (key: string) =>
  invalid(`Set provider secrets with maestro_provider_update, not in \`config.${key}\`.`);

const providerInstancesView = (
  settings: ServerSettings,
  redacted: unknown,
): Record<string, unknown> => {
  if (!plainRecord(redacted)) return {};
  return Object.fromEntries(
    Object.entries(redacted).map(([instanceId, raw]) => {
      if (!plainRecord(raw)) return [instanceId, raw];
      const { environment: _environment, ...rest } = raw;
      const driver =
        typeof raw.driver === "string" ? (raw.driver as ProviderDriverKind) : undefined;
      const config = plainRecord(raw.config)
        ? Object.fromEntries(
            Object.entries(raw.config).map(([key, value]) => [
              key,
              sanitizedProviderConfigEntry(driver, key, value),
            ]),
          )
        : raw.config;
      const environment = environmentView(
        settings.providerInstances[instanceId as ProviderInstanceId]?.environment,
      );
      return [
        instanceId,
        {
          ...rest,
          ...(config === undefined ? {} : { config }),
          ...(environment === undefined ? {} : { environment }),
        },
      ];
    }),
  );
};

/** What `maestro_settings_read` shows, for whatever mix of server keys and sections is asked for. */
const settingsView = Effect.fn("MaestroSettingsToolkit.view")(function* (
  settings: ServerSettings,
  keys: ReadonlyArray<string>,
) {
  const excluded: ReadonlySet<string> = new Set(MAESTRO_SETTINGS_EXCLUDED_KEYS);
  // Encode so durations, brands, and secret slots come out as the JSON clients receive.
  const redacted = (yield* encodeServerSettings(
    Settings.redactServerSettingsForClient(settings, {
      secretReferences: true,
      httpUsageLimitSources: true,
    }),
  ).pipe(Effect.mapError(unavailable))) as unknown as View;
  const view: View = {};
  for (const key of keys) {
    if (excluded.has(key)) continue;
    if (key === "providers") {
      view.providers = providersView(settings);
    } else if (key === "providerInstances") {
      view.providerInstances = providerInstancesView(settings, redacted.providerInstances);
    } else if (key === "agentInstructions") {
      const instructions = yield* (yield* GlobalSkillService.GlobalSkillService)
        .agentInstructions()
        .pipe(Effect.mapError(globalSkillFailure));
      view.agentInstructions = {
        content: instructions.content,
        replaceGlobal: instructions.replaceGlobal,
      };
    } else if (key === "keybindings") {
      const snapshot = yield* (yield* Keybindings.Keybindings).getSnapshot.pipe(
        Effect.mapError(keybindingsFailure),
      );
      view.keybindings = { rules: snapshot.keybindings, issues: snapshot.issues };
    } else if (key === "clientSettings") {
      view.clientSettings = {
        pushed: redacted.pushedClientSettings,
        keys: Object.keys(ClientSettingsPatch.fields),
      };
    } else {
      // Absent and unset fields encode to undefined, which JSON cannot carry.
      const value = redacted[key];
      if (value !== undefined) view[key] = value;
    }
  }
  return view;
});

const excludedKeyMessage = (key: string) =>
  key === "threadGroupsEnabled"
    ? "KCode keeps thread groups off: threadGroupsEnabled cannot be changed."
    : `Linking environments stays with the user: ${key} can only be changed in Settings by the user.`;

/** A patch key a client may write, or the reason Maestro's tool will not take it. */
function patchKeyRefusal(key: string): OrchestratorMcpFailure | undefined {
  if ((MAESTRO_SETTINGS_EXCLUDED_KEYS as ReadonlyArray<string>).includes(key)) {
    return new OrchestratorMcpFailure({
      code: "capability_denied",
      message: excludedKeyMessage(key),
    });
  }
  if (Object.hasOwn(ClientServerSettingsPatch.fields, key)) return undefined;
  if (key === "pushedClientSettings") {
    return invalid("Send per-device settings in `clientSettings`, not in `patch`.");
  }
  if (Object.hasOwn(ServerSettingsPatch.fields, key)) {
    return invalid(`KCode's theme is set with kcode_theme_set, not here: ${key}.`);
  }
  return invalid(`Unknown setting "${key}". Read maestro_settings_read for the names.`);
}

const decodeSettingsPatch = (raw: Record<string, unknown>) => {
  for (const key of Object.keys(raw)) {
    const refusal = patchKeyRefusal(key);
    if (refusal !== undefined) return Result.fail(refusal);
  }
  return decodeClientServerSettingsPatch(raw).pipe(
    Result.mapError((error) => invalid(`The settings patch does not decode: ${error.message}`)),
    Result.map((decoded) => decoded as ServerSettingsPatch),
  );
};

/** Every provider change, built from the saved entry so untouched fields survive. */
const providerWrites = (updates: ReadonlyArray<MaestroProviderUpdate>, current: ServerSettings) => {
  const known = deriveProviderInstanceConfigMap(current);
  const writes: Array<{
    readonly instanceId: ProviderInstanceId;
    readonly instance: ProviderInstanceConfig;
  }> = [];
  for (const update of updates) {
    const saved = Object.hasOwn(current.providerInstances, update.instanceId)
      ? current.providerInstances[update.instanceId]
      : undefined;
    const builtIn = known[update.instanceId];
    const base =
      saved ?? builtIn ?? (update.driver === undefined ? undefined : { driver: update.driver });
    if (base === undefined) {
      return Result.fail(
        invalid(
          `Unknown provider instance "${update.instanceId}". Pass \`driver\` to create it, or read the provider list first.`,
        ),
      );
    }
    const driver = update.driver ?? base.driver;
    if (update.config !== undefined) {
      const secretField = changedSecretConfigKey(driver, update.config, base.config);
      if (secretField !== undefined) return Result.fail(secretConfigFailure(secretField));
    }
    const environment = update.environment?.map((variable) =>
      looksLikeSecretEnvironmentName(variable.name) && !variable.sensitive
        ? { ...variable, sensitive: true }
        : variable,
    );
    const built = buildProviderInstance(base, {
      ...(update.driver === undefined ? {} : { driver: update.driver }),
      ...(update.enabled === undefined ? {} : { enabled: update.enabled }),
      ...(update.displayName === undefined ? {} : { displayName: update.displayName }),
      ...(environment === undefined ? {} : { environment }),
      ...(update.config === undefined
        ? {}
        : { config: mergeProviderConfig(base.config, update.config) }),
    });
    if (update.environment !== undefined && update.environment.length === 0) {
      const { environment: _removed, ...instance } = built;
      writes.push({ instanceId: update.instanceId, instance });
    } else {
      writes.push({ instanceId: update.instanceId, instance: built });
    }
  }
  return Result.succeed(writes);
};

const keybindingWrites = (
  upsert: ReadonlyArray<ServerUpsertKeybindingInput>,
  remove: ReadonlyArray<ServerRemoveKeybindingInput>,
) => {
  for (const rule of [...upsert, ...remove]) {
    if (compileResolvedKeybindingRule(rule) === null) {
      return Result.fail(
        invalid(`"${rule.key}" for ${rule.command} is not a keybinding KCode can read.`),
      );
    }
  }
  return Result.succeed(undefined);
};

const clientSettingWrites = (raw: Record<string, unknown>) => {
  const values: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    const decoded = decodePushedClientSetting(key, value);
    if (Result.isFailure(decoded)) return Result.fail(invalid(decoded.failure));
    values[key] = (decoded.success as Record<string, unknown>)[key];
  }
  return Result.succeed(values);
};

const hasEntries = (values: ReadonlyArray<unknown> | undefined) =>
  values !== undefined && values.length > 0;

const update = Effect.fn("MaestroSettingsToolkit.update")(function* (
  input: MaestroSettingsUpdateInput,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const settingsService = yield* Settings.ServerSettingsService;
  const globalSkills = yield* GlobalSkillService.GlobalSkillService;
  const keybindings = yield* Keybindings.Keybindings;
  const current = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
  const redactedCurrent = Settings.redactServerSettingsForClient(current, {
    secretReferences: true,
    httpUsageLimitSources: true,
  });

  const patchKeys = input.patch === undefined ? [] : Object.keys(input.patch);
  const providers = hasEntries(input.providers) ? input.providers : undefined;
  const instructions =
    input.agentInstructions !== undefined &&
    (input.agentInstructions.content !== undefined ||
      input.agentInstructions.replaceGlobal !== undefined)
      ? input.agentInstructions
      : undefined;
  const keybindingChanges =
    input.keybindings !== undefined &&
    (hasEntries(input.keybindings.upsert) || hasEntries(input.keybindings.remove))
      ? { upsert: input.keybindings.upsert ?? [], remove: input.keybindings.remove ?? [] }
      : undefined;
  const clientSettings =
    input.clientSettings === undefined || Object.keys(input.clientSettings).length === 0
      ? undefined
      : input.clientSettings;

  if (
    patchKeys.length === 0 &&
    providers === undefined &&
    instructions === undefined &&
    keybindingChanges === undefined &&
    clientSettings === undefined
  ) {
    return yield* invalid(
      "Give `patch`, `providers`, `agentInstructions`, `keybindings`, or `clientSettings`.",
    );
  }

  // Everything is checked before the first write, so a bad section leaves nothing half-applied.
  const patch =
    input.patch === undefined
      ? undefined
      : yield* Effect.fromResult(decodeSettingsPatch(input.patch));
  for (const [instanceId, instance] of Object.entries(patch?.providerInstances ?? {})) {
    if (!plainRecord(instance.config)) continue;
    const key = changedSecretConfigKey(
      instance.driver,
      instance.config,
      redactedCurrent.providerInstances[instanceId as ProviderInstanceId]?.config,
    );
    if (key !== undefined) return yield* secretConfigFailure(key);
  }
  const providerPlan =
    providers === undefined
      ? undefined
      : yield* Effect.fromResult(providerWrites(providers, redactedCurrent));
  if (keybindingChanges !== undefined) {
    yield* Effect.fromResult(keybindingWrites(keybindingChanges.upsert, keybindingChanges.remove));
  }
  const clientPlan =
    clientSettings === undefined
      ? undefined
      : yield* Effect.fromResult(clientSettingWrites(clientSettings));
  let nextInstructions:
    | { readonly content: AgentInstructionsContent; readonly replaceGlobal: boolean }
    | undefined;
  if (instructions !== undefined) {
    const existing = yield* globalSkills
      .agentInstructions()
      .pipe(Effect.mapError(globalSkillFailure));
    nextInstructions = {
      content: instructions.content ?? existing.content,
      replaceGlobal: instructions.replaceGlobal ?? existing.replaceGlobal,
    };
  }

  let saved = current;
  if (patch !== undefined) {
    saved = yield* settingsService.updateSettings(patch).pipe(Effect.mapError(unavailable));
  }
  for (const write of providerPlan ?? []) {
    saved = yield* settingsService
      .updateProviderInstance({
        operation: "upsert",
        instanceId: write.instanceId,
        instance: write.instance,
      })
      .pipe(Effect.mapError(unavailable));
  }
  if (nextInstructions !== undefined) {
    yield* globalSkills
      .updateAgentInstructions({
        ...nextInstructions,
        ...(scope.thread === undefined ? {} : { threadId: scope.thread.threadId }),
      })
      .pipe(Effect.mapError(globalSkillFailure));
  }
  if (keybindingChanges !== undefined) {
    // A rule the user replaced is removed first, so the new one can take its place.
    for (const rule of keybindingChanges.remove) {
      yield* keybindings.removeKeybindingRule(rule).pipe(Effect.mapError(keybindingsFailure));
    }
    for (const rule of keybindingChanges.upsert) {
      yield* keybindings.upsertKeybindingRule(rule).pipe(Effect.mapError(keybindingsFailure));
    }
  }
  if (clientPlan !== undefined) {
    const setAt = DateTime.formatIso(yield* DateTime.now);
    saved = yield* settingsService
      .updateSettings({
        pushedClientSettings: {
          ...saved.pushedClientSettings,
          ...Object.fromEntries(
            Object.entries(clientPlan).map(([key, value]) => [key, { value, setAt }]),
          ),
        },
      })
      .pipe(Effect.mapError(unavailable));
  }

  const updated = [
    ...patchKeys,
    ...(providerPlan === undefined ? [] : ["providers"]),
    ...(nextInstructions === undefined ? [] : ["agentInstructions"]),
    ...(keybindingChanges === undefined ? [] : ["keybindings"]),
    ...(clientPlan === undefined ? [] : ["clientSettings"]),
  ];
  return {
    environmentId: scope.environmentId,
    updated,
    settings: yield* settingsView(saved, updated),
  };
});

export const layer = McpToolAccess.toLayer(MaestroSettingsToolkit, {
  maestro_settings_read: McpToolAccess.reads((input: MaestroSettingsReadInput) =>
    Effect.gen(function* () {
      yield* maestroOnly();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const settingsService = yield* Settings.ServerSettingsService;
      const settings = yield* settingsService.getSettings.pipe(Effect.mapError(unavailable));
      const excludedRequested = MAESTRO_SETTINGS_EXCLUDED_KEYS.find((key) =>
        input.keys?.includes(key),
      );
      if (excludedRequested !== undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "capability_denied",
          message: excludedKeyMessage(excludedRequested),
        });
      }
      const keys = input.keys ?? [...MaestroSettingsServerKeys, "providers"];
      return {
        environmentId: scope.environmentId,
        settings: yield* settingsView(settings, keys),
      };
    }),
  ),
  maestro_settings_update: McpToolAccess.writesEnvironment((input, check) =>
    Effect.gen(function* () {
      yield* maestroOnly();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
      const run = Effect.gen(function* () {
        // The turn may have ended, or the thread's modes changed, while this waited for the lock.
        yield* check;
        const write = update(input);
        return yield* input.providers !== undefined && input.providers.length > 0
          ? withProviderWriteLock(write)
          : write;
      });
      return yield* scope.thread === undefined
        ? run
        : executor.withLock(scope.thread.threadId, run);
    }),
  ),
});
