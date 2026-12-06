import type { ReactNode } from "react";

/**
 * The floating Maestro button covers the panel's top-right corner: keep this strip's controls left
 * of `pr-14`, and keep it a full 52px tall so the rows below start under the button, not behind it.
 */
export function SuitePanelHeader({
  title,
  action,
}: {
  readonly title: ReactNode;
  readonly action?: ReactNode;
}) {
  return (
    <div className="flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-border/60 py-2 pr-14 pl-3">
      <span className="min-w-0 truncate font-medium text-muted-foreground text-xs">{title}</span>
      {action}
    </div>
  );
}
