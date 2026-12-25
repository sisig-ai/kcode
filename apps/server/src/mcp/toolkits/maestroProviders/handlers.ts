/** Maestro alone reads and changes providers, here or on a linked machine it holds a full-access link to. */
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  type ProjectId,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ServerProvider,
  type ServerSettings,
  type ServerSettingsError,
  resolveProviderInstanceEnabled,
} from "@kcode/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";

import * as ProviderInstanceRegistryMutator from "../../../provider/ProviderInstanceRegistryMutator.ts";
import { deriveProviderInstanceConfigMap } from "../../../provider/ProviderInstanceRegistryHydration.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { maestroOnly } from "../../maestroOnly.ts";
import * as ThreadAccess from "../../threadAccess.ts";
import { getProviderDriver } from "./drivers.ts";
import {
  planProviderUpdate,
  validateProviderRemoveInput,
  validateProviderUpdateFields,
  type ProviderUpdatePlan,
  type SecretValueSpec,
} from "./instance.ts";
import { withProviderWriteLock } from "./writeLock.ts";
import {
  buildProviderView,
  driversCatalogView,
  providerInstancesFromSettings,
  type ProviderInstanceEntry,
  type ProviderViewResult,
} from "./view.ts";
import {
  MaestroProvidersToolkit,
  type MaestroProviderUpdateInput,
  type MaestroProvidersReadInput,
} from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });

const ASK_AGAIN =
  "The secretRef was already used. Ask the user for the key again with request_secret.";

const REFRESH_TIMEOUT = Duration.seconds(15);

const redact = (settings: ServerSettings) =>
  Settings.redactServerSettingsForClient(settings, {
    secretReferences: true,
    httpUsageLimitSources: true,
  });

const settingsReadFailure = () =>
  new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: "KCode could not read its provider settings.",
  });

const settingsFailure = (error: ServerSettingsError, note?: string): OrchestratorMcpFailure => {
  const message = note === undefined ? error.message : `${error.message} ${note}`;
  if (
    error.operation === "write-managed-setting" ||
    error.operation === "use-disallowed-provider"
  ) {
    return new OrchestratorMcpFailure({ code: "capability_denied", message });
  }
  if (error.operation === "create-provider-instance") {
    return new OrchestratorMcpFailure({
      code: "invalid_request",
      message:
        error.providerInstanceId === undefined
          ? "That provider instance already exists."
          : `Provider instance "${error.providerInstanceId}" already exists.`,
    });
  }
  return new OrchestratorMcpFailure({
    code: "orchestration_error",
    message: `KCode could not save the provider settings (${error.operation}).`,
  });
};

const plainRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const secretSpecsInInput = (input: MaestroProviderUpdateInput): ReadonlyArray<SecretValueSpec> => {
  const parsed = validateProviderUpdateFields(input, undefined);
  if (Result.isFailure(parsed)) return [];
  const { apiKey, environment } = parsed.success;
  return [
    ...(apiKey === undefined ? [] : [apiKey]),
    ...(environment?.map((entry) => entry.spec) ?? []),
  ];
};

const secretSourceInInput = (input: MaestroProviderUpdateInput): boolean =>
  secretSpecsInInput(input).some((spec) => spec.kind === "secretRef" || spec.kind === "file");

const filesInInput = (input: MaestroProviderUpdateInput): ReadonlyArray<string> => [
  ...new Set(
    secretSpecsInInput(input).flatMap((spec) => (spec.kind === "file" ? [spec.file] : [])),
  ),
];

const removeFiles = Effect.fn("MaestroProvidersToolkit.removeFiles")(function* (
  input: MaestroProviderUpdateInput,
) {
  if (input.action === "remove") return;
  const files = filesInInput(input);
  if (files.length === 0) return;
  const secretRequests = yield* SecretRequests.SecretRequests;
  for (const file of files) yield* secretRequests.removeFile({ file });
});

interface ConsumedSecrets {
  consumedRef: boolean;
  readonly projectId: ProjectId | undefined;
  readonly secretRequests: SecretRequests.SecretRequests["Service"];
}

const resolveSpec = (
  spec: SecretValueSpec,
  state: ConsumedSecrets,
): Effect.Effect<string | null, OrchestratorMcpFailure> => {
  if (spec.kind === "null") return Effect.succeed(null);
  if (spec.kind === "literal") return Effect.succeed(spec.value);
  if (spec.kind === "file") {
    return state.secretRequests
      .readFile({ file: spec.file })
      .pipe(Effect.mapError((error) => invalid(error.message)));
  }
  if (state.projectId === undefined) {
    return Effect.fail(
      invalid("A `secretRef` can only be used from the thread that asked for it."),
    );
  }
  return state.secretRequests.consume({ ref: spec.ref, projectId: state.projectId }).pipe(
    Effect.tap(() =>
      Effect.sync(() => {
        state.consumedRef = true;
      }),
    ),
    Effect.mapError((error) => invalid(error.message)),
  );
};

const withConsumedNote = <A>(
  effect: Effect.Effect<A, OrchestratorMcpFailure>,
  state: ConsumedSecrets,
) =>
  effect.pipe(
    Effect.mapError((error) =>
      state.consumedRef
        ? new OrchestratorMcpFailure({
            code: error.code,
            message: `${error.message} ${ASK_AGAIN}`,
          })
        : error,
    ),
  );

const needsProjectId = (plan: ProviderUpdatePlan): boolean =>
  plan.secret?.kind === "secretRef" ||
  plan.environment?.some((entry) => entry.kind === "set" && entry.spec.kind === "secretRef") ===
    true;

const resolvePlan = Effect.fn("MaestroProvidersToolkit.resolvePlan")(function* (
  plan: ProviderUpdatePlan,
  state: ConsumedSecrets,
): Effect.fn.Return<ProviderInstanceConfig | undefined, OrchestratorMcpFailure> {
  if (plan.instance === undefined) return plan.instance;
  const config = plainRecord(plan.instance.config) ? { ...plan.instance.config } : {};
  if (plan.secretField !== undefined && plan.secret !== undefined) {
    const value = yield* resolveSpec(plan.secret, state);
    if (value === null) delete config[plan.secretField];
    else config[plan.secretField] = value;
  }
  if (plan.environment === undefined) return { ...plan.instance, config };
  const next: Array<ProviderInstanceEnvironmentVariable> = [];
  for (const entry of plan.environment) {
    if (entry.kind === "keep") {
      next.push(entry.variable);
      continue;
    }
    const value = yield* resolveSpec(entry.spec, state);
    if (value !== null) {
      next.push({
        name: entry.name,
        value,
        sensitive: entry.sensitive,
      });
    }
  }
  const { environment: _oldEnvironment, ...rest } = plan.instance;
  return {
    ...rest,
    config,
    ...(next.length === 0 ? {} : { environment: next }),
  };
});

const mergedInput = (
  input: MaestroProviderUpdateInput,
  resolved:
    | {
        readonly apiKey?: string | null;
        readonly environment?: Record<string, string | null>;
      }
    | undefined,
): MaestroProviderUpdateInput =>
  resolved === undefined
    ? input
    : {
        ...input,
        ...(resolved.apiKey === undefined ? {} : { apiKey: resolved.apiKey }),
        ...(resolved.environment === undefined ? {} : { environment: resolved.environment }),
      };

interface PreparedForwardedUpdate {
  readonly params: MaestroProviderUpdateInput;
  readonly failureNote?: string;
}

const prepareForwardedUpdate = Effect.fn("MaestroProvidersToolkit.prepareForwardedUpdate")(
  function* (
    params: MaestroProviderUpdateInput,
    environmentId: EnvironmentId,
  ): Effect.fn.Return<
    PreparedForwardedUpdate,
    OrchestratorMcpFailure,
    | McpInvocationContext.McpInvocationContext
    | SecretRequests.SecretRequests
    | PeerForwarding.PeerForwarding
    | ThreadManagementService.ThreadManagementService
  > {
    yield* maestroOnly();
    const scope = yield* McpInvocationContext.McpInvocationContext;
    const removeCheck = validateProviderRemoveInput(params);
    if (Result.isFailure(removeCheck)) return yield* invalid(removeCheck.failure);

    const driver = params.driver === undefined ? undefined : getProviderDriver(params.driver);
    if (params.driver !== undefined && driver === undefined) {
      return yield* invalid(`Unknown provider driver "${params.driver}".`);
    }
    if (params.action === "create" && params.driver === undefined) {
      return yield* invalid("`driver` is required to create a provider.");
    }
    const parsedResult = validateProviderUpdateFields(params, driver);
    if (Result.isFailure(parsedResult)) return yield* invalid(parsedResult.failure);
    const parsed = parsedResult.success;

    const hasSecretRef =
      parsed.apiKey?.kind === "secretRef" ||
      parsed.environment?.some((entry) => entry.spec.kind === "secretRef") === true;
    const hasFile =
      parsed.apiKey?.kind === "file" ||
      parsed.environment?.some((entry) => entry.spec.kind === "file") === true;
    if (!hasSecretRef && !hasFile) return { params };

    if (scope.client?.linked === true) {
      return yield* invalid(
        "A linked call cannot send a `secretRef` or `file`; those belong to the calling machine.",
      );
    }
    const caller = yield* ThreadAccess.readCaller();
    const secretRequests = yield* SecretRequests.SecretRequests;
    const state: ConsumedSecrets = {
      consumedRef: false,
      projectId: caller.caller?.projectId,
      secretRequests,
    };
    if (hasSecretRef && state.projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
    if (hasSecretRef || hasFile) {
      const forwarding = yield* PeerForwarding.PeerForwarding;
      const checked = yield* forwarding.call(
        scope,
        MaestroProvidersToolkit.tools.maestro_providers_read,
        environmentId,
        params.action === "update"
          ? { environmentId, instanceId: params.instanceId }
          : { environmentId },
      );
      if (params.action === "update") {
        const provider = checked.providers.find((entry) => entry.instanceId === params.instanceId);
        if (provider === undefined) {
          return yield* invalid(`Unknown provider instance "${params.instanceId}".`);
        }
        if (params.driver !== undefined && params.driver !== provider.driver) {
          return yield* invalid(
            "A provider's driver cannot be changed; remove it and create a new one.",
          );
        }
        const targetDriver = getProviderDriver(provider.driver);
        if (targetDriver === undefined) {
          return yield* invalid(`The driver "${provider.driver}" is not available in this KCode.`);
        }
        const validated = validateProviderUpdateFields(params, targetDriver);
        if (Result.isFailure(validated)) return yield* invalid(validated.failure);
      } else if (
        params.action === "create" &&
        checked.providers.some((entry) => entry.instanceId === params.instanceId)
      ) {
        return yield* invalid(`Provider instance "${params.instanceId}" already exists.`);
      }
    }

    let apiKey: string | null | undefined;
    let environment: Record<string, string | null> | undefined;
    const resolve = Effect.gen(function* () {
      if (parsed.apiKey !== undefined) {
        apiKey = yield* resolveSpec(parsed.apiKey, state);
      }
      if (parsed.environment !== undefined) {
        const next: Record<string, string | null> = {};
        for (const entry of parsed.environment) {
          next[entry.name] = yield* resolveSpec(entry.spec, state);
        }
        environment = next;
      }
    });
    yield* withConsumedNote(resolve, state);
    return {
      params: mergedInput(params, {
        ...(parsed.apiKey === undefined ? {} : { apiKey: apiKey ?? null }),
        ...(parsed.environment === undefined ? {} : { environment: environment ?? {} }),
      }),
      ...(state.consumedRef ? { failureNote: ASK_AGAIN } : {}),
    };
  },
);

const refreshAfterSave = Effect.fn("MaestroProvidersToolkit.refreshAfterSave")(function* (
  plan: ProviderUpdatePlan,
  saved: ServerSettings,
): Effect.fn.Return<
  {
    readonly target: ProviderInstanceEntry | undefined;
    readonly pending: boolean;
    readonly snapshot: ServerProvider | undefined;
  },
  never,
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator
  | ProviderRegistry.ProviderRegistry
> {
  const mutator = yield* ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator;
  yield* mutator.reconcile(deriveProviderInstanceConfigMap(saved));
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const entries = providerInstancesFromSettings(redact(saved));
  const target = entries.find((entry) => entry.instanceId === plan.instanceId);
  let pending = false;
  if (plan.action === "remove" && !plan.builtIn) {
    yield* registry.refreshUsageLimits(plan.instanceId).pipe(Effect.timeoutOption(REFRESH_TIMEOUT));
  } else if (target !== undefined) {
    if (resolveProviderInstanceEnabled(target.instance)) {
      const refreshed = yield* registry
        .refreshInstance(plan.instanceId)
        .pipe(Effect.timeoutOption(REFRESH_TIMEOUT));
      pending = Option.isNone(refreshed);
    } else {
      yield* registry
        .refreshUsageLimits(plan.instanceId)
        .pipe(Effect.timeoutOption(REFRESH_TIMEOUT));
    }
  }
  const snapshots = yield* registry.getProviders;
  return {
    target,
    pending,
    snapshot: snapshots.find((provider) => provider.instanceId === plan.instanceId),
  };
});

type UpdateCoreServices =
  | McpInvocationContext.McpInvocationContext
  | Settings.ServerSettingsService
  | SecretRequests.SecretRequests
  | ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator
  | ProviderRegistry.ProviderRegistry
  | ThreadManagementService.ThreadManagementService;

interface MaestroProviderUpdateResult {
  readonly environmentId: EnvironmentId;
  readonly action: "create" | "update" | "remove";
  readonly provider?: ProviderViewResult;
  readonly note?: string;
}

const update = Effect.fn("MaestroProvidersToolkit.update")(function* (
  input: MaestroProviderUpdateInput,
): Effect.fn.Return<MaestroProviderUpdateResult, OrchestratorMcpFailure, UpdateCoreServices> {
  const removeCheck = validateProviderRemoveInput(input);
  if (Result.isFailure(removeCheck)) return yield* invalid(removeCheck.failure);
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.client?.linked === true && secretSourceInInput(input)) {
    return yield* invalid(
      "A linked call cannot send a `secretRef` or `file`; those belong to the calling machine.",
    );
  }
  const settingsService = yield* Settings.ServerSettingsService;
  const secretRequests = yield* SecretRequests.SecretRequests;
  const { plan, saved } = yield* withProviderWriteLock(
    Effect.gen(function* () {
      const current = yield* settingsService.getSettings.pipe(Effect.mapError(settingsReadFailure));
      const planResult = planProviderUpdate(input, redact(current));
      if (Result.isFailure(planResult)) return yield* invalid(planResult.failure);
      const plan = planResult.success;

      let saved: ServerSettings;
      let consumedRef = false;
      if (plan.action === "remove") {
        saved = yield* settingsService
          .updateProviderInstance({ operation: "remove", instanceId: plan.instanceId })
          .pipe(Effect.mapError((error) => settingsFailure(error)));
      } else {
        const projectId = needsProjectId(plan)
          ? (yield* ThreadAccess.readCaller()).caller?.projectId
          : undefined;
        const state: ConsumedSecrets = {
          consumedRef: false,
          projectId,
          secretRequests,
        };
        const instance = yield* withConsumedNote(resolvePlan(plan, state), state);
        consumedRef = state.consumedRef;
        if (instance === undefined)
          return yield* invalid("The provider update has no instance to save.");
        saved = yield* settingsService
          .updateProviderInstance({
            operation: plan.action === "create" ? "create" : "upsert",
            instanceId: plan.instanceId,
            instance,
          })
          .pipe(
            Effect.mapError((error) => settingsFailure(error, consumedRef ? ASK_AGAIN : undefined)),
          );
      }
      return { plan, saved };
    }),
  );

  yield* removeFiles(input);

  const refreshed = yield* refreshAfterSave(plan, saved);
  const provider: ProviderViewResult | undefined =
    refreshed.target === undefined
      ? undefined
      : buildProviderView({
          ...refreshed.target,
          ...(refreshed.snapshot === undefined ? {} : { snapshot: refreshed.snapshot }),
          ...(refreshed.pending ? { pending: true } : {}),
        });
  const result: MaestroProviderUpdateResult = {
    environmentId: scope.environmentId,
    action: plan.action,
    ...(provider === undefined ? {} : { provider }),
    ...(plan.note === undefined ? {} : { note: plan.note }),
  };
  return result;
});

const read = Effect.fn("MaestroProvidersToolkit.read")(function* (
  input: MaestroProvidersReadInput,
) {
  yield* maestroOnly();
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const settingsService = yield* Settings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const current = yield* settingsService.getSettings.pipe(Effect.mapError(settingsReadFailure));
  const entries = providerInstancesFromSettings(redact(current));

  if (input.refresh === true && input.instanceId === undefined) {
    return yield* invalid("`refresh` needs `instanceId`.");
  }
  let selected: ProviderInstanceEntry | undefined;
  if (input.instanceId !== undefined) {
    selected = entries.find((entry) => entry.instanceId === input.instanceId);
    if (selected === undefined) {
      return yield* invalid(`Unknown provider instance "${input.instanceId}".`);
    }
  }

  let pending = false;
  if (input.refresh === true && selected !== undefined) {
    if (resolveProviderInstanceEnabled(selected.instance)) {
      const refreshed = yield* registry
        .refreshInstance(selected.instanceId)
        .pipe(Effect.timeoutOption(REFRESH_TIMEOUT));
      pending = Option.isNone(refreshed);
    }
  }
  const snapshots = yield* registry.getProviders;
  const byInstance = new Map(snapshots.map((provider) => [provider.instanceId, provider] as const));
  const chosen = selected === undefined ? entries : [selected];
  return {
    environmentId: scope.environmentId,
    providers: chosen.map((entry) => {
      const snapshot = byInstance.get(entry.instanceId);
      return buildProviderView({
        ...entry,
        ...(snapshot === undefined ? {} : { snapshot }),
        ...(pending && entry.instanceId === selected?.instanceId ? { pending: true } : {}),
      });
    }),
    ...(input.catalog === true
      ? {
          drivers: driversCatalogView(
            settingsService.managedPolicy?.limits?.providers?.allowedDrivers,
          ),
        }
      : {}),
  };
});

export const layer = McpToolAccess.toLayer(MaestroProvidersToolkit, {
  maestro_providers_read: McpToolAccess.reads((input: MaestroProvidersReadInput) => read(input)),
  maestro_provider_update: McpToolAccess.afterForwarding(
    McpToolAccess.beforeForwarding(
      McpToolAccess.writesEnvironment((input: MaestroProviderUpdateInput, check) =>
        Effect.gen(function* (): Effect.fn.Return<
          MaestroProviderUpdateResult,
          OrchestratorMcpFailure,
          UpdateCoreServices | ThreadCommandExecutor.ThreadCommandExecutor
        > {
          yield* maestroOnly();
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
          const run = Effect.gen(function* () {
            // The turn may have ended, or the thread's modes changed, while this waited for the lock.
            yield* check;
            return yield* update(input);
          });
          return yield* scope.thread === undefined
            ? run
            : executor.withLock(scope.thread.threadId, run);
        }),
      ),
      prepareForwardedUpdate,
    ),
    (input, _environmentId, result) => removeFiles(input).pipe(Effect.as(result)),
  ),
});
