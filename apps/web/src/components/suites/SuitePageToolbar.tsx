import type { ReactNode, Ref } from "react";

/**
 * The floating Maestro button sits over the page body's top-right corner, so the controls stay
 * left of `pr-14` and cannot slide under it.
 */
export function SuitePageToolbar({
  ariaLabel,
  start,
  end,
  toolbarRef,
}: {
  readonly ariaLabel: string;
  readonly start?: ReactNode | undefined;
  readonly end?: ReactNode | undefined;
  readonly toolbarRef?: Ref<HTMLDivElement>;
}) {
  return (
    <div
      ref={toolbarRef}
      role="group"
      aria-label={ariaLabel}
      className="@container/toolbar flex min-h-13 shrink-0 items-center justify-between gap-2 border-b border-border/60 py-2 pr-14 pl-3"
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">{start}</div>
      <div className="flex shrink-0 items-center gap-1">{end}</div>
    </div>
  );
}
