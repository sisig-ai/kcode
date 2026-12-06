import { thrownErrorMessage } from "@kcode/client-runtime/errors";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import { squashAtomCommandFailure } from "@kcode/client-runtime/state/runtime";
import type { EnvironmentId, SuiteMemoryEntry } from "@kcode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react";
import { Trash2Icon } from "lucide-react";
import { useEffect, useState } from "react";

import { formatRelativeTimeLabel } from "~/timestampFormat";
import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { SuitePanelHeader } from "./SuitePanelHeader";

const MEMORY_KIND_LABELS = {
  preference: msg("Preference"),
  project: msg("Project"),
  thread: msg("Thread"),
  fact: msg("Fact"),
};

type MemoriesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly entries: ReadonlyArray<SuiteMemoryEntry> };

export function SuiteMemoriesPanel({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const m = useMessages();
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, { reportFailure: false });
  const forgetMemory = useAtomCommand(suiteCommands.forgetSuiteMemory, { reportFailure: false });
  const canForget = useAtomValue(suiteCommands.forgetSuiteMemory.permissionAtom(environmentId));
  const [memories, setMemories] = useState<MemoriesState>({ status: "loading" });
  const suiteId = suite.id;
  const memoryCount = suite.memoryCount;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's memories from the server, and again whenever the snapshot's count changes
  useEffect(
    () => {
      let cancelled = false;
      void listMemories({ environmentId, input: { suiteId } }).then((result) => {
        if (cancelled) return;
        setMemories(
          result._tag === "Success"
            ? { status: "ready", entries: result.value.entries }
            : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed memory count re-reads the list
    [environmentId, listMemories, memoryCount, suiteId],
  );

  const removeMemory = async (key: string) => {
    const result = await forgetMemory({ environmentId, input: { suiteId, key } });
    if (result._tag === "Success") {
      setMemories((current) =>
        current.status === "ready"
          ? { status: "ready", entries: current.entries.filter((entry) => entry.key !== key) }
          : current,
      );
      return;
    }
    const error = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title: gt`Couldn't forget that memory.`,
      description: thrownErrorMessage(error, m) ?? gt`Try again in a moment.`,
    });
  };

  if (
    memories.status === "loading" ||
    memories.status === "error" ||
    memories.entries.length === 0
  ) {
    return (
      <div className="flex min-h-0 flex-1 flex-col">
        <SuitePanelHeader title={<T>Memories</T>} />
        <p className="px-3 py-4 text-muted-foreground text-xs">
          {memories.status === "loading" ? (
            <T>Loading</T>
          ) : memories.status === "error" ? (
            <T>I couldn't load this Suite's memories.</T>
          ) : (
            <T>No memories yet. The Suite agent saves decisions and facts here.</T>
          )}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <SuitePanelHeader title={<T>Memories</T>} />
      <ul className="flex min-h-0 flex-1 flex-col divide-y divide-border/50 overflow-y-auto">
        {memories.entries.map((entry) => (
          <li key={entry.key} className="flex items-start gap-2 px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 truncate font-medium text-foreground text-xs">
                  {entry.key}
                </span>
                <Badge size="sm" variant="outline">
                  {m(MEMORY_KIND_LABELS[entry.kind])}
                </Badge>
              </div>
              <p className="whitespace-pre-wrap break-words text-muted-foreground text-xs">
                {entry.text}
              </p>
              <p className="text-muted-foreground text-xs opacity-70">
                {formatRelativeTimeLabel(entry.updatedAt, undefined, m)}
              </p>
            </div>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Forget ${{ key: entry.key }}`}
              disabled={!canForget}
              onClick={() => void removeMemory(entry.key)}
            >
              <Trash2Icon />
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
