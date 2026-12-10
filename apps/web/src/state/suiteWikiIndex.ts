import type { AtomCommandResult } from "@kcode/client-runtime/state/runtime";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId, WikiIndex } from "@kcode/contracts";
import { useEffect, useSyncExternalStore } from "react";

import { suiteCommands } from "./suites";
import { useAtomCommand } from "./use-atom-command";

export type SuiteWikiIndexEntry =
  | { readonly status: "loading"; readonly stamp: string; readonly index?: WikiIndex }
  | { readonly status: "ready"; readonly stamp: string; readonly index: WikiIndex }
  | { readonly status: "error"; readonly stamp: string; readonly index?: WikiIndex };

export interface SuiteWikiIndexRequest {
  readonly suiteKey: string;
  readonly cacheKey: string;
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
  readonly stamp: string;
}

type WikiIndexRunner = (value: {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly suiteId: SuiteId };
}) => Promise<AtomCommandResult<WikiIndex, unknown>>;

export function suiteWikiKey(environmentId: EnvironmentId, suiteId: SuiteId): string {
  return `${environmentId}:${suiteId}`;
}

function cacheKeyOf(environmentId: EnvironmentId, suiteId: SuiteId, stamp: string): string {
  return `${environmentId}:${suiteId}:${stamp}`;
}

function requestForSuite(suite: ScopedSuite): SuiteWikiIndexRequest | null {
  const wiki = suite.wiki;
  if (wiki === undefined || !wiki.enabled || wiki.pageCount <= 0) return null;
  return {
    suiteKey: suiteWikiKey(suite.environmentId, suite.id),
    cacheKey: cacheKeyOf(suite.environmentId, suite.id, wiki.stamp),
    environmentId: suite.environmentId,
    suiteId: suite.id,
    stamp: wiki.stamp,
  };
}

/**
 * The index requests the cache still needs: one per enabled Suite with pages whose current
 * stamp has no entry. A loading entry counts as covered, and an error entry is not retried
 * until `retrySuiteWikiIndex` clears it.
 */
export function wikiIndexRequests(
  suites: ReadonlyArray<ScopedSuite>,
  cache: ReadonlyMap<string, SuiteWikiIndexEntry>,
): ReadonlyArray<SuiteWikiIndexRequest> {
  const requests: Array<SuiteWikiIndexRequest> = [];
  for (const suite of suites) {
    const request = requestForSuite(suite);
    if (request === null) continue;
    const entry = cache.get(request.suiteKey);
    if (entry !== undefined && entry.stamp === request.stamp) continue;
    requests.push(request);
  }
  return requests;
}

let snapshot: ReadonlyMap<string, SuiteWikiIndexEntry> = new Map();
const listeners = new Set<() => void>();
const inFlight = new Set<string>();
let activeRunner: WikiIndexRunner | null = null;

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
  };
}

function getSnapshot(): ReadonlyMap<string, SuiteWikiIndexEntry> {
  return snapshot;
}

function setEntry(suiteKey: string, entry: SuiteWikiIndexEntry): void {
  const next = new Map(snapshot);
  next.set(suiteKey, entry);
  snapshot = next;
  notify();
}

function startFetch(request: SuiteWikiIndexRequest, runner: WikiIndexRunner): void {
  if (inFlight.has(request.cacheKey)) return;
  inFlight.add(request.cacheKey);
  const previous = snapshot.get(request.suiteKey);
  setEntry(request.suiteKey, {
    status: "loading",
    stamp: request.stamp,
    ...(previous?.index === undefined ? {} : { index: previous.index }),
  });
  void runner({ environmentId: request.environmentId, input: { suiteId: request.suiteId } }).then(
    (result) => {
      inFlight.delete(request.cacheKey);
      const current = snapshot.get(request.suiteKey);
      const retainedIndex =
        current?.index ?? (previous?.stamp === request.stamp ? undefined : previous?.index);
      if (result._tag === "Success") {
        setEntry(request.suiteKey, {
          status: "ready",
          stamp: request.stamp,
          index: result.value,
        });
        return;
      }
      setEntry(request.suiteKey, {
        status: "error",
        stamp: request.stamp,
        ...(retainedIndex === undefined ? {} : { index: retainedIndex }),
      });
    },
  );
}

/** Drops an error entry and fetches the index again. The hook must be mounted for a runner. */
export function retrySuiteWikiIndex(environmentId: EnvironmentId, suiteId: SuiteId): void {
  const suiteKey = suiteWikiKey(environmentId, suiteId);
  const entry = snapshot.get(suiteKey);
  if (entry === undefined || entry.status !== "error") return;
  const next = new Map(snapshot);
  next.delete(suiteKey);
  snapshot = next;
  notify();
  if (activeRunner !== null) {
    startFetch(
      {
        suiteKey,
        cacheKey: cacheKeyOf(environmentId, suiteId, entry.stamp),
        environmentId,
        suiteId,
        stamp: entry.stamp,
      },
      activeRunner,
    );
  }
}

/**
 * Wiki indexes for the given Suites, fetched once per stamp and shared across callers. A new
 * stamp keeps the old index on screen while the new one loads. Entries for Suites that are no
 * longer passed in are dropped.
 */
export function useSuiteWikiIndexes(
  suites: ReadonlyArray<ScopedSuite>,
): ReadonlyMap<string, SuiteWikiIndexEntry> {
  const runner = useAtomCommand(suiteCommands.wikiIndex, { reportFailure: false });
  const cache = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- fetches wiki indexes from the server into the shared cache, and again when a Suite stamp changes
  useEffect(() => {
    activeRunner = runner;
    const wanted = new Set(suites.map((suite) => suiteWikiKey(suite.environmentId, suite.id)));
    let pruned = false;
    const next = new Map(snapshot);
    for (const key of next.keys()) {
      if (!wanted.has(key)) {
        next.delete(key);
        pruned = true;
      }
    }
    if (pruned) {
      snapshot = next;
      notify();
    }
    for (const request of wikiIndexRequests(suites, snapshot)) {
      startFetch(request, runner);
    }
    return () => {
      if (activeRunner === runner) activeRunner = null;
    };
  }, [runner, suites]);

  const visible = new Map<string, SuiteWikiIndexEntry>();
  for (const suite of suites) {
    const key = suiteWikiKey(suite.environmentId, suite.id);
    const entry = cache.get(key);
    if (entry !== undefined) visible.set(key, entry);
  }
  return visible;
}
