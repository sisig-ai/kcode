import { cn } from "~/lib/utils";

import { KCodeWordmark } from "../KCodeWordmark";

/**
 * Maestro's mark: the KCode logo on a near-black badge. The badge keeps its
 * own dark ground in both themes because it is brand, not surface.
 */
export function MaestroMonogram({ className }: { readonly className?: string }) {
  return (
    <span
      aria-hidden
      data-maestro-monogram=""
      className={cn(
        "relative inline-flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-sm bg-maestro-badge ring-1 ring-white/10",
        className,
      )}
    >
      <KCodeWordmark className="h-auto w-[62%] text-white/85" />
    </span>
  );
}
