/** The tools Maestro uses to read and change every KCode user setting, here or on a linked machine. */
import {
  AgentInstructionsContent,
  EnvironmentId,
  MAESTRO_SETTINGS_EXCLUDED_KEYS,
  OrchestratorMcpEnvironmentTarget,
  OrchestratorMcpFailure,
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
  ServerRemoveKeybindingInput,
  ServerSettings,
  ServerUpsertKeybindingInput,
  TrimmedNonEmptyString,
} from "@kcode/contracts";
import * as Schema from "effect/Schema";
import * as Context from "effect/Context";
import * as Fiber from "effect/Fiber";
import { McpSchema, Tool, Toolkit } from "effect/ai";

import * as GlobalSkillService from "../../../globalSkills/GlobalSkillService.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ThreadManagementService.ThreadManagementService,
  Settings.ServerSettingsService,
  GlobalSkillService.GlobalSkillService,
  Keybindings.Keybindings,
  ThreadCommandExecutor.ThreadCommandExecutor,
];

/**
 * `McpSchema.EnabledWhen` for these tools: a Maestro thread here, or a call the peer link
 * forwards from Maestro there. Effect gates `tools/call` by this too, not only the listing, so a
 * peer's forward needs the linked case; the handler refuses anyone else.
 */
export const visibleToMaestroOrLinkedClient = (): boolean => {
  const fiber = Fiber.getCurrent();
  const scope =
    fiber && Context.getOrUndefined(fiber.context, McpInvocationContext.McpInvocationContext);
  return (scope?.thread !== undefined && scope.maestro === true) || scope?.client?.linked === true;
};

const excluded: ReadonlySet<string> = new Set(MAESTRO_SETTINGS_EXCLUDED_KEYS);

/** Every server setting Maestro may touch, in the order the settings schema lists them. */
export const MaestroSettingsServerKeys: ReadonlyArray<string> = Object.keys(
  ServerSettings.fields,
).filter((key) => !excluded.has(key));

/** The four sections that need their own read, on top of the server keys. */
const MaestroSettingsSectionKeys = [
  "providers",
  "agentInstructions",
  "keybindings",
  "clientSettings",
];

const SettingsKey = Schema.Literals([
  ...MaestroSettingsServerKeys,
  ...MaestroSettingsSectionKeys,
]).annotate({
  description:
    "A server setting by its name, or providers, agentInstructions, keybindings, clientSettings.",
});

export const MaestroSettingsReadInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  keys: Schema.optional(Schema.Array(SettingsKey)).annotate({
    description:
      "Which settings to return. Omit for all server settings plus providers. Ask for agentInstructions, keybindings, or clientSettings separately.",
  }),
});
export type MaestroSettingsReadInput = typeof MaestroSettingsReadInput.Type;

export const MaestroProviderUpdate = Schema.Struct({
  instanceId: ProviderInstanceId,
  enabled: Schema.optionalKey(Schema.Boolean),
  displayName: Schema.optionalKey(TrimmedNonEmptyString),
  /** Only to create a new instance id; a built-in default already knows its driver. */
  driver: Schema.optionalKey(ProviderDriverKind),
  /** Shallow-merged into the instance's saved `config`. */
  config: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  environment: Schema.optionalKey(ProviderInstanceEnvironment),
});
export type MaestroProviderUpdate = typeof MaestroProviderUpdate.Type;

export const MaestroAgentInstructionsUpdate = Schema.Struct({
  content: Schema.optionalKey(AgentInstructionsContent),
  replaceGlobal: Schema.optionalKey(Schema.Boolean),
});
export type MaestroAgentInstructionsUpdate = typeof MaestroAgentInstructionsUpdate.Type;

export const MaestroKeybindingsUpdate = Schema.Struct({
  upsert: Schema.optionalKey(Schema.Array(ServerUpsertKeybindingInput)),
  remove: Schema.optionalKey(Schema.Array(ServerRemoveKeybindingInput)),
});
export type MaestroKeybindingsUpdate = typeof MaestroKeybindingsUpdate.Type;

export const MaestroSettingsUpdateInput = Schema.Struct({
  environmentId: OrchestratorMcpEnvironmentTarget,
  /** Server settings by name, as maestro_settings_read shows them. Theme keys belong to kcode_theme_set. */
  patch: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  providers: Schema.optionalKey(Schema.Array(MaestroProviderUpdate)),
  agentInstructions: Schema.optionalKey(MaestroAgentInstructionsUpdate),
  keybindings: Schema.optionalKey(MaestroKeybindingsUpdate),
  /** Per-device web and desktop settings; each client adopts one the first time it sees its setAt. */
  clientSettings: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});
export type MaestroSettingsUpdateInput = typeof MaestroSettingsUpdateInput.Type;

const MaestroSettingsReadResult = Schema.Struct({
  environmentId: EnvironmentId,
  settings: Schema.Record(Schema.String, Schema.Unknown),
});

const MaestroSettingsUpdateResult = Schema.Struct({
  environmentId: EnvironmentId,
  updated: Schema.Array(Schema.String),
  settings: Schema.Record(Schema.String, Schema.Unknown),
});

const MaestroSettingsReadTool = Tool.make("maestro_settings_read", {
  description:
    "Read KCode user settings on this machine or a linked one. Omit `keys` for every server setting plus the provider list. Ask for `agentInstructions`, `keybindings`, or `clientSettings` separately. Secrets never come back, and the linked-environments switches stay hidden.",
  parameters: MaestroSettingsReadInput,
  success: MaestroSettingsReadResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Read KCode settings for Maestro")
  .annotate(Tool.Readonly, true)
  .annotate(Tool.Destructive, false)
  .annotate(Tool.Idempotent, true)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, visibleToMaestroOrLinkedClient);

const MaestroSettingsUpdateTool = Tool.make("maestro_settings_update", {
  description:
    "Change KCode user settings on this machine or a linked one: pass `patch` for server settings, or `providers`, `agentInstructions`, `keybindings`, `clientSettings`. `providers` here only turns a provider on or off or renames it; add or remove providers or change endpoints, keys, or models with maestro_provider_update. Everything is checked before anything is written. Themes use kcode_theme_set; linking environments stays with the user. Full access is required.",
  parameters: MaestroSettingsUpdateInput,
  success: MaestroSettingsUpdateResult,
  failure: OrchestratorMcpFailure,
  failureMode: "return",
  dependencies,
})
  .annotate(Tool.Title, "Change KCode settings for Maestro")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, false)
  .annotate(McpSchema.EnabledWhen, visibleToMaestroOrLinkedClient);

export const MaestroSettingsToolkit = Toolkit.make(
  MaestroSettingsReadTool,
  MaestroSettingsUpdateTool,
);
