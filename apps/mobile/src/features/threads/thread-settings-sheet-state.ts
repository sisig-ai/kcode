import type { ModelOption, ProviderGroup } from "../../lib/modelOptions";
import type { ModelSelection, ProviderInstanceId } from "@kcode/contracts";
import type { ThreadAdvisorResolution } from "@kcode/shared/advisor";
import { msg } from "gt-react-native";
import type { MessageResolver } from "../../i18n/messages";

export function modelFavoriteKey(provider: ProviderInstanceId, model: string): string {
  return `${provider}:${model}`;
}

export function favoritesFirst(
  models: ReadonlyArray<ModelOption>,
  favoriteKeys: ReadonlySet<string>,
): ReadonlyArray<ModelOption> {
  const favorites: ModelOption[] = [];
  const others: ModelOption[] = [];
  for (const model of models) {
    (favoriteKeys.has(model.key) ? favorites : others).push(model);
  }
  return [...favorites, ...others];
}

export function modelMatchesCatalogQuery(input: {
  readonly model: ModelOption;
  readonly providerLabel: string;
  readonly query: string;
}): boolean {
  const query = input.query.trim().toLocaleLowerCase().normalize("NFC");
  if (query.length === 0) {
    return true;
  }

  return [
    input.model.label,
    input.model.subtitle,
    input.model.selection.model,
    input.providerLabel,
  ].some((value) => value.toLocaleLowerCase().normalize("NFC").includes(query));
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
        !group.subProviders?.some(
          (subProvider) =>
            subProvider.name === model.subtitle && subProvider.unavailableReason !== undefined,
        ),
    ),
  );
}

export function visibleCatalogModels(input: {
  readonly models: ReadonlyArray<ModelOption>;
  readonly providerLabel: string;
  readonly query: string;
  readonly favoriteKeys: ReadonlySet<string>;
  readonly favoritesOnly: boolean;
  readonly showLegacy: boolean;
  readonly isDisplayed: (model: ModelOption) => boolean;
}): ReadonlyArray<ModelOption> {
  const catalogModels =
    input.showLegacy || input.favoritesOnly || input.query.trim().length > 0
      ? input.models
      : input.models.filter(
          (model) =>
            !model.isLegacy || input.isDisplayed(model) || input.favoriteKeys.has(model.key),
        );
  return favoritesFirst(
    catalogModels.filter(
      (model) =>
        (!input.favoritesOnly || input.favoriteKeys.has(model.key)) &&
        modelMatchesCatalogQuery({
          model,
          providerLabel: input.providerLabel,
          query: input.query,
        }),
    ),
    input.favoriteKeys,
  );
}

export function pendingModelAfterPress(input: {
  readonly current: ModelOption | null;
  readonly pressed: ModelOption;
  readonly pressedIsApplied: boolean;
  readonly restoreSelection?: (selection: ModelSelection) => ModelSelection;
}): ModelOption | null {
  if (input.pressedIsApplied) {
    return null;
  }
  if (input.current?.key === input.pressed.key) {
    return input.current;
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
  readonly isNarrowed: boolean;
}): boolean {
  if (input.isNarrowed) {
    return false;
  }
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
