import { rankModelPickerSearch } from "@kcode/client-runtime/model-search";
import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import type { ModelSelection, ProviderInstanceId } from "@kcode/contracts";
import type { ThreadAdvisorResolution } from "@kcode/shared/advisor";
import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export function modelFavoriteKey(provider: ProviderInstanceId, model: string): string {
  return `${provider}:${model}`;
}

export function isCatalogModelVisible(model: ModelOption): boolean {
  return !model.isRetired || model.isUnavailable === true;
}

export function searchCatalogModels(
  groups: ReadonlyArray<ProviderGroup>,
  query: string,
  favoriteKeys: ReadonlySet<string>,
) {
  return rankModelPickerSearch(
    groups.flatMap((group) => group.models),
    query,
    (option) => ({
      driverKind: option.providerDriver,
      providerDisplayName: option.providerLabel,
      name: option.label,
      slug: option.selection.model,
      shortName: option.shortName ?? "",
      subProvider: option.subtitle,
      isFavorite: favoriteKeys.has(option.key),
    }),
  ).filter(isCatalogModelVisible);
}

export function favoriteCatalogModels(
  providerGroups: ReadonlyArray<ProviderGroup>,
  favoriteKeys: ReadonlySet<string>,
): ReadonlyArray<ModelOption> {
  if (favoriteKeys.size === 0) {
    return [];
  }
  return providerGroups.flatMap((group) =>
    group.models.filter(
      (model) =>
        favoriteKeys.has(model.key) &&
        isCatalogModelVisible(model) &&
        !group.subProviders?.some(
          (subProvider) =>
            subProvider.name === model.subtitle && subProvider.unavailableReason !== undefined,
        ),
    ),
  );
}

export function pendingModelAfterPress(input: {
  readonly pressed: ModelOption;
  readonly pressedIsApplied: boolean;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
}): ModelOption | null {
  if (input.pressedIsApplied) {
    return null;
  }
  return input.restoreSelection
    ? { ...input.pressed, selection: input.restoreSelection(input.pressed.selection) }
    : input.pressed;
}

export function canCommitPendingModel(
  pending: ModelOption,
  groups: ReadonlyArray<ProviderGroup>,
): boolean {
  return groups.some((group) =>
    group.models.some(
      (model) => model.key === pending.key && !model.isUnavailable && !model.isHidden,
    ),
  );
}

export function providerSectionIsCollapsed(input: {
  readonly defaultExpanded: boolean;
  readonly hasExpansionOverride: boolean;
}): boolean {
  return input.defaultExpanded ? input.hasExpansionOverride : !input.hasExpansionOverride;
}

export type AdvisorModelSection = {
  readonly providerKey: string;
  readonly providerLabel: string;
  readonly models: ReadonlyArray<ModelOption>;
};

export function advisorModelSections(
  providerGroups: ReadonlyArray<ProviderGroup>,
): ReadonlyArray<AdvisorModelSection> {
  return providerGroups.flatMap((group) => {
    const models = group.models.filter((model) => model.isUnavailable !== true);
    return models.length === 0
      ? []
      : [{ providerKey: group.providerKey, providerLabel: group.providerLabel, models }];
  });
}

export function advisorTargetLabel(input: {
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly instanceId: ProviderInstanceId;
  readonly displayName: string;
}): string {
  const provider = input.providerGroups.find((group) => group.providerKey === input.instanceId);
  return provider ? `${input.displayName} · ${provider.providerLabel}` : input.displayName;
}

export function advisorStateLabel(input: {
  readonly resolution: ThreadAdvisorResolution;
  readonly providerGroups: ReadonlyArray<ProviderGroup>;
  readonly resolve: MessageResolver;
}): string {
  if (input.resolution.active) {
    return advisorTargetLabel({
      providerGroups: input.providerGroups,
      instanceId: input.resolution.modelSelection.instanceId,
      displayName: input.resolution.displayName,
    });
  }
  switch (input.resolution.reason) {
    case "off":
      return input.resolve(msg("Off"));
    case "same-model":
      return input.resolve(msg("Same as thread model"));
    case "unavailable":
      return input.resolve(msg("Unavailable"));
  }
}
