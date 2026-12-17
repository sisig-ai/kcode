import { T } from "gt-react";

import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { Switch } from "../../ui/switch";

export function WikiDailyScheduleSwitch({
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
            <T>Compile daily</T>
          </span>
        </label>
      }
      label={
        <T>
          Once a day KCode compiles new memory and Artifacts into proposed wiki changes and waits
          for your review. Uses model calls.
        </T>
      }
      side="bottom"
    />
  );
}
