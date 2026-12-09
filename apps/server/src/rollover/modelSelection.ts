import type { DailyRolloverServerSettings, ModelSelection } from "@kcode/contracts";

export const MODEL_UNSUITABLE_DRIVERS: ReadonlySet<string> = new Set(["kiro", "fx"]);

interface ProviderDriver {
  readonly instanceId: string;
  readonly driver: string;
}

/**
 * The configured override, else the newest run's own model. Null selection means the chat runs on
 * an implicit model (kiro, fx), which has no model to ask through text generation.
 */
export const configuredOrChatModelSelection = (
  settings: DailyRolloverServerSettings,
  latestRun: { readonly modelSelection: ModelSelection } | null,
): ModelSelection | undefined => settings.modelSelection ?? latestRun?.modelSelection;

export const implicitModelIsUnsupported = (
  settings: DailyRolloverServerSettings,
  selection: ModelSelection,
  providers: ReadonlyArray<ProviderDriver>,
): boolean => {
  if (settings.modelSelection !== null) return false;
  const driver = providers.find((provider) => provider.instanceId === selection.instanceId)?.driver;
  return driver !== undefined && MODEL_UNSUITABLE_DRIVERS.has(driver);
};
