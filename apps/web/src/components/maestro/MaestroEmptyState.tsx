import { useMessages } from "gt-react";
import { memo, useState } from "react";

import { MaestroMonogram } from "./MaestroMonogram";
import {
  buildMaestroStatusSentence,
  buildMaestroSuggestions,
  maestroGreeting,
  type MaestroThreadStatusSummary,
} from "./maestro.logic";

/**
 * First-run surface for a fresh Maestro conversation. It floats over the empty
 * timeline rather than replacing the chat, so the composer stays where it
 * always is and a chip only has to write into it.
 */
export const MaestroEmptyState = memo(function MaestroEmptyState({
  status,
  onPickSuggestion,
  disabled = false,
}: {
  readonly status: MaestroThreadStatusSummary;
  readonly onPickSuggestion: (text: string) => void;
  readonly disabled?: boolean;
}) {
  const messages = useMessages();
  const [nowMs] = useState(() => Date.now());
  const suggestions = buildMaestroSuggestions(status);

  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 bottom-32 z-10 flex flex-col items-center justify-center gap-3 px-4"
      data-maestro-empty-state=""
    >
      <MaestroMonogram className="size-10 rounded-md" />
      <div className="space-y-1 text-center">
        <h2 className="font-semibold text-base text-foreground">
          {maestroGreeting(nowMs, messages)}
        </h2>
        <p className="text-muted-foreground text-xs">
          {buildMaestroStatusSentence(status, messages)}
        </p>
      </div>
      <ul className="pointer-events-auto flex w-full max-w-72 flex-col gap-1.5">
        {suggestions.map((suggestion) => (
          <li key={suggestion.id}>
            <button
              type="button"
              disabled={disabled}
              onClick={() => onPickSuggestion(messages(suggestion.text))}
              className="w-full cursor-pointer rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-left text-xs text-foreground/90 transition-colors hover:border-border hover:bg-accent/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-64"
              data-maestro-suggestion={suggestion.id}
            >
              {messages(suggestion.text)}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
});
