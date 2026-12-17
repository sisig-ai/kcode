import type {
  WikiFinding,
  WikiIndex,
  WikiPage,
  WikiRunDetail,
  WikiRunSummary,
} from "@kcode/contracts";
import { useEffect, useState } from "react";

import type { WikiSource } from "./wikiSource";

export type WikiIndexState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly index: WikiIndex;
      readonly runs: ReadonlyArray<WikiRunSummary>;
      readonly lintFindings: ReadonlyArray<WikiFinding>;
    };

/**
 * The wiki index, its run log, and the latest lint findings. It re-reads whenever the source's
 * refresh key changes, which is how a finished background run announces itself.
 */
export function useWiki(source: WikiSource): {
  readonly state: WikiIndexState;
  readonly reload: () => void;
} {
  const readIndex = source.commands.index;
  const readRuns = source.commands.listRuns;
  const readRun = source.commands.readRun;
  const { refreshKey, scopeKey } = source;
  const [state, setState] = useState<WikiIndexState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the wiki index, runs, and latest lint findings from the server, and again whenever the refresh key moves
  useEffect(
    () => {
      let cancelled = false;
      void (async () => {
        const indexResult = await readIndex();
        if (cancelled) return;
        if (indexResult._tag === "Failure") {
          setState({ status: "error" });
          return;
        }
        const runsResult = await readRuns();
        if (cancelled) return;
        const runs = runsResult._tag === "Success" ? runsResult.value.runs : [];
        const latestLint = runs.find((run) => run.kind === "lint");
        const lintFindings =
          latestLint === undefined
            ? []
            : await readRun(latestLint.runId).then((result) =>
                result._tag === "Success" ? result.value.findings : [],
              );
        if (cancelled) return;
        setState({ status: "ready", index: indexResult.value, runs, lintFindings });
      })();
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed scope, refresh key, or explicit reload re-reads the index and its runs
    [readIndex, readRun, readRuns, refreshKey, reloadNonce, scopeKey],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}

export type WikiPageState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly page: WikiPage };

/** One wiki page, re-read when the slug, refresh key, or an explicit reload changes. */
export function useWikiPage(
  source: WikiSource,
  slug: string | null,
): { readonly state: WikiPageState; readonly reload: () => void } {
  const readPage = source.commands.readPage;
  const { refreshKey, scopeKey } = source;
  const [state, setState] = useState<WikiPageState>(
    slug === null ? { status: "idle" } : { status: "loading" },
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected page from the server, and again whenever the slug, refresh key, or an explicit reload changes
  useEffect(
    () => {
      if (slug === null) return;
      let cancelled = false;
      void readPage(slug).then((result) => {
        if (cancelled) return;
        setState(
          result._tag === "Success" ? { status: "ready", page: result.value } : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed slug, scope, refresh key, or explicit reload re-reads the page
    [readPage, refreshKey, reloadNonce, scopeKey, slug],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}

export type WikiRunState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly detail: WikiRunDetail };

/** One run's plan detail, re-read when the run, refresh key, or an explicit reload changes. */
export function useWikiRun(
  source: WikiSource,
  runId: string | null,
): { readonly state: WikiRunState; readonly reload: () => void } {
  const readRun = source.commands.readRun;
  const { refreshKey, scopeKey } = source;
  const [state, setState] = useState<WikiRunState>(
    runId === null ? { status: "idle" } : { status: "loading" },
  );
  const [reloadNonce, setReloadNonce] = useState(0);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected run from the server, and again whenever the run, refresh key, or an explicit reload changes
  useEffect(
    () => {
      if (runId === null) return;
      let cancelled = false;
      void readRun(runId).then((result) => {
        if (cancelled) return;
        setState(
          result._tag === "Success"
            ? { status: "ready", detail: result.value }
            : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed run, scope, refresh key, or explicit reload re-reads the run
    [readRun, refreshKey, reloadNonce, runId, scopeKey],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}
