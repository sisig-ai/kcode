import { scopeThreadRef } from "@kcode/client-runtime/environment";
import type { ScopedSuite } from "@kcode/client-runtime/state/suites";
import type { EnvironmentId, SuiteId } from "@kcode/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, T, useGT, useMessages } from "gt-react";
import { useState } from "react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import ChatView from "../ChatView";
import { Button } from "../ui/button";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { useQuietThreadShell } from "../../state/entities";
import {
  useSuite,
  useSuiteEnvironmentUnreachable,
  useSuiteSnapshotReceived,
} from "../../state/suites";
import { SuiteArtifactsPanel } from "./SuiteArtifactsPanel";
import { isClosedCommitment, SuiteCommitmentsPanel } from "./SuiteCommitmentsPanel";
import { SuiteHeader } from "./SuiteHeader";
import { SuiteMemoriesPanel } from "./SuiteMemoriesPanel";
import { SuiteNeedsYouPanel } from "./SuiteNeedsYouPanel";
import { SuiteThreadsPanel, useVisibleSuiteMembers } from "./SuiteThreadsPanel";

type SuiteTab = "needs-you" | "artifacts" | "commitments" | "memories" | "threads";

const SUGGESTIONS = [
  msg("Plan the work for this goal and write the plan to an Artifact"),
  msg("Take in a thread I already started"),
  msg("Show me what every thread is doing"),
];

export function SuiteView({
  environmentId,
  suiteId,
}: {
  readonly environmentId: EnvironmentId;
  readonly suiteId: SuiteId;
}) {
  const navigate = useNavigate();
  const suite = useSuite(environmentId, suiteId);
  const snapshotReceived = useSuiteSnapshotReceived(environmentId);
  const environmentUnreachable = useSuiteEnvironmentUnreachable(environmentId);

  if (suite === null) {
    // A known environment resolves on connect; one this client cannot reach never will.
    const missing = snapshotReceived || environmentUnreachable;
    return (
      <SidebarInset className="h-dvh min-h-0 overflow-hidden">
        {missing ? (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-foreground text-sm">
              <T>This Suite does not exist.</T>
            </p>
            <Button variant="outline" onClick={() => void navigate({ to: "/" })}>
              <T>Back to chats</T>
            </Button>
          </div>
        ) : (
          <div className="flex flex-col gap-3 p-6" aria-busy>
            <Skeleton className="h-5 w-48" />
            <Skeleton className="h-3 w-72" />
          </div>
        )}
      </SidebarInset>
    );
  }

  return <SuiteContent environmentId={environmentId} suite={suite} />;
}

function SuiteContent({
  environmentId,
  suite,
}: {
  readonly environmentId: EnvironmentId;
  readonly suite: ScopedSuite;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<SuiteTab>(suite.needsYou.length > 0 ? "needs-you" : "artifacts");
  const [detailsOpen, setDetailsOpen] = useState(false);
  const threadRef = scopeThreadRef(environmentId, suite.coordinatorThreadId);
  const shell = useQuietThreadShell(threadRef);
  const setComposerDraftPrompt = useComposerDraftStore((store) => store.setPrompt);
  const hasMessages = (shell?.itemCount ?? 0) > 0;
  const running = shell?.latestRun?.status === "running";
  // The tab strip lives in the header, clear of the Maestro button; picking a tab opens the
  // details sheet where it is an overlay.
  const selectTab = (next: SuiteTab) => {
    setTab(next);
    setDetailsOpen(true);
  };

  return (
    <SidebarInset
      {...workspaceAreaProps("suite", 1, gt`Suite`)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="@container/suite flex min-h-0 flex-1 flex-col">
        <SuiteHeader
          environmentId={environmentId}
          suite={suite}
          detailsOpen={detailsOpen}
          onToggleDetails={() => setDetailsOpen((open) => !open)}
          detailsTabs={<SuiteDetailsTabs suite={suite} tab={tab} onTabChange={selectTab} />}
        />
        <div className="relative flex min-h-0 flex-1 overflow-hidden">
          <div className="relative flex min-h-0 min-w-0 flex-1 flex-col" data-suite-conversation="">
            {shell === null ? (
              <div className="flex flex-col gap-3 p-6" aria-busy>
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-4 w-1/2" />
              </div>
            ) : (
              <>
                <ChatView
                  key={`${environmentId}:${suite.coordinatorThreadId}`}
                  environmentId={environmentId}
                  threadId={suite.coordinatorThreadId}
                  routeKind="server"
                  presentation="panel"
                  panelModelPicker
                  reserveTitleBarControlInset={false}
                />
                {!hasMessages && !running ? (
                  <SuiteChatEmptyState
                    title={suite.title}
                    onPickSuggestion={(text) => setComposerDraftPrompt(threadRef, text)}
                  />
                ) : null}
              </>
            )}
          </div>

          <aside
            className={[
              "flex min-h-0 w-[380px] shrink-0 flex-col border-l border-border/60 bg-background",
              "@max-[899px]/suite:absolute @max-[899px]/suite:inset-y-0 @max-[899px]/suite:right-0 @max-[899px]/suite:z-20 @max-[899px]/suite:w-full @max-[899px]/suite:max-w-96 @max-[899px]/suite:shadow-lg",
              detailsOpen ? "flex" : "hidden @min-[900px]/suite:flex",
            ].join(" ")}
            data-suite-details=""
          >
            {tab === "needs-you" ? (
              <SuiteNeedsYouPanel environmentId={environmentId} suite={suite} />
            ) : tab === "artifacts" ? (
              <SuiteArtifactsPanel environmentId={environmentId} suite={suite} />
            ) : tab === "commitments" ? (
              <SuiteCommitmentsPanel environmentId={environmentId} suite={suite} />
            ) : tab === "memories" ? (
              <SuiteMemoriesPanel environmentId={environmentId} suite={suite} />
            ) : (
              <SuiteThreadsPanel environmentId={environmentId} suite={suite} />
            )}
          </aside>
        </div>
      </div>
    </SidebarInset>
  );
}

/** The Needs you / Artifacts / Commitments / Memories / Threads switch; the header keeps it off the Maestro button. */
function SuiteDetailsTabs({
  suite,
  tab,
  onTabChange,
}: {
  readonly suite: ScopedSuite;
  readonly tab: SuiteTab;
  readonly onTabChange: (tab: SuiteTab) => void;
}) {
  const gt = useGT();
  const visibleMemberCount = useVisibleSuiteMembers(suite).length;
  const openCommitmentCount = suite.commitments.filter(
    (commitment) => !isClosedCommitment(commitment),
  ).length;
  return (
    <ToggleGroup
      aria-label={gt`Suite details`}
      variant="segmented"
      value={[tab]}
      onValueChange={(next) => {
        const value = next[0];
        if (
          value === "needs-you" ||
          value === "artifacts" ||
          value === "commitments" ||
          value === "memories" ||
          value === "threads"
        ) {
          onTabChange(value);
        }
      }}
    >
      <Toggle value="needs-you">
        <T>Needs you</T>
        <span className="text-muted-foreground text-xs">{suite.needsYou.length}</span>
      </Toggle>
      <Toggle value="artifacts">
        <T>Artifacts</T>
        <span className="text-muted-foreground text-xs">{suite.artifacts.length}</span>
      </Toggle>
      <Toggle value="commitments">
        <T>Commitments</T>
        <span className="text-muted-foreground text-xs">{openCommitmentCount}</span>
      </Toggle>
      <Toggle value="memories">
        <T>Memories</T>
        <span className="text-muted-foreground text-xs">{suite.memoryCount}</span>
      </Toggle>
      <Toggle value="threads">
        <T>Threads</T>
        <span className="text-muted-foreground text-xs">{visibleMemberCount}</span>
      </Toggle>
    </ToggleGroup>
  );
}

/** Floats over the empty timeline so a suggestion only has to fill the composer. */
function SuiteChatEmptyState({
  title,
  onPickSuggestion,
}: {
  readonly title: string;
  readonly onPickSuggestion: (text: string) => void;
}) {
  const messages = useMessages();
  return (
    <div
      className="pointer-events-none absolute inset-x-0 top-0 bottom-32 z-10 flex flex-col items-center justify-center gap-3 px-4"
      data-suite-empty-state=""
    >
      <div className="space-y-1 text-center">
        <h2 className="font-semibold text-base text-foreground">{title}</h2>
        <p className="max-w-sm text-muted-foreground text-xs">
          <T>
            Tell the Suite agent what to do. It starts threads, takes threads in, and keeps the plan
            in Artifacts.
          </T>
        </p>
      </div>
      <ul className="pointer-events-auto flex w-full max-w-80 flex-col gap-1.5">
        {SUGGESTIONS.map((suggestion) => (
          <li key={suggestion}>
            <button
              type="button"
              onClick={() => onPickSuggestion(messages(suggestion))}
              className="w-full cursor-pointer rounded-lg border border-border/60 bg-background/60 px-3 py-2 text-left text-foreground/90 text-xs transition-colors hover:border-border hover:bg-accent/60 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              data-suite-suggestion=""
            >
              {messages(suggestion)}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
