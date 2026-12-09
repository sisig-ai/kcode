import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type {
  EnvironmentId,
  WikiFinding,
  WikiIndex,
  WikiPage,
  WikiRunDetail,
  WikiRunSummary,
} from "@kcode/contracts";
import { useEffect, useState } from "react";

import { suiteCommands } from "../../../state/suites";
import { useAtomCommand } from "../../../state/use-atom-command";

export type SuiteWikiIndexState =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | {
      readonly status: "ready";
      readonly index: WikiIndex;
      readonly runs: ReadonlyArray<WikiRunSummary>;
      readonly lintFindings: ReadonlyArray<WikiFinding>;
    };

/**
 * The wiki index, its run log, and the latest lint findings. It re-reads whenever the Suite
 * snapshot's wiki stamp changes, which is how a finished background run announces itself.
 */
export function useSuiteWiki(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
): { readonly state: SuiteWikiIndexState; readonly reload: () => void } {
  const readIndex = useAtomCommand(suiteCommands.wikiIndex, { reportFailure: false });
  const readRuns = useAtomCommand(suiteCommands.wikiListRuns, { reportFailure: false });
  const readRun = useAtomCommand(suiteCommands.wikiReadRun, { reportFailure: false });
  const [state, setState] = useState<SuiteWikiIndexState>({ status: "loading" });
  const [reloadNonce, setReloadNonce] = useState(0);
  const suiteId = suite.id;
  const stamp = suite.wiki?.stamp ?? "";

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the wiki index, runs, and latest lint findings from the server, and again whenever the wiki stamp moves
  useEffect(
    () => {
      let cancelled = false;
      void (async () => {
        const indexResult = await readIndex({ environmentId, input: { suiteId } });
        if (cancelled) return;
        if (indexResult._tag === "Failure") {
          setState({ status: "error" });
          return;
        }
        const runsResult = await readRuns({ environmentId, input: { suiteId } });
        if (cancelled) return;
        const runs = runsResult._tag === "Success" ? runsResult.value.runs : [];
        const latestLint = runs.find((run) => run.kind === "lint");
        const lintFindings =
          latestLint === undefined
            ? []
            : await readRun({
                environmentId,
                input: { suiteId, runId: latestLint.runId },
              }).then((result) => (result._tag === "Success" ? result.value.findings : []));
        if (cancelled) return;
        setState({ status: "ready", index: indexResult.value, runs, lintFindings });
      })();
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed wiki stamp or an explicit reload re-reads the index and its runs
    [environmentId, readIndex, readRun, readRuns, reloadNonce, stamp, suiteId],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}

export type SuiteWikiPageState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly page: WikiPage };

/** One wiki page, re-read when the slug, the wiki stamp, or an explicit reload changes. */
export function useSuiteWikiPage(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  slug: string | null,
): { readonly state: SuiteWikiPageState; readonly reload: () => void } {
  const readPage = useAtomCommand(suiteCommands.wikiReadPage, { reportFailure: false });
  const [state, setState] = useState<SuiteWikiPageState>(
    slug === null ? { status: "idle" } : { status: "loading" },
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const suiteId = suite.id;
  const stamp = suite.wiki?.stamp ?? "";

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected page from the server, and again whenever the slug, wiki stamp, or an explicit reload changes
  useEffect(
    () => {
      if (slug === null) return;
      let cancelled = false;
      void readPage({ environmentId, input: { suiteId, slug } }).then((result) => {
        if (cancelled) return;
        setState(
          result._tag === "Success" ? { status: "ready", page: result.value } : { status: "error" },
        );
      });
      return () => {
        cancelled = true;
      };
    },
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed slug, wiki stamp, or explicit reload re-reads the page
    [environmentId, readPage, reloadNonce, slug, stamp, suiteId],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}

export type SuiteWikiRunState =
  | { readonly status: "idle" }
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly detail: WikiRunDetail };

/** One run's plan detail, re-read when the run, the wiki stamp, or an explicit reload changes. */
export function useSuiteWikiRun(
  environmentId: EnvironmentId,
  suite: ScopedSuite,
  runId: string | null,
): { readonly state: SuiteWikiRunState; readonly reload: () => void } {
  const readRun = useAtomCommand(suiteCommands.wikiReadRun, { reportFailure: false });
  const [state, setState] = useState<SuiteWikiRunState>(
    runId === null ? { status: "idle" } : { status: "loading" },
  );
  const [reloadNonce, setReloadNonce] = useState(0);
  const suiteId = suite.id;
  const stamp = suite.wiki?.stamp ?? "";

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected run from the server, and again whenever the run, wiki stamp, or an explicit reload changes
  useEffect(
    () => {
      if (runId === null) return;
      let cancelled = false;
      void readRun({ environmentId, input: { suiteId, runId } }).then((result) => {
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
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed run, wiki stamp, or explicit reload re-reads the run
    [environmentId, readRun, reloadNonce, runId, stamp, suiteId],
  );

  return {
    state,
    reload: () => setReloadNonce((nonce) => nonce + 1),
  };
}
