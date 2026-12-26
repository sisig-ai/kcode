import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@kcode/client-runtime/state/runtime";
import type {
  PreviewFindResult,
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
  INITIAL_PREVIEW_FIND_SEARCH,
  mergePreviewFindResult,
  previewFindCountLabel,
  reducePreviewFindSearch,
  type PreviewFindCounter,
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

// The server adds a find session id that this client's contract may not declare yet.
type PreviewStopFindInput = PreviewStopFindInPageInput & { readonly sessionId?: string };

function previewFindStopInput(
  threadId: PreviewStopFindInPageInput["threadId"],
  tabId: PreviewStopFindInPageInput["tabId"],
  sessionId: string | null,
): PreviewStopFindInput {
  return { threadId, tabId, ...(sessionId !== null ? { sessionId } : {}) };
}

function previewFindSessionId(result: PreviewFindResult): string | undefined {
  return "sessionId" in result && typeof result.sessionId === "string"
    ? result.sessionId
    : undefined;
}

function previewFindFailureMessage(
  outcome: Parameters<typeof atomCommandFailureMessage>[0],
  resolve: MessageResolver,
): string {
  const failure = squashAtomCommandFailure(outcome);
  if (
    typeof failure === "object" &&
    failure !== null &&
    "reason" in failure &&
    failure.reason === "agent-in-control"
  ) {
    return resolve(msg("Search is unavailable while an agent is using this preview."));
  }
  return atomCommandFailureMessage(outcome, resolve);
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
  const stop = useEffectEvent(() => {
    const sequence = (requestSequence.current += 1);
    const input = previewFindStopInput(threadId, previewTabId, findState.sessionId);
    dispatch({ type: "stop", sequence });
    void stopFindInPage({ environmentId, input }).catch(() => undefined);
  });
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- stops the server find session when the find bar unmounts
  useEffect(() => {
    return () => {
      stop();
    };
  }, []);

  const search = (text: string, options: { forward: boolean; newSession: boolean }) => {
    const sequence = (requestSequence.current += 1);
    dispatch({ type: "start", sequence, newSession: options.newSession });
    void findInPage({
      environmentId,
      input: {
        threadId,
        tabId: previewTabId,
        text,
        forward: options.forward,
        newSession: options.newSession,
      },
    }).then(
      (outcome) => {
        if (outcome._tag === "Success") {
          dispatch({
            type: "result",
            sequence,
            activeMatchOrdinal: outcome.value.activeMatchOrdinal,
            matches: outcome.value.matches,
            sessionId: previewFindSessionId(outcome.value),
          });
        } else if (!isAtomCommandInterrupted(outcome)) {
          dispatch({
            type: "failure",
            sequence,
            message: previewFindFailureMessage(outcome, m),
          });
        }
      },
      () => undefined,
    );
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
    if (query.length === 0) return;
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
        navigationDisabled={error !== null || !count || count.matches === 0}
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
