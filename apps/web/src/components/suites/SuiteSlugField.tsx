import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { SUITE_SLUG_MAX_LENGTH, type EnvironmentId } from "@kcode/contracts";
import { isValidSuiteSlug } from "@kcode/shared/suiteSlug";
import { useGT, useMessages } from "gt-react";
import { CopyIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";

/**
 * A Suite's slug with an explicit rename. A title edit never moves the slug, so the rename sends
 * only `slug` and leaves the old one resolving as an alias.
 */
export function SuiteSlugField({
  environmentId,
  suite,
  disabled,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const updateSuite = useAtomCommand(suiteCommands.updateSuite, { reportFailure: false });
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState(suite.slug);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = draft.trim();
  const valid = isValidSuiteSlug(trimmed);

  if (suite.slug === "" && !renaming) return null;

  const save = async () => {
    if (!valid || busy) {
      setError(
        gt`Use lowercase letters and numbers joined by single hyphens, 1-48 characters. Maestro, suites, new and all are taken.`,
      );
      return;
    }
    setBusy(true);
    setError(null);
    const result = await updateSuite({
      environmentId,
      input: { suiteId: suite.id, slug: trimmed },
    });
    setBusy(false);
    if (result._tag === "Success") {
      setRenaming(false);
      return;
    }
    if (isAtomCommandInterrupted(result)) return;
    setError(
      thrownErrorMessage(squashAtomCommandFailure(result), m) ?? gt`Couldn't rename the slug.`,
    );
  };

  return (
    <div className="flex flex-col gap-1.5">
      <span className="font-medium text-sm text-foreground">
        {gt({ context: "Suite handle" })`Slug`}
      </span>
      {renaming ? (
        <div className="flex flex-col gap-1.5">
          <Input
            value={draft}
            maxLength={SUITE_SLUG_MAX_LENGTH}
            autoFocus
            font="mono"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void save();
              }
            }}
          />
          <p className="text-xs text-muted-foreground">
            {gt`Lowercase letters and numbers joined by single hyphens. Old slug keeps working as an alias.`}
          </p>
          {error !== null ? <p className="text-destructive text-xs">{error}</p> : null}
          <div className="flex gap-2">
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setRenaming(false);
                setDraft(suite.slug);
                setError(null);
              }}
            >
              {gt`Cancel`}
            </Button>
            <Button size="xs" disabled={busy || !valid} onClick={() => void save()}>
              {busy ? gt`Saving…` : gt`Save slug`}
            </Button>
          </div>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          <code className="min-w-0 flex-1 truncate rounded-lg border border-border/60 bg-muted/30 px-2.5 py-1.5 font-mono text-xs">
            {suite.slug}
          </code>
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Copy slug`}
            onClick={() => copyToClipboard(suite.slug, undefined)}
          >
            <CopyIcon className="size-3" />
            {isCopied ? gt`Copied` : gt`Copy`}
          </Button>
          <Button
            size="xs"
            variant="outline"
            disabled={disabled}
            onClick={() => {
              setDraft(suite.slug);
              setError(null);
              setRenaming(true);
            }}
          >
            {gt`Rename slug`}
          </Button>
        </div>
      )}
    </div>
  );
}
