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
import type { ProviderInstanceEntry } from "../../providerInstances";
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

export interface ComposerAdvisorState {
  readonly resolution: ThreadAdvisorResolution;
  readonly settings: ThreadAdvisorSettings | undefined;
  readonly autoTarget: string | null;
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
  const models = instanceEntries.flatMap((entry) =>
    entry.enabled && entry.isAvailable
      ? (modelOptionsByInstance.get(entry.instanceId) ?? []).flatMap((option) =>
          option.isUnavailable ? [] : [{ entry, option }],
        )
      : [],
  );
  return (
    <Menu
      {...(props.open === undefined ? {} : { open: props.open, onOpenChange: props.onOpenChange })}
    >
      <MenuTrigger
        render={
          <ComposerControl
            size={props.size}
            disabled={props.disabled ?? false}
            aria-label={label}
            className="max-w-52"
          />
        }
      >
        <ComposerControlIcon icon={BrainIcon} size={props.size} />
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
                  {advisor.autoTarget === null
                    ? gt`Auto`
                    : gt`Auto (${{ model: advisor.autoTarget }})`}
                </span>
              </span>
            </MenuRadioItem>
            <MenuRadioItem value={OFF_VALUE}>{gt`Off`}</MenuRadioItem>
            {models.length > 0 ? <MenuSeparator /> : null}
            {models.map(({ entry, option }) => (
              <MenuRadioItem
                key={`${entry.instanceId}:${option.slug}`}
                value={modelValue({ instanceId: entry.instanceId, model: option.slug })}
              >
                {option.name}
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </MenuGroup>
      </MenuPopup>
    </Menu>
  );
}
