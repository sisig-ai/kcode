import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteMemoryEntry } from "@kcode/contracts";
import { useEffect, useState } from "react";

import { suiteCommands } from "../../state/suites";
import { useAtomCommand } from "../../state/use-atom-command";

export type SuiteMemoryEntriesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly entries: ReadonlyArray<SuiteMemoryEntry> };

/**
 * The Suite's memories as the server holds them. The Commitments panel reads them too, to prefill
 * a correction, so both panels share one fetch instead of keeping a copy each.
 */
export function useSuiteMemoryEntries(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
): { readonly state: SuiteMemoryEntriesState; readonly reload: () => void } {
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, { reportFailure: false });
  const [state, setState] = useState<SuiteMemoryEntriesState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const suiteId = suite.id;
  const memoryVersion = suite.memoryStamp ?? suite.memoryCount;

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's memories from the server, and again whenever the snapshot's memory stamp changes
  useEffect(
    () => {
      let cancelled = false;
      void listMemories({ environmentId, input: { suiteId } }).then((result) => {
        if (cancelled) return;
        setState(
          result._tag === "Success"
            ? { status: "ready", entries: result.value.entries }
            : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed memory stamp or an explicit reload re-reads the list
    [environmentId, listMemories, memoryVersion, reloadNonce, suiteId],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}
