import type { ReactNode } from "react";

import { cn } from "~/lib/utils";

/**
 * The floating Maestro button covers the panel's top-right corner: keep this strip's controls left
 * of `pr-14`, and keep it a full 52px tall so the rows below start under the button, not behind it.
 */
export function SuitePanelHeader({
  title,
  action,
  count,
  className,
}: {
  readonly title: ReactNode;
  readonly action?: ReactNode;
  readonly count?: number;
  readonly className?: string;
}) {
  return (
    <div
      className={cn(
        "flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-border/60 py-2 pr-14 pl-3",
        className,
      )}
    >
      <div className="flex min-w-0 items-baseline gap-1.5">
        <h2 className="min-w-0 truncate font-medium text-foreground text-sm">{title}</h2>
        {count === undefined ? null : (
          <span className="font-normal text-muted-foreground text-xs tabular-nums">{count}</span>
        )}
      </div>
      {action}
    </div>
  );
}
