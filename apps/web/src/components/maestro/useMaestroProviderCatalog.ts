import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  ServerProvider,
} from "@kcode/contracts";
import { type ModelEsque } from "~/components/chat/providerIconUtils";
import { useEnvironment, useEnvironmentProviders } from "~/state/environments";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import {
  providerInstanceEntriesFor,
  resolveDefaultProviderModelSelection,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { getCustomModelOptionsByInstance } from "~/modelSelection";

/**
 * Provider catalog for one environment: pickable instances, model options and
 * the default selection, mirroring the settings-scoped pickers.
 */
export function useMaestroProviderCatalog(environmentId: EnvironmentId) {
  const environment = useEnvironment(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers = useEnvironmentProviders().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;

  const entries: ReadonlyArray<ProviderInstanceEntry> = providerInstanceEntriesFor(
    providers,
    settings,
    null,
  );
  const modelOptionsByInstance: ReadonlyMap<
    ProviderInstanceId,
    ReadonlyArray<ModelEsque>
  > = getCustomModelOptionsByInstance(settings, providers);
  const defaultSelection: ModelSelection | null = resolveDefaultProviderModelSelection(
    providers,
    settings.defaultModelSelection,
  );

  return {
    settings,
    providers: providers as ReadonlyArray<ServerProvider>,
    entries,
    modelOptionsByInstance,
    defaultSelection,
    catalogKnown: environment?.serverConfig !== undefined,
  };
}
