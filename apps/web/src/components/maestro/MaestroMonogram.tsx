import { cn } from "~/lib/utils";

/**
 * Maestro's mark: the KCode K on a near-black badge with a conductor's baton
 * in lime. Geometric on purpose — it has to read at 16 px in the collapsed
 * pill and at 24 px in the header. The badge keeps its own dark ground in both
 * themes because it is brand, not surface.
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
      <svg viewBox="0 0 24 24" fill="none" className="size-full">
        <path
          d="M7.5 5.5v13"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          className="text-white/85"
        />
        <path
          d="M16.5 5.25 9.2 12l7.3 6.75"
          stroke="currentColor"
          strokeWidth="2.1"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-white/85"
        />
        <path
          d="M4.5 19.5 19.5 4.5"
          stroke="currentColor"
          strokeWidth="1.9"
          strokeLinecap="round"
          data-maestro-baton=""
          className="text-maestro-accent"
        />
      </svg>
    </span>
  );
}
