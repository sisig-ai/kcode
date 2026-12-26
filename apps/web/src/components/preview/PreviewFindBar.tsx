import { useAtomMount } from "@effect/atom-react";
import type { ScopedThreadRef } from "@kcode/contracts";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react";
import { useEffect, useEffectEvent, useState } from "react";
import { FindBar } from "../FindBar";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { previewEnvironment } from "~/state/preview";
import { useAtomCommand } from "~/state/use-atom-command";
import {
  mergePreviewFindResult,
  previewFindCountLabel,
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
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<PreviewFindCounter | null>(null);
  const environmentId = server.threadRef.environmentId;
  const threadId = server.threadRef.threadId;
  const previewTabId = server.previewTabId;
  const findInPage = useAtomCommand(previewEnvironment.findInPage, "preview find");
  const stopFindInPage = useAtomCommand(previewEnvironment.stopFindInPage, "preview stop find");
  const findResultsAtom = previewEnvironment.findResults({ environmentId, input: {} });
  useAtomMount(findResultsAtom);
  const stop = useEffectEvent(() => {
    void stopFindInPage({
      environmentId,
      input: { threadId, tabId: previewTabId },
    }).catch(() => undefined);
  });
  // oxlint-disable-next-line kcode/no-unreasoned-state-sync -- subscribes to streamed find results for this tab and stops the server find session on unmount
  useEffect(() => {
    const unsubscribe = appAtomRegistry.subscribe(findResultsAtom, (next) => {
      if (!AsyncResult.isSuccess(next)) return;
      const value = next.value;
      if (value.threadId !== threadId || value.tabId !== previewTabId) return;
      setResult((previous) => mergePreviewFindResult(previous, value));
    });
    return () => {
      unsubscribe();
      stop();
    };
  }, [findResultsAtom, threadId, previewTabId]);

  const search = (text: string, options: { forward: boolean; newSession: boolean }) => {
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
        if (outcome._tag !== "Success") return;
        setResult((previous) => mergePreviewFindResult(previous, outcome.value));
      },
      () => undefined,
    );
  };

  const handleQueryChange = (next: string) => {
    setQuery(next);
    if (next.length === 0) {
      setResult(null);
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
