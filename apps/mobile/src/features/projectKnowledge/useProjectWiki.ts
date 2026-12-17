import type {
  EnvironmentId,
  ProjectId,
  WikiIndex,
  WikiPage,
  WikiRunDetail,
  WikiRunSummary,
} from "@kcode/contracts";
import { useEffect, useState } from "react";

import { projectKnowledgeCommands } from "../../state/projectKnowledge";
import { useAtomCommand } from "../../state/use-atom-command";

export type WikiLoadState<Value> =
  | { readonly status: "loading" }
  | { readonly status: "error" }
  | { readonly status: "ready"; readonly value: Value };

interface KeyedWikiLoad<Value> {
  readonly key: string;
  readonly state: WikiLoadState<Value>;
}

const loadingState = <Value>(): WikiLoadState<Value> => ({ status: "loading" });

export function useWikiIndex(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  refreshKey: string | number,
): WikiLoadState<WikiIndex> {
  const readIndex = useAtomCommand(projectKnowledgeCommands.wikiIndex, { reportFailure: false });
  const key = `${environmentId}:${projectId}`;
  const [loaded, setLoaded] = useState<KeyedWikiLoad<WikiIndex>>({
    key,
    state: loadingState(),
  });

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the wiki index from the server, and again whenever the project knowledge revision or an explicit reload changes
  useEffect(() => {
    let cancelled = false;
    void readIndex({ environmentId, input: { projectId } }).then((result) => {
      if (cancelled) return;
      setLoaded({
        key,
        state:
          result._tag === "Success"
            ? { status: "ready", value: result.value }
            : { status: "error" },
      });
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed project, revision, or reload re-reads the wiki index
  }, [environmentId, key, projectId, readIndex, refreshKey]);

  return loaded.key === key ? loaded.state : loadingState();
}

export function useWikiRuns(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  refreshKey: string | number,
): WikiLoadState<ReadonlyArray<WikiRunSummary>> {
  const listRuns = useAtomCommand(projectKnowledgeCommands.wikiListRuns, {
    reportFailure: false,
  });
  const key = `${environmentId}:${projectId}`;
  const [loaded, setLoaded] = useState<KeyedWikiLoad<ReadonlyArray<WikiRunSummary>>>({
    key,
    state: loadingState(),
  });

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the wiki runs from the server, and again whenever the project knowledge revision or an explicit reload changes
  useEffect(() => {
    let cancelled = false;
    void listRuns({ environmentId, input: { projectId } }).then((result) => {
      if (cancelled) return;
      setLoaded({
        key,
        state:
          result._tag === "Success"
            ? { status: "ready", value: result.value.runs }
            : { status: "error" },
      });
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed project, revision, or reload re-reads the wiki runs
  }, [environmentId, key, listRuns, projectId, refreshKey]);

  return loaded.key === key ? loaded.state : loadingState();
}

export function useWikiRun(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  runId: string | null,
  refreshKey: string | number,
): WikiLoadState<WikiRunDetail> {
  const readRun = useAtomCommand(projectKnowledgeCommands.wikiReadRun, { reportFailure: false });
  const key = `${environmentId}:${projectId}:${runId ?? ""}`;
  const [loaded, setLoaded] = useState<KeyedWikiLoad<WikiRunDetail>>({
    key,
    state: loadingState(),
  });

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the selected wiki run from the server, and again whenever the project knowledge revision or an explicit reload changes
  useEffect(() => {
    if (runId === null) return;
    let cancelled = false;
    void readRun({ environmentId, input: { projectId, runId } }).then((result) => {
      if (cancelled) return;
      setLoaded({
        key,
        state:
          result._tag === "Success"
            ? { status: "ready", value: result.value }
            : { status: "error" },
      });
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed run, project, revision, or reload re-reads the run
  }, [environmentId, key, projectId, readRun, refreshKey, runId]);

  return runId !== null && loaded.key === key ? loaded.state : loadingState();
}

export function useWikiPage(
  environmentId: EnvironmentId,
  projectId: ProjectId,
  slug: string,
  refreshKey: string | number,
): WikiLoadState<WikiPage> {
  const readPage = useAtomCommand(projectKnowledgeCommands.wikiReadPage, { reportFailure: false });
  const key = `${environmentId}:${projectId}:${slug}`;
  const [loaded, setLoaded] = useState<KeyedWikiLoad<WikiPage>>({
    key,
    state: loadingState(),
  });

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- reads the open wiki page from the server, and again whenever the project knowledge revision or an explicit reload changes
  useEffect(() => {
    let cancelled = false;
    void readPage({ environmentId, input: { projectId, slug } }).then((result) => {
      if (cancelled) return;
      setLoaded({
        key,
        state:
          result._tag === "Success"
            ? { status: "ready", value: result.value }
            : { status: "error" },
      });
    });
    return () => {
      cancelled = true;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- a changed page, project, revision, or reload re-reads the page
  }, [environmentId, key, projectId, readPage, refreshKey, slug]);

  return loaded.key === key ? loaded.state : loadingState();
}
