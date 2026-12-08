import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteMemoryEntry } from "@kcode/contracts";
import { useEffect, useRef, useState } from "react";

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

/** The first page the Memories tab asks for, and how many more each later request adds. */
const INITIAL_PAGE_SIZE = 10;
const NEXT_PAGE_SIZE = 20;
/** Typing pauses this long before the filter becomes a server query. */
const FILTER_DEBOUNCE_MS = 200;

export type SuiteMemoryPagesState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly entries: ReadonlyArray<SuiteMemoryEntry>;
      /** How many entries match the filter, across every page. */
      readonly total: number;
      readonly hasMore: boolean;
    };

function dedupeByKey(entries: ReadonlyArray<SuiteMemoryEntry>): ReadonlyArray<SuiteMemoryEntry> {
  const seen = new Set<string>();
  const unique: Array<SuiteMemoryEntry> = [];
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    unique.push(entry);
  }
  return unique;
}

/**
 * A page of the Suite's memories for the Memories tab. The first request asks for ten; each
 * `loadMore` asks for the next twenty at the loaded count and merges them by key. A filter change
 * starts again at ten, and a snapshot memory change or `reload` re-reads from the top with the
 * loaded count, so the list the user already sees does not collapse.
 */
export function useSuiteMemoryPages(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  filter: string,
): {
  readonly state: SuiteMemoryPagesState;
  readonly loadingMore: boolean;
  readonly loadMore: () => void;
  readonly reload: () => void;
} {
  const listMemories = useAtomCommand(suiteCommands.listSuiteMemories, { reportFailure: false });
  const [state, setState] = useState<SuiteMemoryPagesState>({ status: "loading" });
  const [loadingMore, setLoadingMore] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [query, setQuery] = useState(filter.trim());
  const suiteId = suite.id;
  const memoryVersion = suite.memoryStamp ?? suite.memoryCount;
  const requestSequence = useRef(0);
  const loadedCount = useRef(0);
  const loadingMoreRef = useRef(false);
  const queryRef = useRef(query);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- waits for a pause in typing, then turns the filter into a server query that starts at the first page
  useEffect(() => {
    const next = filter.trim();
    const timer = window.setTimeout(() => {
      if (queryRef.current === next) return;
      queryRef.current = next;
      loadedCount.current = 0;
      setQuery(next);
    }, FILTER_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [filter]);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the Suite's memories from the server, and again whenever the snapshot's memory stamp, the filter, or an explicit reload changes
  useEffect(() => {
    const requestId = ++requestSequence.current;
    const limit = Math.max(loadedCount.current, INITIAL_PAGE_SIZE);
    void listMemories({
      environmentId,
      input: {
        suiteId,
        limit,
        ...(query.length === 0 ? {} : { query }),
      },
    }).then((result) => {
      if (requestId !== requestSequence.current) return;
      loadingMoreRef.current = false;
      setLoadingMore(false);
      if (result._tag === "Failure") {
        loadedCount.current = 0;
        setState({ status: "error" });
        return;
      }
      const entries = dedupeByKey(result.value.entries);
      loadedCount.current = entries.length;
      setState({
        status: "ready",
        entries,
        total: result.value.total ?? entries.length,
        hasMore: result.value.hasMore ?? false,
      });
    });
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed memory stamp, filter, or explicit reload re-reads the list, and the loaded count is read from its ref so loading another page does not restart the request
  }, [environmentId, listMemories, memoryVersion, query, reloadNonce, suiteId]);

  const loadMore = () => {
    if (state.status !== "ready" || !state.hasMore || loadingMoreRef.current) return;
    const requestId = ++requestSequence.current;
    loadingMoreRef.current = true;
    setLoadingMore(true);
    const offset = state.entries.length;
    void listMemories({
      environmentId,
      input: {
        suiteId,
        limit: NEXT_PAGE_SIZE,
        offset,
        ...(query.length === 0 ? {} : { query }),
      },
    }).then((result) => {
      if (requestId !== requestSequence.current) return;
      loadingMoreRef.current = false;
      setLoadingMore(false);
      if (result._tag === "Failure") return;
      const entries = dedupeByKey([...state.entries, ...result.value.entries]);
      loadedCount.current = entries.length;
      setState({
        status: "ready",
        entries,
        total: result.value.total ?? entries.length,
        hasMore: result.value.hasMore ?? false,
      });
    });
  };

  return {
    state,
    loadingMore,
    loadMore,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}
