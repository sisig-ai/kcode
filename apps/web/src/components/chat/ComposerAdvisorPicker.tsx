import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  ThreadAdvisorSettings,
  ThreadId,
} from "@kcode/contracts";
import type { ThreadAdvisorResolution } from "@kcode/shared/advisor";
import { useGT } from "gt-react";
import { BrainIcon } from "lucide-react";

import type { AppModelOption } from "../../modelSelection";
import { shouldShowInstanceBadge, type ProviderInstanceEntry } from "../../providerInstances";
import { threadEnvironment } from "../../state/threads";
import { useOrchestrationCommand } from "../../state/use-orchestration-command";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { ComposerControl, ComposerControlIcon, type ComposerControlSize } from "./ComposerControl";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";

export interface ComposerAdvisorAutoTarget {
  readonly displayName: string;
  readonly instanceId: ProviderInstanceId;
}

export interface ComposerAdvisorState {
  readonly resolution: ThreadAdvisorResolution;
  readonly settings: ThreadAdvisorSettings | undefined;
  readonly autoTarget: ComposerAdvisorAutoTarget | null;
}

const AUTO_VALUE = "auto";
const OFF_VALUE = "off";
const MODEL_VALUE_PREFIX = "model:";

function modelValue(selection: ModelSelection): string {
  return `${MODEL_VALUE_PREFIX}${selection.instanceId}:${selection.model}`;
}

function parseModelValue(
  value: string,
  modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>,
): ModelSelection | null {
  if (!value.startsWith(MODEL_VALUE_PREFIX)) return null;
  const rest = value.slice(MODEL_VALUE_PREFIX.length);
  const separator = rest.indexOf(":");
  if (separator <= 0) return null;
  const instanceId = rest.slice(0, separator);
  const model = rest.slice(separator + 1);
  const entry = modelOptionsByInstance.get(instanceId as ProviderInstanceId);
  return entry === undefined ? null : { instanceId: instanceId as ProviderInstanceId, model };
}

function advisorModeValue(advisor: ThreadAdvisorSettings | undefined): string {
  const mode = advisor?.mode ?? "auto";
  if (mode === "custom" && advisor?.modelSelection !== undefined) {
    return modelValue(advisor.modelSelection);
  }
  return mode === "off" ? OFF_VALUE : AUTO_VALUE;
}

export function ComposerAdvisorPicker(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly advisor: ComposerAdvisorState;
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<AppModelOption>>;
  readonly size: ComposerControlSize;
  readonly hidden?: boolean | undefined;
  readonly disabled?: boolean | undefined;
  readonly open?: boolean | undefined;
  readonly onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const gt = useGT();
  const setAdvisor = useOrchestrationCommand(threadEnvironment.setAdvisor, {
    reportFailure: false,
  });
  const { advisor, instanceEntries, modelOptionsByInstance } = props;
  if (props.hidden) return null;
  const resolution = advisor.resolution;
  const label = resolution.active
    ? gt`Advisor: ${{ model: resolution.displayName }}`
    : resolution.reason === "off"
      ? gt`Advisor: Off`
      : resolution.reason === "same-model"
        ? gt`Advisor: Same as thread model`
        : gt`Advisor: Unavailable`;
  const resolutionEntry = resolution.active
    ? (instanceEntries.find((entry) => entry.instanceId === resolution.modelSelection.instanceId) ??
      null)
    : null;
  const triggerLabel = resolutionEntry ? `${label} · ${resolutionEntry.displayName}` : label;
  const autoTarget = advisor.autoTarget;
  const autoTargetEntry =
    autoTarget === null
      ? null
      : (instanceEntries.find((entry) => entry.instanceId === autoTarget.instanceId) ?? null);
  const selectedValue = advisorModeValue(advisor.settings);
  const maxUses = advisor.settings?.maxUses;
  const withMaxUses = (settings: ThreadAdvisorSettings): ThreadAdvisorSettings =>
    maxUses === undefined ? settings : { ...settings, maxUses };
  const dispatch = (next: ThreadAdvisorSettings) => {
    void setAdvisor({
      environmentId: props.environmentId,
      input: { threadId: props.threadId, advisor: next },
    });
  };
  const providerGroups = instanceEntries.flatMap((entry) => {
    if (!entry.enabled || !entry.isAvailable) return [];
    const options = (modelOptionsByInstance.get(entry.instanceId) ?? []).filter(
      (option) => !option.isUnavailable,
    );
    return options.length > 0 ? [{ entry, options }] : [];
  });
  return (
    <Menu
      {...(props.open === undefined ? {} : { open: props.open, onOpenChange: props.onOpenChange })}
    >
      <MenuTrigger
        render={
          <ComposerControl
            size={props.size}
            disabled={props.disabled ?? false}
            aria-label={triggerLabel}
            title={triggerLabel}
            className="max-w-52"
          />
        }
      >
        <ComposerControlIcon icon={BrainIcon} size={props.size} />
        {resolutionEntry ? (
          <ProviderInstanceIcon
            driverKind={resolutionEntry.driverKind}
            displayName={resolutionEntry.displayName}
            accentColor={resolutionEntry.accentColor}
            acpRegistryAgentId={resolutionEntry.acpRegistryAgentId}
            acpRegistryIconUrl={resolutionEntry.acpRegistryIconUrl}
            showBadge={shouldShowInstanceBadge(resolutionEntry, instanceEntries)}
            className="size-4"
            iconClassName={props.size === "xs" ? "size-3" : "size-4"}
            indicatorBackground="var(--contrast-input)"
          />
        ) : null}
        <span data-composer-control-label className="min-w-0 truncate">
          {label}
        </span>
      </MenuTrigger>
      <MenuPopup align="start" width="content" className="w-64">
        <MenuGroup>
          <MenuGroupLabel>
            <span className="block truncate">{gt`Advisor`}</span>
          </MenuGroupLabel>
          <MenuRadioGroup
            value={selectedValue}
            onValueChange={(value: string) => {
              if (value === AUTO_VALUE) {
                dispatch(withMaxUses({ mode: "auto" }));
                return;
              }
              if (value === OFF_VALUE) {
                dispatch(withMaxUses({ mode: "off" }));
                return;
              }
              const selection = parseModelValue(value, modelOptionsByInstance);
              if (selection !== null) {
                dispatch(withMaxUses({ mode: "custom", modelSelection: selection }));
              }
            }}
          >
            <MenuRadioItem value={AUTO_VALUE}>
              <span className="flex min-w-0 flex-col">
                <span className="truncate">
                  {autoTarget === null ? gt`Auto` : gt`Auto (${{ model: autoTarget.displayName }})`}
                </span>
                {autoTarget === null ? null : (
                  <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
                    {autoTargetEntry ? (
                      <ProviderInstanceIcon
                        driverKind={autoTargetEntry.driverKind}
                        displayName={autoTargetEntry.displayName}
                        accentColor={autoTargetEntry.accentColor}
                        acpRegistryAgentId={autoTargetEntry.acpRegistryAgentId}
                        acpRegistryIconUrl={autoTargetEntry.acpRegistryIconUrl}
                        showBadge={shouldShowInstanceBadge(autoTargetEntry, instanceEntries)}
                        className="size-3.5"
                        iconClassName="size-3.5"
                      />
                    ) : null}
                    <span className="min-w-0 truncate">
                      {autoTargetEntry?.displayName ?? autoTarget.instanceId}
                    </span>
                  </span>
                )}
              </span>
            </MenuRadioItem>
            <MenuRadioItem value={OFF_VALUE}>{gt`Off`}</MenuRadioItem>
            {providerGroups.length > 0 ? <MenuSeparator /> : null}
            {providerGroups.map(({ entry, options }) => (
              <MenuGroup key={entry.instanceId}>
                <MenuGroupLabel data-advisor-provider-group={entry.instanceId}>
                  <span className="flex min-w-0 items-center gap-2">
                    <ProviderInstanceIcon
                      driverKind={entry.driverKind}
                      displayName={entry.displayName}
                      accentColor={entry.accentColor}
                      acpRegistryAgentId={entry.acpRegistryAgentId}
                      acpRegistryIconUrl={entry.acpRegistryIconUrl}
                      showBadge={shouldShowInstanceBadge(entry, instanceEntries)}
                      className="size-4"
                      iconClassName="size-4"
                    />
                    <span className="block min-w-0 truncate">{entry.displayName}</span>
                  </span>
                </MenuGroupLabel>
                {options.map((option) => (
                  <MenuRadioItem
                    key={`${entry.instanceId}:${option.slug}`}
                    value={modelValue({ instanceId: entry.instanceId, model: option.slug })}
                  >
                    {option.name}
                  </MenuRadioItem>
                ))}
              </MenuGroup>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
