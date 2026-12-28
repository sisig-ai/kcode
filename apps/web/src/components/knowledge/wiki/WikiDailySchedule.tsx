import { T } from "gt-react";

import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Switch } from "../../ui/switch";

export function WikiDailyScheduleSwitch({
  checked,
  disabled,
  ariaLabel,
  onChange,
  autoApply = false,
  size = "sm",
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onChange: (checked: boolean) => void;
  readonly autoApply?: boolean;
  readonly size?: "default" | "sm";
}) {
  return (
    <SharedTooltipTrigger
      render={
        <label className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap text-muted-foreground text-xs">
          <Switch
            size={size}
            checked={checked}
            disabled={disabled}
            onCheckedChange={(value) => onChange(Boolean(value))}
            aria-label={ariaLabel}
          />
          <span>
            <T>Compile daily</T>
          </span>
        </label>
      }
      label={
        autoApply ? (
          <T>
            Once a day KCode compiles new memory and Artifacts into wiki changes and applies
            verified pages automatically. Uses model calls.
          </T>
        ) : (
          <T>
            Once a day KCode compiles new memory and Artifacts into proposed wiki changes and waits
            for your review. Uses model calls.
          </T>
        )
      }
      side="bottom"
    />
  );
}

export function WikiAutoApplySwitch({
  checked,
  disabled,
  ariaLabel,
  onChange,
  size = "sm",
}: {
  readonly checked: boolean;
  readonly disabled: boolean;
  readonly ariaLabel: string;
  readonly onChange: (checked: boolean) => void;
  readonly size?: "default" | "sm";
}) {
  return (
    <SharedTooltipTrigger
      render={
        <label className="flex shrink-0 cursor-pointer select-none items-center gap-1.5 whitespace-nowrap text-muted-foreground text-xs">
          <Switch
            size={size}
            checked={checked}
            disabled={disabled}
            onCheckedChange={(value) => onChange(Boolean(value))}
            aria-label={ariaLabel}
          />
          <span>
            <T>Apply automatically</T>
          </span>
        </label>
      }
      label={
        <T>
          Every build applies verified pages automatically, including Synthesize now. Secrets are
          stripped, quotes checked, and your decisions and conflict blocks kept. A page that cannot
          apply safely is skipped, not queued for review. You can undo a run until a later change
          touches its pages.
        </T>
      }
      side="bottom"
    />
  );
}
