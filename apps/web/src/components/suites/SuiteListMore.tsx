import { T, useGT } from "gt-react";
import { SearchIcon } from "lucide-react";

import { observeIntersection } from "~/lib/observeIntersection";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";

/** The first ancestor that scrolls its own content, which is what the sentinel should watch. */
function nearestScrollContainer(node: Element): Element | null {
  let current = node.parentElement;
  while (current !== null) {
    const overflowY = getComputedStyle(current).overflowY;
    if (overflowY === "auto" || overflowY === "scroll") return current;
    current = current.parentElement;
  }
  return null;
}

/**
 * The end of a paged list: a sentinel that asks for the next page when it scrolls near the
 * viewport, plus a visible button for keyboard and screen-reader users, and the loading state.
 */
export function SuiteListMore({
  hasMore,
  loading,
  onLoadMore,
}: {
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly onLoadMore: () => void;
}) {
  const gt = useGT();
  if (!hasMore) return null;

  const sentinelRef = (node: HTMLDivElement | null) => {
    if (node === null) return;
    return observeIntersection(
      node,
      (entry) => {
        if (entry.isIntersecting) onLoadMore();
      },
      { root: nearestScrollContainer(node), rootMargin: "200px" },
    );
  };

  return (
    <div className="flex flex-col items-center gap-1 px-3 py-2">
      <div ref={sentinelRef} aria-hidden="true" className="h-px w-full" />
      <Button size="sm" variant="ghost" disabled={loading} onClick={onLoadMore}>
        {gt`Load more`}
      </Button>
      {loading ? (
        <p className="text-muted-foreground text-xs">
          <T>Loading…</T>
        </p>
      ) : null}
    </div>
  );
}

/** The filter above a paged Suite list. The caller owns the text and applies it to its data. */
export function SuiteListFilter({
  value,
  onValueChange,
  placeholder,
}: {
  readonly value: string;
  readonly onValueChange: (value: string) => void;
  readonly placeholder: string;
}) {
  return (
    <div className="px-3 py-2">
      <InputGroup>
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          size="sm"
          value={value}
          placeholder={placeholder}
          aria-label={placeholder}
          onChange={(event) => onValueChange(event.target.value)}
        />
      </InputGroup>
    </div>
  );
}
