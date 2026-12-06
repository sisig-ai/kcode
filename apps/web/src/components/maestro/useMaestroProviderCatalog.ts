import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  ServerProvider,
} from "@kcode/contracts";
import { type ModelEsque } from "~/components/chat/providerIconUtils";
import { useEnvironment } from "~/state/environments";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import {
  applyProviderInstanceSettings,
  deriveProviderInstanceEntries,
  resolveDefaultProviderModelSelection,
  sortProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "~/providerInstances";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import { useMemo } from "react";

/**
 * Provider catalog for one environment, in the shape the Maestro header and
 * spawn dialog need: pickable instances, per-instance model options, and the
 * environment's default selection. Mirrors the settings-scoped pickers rather
 * than the composer's own resolution, because the panel has no draft thread of
 * its own to seed from.
 */
export function useMaestroProviderCatalog(environmentId: EnvironmentId) {
  const environment = useEnvironment(environmentId);
  const settings = useEnvironmentSettings(environmentId);
  const providers = environment?.serverConfig?.providers ?? EMPTY_SERVER_PROVIDERS;

  const entries = useMemo<ReadonlyArray<ProviderInstanceEntry>>(
    () =>
      sortProviderInstanceEntries(
        applyProviderInstanceSettings(deriveProviderInstanceEntries(providers), settings),
      ),
    [providers, settings],
  );
  const modelOptionsByInstance = useMemo<
    ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>
  >(() => getCustomModelOptionsByInstance(settings, providers), [providers, settings]);
  const defaultSelection = useMemo<ModelSelection | null>(
    () => resolveDefaultProviderModelSelection(providers, settings.defaultModelSelection),
    [providers, settings],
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
