import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  PreviewFindInPageInput,
  PreviewStopFindInPageInput,
  ScopedThreadRef,
} from "@kcode/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { useEffect, useEffectEvent, useReducer, useRef, useState } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { FindBar } from "../FindBar";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  canStepPreviewFind,
  INITIAL_PREVIEW_FIND_SEARCH,
  mergePreviewFindResult,
  previewFindCompletionAction,
  previewFindCountLabel,
  PreviewFindQueue,
  reducePreviewFindSearch,
  type PreviewFindCounter,
  type PreviewFindRequest,
} from "./previewFindBarLogic";
import { previewBridge } from "./previewBridge";

export interface PreviewFindBarServerTarget {
  readonly threadRef: ScopedThreadRef;
  readonly previewTabId: string;
}

interface PreviewFindBarProps {
  readonly tabId: string;
  readonly focusRequestId: number;
  readonly onClose: () => void;
  readonly server?: PreviewFindBarServerTarget | undefined;
}

export function PreviewFindBar(props: PreviewFindBarProps) {
  return props.server ? (
    <ServerPreviewFindBar
      focusRequestId={props.focusRequestId}
      onClose={props.onClose}
      server={props.server}
    />
  ) : (
    <DesktopPreviewFindBar
      tabId={props.tabId}
      focusRequestId={props.focusRequestId}
      onClose={props.onClose}
    />
  );
}

function DesktopPreviewFindBar({
  tabId,
  focusRequestId,
  onClose,
}: {
  readonly tabId: string;
  readonly focusRequestId: number;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<PreviewFindCounter | null>(null);

  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- subscribes to Chromium find results for this tab and stops the search on unmount
  useEffect(() => {
    if (!previewBridge) return;
    const unsubscribe = previewBridge.onFindResult((event) => {
      if (event.tabId !== tabId) return;
      setResult((previous) => mergePreviewFindResult(previous, event));
    });
    return () => {
      unsubscribe();
      void previewBridge?.stopFindInPage(tabId).catch(() => undefined);
    };
  }, [tabId]);

  const search = (text: string, options: { forward: boolean; newSession: boolean }) => {
    if (!previewBridge) return;
    void previewBridge.findInPage(tabId, text, options).catch(() => undefined);
  };

  const handleQueryChange = (next: string) => {
    setQuery(next);
    if (next.length === 0) {
      setResult(null);
      void previewBridge?.stopFindInPage(tabId).catch(() => undefined);
      return;
    }
    search(next, { forward: true, newSession: true });
  };

  const step = (forward: boolean) => {
    if (query.length === 0) return;
    search(query, { forward, newSession: false });
  };

  const hasQuery = query.length > 0;
  return (
    <FindBar
      label={gt`Find in page`}
      query={query}
      countLabel={previewFindCountLabel(query, result)}
      noResults={hasQuery && result !== null && result.matches === 0}
      navigationDisabled={!result || result.matches === 0}
      focusRequestId={focusRequestId}
      onQueryChange={handleQueryChange}
      onStep={step}
      onClose={onClose}
    />
  );
}

function previewFindStopInput(
  threadId: PreviewStopFindInPageInput["threadId"],
  tabId: PreviewStopFindInPageInput["tabId"],
  sessionId: string | null,
): PreviewStopFindInPageInput {
  return { threadId, tabId, ...(sessionId !== null ? { sessionId } : {}) };
}

function previewFindFailure(
  outcome: Parameters<typeof atomCommandFailureMessage>[0],
  resolve: MessageResolver,
): { readonly message: string; readonly stale: boolean } {
  const failure = squashAtomCommandFailure(outcome);
  if (typeof failure === "object" && failure !== null && "reason" in failure) {
    if (failure.reason === "agent-in-control") {
      return {
        message: resolve(msg("Search is unavailable while an agent is using this preview.")),
        stale: false,
      };
    }
    if (failure.reason === "session-stale") {
      return {
        message: resolve(
          msg(
            "Another viewer started a new search in this preview. Type in the find box to search again.",
          ),
        ),
        stale: true,
      };
    }
  }
  return { message: atomCommandFailureMessage(outcome, resolve), stale: false };
}

function ServerPreviewFindBar({
  focusRequestId,
  onClose,
  server,
}: {
  readonly focusRequestId: number;
  readonly onClose: () => void;
  readonly server: PreviewFindBarServerTarget;
}) {
  const gt = useGT();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [findState, dispatch] = useReducer(reducePreviewFindSearch, INITIAL_PREVIEW_FIND_SEARCH);
  const environmentId = server.threadRef.environmentId;
  const threadId = server.threadRef.threadId;
  const previewTabId = server.previewTabId;
  const findInPage = useAtomCommand(previewEnvironment.findInPage, "preview find");
  const stopFindInPage = useAtomCommand(previewEnvironment.stopFindInPage, "preview stop find");
  // Results arrive out of order; only the latest search may update the count.
  const requestSequence = useRef(0);
  // The reducer stop drops the session id, so unmount still needs the one this bar started.
  const ownedSessionRef = useRef<string | null>(null);
  const stoppedRef = useRef(false);
  const closedRef = useRef(false);
  // Scheduling is per mounted bar so a closed bar's pending search never shares a reopened bar's result.
  const queueRef = useRef(new PreviewFindQueue());
  const stopSession = (sessionId: string | null) => {
    if (sessionId === null) return;
    void stopFindInPage({
      environmentId,
      input: previewFindStopInput(threadId, previewTabId, sessionId),
    }).catch(() => undefined);
  };
  const stop = () => {
    const sequence = (requestSequence.current += 1);
    const sessionId = ownedSessionRef.current ?? null;
    ownedSessionRef.current = null;
    stoppedRef.current = true;
    queueRef.current.dropPending();
    dispatch({ type: "stop", sequence });
    // Never send an unscoped stop: it would clear another viewer's search.
    stopSession(sessionId);
  };
  const runFindRequest = async (request: PreviewFindRequest) => {
    if (closedRef.current) return;
    const expectedSessionId = request.newSession ? null : ownedSessionRef.current;
    // A step must name the session it advances; without one the server would adopt another viewer's search.
    if (!request.newSession && expectedSessionId === null) return;
    const input: PreviewFindInPageInput = {
      threadId,
      tabId: previewTabId,
      text: request.text,
      forward: request.forward,
      newSession: request.newSession,
      ...(expectedSessionId === null ? {} : { sessionId: expectedSessionId }),
    };
    const outcome = await findInPage({ environmentId, input }).catch(() => null);
    if (outcome === null) return;
    if (outcome._tag === "Success") {
      const action = previewFindCompletionAction({
        closed: closedRef.current,
        stopped: stoppedRef.current,
        currentSequence: requestSequence.current,
        requestSequence: request.sequence,
        sessionId: outcome.value.sessionId ?? null,
        ownedSessionId: ownedSessionRef.current,
      });
      if (action.kind === "stop") {
        stopSession(action.sessionId);
        return;
      }
      if (action.kind === "own") {
        ownedSessionRef.current = action.sessionId;
        return;
      }
      if (action.kind === "ignore") return;
      if (action.sessionId !== null) ownedSessionRef.current = action.sessionId;
      dispatch({
        type: "result",
        sequence: request.sequence,
        activeMatchOrdinal: outcome.value.activeMatchOrdinal,
        matches: outcome.value.matches,
        sessionId: outcome.value.sessionId,
      });
      return;
    }
    if (isAtomCommandInterrupted(outcome)) return;
    if (closedRef.current || request.sequence !== requestSequence.current) return;
    const failure = previewFindFailure(outcome, m);
    if (failure.stale) ownedSessionRef.current = null;
    dispatch({
      type: "failure",
      sequence: request.sequence,
      message: failure.message,
      clearSession: failure.stale,
    });
  };
  const drainFindRequests = async () => {
    while (true) {
      const next = queueRef.current.take();
      if (next === null || closedRef.current) break;
      await runFindRequest(next);
    }
    queueRef.current.finish();
  };
  const stopOnUnmount = useEffectEvent(() => {
    closedRef.current = true;
    stop();
  });
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- stops the server find session when the find bar unmounts; Strict Mode replays setup after cleanup, so reset the closed flag
  useEffect(() => {
    closedRef.current = false;
    stoppedRef.current = false;
    return () => stopOnUnmount();
  }, []);

  const search = (text: string, options: { forward: boolean; newSession: boolean }) => {
    const sequence = (requestSequence.current += 1);
    stoppedRef.current = false;
    dispatch({ type: "start", sequence, newSession: options.newSession });
    if (
      queueRef.current.enqueue({
        sequence,
        text,
        forward: options.forward,
        newSession: options.newSession,
      })
    ) {
      void drainFindRequests();
    }
  };

  const handleQueryChange = (next: string) => {
    setQuery(next);
    if (next.length === 0) {
      stop();
      return;
    }
    search(next, { forward: true, newSession: true });
  };

  const step = (forward: boolean) => {
    if (!canStepPreviewFind(findState, query)) return;
    search(query, { forward, newSession: false });
  };

  const hasQuery = query.length > 0;
  const error = hasQuery ? findState.error : null;
  const count = findState.result;
  return (
    <div className="absolute top-3 right-3 z-40 flex w-[min(22rem,calc(100%-1.5rem))] flex-col gap-1">
      <FindBar
        label={gt`Find in page`}
        query={query}
        countLabel={previewFindCountLabel(query, count, error)}
        noResults={hasQuery && error === null && count !== null && count.matches === 0}
        navigationDisabled={!canStepPreviewFind(findState, query)}
        focusRequestId={focusRequestId}
        onQueryChange={handleQueryChange}
        onStep={step}
        onClose={onClose}
        className="relative top-auto right-auto w-full"
      />
      {error !== null ? (
        <p
          role="status"
          className="dropdown-glass pointer-events-auto rounded-2xl px-3 py-1.5 text-xs text-destructive"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}
