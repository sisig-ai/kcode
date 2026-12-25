/** The tools Maestro uses to read and change providers, here or on a linked machine. */
import {
  EnvironmentId,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretRef,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ProviderInstanceRegistryMutator from "../../../provider/ProviderInstanceRegistryMutator.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { visibleToMaestroOrLinkedClient } from "../maestroSettings/tools.ts";

const ProviderSecretInput = Schema.Union([
  Schema.String,
  Schema.Struct({ secretRef: SecretRef }),
  Schema.Struct({ file: Schema.String }),
  Schema.Null,
]);

const ProviderModelInput = Schema.Union([
  TrimmedNonEmptyString,
  Schema.Struct({
    slug: TrimmedNonEmptyString,
    name: Schema.optionalKey(TrimmedNonEmptyString),
  }),
]);

export const MaestroProvidersReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  instanceId: Schema.optionalKey(ProviderInstanceId),
  refresh: Schema.optionalKey(Schema.Boolean),
  catalog: Schema.optionalKey(Schema.Boolean),
});
export type MaestroProvidersReadInput = typeof MaestroProvidersReadInput.Type;

export const MaestroProviderUpdateInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  action: Schema.Literals(["create", "update", "remove"]),
  instanceId: ProviderInstanceId,
  driver: Schema.optionalKey(ProviderDriverKind),
  preset: Schema.optionalKey(TrimmedNonEmptyString),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  enabled: Schema.optionalKey(Schema.Boolean),
  baseUrl: Schema.optionalKey(Schema.String),
  apiFormat: Schema.optionalKey(Schema.Literals(["chat_completions", "responses"])),
  models: Schema.optionalKey(Schema.Array(ProviderModelInput)),
  apiKey: Schema.optionalKey(ProviderSecretInput),
  environment: Schema.optionalKey(Schema.Record(Schema.String, ProviderSecretInput)),
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type MaestroProviderUpdateInput = typeof MaestroProviderUpdateInput.Type;

const ProviderStatus = Schema.Literals(["ready", "warning", "error", "disabled", "pending"]);

const ProviderModelView = Schema.Struct({
  slug: Schema.String,
  name: Schema.String,
});

const ProviderEnvironmentValue = Schema.Union([
  Schema.String,
  Schema.Struct({ stored: Schema.Boolean }),
]);

const ProviderView = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: ProviderDriverKind,
  driverLabel: Schema.String,
  displayName: Schema.String,
  enabled: Schema.Boolean,
  builtIn: Schema.Boolean,
  status: ProviderStatus,
  message: Schema.optionalKey(Schema.String),
  models: Schema.Array(ProviderModelView),
  modelCount: Schema.optionalKey(Schema.Number),
  baseUrl: Schema.optionalKey(Schema.String),
  apiFormat: Schema.optionalKey(Schema.Literals(["chat_completions", "responses"])),
  preset: Schema.optionalKey(Schema.String),
  hasApiKey: Schema.optionalKey(Schema.Boolean),
  environment: Schema.optionalKey(Schema.Record(Schema.String, ProviderEnvironmentValue)),
  config: Schema.Record(Schema.String, Schema.Unknown),
});

const DriverPresetView = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
});

const DriverFieldOptionView = Schema.Struct({
  value: Schema.String,
  label: Schema.String,
});

const DriverFieldView = Schema.Struct({
  name: Schema.String,
  title: Schema.optionalKey(Schema.String),
  options: Schema.optionalKey(Schema.Array(DriverFieldOptionView)),
});

const ProviderDriverView = Schema.Struct({
  driver: ProviderDriverKind,
  label: Schema.String,
  presets: Schema.Array(DriverPresetView),
  fields: Schema.Array(DriverFieldView),
});

const MaestroProvidersReadResult = Schema.Struct({
  environmentId: EnvironmentId,
  providers: Schema.Array(ProviderView),
  drivers: Schema.optionalKey(Schema.Array(ProviderDriverView)),
});

const MaestroProviderUpdateResult = Schema.Struct({
  environmentId: EnvironmentId,
  action: Schema.Literals(["create", "update", "remove"]),
  provider: Schema.optionalKey(ProviderView),
  note: Schema.optionalKey(Schema.String),
});

const readDependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  ProviderRegistry.ProviderRegistry,
  Settings.ServerSettingsService,
];

const updateDependencies = [
  ...readDependencies,
  ThreadCommandExecutor.ThreadCommandExecutor,
  ProviderInstanceRegistryMutator.ProviderInstanceRegistryMutator,
  SecretRequests.SecretRequests,
];

const MaestroProvidersReadTool = Tool.make("maestro_providers_read", {
  description:
    "Read the providers on this machine or a linked one: status, models, settings, and with `catalog` the drivers one can add. Secrets only show as present or stored. `refresh` checks that provider again now and needs `instanceId`.",
  parameters: MaestroProvidersReadInput,
  success: MaestroProvidersReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: readDependencies,
})
  .annotate(Tool.Title, "Read providers for Maestro")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, visibleToMaestroOrLinkedClient);

const MaestroProviderUpdateTool = Tool.make("maestro_provider_update", {
  description:
    "Adds, changes and removes providers here or on a linked machine. Pass a pasted key in `apiKey` as text, or a `secretRef` or `file` from `request_secret`. Never returns keys. Full access is required.",
  parameters: MaestroProviderUpdateInput,
  success: MaestroProviderUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies: updateDependencies,
})
  .annotate(Tool.Title, "Change providers for Maestro")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, visibleToMaestroOrLinkedClient);

export const MaestroProvidersToolkit = Toolkit.make(
  MaestroProvidersReadTool,
  MaestroProviderUpdateTool,
);
