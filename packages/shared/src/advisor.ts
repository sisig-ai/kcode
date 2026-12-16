import {
  ADVISOR_DEFAULT_MAX_USES,
  ADVISOR_FABLE_MODEL_SLUG,
  isProviderAvailable,
  type ModelSelection,
  type ServerProvider,
  type ThreadAdvisorSettings,
} from "@kcode/contracts";

const FABLE_OPENCODE_MODEL_PATTERN = /(^|\/)claude-fable-5[-.]2$/;

export type ThreadAdvisorResolution =
  | {
      readonly active: true;
      readonly modelSelection: ModelSelection;
      readonly displayName: string;
      readonly maxUses: number;
    }
  | {
      readonly active: false;
      readonly reason: "off" | "unavailable" | "same-model";
    };

export interface AdvisorTarget {
  readonly modelSelection: ModelSelection;
  readonly displayName: string;
}

function isUsableProvider(provider: ServerProvider): boolean {
  return (
    provider.enabled &&
    provider.installed &&
    provider.status !== "error" &&
    provider.auth.status !== "unauthenticated" &&
    isProviderAvailable(provider)
  );
}

function candidateForSelection(
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
): AdvisorTarget | undefined {
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  if (provider === undefined || !isUsableProvider(provider)) return undefined;
  const model = provider.models.find((candidate) => candidate.slug === selection.model);
  if (model === undefined) return undefined;
  return { modelSelection: selection, displayName: model.name };
}

export function resolveAutoAdvisorTarget(
  providers: ReadonlyArray<ServerProvider>,
): AdvisorTarget | undefined {
  for (const provider of providers) {
    if (provider.driver !== "claudeAgent") continue;
    const model = provider.models.find((candidate) => candidate.slug === ADVISOR_FABLE_MODEL_SLUG);
    if (model === undefined || !isUsableProvider(provider)) continue;
    return {
      modelSelection: { instanceId: provider.instanceId, model: model.slug },
      displayName: model.name,
    };
  }
  for (const provider of providers) {
    if (provider.driver !== "opencode") continue;
    const model = provider.models.find((candidate) =>
      FABLE_OPENCODE_MODEL_PATTERN.test(candidate.slug),
    );
    if (model === undefined || !isUsableProvider(provider)) continue;
    return {
      modelSelection: { instanceId: provider.instanceId, model: model.slug },
      displayName: model.name,
    };
  }
  return undefined;
}

export function resolveThreadAdvisor(input: {
  readonly thread: {
    readonly advisor?: ThreadAdvisorSettings | undefined;
    readonly modelSelection: ModelSelection;
  };
  readonly settings: {
    readonly advisor: {
      readonly enabled: boolean;
      readonly modelSelection: ModelSelection | null;
      readonly maxUses: number;
    };
  };
  readonly providers: ReadonlyArray<ServerProvider>;
}): ThreadAdvisorResolution {
  const { thread, settings, providers } = input;
  const configured = thread.advisor;
  const mode = configured?.mode ?? "auto";
  if (mode === "off") return { active: false, reason: "off" };

  let candidate: AdvisorTarget | undefined;
  if (mode === "custom" && configured?.modelSelection !== undefined) {
    candidate = candidateForSelection(configured.modelSelection, providers);
  } else if (settings.advisor.enabled === false) {
    return { active: false, reason: "off" };
  } else if (settings.advisor.modelSelection !== null) {
    candidate = candidateForSelection(settings.advisor.modelSelection, providers);
  } else {
    candidate = resolveAutoAdvisorTarget(providers);
  }

  if (candidate === undefined) return { active: false, reason: "unavailable" };
  if (
    candidate.modelSelection.instanceId === thread.modelSelection.instanceId &&
    candidate.modelSelection.model === thread.modelSelection.model
  ) {
    return { active: false, reason: "same-model" };
  }
  return {
    active: true,
    modelSelection: candidate.modelSelection,
    displayName: candidate.displayName,
    maxUses: configured?.maxUses ?? settings.advisor.maxUses ?? ADVISOR_DEFAULT_MAX_USES,
  };
}
